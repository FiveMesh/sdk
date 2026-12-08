import assert from "node:assert/strict";
import test from "node:test";

import type { LogsEvent } from "../src/shared/types";
import { buildValidatedLogEvent } from "../src/server/logs/event";
import { compareHistoryKeys, localHistoryEvent, type HistoryRequest, type ReadHistory } from "../src/server/logs/local-history";
import { resolveLocalLogsSettings } from "../src/server/logs/local-settings";
import { MemoryLogsStore } from "../src/server/logs/memory-store";

const now = Date.parse("2026-11-20T20:00:00Z");
const time = (ago: number) => new Date(now - ago).toISOString();
const range = { from: time(10_000), to: time(0) };
const databaseId = "ca95d61a-dd3b-41fd-9e03-ddb1e3057274";
const row = (id: string, ago: number, message = "match") =>
  localHistoryEvent({ event_id: id, level: "info", event_type: "test", occurred_at: time(ago), message }, null);
const key = (event: LogsEvent) => ({ occurredAt: Date.parse(event.occurred_at), eventId: event.event_id });
const ids = (events: LogsEvent[]) => events.map(({ event_id }) => event_id);

function setup(maxScanEvents?: number) {
  const memory = new MemoryLogsStore(
    resolveLocalLogsSettings({ maxScanEvents }), null, () => now, async () => {},
  );
  const database: LogsEvent[] = [];
  let available = true;
  const read: ReadHistory = async (input: HistoryRequest) => {
    if (!available) return { success: false, code: "STORAGE_UNAVAILABLE" };
    const snapshot = input.merge.snapshot ?? [databaseId, database.length];
    const stored = database.slice(0, snapshot[1]);
    const before = input.merge.before;
    const conflicts = input.merge.memory.filter(([id, at]) => stored.some(
      (row) => row.event_id === id && Date.parse(row.occurred_at) !== at,
    )).map(([id]) => id);
    const matched = stored.filter((event) =>
      (!before || compareHistoryKeys(key(event), { occurredAt: before[0], eventId: before[1] }) < 0) &&
      (!input.message || event.message.includes(input.message)),
    ).sort((a, b) => compareHistoryKeys(key(b), key(a)));
    return { success: true, lossThrough: null, page: {
      events: matched.slice(0, input.limit),
      pagination: { hasMore: matched.length > input.limit },
      merge: { snapshot, conflicts, createdAt: time(20_000), retentionCutoff: time(20_000), capacityLossThrough: null },
    } };
  };
  const admit = (event: LogsEvent) => {
    memory.admit(buildValidatedLogEvent("info", event.message, {
      eventId: event.event_id, occurredAt: event.occurred_at,
    }, { eventId: event.event_id, now: new Date(now), resource: "test", environment: "test", getIdentifiers: () => ({}) }), now);
  };
  return { memory, database, read, admit, setAvailable: (next: boolean) => { available = next; } };
}

test("the merged cursor freezes both sources and orders timestamp ties across overlapping pages", async () => {
  const { memory, database, read, admit } = setup();
  const shared = row("shared_id_z", 40);
  database.push(shared, row("sqlite_id_y", 40), row("sqlite_id_b", 50), row("sqlite_id_a", 70));
  admit(shared);
  admit(row("memory_id_x", 40));
  admit(row("memory_id_c", 65));
  const first = await memory.query({ ...range, limit: 2 }, undefined, read);
  assert.deepEqual(ids(first.events), ["sqlite_id_y", "shared_id_z"]);
  assert.deepEqual(first.local?.persistence?.origins, { memory: 0, sqlite: 1, deduplicated: 1 });
  database.push(row("late_sqlite_id", 45));
  admit(row("late_memory_id", 45));
  const second = await memory.query({ ...range, limit: 2, cursor: first.pagination.nextCursor! }, undefined, read);
  assert.deepEqual(ids(second.events), ["memory_id_x", "sqlite_id_b"]);
  const third = await memory.query({ ...range, limit: 2, cursor: second.pagination.nextCursor! }, undefined, read);
  assert.deepEqual(ids(third.events), ["memory_id_c", "sqlite_id_a"]);
  assert.equal(third.pagination.nextCursor, null);
});

test("a partial Memory scan keeps older SQLite matches behind the scanned boundary", async () => {
  const { memory, database, read, admit } = setup(1);
  admit(row("memory_no_match", 40, "different"));
  admit(row("match_memory", 50));
  database.push(row("match_sqlite", 60));
  const first = await memory.query({ ...range, limit: 2, message: "match" }, undefined, read);
  assert.deepEqual(first.events, []);
  assert.equal(first.local?.search, "scan_limit");
  assert.ok(first.pagination.nextCursor);
  const second = await memory.query({ ...range, limit: 2, message: "match", cursor: first.pagination.nextCursor! },
    undefined, read);
  assert.deepEqual(ids(second.events), ["match_memory", "match_sqlite"]);
});

test("an outage preserves the last merged boundary and fallback pages remain Memory-only", async () => {
  const { memory, database, read, admit, setAvailable } = setup();
  admit(row("memory_first", 40));
  admit(row("memory_second", 60));
  database.push(row("sqlite_between", 50));
  const first = await memory.query({ ...range, limit: 1 }, undefined, read);
  setAvailable(false);
  const interrupted = await memory.query({ ...range, limit: 1, cursor: first.pagination.nextCursor! }, undefined, read);
  assert.equal(interrupted.pagination.nextCursor, null);
  assert.ok(interrupted.local?.coverage.includes("persistence_unavailable"));
  const fallback = await memory.query({ ...range, limit: 1 }, undefined, read);
  setAvailable(true);
  const fallbackNext = await memory.query({ ...range, limit: 1, cursor: fallback.pagination.nextCursor! }, undefined, read);
  assert.deepEqual(ids(fallbackNext.events), ["memory_second"]);
  const retried = await memory.query({ ...range, limit: 1, cursor: interrupted.local!.pageCursor }, undefined, read);
  assert.deepEqual(ids(retried.events), ["sqlite_between"]);
});

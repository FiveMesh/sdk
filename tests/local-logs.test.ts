import assert from "node:assert/strict";
import test from "node:test";

import { buildValidatedLogEvent } from "../src/server/logs/event";
import { resolveLocalLogsSettings, type LocalLogsSettings } from "../src/server/logs/local-settings";
import { MemoryLogsStore } from "../src/server/logs/memory-store";
import type { LogOptions } from "../src/server/logs/types";

const NOW = Date.parse("2026-11-20T13:00:00.000Z");
const iso = (value: number) => new Date(value).toISOString();
const range = { from: iso(NOW - 60_000), to: iso(NOW + 10_000) };
const id = (n: number) => `event-${String(n).padStart(6, "0")}`;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function row(n: number, at = NOW, options: LogOptions = {}, message = "Café %_ C:\\stash") {
  return buildValidatedLogEvent("info", message, {
    eventType: "inventory.transfer",
    occurredAt: iso(at),
    ...options,
  }, {
    eventId: id(n), resource: "inventory", environment: "test",
    getIdentifiers: () => ({}), now: new Date(NOW),
  });
}

function setup(settings: Partial<LocalLogsSettings> = {}, yieldTick = tick) {
  let now = NOW;
  const store = new MemoryLogsStore(resolveLocalLogsSettings(settings), null, () => now, yieldTick);
  return { store, setTime: (time: number) => { now = time; } };
}

test("admits immediately, preserves the first ID and isolates nested details", async () => {
  const { store } = setup();
  const data = { item: { name: "original" } };
  const entry = row(1, NOW - 12, { data, playerIdentifiers: { license: "abc" } });
  assert.equal(store.admit(entry, NOW), "stored");
  data.item.name = "caller mutation";
  assert.equal(store.admit(row(1, NOW + 100), NOW), "duplicate");
  const { events, local } = await store.query({ ...range, projection: "summary" });
  assert.equal(events[0]?.occurred_at, iso(NOW - 12));
  assert.equal(events[0]?.received_at, iso(NOW));
  assert.equal(events[0]?.ingested_at, null);
  assert.equal(events[0]?.data, null);
  assert.equal(events[0]?.player_identifiers, null);
  assert.deepEqual(local?.coverage, ["before_startup"]);
  const detail = store.detail(id(1));
  assert.deepEqual(detail.data, { item: { name: "original" } });
  (detail.data?.item as { name: string }).name = "export mutation";
  detail.player_identifiers!.license = "changed";
  assert.equal(store.detail(id(1)).player_identifiers?.license, "abc");
  assert.deepEqual(store.detail(id(1)).data, { item: { name: "original" } });
  assert.equal(store.status().serializedBytes, entry.serializedBytes);
  assert.equal(store.status().dropped.duplicates, 1);
});

test("enforces count, byte and age limits and removes index entries", async () => {
  const { store, setTime } = setup({ maxEvents: 2, maxSerializedBytes: 16_384, maxAgeMinutes: 1 });
  const a = row(1, NOW - 1_000, { data: { payload: "x".repeat(7_500) } });
  const b = row(2, NOW - 2_000, { data: { payload: "x".repeat(7_500) } });
  const c = row(3, NOW - 500, { data: { payload: "x".repeat(10_000) } });
  for (const entry of [a, b, c]) assert.equal(store.admit(entry, NOW), "stored");
  assert.equal(store.status().eventCount, 1);
  assert.equal(store.status().serializedBytes, c.serializedBytes);
  assert.equal(store.status().evicted.capacity, 2);
  assert.throws(() => store.detail(id(1)), { code: "LOGS_EVENT_UNAVAILABLE" });
  assert.throws(() => store.detail(id(2)), { code: "LOGS_EVENT_UNAVAILABLE" });
  assert.equal(store.admit(row(4, NOW - 300), NOW), "stored");
  assert.equal(store.admit(row(5, NOW - 900), NOW), "capacity");
  assert.equal(store.admit(row(6, NOW - 200), NOW), "stored");
  const { events, local } = await store.query(range);
  assert.deepEqual(events.map((event) => event.event_id), [id(6), id(4)]);
  assert.deepEqual(local?.coverage, ["before_startup", "capacity_evicted", "admission_dropped"]);
  setTime(NOW + 60_000);
  assert.equal(store.status().expirationPending, true);
  assert.throws(() => store.detail(id(6)), { code: "LOGS_EVENT_UNAVAILABLE" });
  store.expire();
  assert.equal(store.status().eventCount, 0);
  assert.equal(store.status().serializedBytes, 0);
  assert.equal(store.status().evicted.age, 2);
  assert.equal(store.admit(row(7, NOW - 1), NOW + 60_000), "expired");
  assert.equal(store.status().dropped.age, 1);
  assert.ok((await store.query(range)).local?.coverage.includes("age_expired"));
});

test("expires large backlogs incrementally and excludes them from queries before cleanup", async () => {
  const { store, setTime } = setup({ maxAgeMinutes: 1 });
  for (let n = 0; n < 300; n++) store.admit(row(n, NOW - 1), NOW);
  setTime(NOW + 60_000);
  assert.equal((await store.query(range)).events.length, 0);
  store.expire();
  assert.equal(store.status().eventCount, 172);
  assert.equal(store.status().expirationPending, true);
  store.expire();
  store.expire();
  assert.equal(store.status().eventCount, 0);
});

test("matches combined predicates, exact identities, Unicode and literal wildcard characters", async () => {
  const { store } = setup();
  const options = { playerId: 31, targetPlayerId: 42, targetPlayerIdentifiers: { license: "AbC" } };
  store.admit(row(1, NOW, options), NOW);
  store.admit(row(2, NOW, { ...options, targetPlayerId: 400 }), NOW);
  store.admit(row(3, NOW, { ...options, targetPlayerIdentifiers: { license: "abc" } }), NOW);
  store.admit(row(4, NOW, options, "Café xx C:\\stash"), NOW);
  store.admit(row(5, NOW, { ...options, resource: "Inventory" }), NOW);
  const query = { ...range, level: "info" as const, eventType: "inventory.transfer",
    resource: "inventory", playerId: 31, targetPlayerId: 42, message: "CAFÉ %_ c:\\STASH",
    identifier: { owner: "target" as const, key: "license", value: "AbC" } };
  assert.deepEqual((await store.query(query)).events.map((event) => event.event_id), [id(1)]);
  assert.deepEqual((await store.query({ ...range, playerId: 42 })).events.map((event) => event.event_id),
    [id(5), id(4), id(3), id(1)]);
  assert.equal((await store.query({ ...range, identifier: { ...query.identifier, owner: "player" } })).events.length, 0);
});

test("pages across blocks and timestamp ties without admitting late writes into old cursors", async () => {
  const { store } = setup();
  const expected: string[] = [];
  for (let n = 0; n < 517; n++) {
    const index = (n * 97) % 517;
    store.admit(row(index, NOW + Math.floor(index / 200)), NOW);
    expected.unshift(id(n));
  }
  const query = { ...range, limit: 37, projection: "summary" as const };
  const first = await store.query(query);
  const firstIds = first.events.map((event) => event.event_id);
  store.admit(row(900, NOW), NOW);
  store.admit(row(901, NOW + 1), NOW);
  const seen = [...firstIds];
  let cursor = first.pagination.nextCursor;
  while (cursor) {
    const page = await store.query({ ...query, cursor });
    seen.push(...page.events.map((event) => event.event_id));
    cursor = page.pagination.nextCursor;
  }
  assert.deepEqual(seen, expected);
  const previous = await store.query({ ...query, cursor: first.local!.pageCursor });
  assert.deepEqual(previous.events.map((event) => event.event_id), firstIds);
});

test("rejects forged, mismatched, expired and previous-generation cursors", async () => {
  const { store, setTime } = setup({ maxPageSize: 1 });
  store.admit(row(1), NOW);
  store.admit(row(2), NOW);
  const first = await store.query({});
  assert.equal(first.range.from, iso(NOW - 5 * 60_000));
  const cursor = first.pagination.nextCursor!;
  assert.equal((await store.query({ cursor })).events[0]?.event_id, id(1));
  await assert.rejects(store.query({ cursor, message: "different" }), { code: "LOGS_INVALID_CURSOR" });
  await assert.rejects(store.query({ cursor: cursor.slice(0, -1) + (cursor.endsWith("a") ? "b" : "a") }), {
    code: "LOGS_INVALID_CURSOR",
  });
  await assert.rejects(store.query({ cursor: "cloud-token" }), { code: "LOGS_INVALID_CURSOR" });
  const restarted = setup().store;
  assert.equal(restarted.status().eventCount, 0);
  await assert.rejects(restarted.query({ cursor }), { code: "LOGS_STALE_CURSOR" });
  setTime(NOW + 15 * 60_000);
  await assert.rejects(store.query({ cursor }), { code: "LOGS_STALE_CURSOR" });
});

test("returns explicit budget metadata with a continuation for partial scans", async () => {
  const { store } = setup({ maxScanEvents: 3 });
  for (let n = 0; n < 8; n++) store.admit(row(n), NOW);
  const query = { ...range, eventType: "inventory.transfer", limit: 5 };
  const page = await store.query(query);
  assert.equal(page.local?.search, "scan_limit");
  assert.equal(page.local.metrics.scanned, 3);
  assert.deepEqual(page.events.map((event) => event.event_id), [id(7), id(6), id(5)]);
  const continued = await store.query({ ...query, cursor: page.pagination.nextCursor! });
  assert.deepEqual(continued.events.map((event) => event.event_id), [id(4), id(3), id(2)]);
  const last = await store.query({ ...query, cursor: continued.pagination.nextCursor! });
  assert.equal(last.local?.search, "complete");
  assert.equal(last.pagination.nextCursor, null);
  const empty = await store.query({ ...range, message: "absent" });
  assert.equal(empty.local?.search, "scan_limit");
  assert.equal(empty.events.length, 0);
  assert.ok(empty.pagination.nextCursor);
});

test("reports complete search when the final candidate ends exactly at the scan budget", async () => {
  const { store } = setup({ maxScanEvents: 2 });
  store.admit(row(1), NOW);
  store.admit(row(2), NOW);
  const result = await store.query({ ...range, message: "absent" });
  assert.equal(result.local?.search, "complete");
  assert.equal(result.local?.metrics.scanned, 2);
  assert.equal(result.pagination.nextCursor, null);
});

test("limits concurrent readers, yields and releases a cancelled scan", async () => {
  let resume: () => void = () => assert.fail("scan did not yield");
  const { store } = setup({ maxReaders: 1 }, () => new Promise<void>((resolve) => { resume = resolve; }));
  for (let n = 0; n < 4_500; n++) store.admit(row(n), NOW);
  const control = { cancelled: false };
  const pending = store.query({ ...range, message: "absent" }, control);
  assert.equal(store.status().activeReaders, 1);
  await assert.rejects(store.query(range), { code: "LOGS_QUERY_BUSY" });
  control.cancelled = true;
  resume();
  await assert.rejects(pending, { code: "LOGS_QUERY_CANCELLED" });
  assert.equal(store.status().activeReaders, 0);
  assert.equal((await store.query({ ...range, limit: 1 })).events[0]?.event_id, id(4_499));
});

test("wall-clock budget bounds scheduler waits and reports an incomplete search", async () => {
  const { store } = setup({ queryTimeoutMs: 50 }, () => new Promise<void>((resolve) => setTimeout(resolve, 55)));
  for (let n = 0; n < 4_500; n++) store.admit(row(n), NOW);
  const result = await store.query({ ...range, message: "absent" });
  assert.equal(result.local?.search, "time_limit");
  assert.equal(result.events.length, 0);
  assert.ok(result.pagination.nextCursor);
});

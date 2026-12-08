import assert from "node:assert/strict";
import test from "node:test";
import { getVersionCheckEnabled } from "../src/server/config";
import { setConfigFileForTesting } from "../src/server/config-file";
import { getLocalLogsStore, getLogsCapabilities, queueHybridLog, queueLocalLog } from "../src/server/logs/logger";
import { startLogsPersistence } from "../src/server/logs/persistence";
import { cancelLocalLogsQuery, queryLogs } from "../src/server/logs/query";
import type { LogsQueryRequestBody } from "../src/server/logs/query-request";
import type { LogsEvent } from "../src/shared/types";

const now = Date.now();
const hour = 3_600_000;
const at = (delta: number) => new Date(now + delta).toISOString();
const mixed = { from: at(-3 * hour), to: at(0), limit: 3 };
const past = { from: at(-25 * hour), to: at(-24 * hour), limit: 3 };
const row = (id: string, delta: number, patch: Partial<LogsEvent> = {}): LogsEvent => ({
  event_id: id, server_id: "test-server", occurred_at: at(delta), ingested_at: at(0),
  event_type: "phase3.test", message: id, level: "info", resource: "test",
  player_id: null, target_player_id: null, player_identifiers: null, target_player_identifiers: null,
  environment: null, trace_id: null, data: null, ...patch,
});
const ids = (page: { events: LogsEvent[] }) => page.events.map((event) => event.event_id);

test("Hybrid freezes its split and authorizes each bounded Cloud segment", async (t) => {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const calls: LogsQueryRequestBody[] = [];
  const handlers: Array<(resource: string) => void> = [];
  let credential = "";
  let caller = "qa";
  let injectedStatus = 200;
  let delay = false;
  let aborted = 0;
  let large = false;
  let clip: string | undefined;
  let resolvePage: (() => void) | undefined;
  let rows = [
    row("at-cutoff-cloud", -hour),
    row("history-first", -hour - 1), row("history-second", -2 * hour),
    row("past-only", -24.5 * hour),
  ];
  const fixture = (body: LogsQueryRequestBody) => {
    const from = clip ?? body.from;
    const eligible = rows.filter((event) => event.occurred_at >= from && event.occurred_at <= body.to);
    const boundary = body.cursor ? Number(body.cursor.split("-").at(-1)) : 0;
    return Response.json({
      success: true, range: { from, to: body.to },
      events: eligible.slice(boundary, boundary + body.limit),
      pagination: { hasMore: eligible.length > boundary + body.limit,
        nextCursor: eligible.length > boundary + body.limit ? `cloud-fixture-${boundary + body.limit}` : null },
    });
  };
  Object.assign(globalThis, {
    GetConvar: (name: string, fallback: string) => name === "FIVEMESH_LOGS_QUERY_API_KEY" ? credential : fallback,
    GetInvokingResource: () => caller,
    GetCurrentResourceName: () => "sdk",
    setTick: (handler: () => void) => setImmediate(handler),
    clearTick: (tick: ReturnType<typeof setImmediate>) => clearImmediate(tick),
    GetResourceState: () => "missing",
    IsPrincipalAceAllowed: () => true,
    on: (name: string, handler: (resource: string) => void) => {
      if (name === "onResourceStop") handlers.push(handler);
    },
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(String(url), "http://127.0.0.1:30266/logs/query");
      assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${credential}`);
      const body = JSON.parse(String(init.body)) as LogsQueryRequestBody;
      calls.push(body);
      if (large) return new Response(" ".repeat(4 * 1024 * 1024 + 1));
      if (injectedStatus !== 200) return Response.json({
        success: false, error: { code: "TEST_FAILURE", message: "Synthetic Cloud failure" },
      }, { status: injectedStatus });
      if (!delay) return fixture(body);
      return new Promise<Response>((resolve, reject) => {
        resolvePage = () => resolve(fixture(body));
        init.signal?.addEventListener("abort", () => { aborted++; reject(init.signal?.reason); }, { once: true });
      });
    },
  });
  const config = { serverId: "test-server", apiUrl: "http://127.0.0.1:30266", versionCheck: true, logs: {
    mode: "hybrid" as const, local: { maxPageSize: 5, maxAgeMinutes: 120 },
  } };
  setConfigFileForTesting(config);
  startLogsPersistence();
  try {
    assert.deepEqual(getLogsCapabilities().sources, ["hybrid", "local", "cloud"]);
    assert.equal(getLogsCapabilities().defaultSource, "hybrid");
    assert.equal(getLogsCapabilities().hybridRecentMinutes, 60);
    assert.throws(() => queueLocalLog("info", "strict local"), { code: "LOGS_SOURCE_UNAVAILABLE" });
    for (const id of ["cutoff-aa", "cutoff-zz"]) {
      const added = queueHybridLog("info", id, { eventId: id, occurredAt: at(-hour) });
      assert.equal(added.destinations?.local?.status, "stored");
      assert.equal(added.destinations?.cloud?.status, "rejected");
    }

    const recent = await queryLogs({ from: at(-15 * 60_000), to: at(0) });
    assert.equal(recent.hybrid?.historical, "outside_range");
    assert.equal(recent.hybrid?.phase, "local");
    assert.equal(calls.length, 0);
    const missing = await queryLogs(past);
    assert.deepEqual(missing.hybrid?.cloud, { state: "failed", code: "LOGS_CLOUD_CREDENTIALS" });
    assert.equal(calls.length, 0);
    credential = "fm_test_read";
    const observedLocal = getLocalLogsStore().status().lastQuery;
    const historical = await queryLogs(past);
    assert.deepEqual(ids(historical), ["past-only"]);
    assert.deepEqual(getLocalLogsStore().status().lastQuery, observedLocal);
    assert.equal(calls[0]?.from, past.from);
    assert.equal(calls[0]?.to, past.to);

    const first = await queryLogs(mixed);
    assert.deepEqual(ids(first), ["cutoff-zz", "cutoff-aa"]);
    assert.equal(first.hybrid?.cutoff, at(-hour));
    assert.equal(first.hybrid?.historical, "pending");
    assert.equal(first.local?.persistence?.state, "unavailable");
    assert.equal(calls.length, 1);
    const transition = first.pagination.nextCursor!;
    time += 5 * 60_000;
    const append = await queryLogs({ ...mixed, cursor: transition });
    assert.equal(append.hybrid?.cutoff, first.hybrid?.cutoff);
    assert.deepEqual(ids(append), ["history-first"]);
    assert.equal(calls.at(-1)?.to, at(-hour - 1));
    assert.equal(calls.at(-1)?.limit, 1);
    const older = await queryLogs({ ...mixed, cursor: append.pagination.nextCursor! });
    assert.deepEqual(ids(older), ["history-second"]);
    assert.equal(calls.at(-1)?.limit, mixed.limit);
    assert.equal(older.pagination.nextCursor, null);
    assert.deepEqual(ids(await queryLogs({ ...mixed, cursor: first.hybrid!.pageCursor })), ids(first));
    await assert.rejects(queryLogs({ ...mixed, cursor: transition, level: "warn" }), { code: "LOGS_STALE_CURSOR" });
    await assert.rejects(queryLogs({ ...mixed, cursor: transition, projection: "summary" }), { code: "LOGS_STALE_CURSOR" });
    await assert.rejects(queryLogs({ ...mixed, cursor: transition, limit: 4 }), { code: "LOGS_STALE_CURSOR" });
    await assert.rejects(queryLogs({ ...mixed, cursor: transition + "x" }));
    await assert.rejects(queryLogs({ ...mixed, serverId: "another-server" }), { code: "LOGS_INVALID_QUERY" });
    caller = "another-resource";
    await assert.rejects(queryLogs({ ...mixed, cursor: transition }), { code: "LOGS_STALE_CURSOR" });
    caller = "qa";

    time = now;
    const exact = await queryLogs({ ...mixed, limit: 1 });
    const nextLocal = await queryLogs({ ...mixed, limit: 1, cursor: exact.pagination.nextCursor! });
    assert.deepEqual(ids(exact), ["cutoff-zz"]);
    assert.deepEqual(ids(nextLocal), ["cutoff-aa"]);
    assert.equal(nextLocal.hybrid?.historical, "available");
    assert.deepEqual(ids(await queryLogs({ ...mixed, limit: 1, cursor: nextLocal.pagination.nextCursor! })), ["history-first"]);

    for (const [status, code] of [[401, "LOGS_CLOUD_CREDENTIALS"], [403, "LOGS_CLOUD_ACCESS_DENIED"],
      [504, "LOGS_CLOUD_TIMEOUT"], [400, "LOGS_CLOUD_RANGE_REJECTED"]] as const) {
      injectedStatus = status;
      const result = await queryLogs({ ...mixed, cursor: transition });
      assert.deepEqual(result.hybrid?.cloud, { state: "failed", code });
      assert.equal(result.events.length, 0);
    }
    injectedStatus = 200;
    clip = at(-2.5 * hour);
    const clipped = await queryLogs({ ...mixed, cursor: transition });
    assert.equal(clipped.hybrid?.cloud?.state === "observed" && clipped.hybrid.cloud.retentionClipped, true);
    clip = undefined;

    const original = rows;
    rows = [row("wrong-source", -hour - 1, { server_id: "other-server" })];
    assert.deepEqual((await queryLogs({ ...mixed, cursor: transition })).hybrid?.cloud,
      { state: "failed", code: "LOGS_CLOUD_INVALID_RESPONSE" });
    rows = original;
    large = true;
    assert.deepEqual((await queryLogs({ ...mixed, cursor: transition })).hybrid?.cloud,
      { state: "failed", code: "LOGS_CLOUD_RESPONSE_LIMIT" });
    large = false;

    delay = true;
    const before = calls.length;
    const a = queryLogs({ ...mixed, cursor: transition, requestToken: "token-aaa" });
    const b = queryLogs({ ...mixed, cursor: transition, requestToken: "token-bbb" });
    assert.equal(calls.length, before + 1);
    assert.equal(cancelLocalLogsQuery("token-aaa"), true);
    await assert.rejects(a, { code: "LOGS_QUERY_CANCELLED" });
    assert.equal(aborted, 0);
    resolvePage!();
    assert.deepEqual(ids(await b), ["history-first"]);
    const c = queryLogs({ ...mixed, cursor: transition, requestToken: "token-ccc" });
    assert.equal(cancelLocalLogsQuery("token-ccc"), true);
    await assert.rejects(c, { code: "LOGS_QUERY_CANCELLED" });
    assert.equal(aborted, 1);
    delay = false;

    credential = "fm_rotated_read";
    await assert.rejects(queryLogs({ ...mixed, cursor: transition }), { code: "LOGS_STALE_CURSOR" });
    credential = "fm_test_read";
    time = now + 16 * 60_000;
    await assert.rejects(queryLogs({ ...mixed, cursor: transition }), { code: "LOGS_STALE_CURSOR" });

    for (const offline of [false, true]) {
      setConfigFileForTesting({ ...config, offline, logs: { mode: "local" } });
      const beforeLocal = calls.length;
      assert.equal(getVersionCheckEnabled(), false);
      assert.throws(() => queueHybridLog("info", "strict hybrid"), { code: "LOGS_SOURCE_UNAVAILABLE" });
      await queryLogs({ from: at(-hour), to: at(0) });
      await assert.rejects(queryLogs({ ...mixed, source: "hybrid" }), { code: "LOGS_SOURCE_UNAVAILABLE" });
      await assert.rejects(queryLogs({ ...mixed, source: "cloud" }), { code: "LOGS_SOURCE_UNAVAILABLE" });
      assert.equal(calls.length, beforeLocal);
    }
  } finally {
    for (const stop of handlers) stop("sdk");
    setConfigFileForTesting(undefined);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { setConfigFileForTesting } from "../src/server/config-file";
import { flushLogs, queueHybridLog, startLogsFeature } from "../src/server/logs/logger";
import { getLocalLogsEvent, queryLogs } from "../src/server/logs/query";
import { startLogsPersistence, withLogsPersistence } from "../src/server/logs/persistence";
import { requestJson } from "../src/server/http";

test("hybrid writes remain independent and Cloud preserves batches, IDs and acknowledgement counts", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const settings: Record<string, string> = {};
  const requests: Array<{ url: string; authorization: string; payload: any }> = [];
  let failCloud = true;
  Object.assign(globalThis, {
    GetConvar: (name: string, fallback: string) => settings[name] ?? fallback,
    GetInvokingResource: () => "test",
    GetCurrentResourceName: () => "sdk",
    GetResourceState: () => "missing",
    setTick: (handler: () => void) => setImmediate(handler),
    clearTick: (tick: ReturnType<typeof setImmediate>) => clearImmediate(tick),
    IsPrincipalAceAllowed: () => true,
    on: (name: string, handler: (...args: any[]) => any) => {
      const callbacks = handlers.get(name) ?? [];
      callbacks.push(handler);
      handlers.set(name, callbacks);
    },
    fetch: async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body));
      requests.push({ url: String(url), authorization: (init.headers as Record<string, string>).authorization!, payload });
      if (String(url).endsWith("/logs/query")) return Response.json({ success: true, events: [] });
      if (failCloud) return Response.json({ error: "service_unavailable" }, { status: 503 });
      return Response.json({ accepted: true, accepted_events: payload.events.length }, { status: 202 });
    },
  });
  setConfigFileForTesting({ logs: {
    mode: "hybrid", local: { maxEvents: 1 }, persistence: { flushIntervalMs: 25 },
  } });
  startLogsFeature();
  startLogsPersistence();
  try {
    const keyless = queueHybridLog("info", "local survives no Cloud key");
    assert.equal(keyless.destinations?.local?.status, "stored");
    assert.deepEqual(keyless.destinations?.cloud, { status: "rejected", code: "MISSING_API_KEY" });
    assert.equal(getLocalLogsEvent(keyless.eventId).event.message, "local survives no Cloud key");
    await assert.rejects(queryLogs({ source: "cloud" }), { code: "MISSING_API_KEY" });
    assert.equal(requests.length, 0);

    settings.FIVEMESH_API_KEY = "fm_server_test";
    const healthy = queueHybridLog("info", "same ID in both", { eventId: "test-shared-id" });
    assert.equal(healthy.destinations?.cloud?.status, "queued");
    await assert.rejects(flushLogs(), { code: "service_unavailable" });
    const stillLocal = getLocalLogsEvent(healthy.eventId);
    assert.equal(stillLocal.event.ingested_at, null);
    assert.equal(stillLocal.event.message, "same ID in both");

    const late = queueHybridLog("warn", "Cloud accepts a late event the local store drops", {
      occurredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    assert.equal(late.destinations?.local?.status, "capacity");
    assert.equal(late.destinations?.cloud?.status, "queued");
    const later = queueHybridLog("info", "subsequent local logging", { eventId: "zz-subsequent-id" });
    assert.equal(later.destinations?.local?.status, "stored");
    const local = await queryLogs({ projection: "summary" });
    assert.equal(local.events[0]?.event_id, later.eventId);

    failCloud = false;
    const flush = await flushLogs();
    assert.equal(flush.acceptedEvents, 3);
    assert.equal(flush.batches, 2);
    assert.deepEqual(requests[0]?.payload, requests[1]?.payload);
    assert.equal(requests[1]?.payload.events[0].event_id, healthy.eventId);
    assert.equal(requests[2]?.payload.events[0].event_id, late.eventId);
    assert.equal(requests[1]?.payload.events[0].received_at, undefined);
    assert.equal(requests[1]?.authorization, "Bearer fm_server_test");
    await queryLogs({ source: "cloud", playerId: 42 });
    assert.equal(requests[3]?.payload.playerId, "42");
    assert.equal(requests[3]?.payload.source, undefined);
    const storage = withLogsPersistence((store) => {
      store.resourceChanged("stopped");
      return store.query();
    });
    assert.deepEqual(await storage(), {
      success: false, code: "STORAGE_UNAVAILABLE", message: "SQLite persistence is unavailable.",
    });
  } finally {
    for (const handle of handlers.get("onResourceStop") ?? []) handle("sdk");
    setConfigFileForTesting(undefined);
  }
});

test("CDN requests with missing credentials fail before fetch", async () => {
  let networkCalls = 0;
  Object.assign(globalThis, {
    GetConvar: (_name: string, fallback: string) => fallback,
    fetch: () => { networkCalls++; throw new Error("Unexpected networking"); },
  });
  await assert.rejects(requestJson("https://example.test", "objects"), { code: "MISSING_API_KEY" });
  assert.equal(networkCalls, 0);
});

test("Cloud request timeouts also bound stalled response bodies", async () => {
  globalThis.fetch = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
    },
  }));
  await assert.rejects(requestJson("https://example.test", "logs/query", {
    authorization: "Bearer fm_server_synthetic",
    timeoutMs: 25,
  }), /timed out/);
});

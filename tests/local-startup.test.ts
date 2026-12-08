import assert from "node:assert/strict";
import test from "node:test";

test("offline startup, native FiveM logs and explicit Local writes are independent of ESX", async () => {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const exported = new Map<string, (...args: any[]) => any>();
  const resourceLookups: string[] = [];
  const emit = (name: string, ...args: unknown[]) => {
    for (const handle of handlers.get(name) ?? []) handle(...args);
  };
  let esxState = "missing";
  let networkCalls = 0;
  Object.assign(globalThis, {
    GetCurrentResourceName: () => "fivemesh-sdk",
    GetInvokingResource: () => "test",
    IsPrincipalAceAllowed: () => false,
    // A slow runner can exceed the 1 ms query slice, so the scan yields a tick.
    setTick: (handler: () => void) => setImmediate(handler),
    clearTick: (tick: ReturnType<typeof setImmediate>) => clearImmediate(tick),
    LoadResourceFile: () => JSON.stringify({
      offline: true,
      versionCheck: true,
      logs: { mode: "local", integrations: { fivem: true } },
    }),
    GetConvar: (_name: string, fallback: string) => fallback,
    GetResourceState: (name: string) => {
      resourceLookups.push(name);
      return name === "es_extended" ? esxState : "missing";
    },
    GetPlayerName: () => "Test Player",
    GetNumPlayerIdentifiers: () => 0,
    source: 42,
    on: (name: string, handler: (...args: unknown[]) => void) => {
      const callbacks = handlers.get(name) ?? [];
      callbacks.push(handler);
      handlers.set(name, callbacks);
    },
    exports: (name: string, fn: (...args: any[]) => any) => exported.set(name, fn),
    fetch: () => { networkCalls++; throw new Error("Unexpected networking"); },
  });
  globalThis.onNet = globalThis.on;
  await import("../src/server/index");
  try {
    assert.equal(exported.get("getLogsCapabilities")!().mode, "local");
    emit("playerConnecting", "Test Player");
    const written = await exported.get("log")!("info", "keyless", { playerIdentifiers: null });
    assert.equal(written.destinations.local.status, "stored");
    const result = await exported.get("getLocalLogsEvent")!(written.eventId);
    assert.equal(result.event.message, "keyless");
    assert.equal(result.event.ingested_at, null);

    for (const state of ["started", "stopped", "started"]) {
      esxState = state;
      emit(state === "started" ? "onServerResourceStart" : "onServerResourceStop", "es_extended");
      emit("esx:playerLoaded", 42, { identifier: "test-character" }, true);
      emit("esx:setJob", 42, { name: "test-job", grade: 1 }, { name: "previous-job", grade: 0 });
      emit("esx:setGroup", 42, "admin", "user");
      emit("esx:addAccountMoney", 42, "bank", 100, "Test");
      emit("esx:playerDropped", 42, "Test logout");
    }

    emit("playerJoining", "41");
    emit("playerDropped", "Test disconnect");
    const localOnly = exported.get("logLocal")!("info", "explicit write after restart");
    assert.equal(localOnly.destinations.local.status, "stored");
    const local = await exported.get("queryLogs")!({ source: "local", projection: "full" });
    assert.equal(local.success, true);
    assert.deepEqual(local.events.map((event: { event_type: string }) => event.event_type).sort(), [
      "log", "log", "player.connecting", "player.disconnected", "player.joined",
    ]);
    assert.ok(!resourceLookups.includes("es_extended"));
    assert.ok([...handlers.keys()].every((name) => !name.startsWith("esx:")));
    assert.equal((await exported.get("listObjects")!()).error.code, "SDK_OFFLINE");
    assert.equal((await exported.get("queryLogs")!({ source: "cloud" })).error.code, "LOGS_SOURCE_UNAVAILABLE");
    assert.equal((await exported.get("flushLogs")!()).pendingEvents, 0);
    assert.equal(networkCalls, 0);
  } finally {
    emit("onResourceStop", "fivemesh-sdk");
  }
});

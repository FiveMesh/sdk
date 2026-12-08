import assert from "node:assert/strict";
import test from "node:test";

test("Cloud-only startup and explicit ingestion work with ESX installed and no bridge", async () => {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const exported = new Map<string, (...args: any[]) => any>();
  const requests: Array<{ url: string; eventIds: string[] }> = [];
  const resourceLookups: string[] = [];
  Object.assign(globalThis, {
    GetCurrentResourceName: () => "fivemesh-sdk",
    GetInvokingResource: () => "test",
    LoadResourceFile: () => JSON.stringify({
      apiUrl: "https://api.example.test",
      versionCheck: false,
      serverId: "test-source",
      logs: { mode: "cloud", apiUrl: "https://logs.example.test", integrations: {} },
    }),
    GetConvar: (name: string, fallback: string) =>
      name === "FIVEMESH_LOGS_API_KEY" ? "fm_server_test" : fallback,
    GetResourceState: (name: string) => {
      resourceLookups.push(name);
      return name === "es_extended" ? "started" : "missing";
    },
    on: (name: string, handler: (...args: unknown[]) => void) => {
      const callbacks = handlers.get(name) ?? [];
      callbacks.push(handler);
      handlers.set(name, callbacks);
    },
    exports: (name: string, fn: (...args: any[]) => any) => exported.set(name, fn),
    fetch: async (input: string | URL, init: RequestInit) => {
      const url = String(input);
      if (url === "https://api.example.test/whoami") {
        return Response.json({
          success: true,
          organization: { id: "test-org" },
          server: { id: "test-server", cfxId: "test-source" },
          permissions: { logs: ["write"] },
        });
      }
      const { events } = JSON.parse(String(init.body));
      requests.push({ url, eventIds: events.map((event: { event_id: string }) => event.event_id) });
      return Response.json({ accepted: true, accepted_events: events.length }, { status: 202 });
    },
  });
  globalThis.onNet = globalThis.on;
  await import("../src/server/index");
  try {
    const capabilities = exported.get("getLogsCapabilities")!();
    assert.equal(capabilities.mode, "cloud");
    assert.equal(capabilities.local, null);
    assert.ok([...handlers.keys()].every((name) => !name.startsWith("esx:")));
    assert.deepEqual(resourceLookups, []);
    assert.equal(requests.length, 0);

    const result = await exported.get("log")!("info", "explicit Cloud write");
    assert.equal(result.success, true);
    const flush = await exported.get("flushLogs")!();
    assert.equal(flush.acceptedEvents, 1);
    assert.equal(flush.pendingEvents, 0);
    assert.deepEqual(requests, [{
      url: "https://logs.example.test/v1/servers/test-source/logs",
      eventIds: [result.eventId],
    }]);
  } finally {
    for (const handle of handlers.get("onResourceStop") ?? []) handle("fivemesh-sdk");
  }
});

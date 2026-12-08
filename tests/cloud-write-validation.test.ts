import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setConfigFileForTesting } from "../src/server/config-file";
import { armCloudWriteValidation, checkValidationAdmission, sendValidationBatch } from "../src/server/logs/cloud-write-validation";
import { LogsTransport } from "../src/server/logs/transport";
import type { LogsEvent } from "../src/server/logs/types";

test("guarded Hybrid preflights the expected source and stops Cloud after the first rejection", async (t) => {
  const convars = new Map([
    ["fm_logs_bench_cloud", "1"], ["fm_logs_bench_cloud_source", "phase35-dedicated"],
    ["FIVEMESH_LOGS_API_KEY", "synthetic-write"], ["FIVEMESH_LOGS_QUERY_API_KEY", "synthetic-read"],
  ]);
  let resource = "unrelated";
  Object.assign(globalThis, {
    GetConvar: (name: string, fallback: string) => convars.get(name) ?? fallback,
    GetInvokingResource: () => resource,
  });
  setConfigFileForTesting({ serverId: "phase35-dedicated", logs: { mode: "hybrid", cloudWriteValidation: true } });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", (input: string | URL, options: RequestInit) => {
    const url = String(input);
    const headers = new Headers(options.headers);
    if (url === "https://api.fivemesh.io/v1/whoami") {
      assert.equal(headers.get("authorization"), "Bearer synthetic-write");
      return Response.json({ success: true, credentialType: "server",
        server: { cfxId: "phase35-dedicated" }, permissions: { logs: ["write"] } });
    }
    if (url === "https://api.fivemesh.io/v1/logs/query") {
      assert.equal(headers.get("authorization"), "Bearer synthetic-read");
      const { serverId, from, to } = JSON.parse(String(options.body));
      assert.equal(serverId, "phase35-dedicated");
      return Response.json({ success: true, range: { from, to }, events: [],
        pagination: { hasMore: false, nextCursor: null } });
    }
    assert.equal(url, "https://logs.fivemesh.io/v1/servers/phase35-dedicated/logs");
    assert.equal(options.redirect, "error");
    assert.equal(headers.get("authorization"), "Bearer synthetic-write");
    return Response.json({ error: "rate_limited" }, { status: 429 });
  });
  await assert.rejects(armCloudWriteValidation(), { code: "LOGS_VALIDATION_UNAVAILABLE" });
  resource = "fm-logs-testbench";
  convars.set("fm_logs_bench_cloud_source", "wrong-source");
  await assert.rejects(armCloudWriteValidation(), { code: "LOGS_VALIDATION_SCOPE" });
  assert.equal(fetch.mock.callCount(), 0);
  convars.set("fm_logs_bench_cloud_source", "phase35-dedicated");
  assert.equal((await armCloudWriteValidation()).sourceVerified, true);

  const event: LogsEvent = { event_id: "fm35:bench35-000000000000:00000", event_type: "bench.test",
    level: "info", message: "Synthetic", occurred_at: new Date().toISOString(), environment: "phase35-testbench" };
  resource = "cobalt_core";
  assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_NAMESPACE" });
  resource = "fm-logs-testbench";
  const transport = new LogsTransport({ batchSize: 10, flushIntervalMs: 1000, stopOnFailure: true, sendBatch: sendValidationBatch });
  for (let i = 0; i < 200; i++) {
    checkValidationAdmission(event);
    assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_LIMIT" });
    now += 200;
  }
  assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_LIMIT" });
  transport.enqueue(event);
  await assert.rejects(transport.flush(), { code: "rate_limited", status: 429 });
  assert.equal(transport.status().droppedEvents, 1);
  assert.equal(transport.status().pendingEvents, 0);
  assert.equal(transport.status().lastHttpStatus, 429);
  assert.throws(() => transport.enqueue(event), { code: "LOGS_VALIDATION_HALTED" });
  await transport.close();
  assert.equal(fetch.mock.callCount(), 3);
  await assert.rejects(armCloudWriteValidation(), { code: "LOGS_VALIDATION_UNAVAILABLE" });
});

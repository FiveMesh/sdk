import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setConfigFileForTesting } from "../src/server/config-file";
import {
  armCloudWriteValidation,
  checkValidationAdmission,
  cloudValidationStatus,
  sendValidationBatch,
} from "../src/server/logs/cloud-write-validation";
import type { LogsEvent } from "../src/server/logs/types";

test("the production campaign stage pins its source, admission rate and event budget", async (t) => {
  const convars = new Map([
    ["fm_logs_bench_cloud", "1"],
    ["fm_logs_bench_cloud_source", "phase35-dedicated"],
    ["fm_logs_bench_stage", "1000"],
    ["FIVEMESH_LOGS_API_KEY", "synthetic-write"],
    ["FIVEMESH_LOGS_QUERY_API_KEY", "synthetic-read"],
  ]);
  Object.assign(globalThis, {
    GetConvar: (name: string, fallback: string) => convars.get(name) ?? fallback,
    GetInvokingResource: () => "fm-logs-testbench",
  });
  setConfigFileForTesting({ serverId: "phase35-dedicated", logs: { mode: "hybrid", cloudWriteValidation: true } });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", (input: string | URL, options: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/whoami")) {
      return Response.json({ success: true, credentialType: "server",
        server: { cfxId: "phase35-dedicated" }, permissions: { logs: ["write"] } });
    }
    if (url.endsWith("/logs/query")) {
      const { from, to } = JSON.parse(String(options.body));
      return Response.json({ success: true, range: { from, to }, events: [],
        pagination: { hasMore: false, nextCursor: null } });
    }
    assert.equal(url, "https://logs.fivemesh.io/v1/servers/phase35-dedicated/logs");
    now += 5_001;
    return Response.json({ accepted: true, accepted_events: 1 }, { status: 202 });
  });
  const event: LogsEvent = { event_id: "fm35:bench35-000000000000:00000", event_type: "bench.test",
    level: "info", message: "Synthetic", occurred_at: new Date().toISOString(), environment: "phase35-testbench" };

  assert.equal((await armCloudWriteValidation()).maxEvents, 1_000);
  convars.set("fm_logs_bench_stage", "5000");
  assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_HALTED" });
  convars.set("fm_logs_bench_stage", "1000");
  for (let index = 0; index < 3; index++) checkValidationAdmission(event);
  assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_LIMIT" });
  for (let index = 3; index < 1_000; index++) {
    now += 100;
    checkValidationAdmission(event);
  }
  now += 100;
  assert.throws(() => checkValidationAdmission(event), { code: "LOGS_VALIDATION_LIMIT" });
  assert.equal(await sendValidationBatch({ batchId: "test-batch", events: [event] }), 1);
  assert.equal(cloudValidationStatus().validationHalt, "slow-write");
  await assert.rejects(sendValidationBatch({ batchId: "test-batch", events: [event] }), { code: "LOGS_VALIDATION_HALTED" });
});

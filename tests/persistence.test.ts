import assert from "node:assert/strict";
import { test } from "node:test";

import { parseConfigFile } from "../src/server/config-file";
import { LogsPersistence } from "../src/server/logs/persistence";
import type { LogsEvent } from "../src/server/logs/types";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const event = (eventId: string): LogsEvent => ({
  event_id: eventId, event_type: "test.log", occurred_at: new Date().toISOString(), level: "info", message: "hello",
});

test("SQLite config follows the SDK config validator and tolerates the retired switch", () => {
  assert.equal(parseConfigFile('{}').logs?.persistence?.enabled, undefined);
  assert.deepEqual(parseConfigFile('{"logs":{"persistence":{"enabled":true,"maxReaders":4}}}').logs?.persistence,
    { enabled: true, maxReaders: 4 });
  assert.throws(() => parseConfigFile('{"logs":{"persistence":{"maxReaders":5}}}'), /logs\.persistence\.maxReaders/);
  assert.throws(() => parseConfigFile('{"logs":{"persistence":{"resourcePath":"different"}}}'),
    /logs\.persistence\.resourcePath/);
});

test("SQLite acknowledgement settles the original batch once after timeout and retry", async (t) => {
  let options: Record<string, number> | undefined;
  let attempt = 0;
  let firstRaw = "";
  let originalReply: ((raw: string) => void) | undefined;
  const store = new LogsPersistence({ flushIntervalMs: 25, writeTimeoutMs: 100, batchSize: 1 }, {
    resource: "storage",
    isStarted: () => true,
    invoke(method, raw, reply) {
      if (method === "configureV1") options = JSON.parse(raw);
      if (method === "configureV1" || method === "inspectV1") {
        return JSON.stringify(options
          ? { success: true, version: 1, state: "ready", limits: options, worker: { schemaVersion: 1 } }
          : { success: true, version: 1, state: "unconfigured" });
      }
      attempt++;
      const committed = JSON.stringify({ success: true, inserted: 0, duplicates: 1,
        expired: 0, capacity: 0, evicted: 0, timing: { dbMs: 1 } });
      if (attempt === 1) {
        firstRaw = raw;
        originalReply = reply;
      } else {
        assert.equal(raw, firstRaw);
        originalReply!(committed);
        reply!(committed);
        reply!(committed);
      }
    },
  });
  t.after(() => store.stop());
  store.start();
  store.enqueue(event("test-0001"));
  await wait(100);
  assert.equal(store.status().pendingEvents, 1);
  assert.equal(store.status().lastWrite, null);
  const result = await store.flush();
  assert.equal(result.success, true);
  assert.equal(attempt, 2);
  assert.equal(store.status().totals.duplicates, 1);
  assert.equal(store.status().totals.retries, 1);
  assert.equal(store.status().pendingEvents, 0);
});

test("bounded queue reports saturation and expiry during a storage outage", async (t) => {
  const store = new LogsPersistence({ flushIntervalMs: 25, maxQueuedEvents: 100, maxQueueAgeMs: 1000 }, {
    resource: "storage",
    isStarted: () => false,
    invoke() { assert.fail("stopped resources must not be invoked"); },
  });
  t.after(() => store.stop());
  store.start();
  for (let i = 0; i < 101; i++) store.enqueue(event("test-event-" + i));
  assert.equal(store.status().pendingEvents, 100);
  assert.equal(store.status().totals.queueFull, 1);
  assert.equal((await store.flush()).success, true);
  assert.equal(store.status().state, "unavailable");
  assert.equal(store.status().totals.queueExpired, 100);
});

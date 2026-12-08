import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  describeConfigSources,
  getApiBaseUrl,
  getDebugEnabled,
  getExcludedPlayerIdentifiers,
  getLogsBatchSize,
  getLogsEnvironment,
  getLogsFlushIntervalMs,
  getLogsIntegrations,
  getLogsServerId,
  getLogsMode,
  getLocalLogsSettings,
  getLogsPersistenceConfig,
  getVersionCheckEnabled,
  LEGACY_CONVARS,
} from "../src/server/config.ts";
import {
  parseConfigFile,
  setConfigFileForTesting,
  type SdkConfigFile,
} from "../src/server/config-file.ts";
import { checkForUpdate, compareVersions } from "../src/server/version-check.ts";

function withConfig(
  convars: Record<string, string>,
  configFile: SdkConfigFile | null,
  run: () => void,
) {
  const previous = globalThis.GetConvar;
  globalThis.GetConvar = (name, fallback = "") => convars[name] ?? fallback;
  setConfigFileForTesting(configFile);
  try {
    run();
  } finally {
    globalThis.GetConvar = previous;
    setConfigFileForTesting(undefined);
  }
}

test("the shipped example config is valid, complete and turns on every integration", () => {
  const example = parseConfigFile(readFileSync("config.example.json", "utf8"));
  assert.equal(example.logs?.mode, "cloud");
  withConfig({}, example, () => {
    assert.equal(getLogsEnvironment(), "production");
    assert.equal(getLogsBatchSize(), 50);
    assert.equal(getLogsFlushIntervalMs(), 5_000);
    assert.equal(getDebugEnabled(), false);
    assert.equal(getVersionCheckEnabled(), true);
    assert.deepEqual([...getExcludedPlayerIdentifiers()], []);
    assert.deepEqual(getLogsIntegrations(), {
      fivem: true, baseevents: true, txadmin: true, ox_inventory: true,
    });
  });
  // A full file replaces the legacy switches, which is why upgrades must
  // move their ConVars into it.
  withConfig({ FIVEMESH_LOGS_TXADMIN: "false", FIVEMESH_LOGS_ENVIRONMENT: "staging" }, example, () => {
    assert.equal(getLogsIntegrations().txadmin, true);
    assert.equal(getLogsEnvironment(), "production");
  });
});

test("parses a full config file", () => {
  const config = parseConfigFile(
    "﻿" +
      JSON.stringify({
        apiUrl: "https://api.example.test/v1",
        serverId: "abc123",
        debug: true,
        versionCheck: false,
        logs: {
          apiUrl: "https://logs.example.test",
          environment: "staging",
          batchSize: 25,
          flushIntervalMs: 2_000,
          excludedIdentifiers: ["ip", "discord"],
          integrations: {
            fivem: true,
            baseevents: false,
            txadmin: true,
            ox_inventory: true,
          },
        },
      }),
  );
  assert.equal(config.logs?.batchSize, 25);
});

test("rejects typos, wrong types and out-of-range values with the exact path", () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ logs: { integrations: { fivme: true } } }, /logs\.integrations\.fivme is not a known option/],
    [{ logs: { integration: {} } }, /logs\.integration is not a known option.*integrations/],
    [{ logs: { batchSize: 500 } }, /logs\.batchSize must be an integer between 1 and 50/],
    [{ logs: { integrations: { fivem: "yes" } } }, /logs\.integrations\.fivem must be true or false/],
    [{ debug: "true" }, /debug must be true or false/],
    [{ apiUrl: "ftp://x" }, /apiUrl must be an http\(s\) URL/],
    [{ serverId: "bad id!" }, /serverId must be the cfx\.re server ID/],
    [{ logs: { excludedIdentifiers: "ip,discord" } }, /excludedIdentifiers must be a list/],
    [[], /the file must be an object/],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(() => parseConfigFile(JSON.stringify(value)), pattern, JSON.stringify(value));
  }
  assert.throws(() => parseConfigFile("{ logs: }"), /config\.json is not valid JSON/);
});

test("rejects the removed ESX integration setting in both draft config forms", () => {
  for (const esx of [false, true, { enabled: true, money: true }]) {
    assert.throws(
      () => parseConfigFile(JSON.stringify({ logs: { integrations: { esx } } })),
      /logs\.integrations\.esx is not a known option/,
    );
  }
});

test("refuses API keys in config.json", () => {
  assert.throws(
    () => parseConfigFile(JSON.stringify({ apiKey: "anything" })),
    /apiKey is not allowed\. Keep API keys in server\.cfg/,
  );
  assert.throws(
    () => parseConfigFile(JSON.stringify({ logs: { environment: "fm_server_abc123" } })),
    /logs\.environment looks like a FiveMesh API key/,
  );
});

test("validates Logs modes, offline compatibility and local safety ceilings", () => {
  for (const mode of ["disabled", "local", "cloud", "hybrid"]) {
    assert.equal(parseConfigFile(JSON.stringify({ logs: { mode } })).logs?.mode, mode);
  }
  assert.throws(() => parseConfigFile('{"logs":{"mode":"off"}}'), /logs\.mode/);
  assert.throws(() => parseConfigFile('{"offline":true,"logs":{"mode":"hybrid"}}'), /when offline/);
  assert.throws(() => parseConfigFile('{"logs":{"local":{"maxReaders":6}}}'), /maxReaders.*1 and 5/);
  assert.throws(() => parseConfigFile('{"logs":{"local":{"maxSerializedBytes":16383}}}'), /maxSerializedBytes/);
  assert.throws(() => parseConfigFile('{"logs":{"local":{"querySliceMs":3}}}'), /querySliceMs/);
  assert.equal(parseConfigFile('{"logs":{"mode":"hybrid","hybridRecentMinutes":90}}').logs?.hybridRecentMinutes, 90);
  assert.throws(() => parseConfigFile('{"logs":{"hybridRecentMinutes":4}}'), /hybridRecentMinutes.*5 and 1440/);
  assert.throws(() => parseConfigFile('{"logs":{"hybridRecentMinutes":1441}}'), /hybridRecentMinutes.*5 and 1440/);
  withConfig({}, { offline: true }, () => {
    assert.equal(getLogsMode(), "disabled");
    assert.equal(getVersionCheckEnabled(), false);
  });
  withConfig({}, { logs: { mode: "local", local: { maxAgeMinutes: 2 } } }, () => {
    assert.equal(getLogsMode(), "local");
    assert.equal(getLocalLogsSettings().defaultQueryMinutes, 2);
    assert.equal(getLocalLogsSettings().maxEvents, 25_000);
    assert.equal(getVersionCheckEnabled(), false);
  });
});

test("SQLite retention defaults to 1 hour in Hybrid and 24 hours in Local", () => {
  withConfig({}, { logs: { mode: "hybrid", persistence: { enabled: true } } }, () => {
    assert.equal(getLogsPersistenceConfig().retentionMinutes, 60);
  });
  withConfig({}, { logs: { mode: "hybrid", hybridRecentMinutes: 90 } }, () => {
    assert.equal(getLogsPersistenceConfig().retentionMinutes, 90);
  });
  withConfig({}, { logs: { mode: "local", persistence: { enabled: true } } }, () => {
    assert.equal(getLogsPersistenceConfig().retentionMinutes, 1_440);
  });
  withConfig({}, { logs: { mode: "local", persistence: { retentionMinutes: 10_080 } } }, () => {
    assert.equal(getLogsPersistenceConfig().retentionMinutes, 10_080);
  });
});

test("local and hybrid announce the storage resource and retire persistence.enabled", () => {
  withConfig({}, { logs: { mode: "local", persistence: { enabled: true } } }, () => {
    const messages = describeConfigSources().map((notice) => notice.message);
    assert.ok(messages.some((m) => /logs\.persistence\.enabled is no longer used/.test(m)));
    assert.ok(messages.some((m) => /local mode stores events in SQLite.*ensure fivemesh-logs-storage/.test(m)));
  });
  withConfig({}, { logs: { mode: "cloud" } }, () => {
    assert.equal(describeConfigSources().length, 1);
  });
});

test("without config.json, legacy ConVars behave exactly as before", () => {
  withConfig(
    {
      FIVEMESH_API_URL: "https://legacy.example.test/v1/",
      FIVEMESH_SERVER_ID: "LegacyServer",
      FIVEMESH_LOGS_AUTOMATIC: "true",
      FIVEMESH_LOGS_BASEEVENTS: "false",
      FIVEMESH_LOGS_BATCH_SIZE: "10",
      FIVEMESH_LOGS_EXCLUDED_IDENTIFIERS: "IP, discord",
    },
    null,
    () => {
      assert.equal(getApiBaseUrl(), "https://legacy.example.test/v1");
      assert.equal(getLogsServerId(), "legacyserver");
      assert.equal(getLogsBatchSize(), 10);
      assert.deepEqual([...getExcludedPlayerIdentifiers()], ["ip", "discord"]);
      assert.deepEqual(getLogsIntegrations(), {
        fivem: true,
        baseevents: false,
        txadmin: true,
        ox_inventory: true,
      });
    },
  );
});

test("defaults apply when neither config.json nor ConVars set a value", () => {
  withConfig({}, null, () => {
    assert.equal(getApiBaseUrl(), "https://api.fivemesh.io/v1");
    assert.equal(getLogsEnvironment(), "production");
    assert.equal(getLogsFlushIntervalMs(), 5_000);
    assert.equal(getDebugEnabled(), false);
    assert.equal(getVersionCheckEnabled(), true);
    assert.equal(getLogsIntegrations().fivem, false);
  });
});

test("config.json wins over legacy ConVars and is reported", () => {
  withConfig(
    {
      FIVEMESH_LOGS_ENVIRONMENT: "legacy",
      FIVEMESH_LOGS_FLUSH_INTERVAL: "9000",
      FIVEMESH_LOGS_AUTOMATIC: "true",
      FIVEMESH_LOGS_TXADMIN: "true",
    },
    { logs: { environment: "staging", integrations: { fivem: true } } },
    () => {
      assert.equal(getLogsEnvironment(), "staging");
      // Not in the file, so the legacy ConVar still applies.
      assert.equal(getLogsFlushIntervalMs(), 9_000);
      // The integrations block is authoritative: unlisted integrations are off.
      assert.deepEqual(getLogsIntegrations(), {
        fivem: true,
        baseevents: false,
        txadmin: false,
        ox_inventory: false,
      });

      const messages = describeConfigSources().map((notice) => notice.message);
      assert.match(messages[0]!, /loaded from config\.json/);
      assert.ok(messages.some((m) => /FIVEMESH_LOGS_ENVIRONMENT is ignored because config\.json sets logs\.environment/.test(m)));
      assert.ok(messages.some((m) => /FIVEMESH_LOGS_TXADMIN is ignored because config\.json sets logs\.integrations/.test(m)));
      assert.ok(messages.some((m) => /FIVEMESH_LOGS_FLUSH_INTERVAL is deprecated.*logs\.flushIntervalMs/.test(m)));
    },
  );
});

test("credential ConVars are never reported as deprecated", () => {
  assert.equal(LEGACY_CONVARS.some(({ convar }) => /API_KEY/.test(convar)), false);
  withConfig({ FIVEMESH_API_KEY: "fm_server_x" }, null, () => {
    assert.equal(describeConfigSources().length, 1);
  });
});

test("compares release versions", () => {
  assert.equal(compareVersions("v0.2.0", "0.1.6"), 1);
  assert.equal(compareVersions("0.1.6", "v0.1.6"), 0);
  assert.equal(compareVersions("0.1.10", "0.1.9"), 1);
  assert.equal(compareVersions("0.1.6", "0.2.0"), -1);
  assert.equal(compareVersions("latest", "0.1.6"), null);
  assert.equal(compareVersions("0.2.0", "0.2.0-rc.1"), 1);
  assert.equal(compareVersions("0.2.0-rc.1", "0.2.0"), -1);
  assert.equal(compareVersions("0.2.0-rc.10", "0.2.0-rc.2"), 1);
  assert.equal(compareVersions("0.2.0-rc.1", "0.1.6"), 1);
  assert.equal(compareVersions("v0.2.0+build.5", "0.2.0"), 0);
});

test("reports an available update and tolerates failures", async () => {
  const latest = { version: "v0.2.0", url: "https://github.com/FiveMesh/sdk/releases/tag/v0.2.0" };
  assert.deepEqual(await checkForUpdate("0.1.6", async () => latest), {
    status: "update-available",
    current: "0.1.6",
    latest,
  });
  assert.equal((await checkForUpdate("0.2.0", async () => latest)).status, "up-to-date");
  assert.equal((await checkForUpdate("0.3.0-dev", async () => latest)).status, "up-to-date");
  assert.equal((await checkForUpdate("0.2.0-rc.1", async () => latest)).status, "update-available");
  assert.equal((await checkForUpdate("", async () => latest)).status, "unknown");
  const failed = await checkForUpdate("0.1.6", async () => {
    throw new Error("offline");
  });
  assert.deepEqual(failed, { status: "unknown", reason: "offline" });
});

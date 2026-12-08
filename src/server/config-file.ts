/**
 * `config.json` in the resource folder holds every non-secret SDK setting.
 * Credentials stay in server.cfg ConVars; the parser refuses a file that
 * contains one, because config files get committed and shared for support.
 */

import type { LogsMode } from "../shared/types";
import { LOCAL_LOGS_SETTINGS, type LocalLogsSettings } from "./logs/local-settings";
import {
  PERSISTENCE_QUEUE_SETTINGS,
  PERSISTENCE_STORAGE_SETTINGS,
  type PersistenceConfig,
} from "./logs/persistence-settings";

export const CONFIG_FILE_NAME = "config.json";

export type LogsIntegrationsConfig = {
  fivem?: boolean;
  baseevents?: boolean;
  txadmin?: boolean;
  ox_inventory?: boolean;
};

export type SdkConfigFile = {
  apiUrl?: string;
  serverId?: string;
  debug?: boolean;
  versionCheck?: boolean;
  offline?: boolean;
  logs?: {
    mode?: LogsMode;
    hybridRecentMinutes?: number;
    cloudWriteValidation?: boolean;
    local?: Partial<LocalLogsSettings>;
    persistence?: PersistenceConfig;
    apiUrl?: string;
    environment?: string;
    batchSize?: number;
    flushIntervalMs?: number;
    excludedIdentifiers?: string[];
    integrations?: LogsIntegrationsConfig;
  };
};

type Validator = (value: unknown, path: string) => void;

const boolean: Validator = (value, path) => {
  if (typeof value !== "boolean") fail(path, "must be true or false");
};

const url: Validator = (value, path) => {
  if (typeof value !== "string" || !/^https?:\/\/[^\s]+$/i.test(value)) {
    fail(path, "must be an http(s) URL");
  }
};

function string(maximumLength: number, pattern?: RegExp, hint?: string): Validator {
  return (value, path) => {
    if (typeof value !== "string" || !value.trim() || value.length > maximumLength) {
      fail(path, `must be a non-empty string of at most ${maximumLength} characters`);
    }
    if (pattern && !pattern.test(value as string)) fail(path, hint ?? "has an invalid format");
  };
}

function integer(minimum: number, maximum: number): Validator {
  return (value, path) => {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      fail(path, `must be an integer between ${minimum} and ${maximum}`);
    }
  };
}

const identifierList: Validator = (value, path) => {
  if (!Array.isArray(value)) fail(path, 'must be a list such as ["ip", "discord"]');
  (value as unknown[]).forEach((entry, index) =>
    string(32, /^[a-z][a-z0-9_]*$/i, "must be an identifier type such as ip")(
      entry,
      `${path}[${index}]`,
    ),
  );
};

function object(shape: Record<string, Validator>): Validator {
  return (value, path) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      fail(path, "must be an object");
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      const validator = Object.hasOwn(shape, key) ? shape[key] : undefined;
      if (!validator) {
        if (/key|token|secret|password/i.test(key)) {
          throw new Error(
            `${CONFIG_FILE_NAME}: ${childPath} is not allowed. Keep API keys in server.cfg, for example \`set FIVEMESH_API_KEY "fm_server_..."\`.`,
          );
        }
        const known = Object.keys(shape).join(", ");
        fail(childPath, `is not a known option (expected one of: ${known})`);
      }
      validator(entry, childPath);
    }
  };
}

const schema = object({
  apiUrl: url,
  serverId: string(64, /^[A-Za-z0-9-]{3,64}$/, "must be the cfx.re server ID shown in the FiveMesh dashboard"),
  debug: boolean,
  versionCheck: boolean,
  offline: boolean,
  logs: object({
    mode: (value, path) => {
      if (value !== "disabled" && value !== "local" && value !== "cloud" && value !== "hybrid") {
        fail(path, "must be disabled, local, cloud, or hybrid");
      }
    },
    local: object(Object.fromEntries(
      Object.entries(LOCAL_LOGS_SETTINGS).map(([key, bounds]) => [
        key, integer(bounds.min, bounds.max),
      ]),
    )),
    hybridRecentMinutes: integer(5, 1440),
    cloudWriteValidation: boolean,
    persistence: object({
      enabled: boolean,
      ...Object.fromEntries(Object.entries({
        ...PERSISTENCE_STORAGE_SETTINGS, ...PERSISTENCE_QUEUE_SETTINGS,
      }).map(([key, [, min, max]]) => [key, integer(min, max)])),
    }),
    apiUrl: url,
    environment: string(64),
    batchSize: integer(1, 50),
    flushIntervalMs: integer(1_000, 60_000),
    excludedIdentifiers: identifierList,
    integrations: object({
      fivem: boolean,
      baseevents: boolean,
      txadmin: boolean,
      ox_inventory: boolean,
    }),
  }),
});

function fail(path: string, problem: string): never {
  throw new Error(`${CONFIG_FILE_NAME}: ${path || "the file"} ${problem}.`);
}

/** Parses and validates the file. Throws an actionable error on any problem. */
export function parseConfigFile(text: string): SdkConfigFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    throw new Error(
      `${CONFIG_FILE_NAME} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertNoCredentials(parsed, "");
  schema(parsed, "");
  const config = parsed as SdkConfigFile;
  if (config.logs?.cloudWriteValidation && config.logs.mode !== "hybrid") {
    fail("logs.cloudWriteValidation", "requires Hybrid mode");
  }
  if (config.offline && (config.logs?.mode === "cloud" || config.logs?.mode === "hybrid")) {
    fail("logs.mode", "must be local or disabled when offline is enabled");
  }
  return config;
}

function assertNoCredentials(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (/^(bearer\s+)?fm_[a-z]+_/i.test(value.trim())) {
      throw new Error(
        `${CONFIG_FILE_NAME}: ${path || "the file"} looks like a FiveMesh API key. Keep API keys in server.cfg ConVars, never in ${CONFIG_FILE_NAME}.`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoCredentials(entry, `${path}[${index}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      assertNoCredentials(entry, path ? `${path}.${key}` : key);
    }
  }
}

let cached: { file: SdkConfigFile | null } | undefined;

/** Reads `config.json` once. Returns null when the resource has none. */
export function loadConfigFile(): SdkConfigFile | null {
  if (cached) return cached.file;
  const text =
    typeof LoadResourceFile === "function"
      ? LoadResourceFile(GetCurrentResourceName(), CONFIG_FILE_NAME)
      : null;
  cached = { file: text && text.trim() ? parseConfigFile(text) : null };
  return cached.file;
}

/** Test hook: replace (or clear with undefined) the loaded file. */
export function setConfigFileForTesting(file: SdkConfigFile | null | undefined): void {
  cached = file === undefined ? undefined : { file };
}

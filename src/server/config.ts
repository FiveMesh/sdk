import {
  CONFIG_FILE_NAME,
  loadConfigFile,
  type LogsIntegrationsConfig,
  type SdkConfigFile,
} from "./config-file";
import { FiveMeshApiError } from "../shared/errors";
import type { LogsMode } from "../shared/types";
import { resolveLocalLogsSettings } from "./logs/local-settings";

const DEFAULT_API_BASE_URL = "https://api.fivemesh.io/v1";
const DEFAULT_LOGS_BASE_URL = "https://logs.fivemesh.io";

/*
 * Settings resolve in this order:
 *   1. config.json (the supported way to configure the SDK)
 *   2. legacy ConVars (deprecated, removed in a future major version)
 *   3. defaults
 * Credentials are the exception: they are ConVars only and never deprecated.
 */

function readConvar(name: string, fallback = ""): string {
  return GetConvar(name, fallback).trim();
}

function readBooleanConvar(name: string): boolean | null {
  const value = readConvar(name).toLowerCase();
  if (!value) return null;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(
    `Invalid boolean value for ${name}. Use true or false.`,
  );
}

function readIntegerConvar(
  name: string,
  minimum: number,
  maximum: number,
): number | null {
  const value = readConvar(name);
  if (!value) return null;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `Invalid ${name}. Use an integer between ${minimum} and ${maximum}.`,
    );
  }
  return parsed;
}

function file(): SdkConfigFile {
  return loadConfigFile() ?? {};
}

function firstConvar(...names: string[]): string | null {
  for (const name of names) {
    const value = readConvar(name);
    if (value) return value;
  }
  return null;
}

/**
 * Legacy ConVars and the config.json setting that replaces each one. Used for
 * startup deprecation notices; keep in sync with the getters below.
 */
export const LEGACY_CONVARS: ReadonlyArray<{ convar: string; setting: string }> = [
  { convar: "FIVEMESH_API_URL", setting: "apiUrl" },
  { convar: "FIVEMESH_API_BASE_URL", setting: "apiUrl" },
  { convar: "FIVEMESH_SERVER_ID", setting: "serverId" },
  { convar: "FIVEMESH_LOGS_SERVER_ID", setting: "serverId" },
  { convar: "FIVEMESH_SDK_DEBUG", setting: "debug" },
  { convar: "FIVEMESH_LOGS_API_URL", setting: "logs.apiUrl" },
  { convar: "FIVEMESH_LOGS_ENVIRONMENT", setting: "logs.environment" },
  { convar: "FIVEMESH_LOGS_BATCH_SIZE", setting: "logs.batchSize" },
  { convar: "FIVEMESH_LOGS_FLUSH_INTERVAL", setting: "logs.flushIntervalMs" },
  { convar: "FIVEMESH_LOGS_EXCLUDED_IDENTIFIERS", setting: "logs.excludedIdentifiers" },
  { convar: "FIVEMESH_LOGS_AUTOMATIC", setting: "logs.integrations" },
  { convar: "ENABLE_AUTOMATIC_LOGGING", setting: "logs.integrations" },
  { convar: "FIVEMESH_LOGS_BASEEVENTS", setting: "logs.integrations.baseevents" },
  { convar: "FIVEMESH_LOGS_OX_INVENTORY", setting: "logs.integrations.ox_inventory" },
  { convar: "FIVEMESH_LOGS_TXADMIN", setting: "logs.integrations.txadmin" },
];

export type ConfigNotice = { level: "info" | "warn"; message: string };

/** Startup notices: where config came from and which ConVars are deprecated. */
export function describeConfigSources(): ConfigNotice[] {
  const config = loadConfigFile();
  const notices: ConfigNotice[] = [
    {
      level: "info",
      message: config
        ? `Configuration loaded from ${CONFIG_FILE_NAME}.`
        : `No ${CONFIG_FILE_NAME} found; using ConVars and defaults. Copy config.example.json to ${CONFIG_FILE_NAME} to configure the SDK.`,
    },
  ];

  for (const { convar, setting } of LEGACY_CONVARS) {
    if (!readConvar(convar)) continue;
    const overridden = config && hasSetting(config, setting);
    notices.push({
      level: "warn",
      message: overridden
        ? `ConVar ${convar} is ignored because ${CONFIG_FILE_NAME} sets ${settingOwner(setting)}. Remove it from server.cfg.`
        : `ConVar ${convar} is deprecated and will be removed in a future version. Move it to ${CONFIG_FILE_NAME} as ${setting}.`,
    });
  }
  const mode = config?.logs?.mode;
  if (config?.logs?.persistence?.enabled !== undefined) {
    notices.push({
      level: "warn",
      message: `${CONFIG_FILE_NAME}: logs.persistence.enabled is no longer used and can be removed. ` +
        "SQLite storage is always on in local and hybrid mode.",
    });
  }
  if (mode === "local" || mode === "hybrid") {
    notices.push({
      level: "info",
      message: `Logs ${mode} mode stores events in SQLite through the fivemesh-logs-storage resource. ` +
        "Start it before fivemesh-sdk with `ensure fivemesh-logs-storage`.",
    });
  }
  return notices;
}

function settingOwner(setting: string): string {
  return setting.startsWith("logs.integrations") ? "logs.integrations" : setting;
}

function hasSetting(config: SdkConfigFile, setting: string): boolean {
  // The integrations block is one unit: when present it decides every integration.
  const path = setting.startsWith("logs.integrations")
    ? ["logs", "integrations"]
    : setting.split(".");
  let value: unknown = config;
  for (const key of path) {
    if (typeof value !== "object" || value === null) return false;
    value = (value as Record<string, unknown>)[key];
  }
  return value !== undefined;
}

export function getApiBaseUrl(): string {
  return (
    file().apiUrl ??
    firstConvar("FIVEMESH_API_URL", "FIVEMESH_API_BASE_URL") ??
    DEFAULT_API_BASE_URL
  ).replace(/\/+$/g, "");
}

function findApiKey(): string | null {
  return firstConvar("FIVEMESH_API_KEY", "FIVEMESH_CDN_API_KEY",
    "FIVEMESH_SERVICE_API_KEY", "FIVEMESH_LOGS_API_KEY");
}

function missingKey(message: string): FiveMeshApiError {
  return new FiveMeshApiError({ code: "MISSING_API_KEY", status: 401, message });
}

export function getApiKey(keyProfile?: string): string {
  if (keyProfile) {
    const profileConvar = `FIVEMESH_API_KEY_${keyProfile}`;
    const profileKey = readConvar(profileConvar);

    if (!profileKey) {
      throw missingKey(
        `Missing FiveMesh API key profile "${keyProfile}". Add \`set ${profileConvar} fm_live_...\` to server.cfg, or remove \`keyProfile = "${keyProfile}"\` from this SDK call.`,
      );
    }

    return profileKey;
  }

  const key = findApiKey();

  if (!key) {
    throw missingKey(
      "Missing FiveMesh API key. Add `set FIVEMESH_API_KEY \"fm_server_...\"` to server.cfg.",
    );
  }

  return key;
}

export function assertRequiredConfig(): void {
  if (getLogsMode() === "cloud" && getAnyAutomaticLoggingEnabled()) {
    assertLogsWriteConfig();
  }
}

export function getOfflineEnabled(): boolean {
  return file().offline ?? false;
}

export function assertNetworkEnabled(): void {
  if (getOfflineEnabled()) {
    throw new FiveMeshApiError({
      code: "SDK_OFFLINE", status: 503,
      message: "FiveMesh network features are disabled by config.json (offline).",
    });
  }
}

export function shouldCheckApiKeyIdentity(): boolean {
  return !getOfflineEnabled() && getLogsMode() !== "local" && findApiKey() !== null;
}

export function getLogsMode(): LogsMode {
  return file().logs?.mode ?? (getOfflineEnabled() ? "disabled" : "cloud");
}

export function getLocalLogsSettings() {
  return resolveLocalLogsSettings(file().logs?.local);
}

export function getHybridRecentMinutes(): number {
  return file().logs?.hybridRecentMinutes ?? 60;
}

export function getCloudWriteValidationEnabled(): boolean {
  return file().logs?.cloudWriteValidation === true;
}

/**
 * SQLite keeps a short recent window in Hybrid, where Cloud serves older
 * history, and a full day in Local, where SQLite is the only history.
 */
export function defaultRetentionMinutes(mode: LogsMode): number {
  return mode === "hybrid" ? getHybridRecentMinutes() : 1_440;
}

export function getLogsPersistenceConfig() {
  const config = file().logs?.persistence ?? {};
  return {
    ...config,
    retentionMinutes: config.retentionMinutes ?? defaultRetentionMinutes(getLogsMode()),
  };
}

export function getLocalLogsServerId(): string | null {
  // The local store belongs to this resource, independent of any Cloud binding.
  return file().serverId?.toLowerCase() ?? null;
}

export function getDebugEnabled(): boolean {
  const configured = file().debug;
  if (configured !== undefined) return configured;
  return ["1", "true", "yes", "on"].includes(
    readConvar("FIVEMESH_SDK_DEBUG").toLowerCase(),
  );
}

export function getVersionCheckEnabled(): boolean {
  return !getOfflineEnabled() && getLogsMode() !== "local" && (file().versionCheck ?? true);
}

export function getBearerToken(keyProfile?: string): string {
  const key = getApiKey(keyProfile);
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}

export function getLogsBearerToken(): string {
  const key = readConvar("FIVEMESH_LOGS_API_KEY") || getApiKey();
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}

export function assertLogsWriteConfig(): void {
  try {
    getLogsBearerToken();
  } catch {
    throw missingKey(
      "Automatic FiveMesh Logs ingestion requires a Server API Key in `FIVEMESH_API_KEY`, or a compatible Logs key with `logs:write`.",
    );
  }
}

export function getLogsQueryBearerToken(keyProfile?: string): string {
  if (keyProfile) return getBearerToken(keyProfile);

  const key =
    readConvar("FIVEMESH_LOGS_QUERY_API_KEY") ||
    readConvar("FIVEMESH_LOGS_API_KEY") ||
    getApiKey();
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}

export function getLogsBaseUrl(): string {
  return (
    file().logs?.apiUrl ??
    firstConvar("FIVEMESH_LOGS_API_URL") ??
    DEFAULT_LOGS_BASE_URL
  ).replace(/\/+$/g, "");
}

/**
 * Server the Logs features act on. Optional: a Server-scoped key already names
 * its Server, so the setting is only required for a global key.
 */
export function getLogsServerId(): string | null {
  const serverId =
    file().serverId ??
    firstConvar("FIVEMESH_SERVER_ID", "FIVEMESH_LOGS_SERVER_ID");

  if (!serverId) return null;
  if (!/^[A-Za-z0-9-]{3,64}$/.test(serverId)) {
    throw new Error(
      "Invalid FiveMesh server ID. Use the connected cfx.re server ID shown in the FiveMesh Logs dashboard.",
    );
  }
  return serverId.toLowerCase();
}

export function getLogsEnvironment(): string {
  return (
    file().logs?.environment ??
    firstConvar("FIVEMESH_LOGS_ENVIRONMENT") ??
    "production"
  );
}

export type ResolvedIntegrations = {
  fivem: boolean;
  baseevents: boolean;
  txadmin: boolean;
  ox_inventory: boolean;
};

/**
 * When config.json has `logs.integrations`, it is authoritative: unlisted
 * integrations are off and the legacy ConVars are ignored. Without it, the
 * legacy ConVars behave as before.
 */
export function getLogsIntegrations(): ResolvedIntegrations {
  const configured = file().logs?.integrations;
  if (configured) return resolveIntegrations(configured);

  const automatic =
    readBooleanConvar("FIVEMESH_LOGS_AUTOMATIC") ??
    readBooleanConvar("ENABLE_AUTOMATIC_LOGGING") ??
    false;
  return {
    fivem: automatic,
    baseevents: readBooleanConvar("FIVEMESH_LOGS_BASEEVENTS") ?? automatic,
    txadmin: readBooleanConvar("FIVEMESH_LOGS_TXADMIN") ?? automatic,
    ox_inventory: readBooleanConvar("FIVEMESH_LOGS_OX_INVENTORY") ?? automatic,
  };
}

function resolveIntegrations(
  configured: LogsIntegrationsConfig,
): ResolvedIntegrations {
  return {
    fivem: configured.fivem ?? false,
    baseevents: configured.baseevents ?? false,
    txadmin: configured.txadmin ?? false,
    ox_inventory: configured.ox_inventory ?? false,
  };
}

/** True when any automatic Logs integration is configured. */
export function getAnyAutomaticLoggingEnabled(): boolean {
  const integrations = getLogsIntegrations();
  return (
    integrations.fivem ||
    integrations.baseevents ||
    integrations.txadmin ||
    integrations.ox_inventory
  );
}

export function getLogsBatchSize(): number {
  return (
    file().logs?.batchSize ??
    readIntegerConvar("FIVEMESH_LOGS_BATCH_SIZE", 1, 50) ??
    50
  );
}

export function getLogsFlushIntervalMs(): number {
  return (
    file().logs?.flushIntervalMs ??
    readIntegerConvar("FIVEMESH_LOGS_FLUSH_INTERVAL", 1_000, 60_000) ??
    5_000
  );
}

export function getExcludedPlayerIdentifiers(): Set<string> {
  const configured =
    file().logs?.excludedIdentifiers ??
    readConvar("FIVEMESH_LOGS_EXCLUDED_IDENTIFIERS").split(",");
  return new Set(
    configured.map((value) => value.trim().toLowerCase()).filter(Boolean),
  );
}

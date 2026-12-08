"use strict";

// src/server/logs/local-settings.ts
var LOCAL_LOGS_SETTINGS = {
  maxEvents: { default: 25e3, min: 1, max: 5e4 },
  maxSerializedBytes: { default: 32 * 1024 ** 2, min: 16384, max: 64 * 1024 ** 2 },
  maxAgeMinutes: { default: 60, min: 1, max: 10080 },
  defaultQueryMinutes: { default: 5, min: 1, max: 10080 },
  maxPageSize: { default: 100, min: 1, max: 100 },
  maxReaders: { default: 5, min: 1, max: 5 },
  maxScanEvents: { default: 25e3, min: 1, max: 5e4 },
  querySliceMs: { default: 1, min: 1, max: 2 },
  queryTimeoutMs: { default: 2e3, min: 50, max: 5e3 }
};
function resolveLocalLogsSettings(config = {}) {
  const settings = { ...config };
  for (const key of Object.keys(LOCAL_LOGS_SETTINGS)) {
    settings[key] ??= LOCAL_LOGS_SETTINGS[key].default;
  }
  settings.defaultQueryMinutes = Math.min(settings.defaultQueryMinutes, settings.maxAgeMinutes);
  return settings;
}

// src/server/logs/persistence-settings.ts
var PERSISTENCE_STORAGE_SETTINGS = {
  maxEvents: [1e5, 100, 1e5],
  maxDiskBytes: [256 * 1024 ** 2, 8 * 1024 ** 2, 512 * 1024 ** 2],
  retentionMinutes: [120, 1, 10080],
  batchSize: [100, 1, 100],
  expirationBatchSize: [250, 100, 250],
  maxReaders: [4, 1, 4],
  maxRequests: [16, 2, 64],
  maxPendingBytes: [8 * 1024 ** 2, 2 * 1024 ** 2, 16 * 1024 ** 2],
  queryTimeoutMs: [2e3, 50, 5e3],
  writeTimeoutMs: [5e3, 100, 1e4]
};
var PERSISTENCE_QUEUE_SETTINGS = {
  flushIntervalMs: [100, 25, 1e3],
  maxQueuedEvents: [2e3, 100, 1e4],
  maxQueuedBytes: [8 * 1024 ** 2, 2 * 1024 ** 2, 32 * 1024 ** 2],
  maxAttempts: [3, 1, 5],
  maxQueueAgeMs: [3e4, 1e3, 12e4]
};
function resolve(bounds, config) {
  return Object.fromEntries(Object.entries(bounds).map(
    ([key, [fallback]]) => [key, config[key] ?? fallback]
  ));
}
function resolvePersistenceSettings(config) {
  return {
    storage: resolve(PERSISTENCE_STORAGE_SETTINGS, config),
    queue: resolve(PERSISTENCE_QUEUE_SETTINGS, config)
  };
}

// src/server/config-file.ts
var CONFIG_FILE_NAME = "config.json";
var boolean = (value, path) => {
  if (typeof value !== "boolean") fail(path, "must be true or false");
};
var url = (value, path) => {
  if (typeof value !== "string" || !/^https?:\/\/[^\s]+$/i.test(value)) {
    fail(path, "must be an http(s) URL");
  }
};
function string(maximumLength, pattern, hint) {
  return (value, path) => {
    if (typeof value !== "string" || !value.trim() || value.length > maximumLength) {
      fail(path, `must be a non-empty string of at most ${maximumLength} characters`);
    }
    if (pattern && !pattern.test(value)) fail(path, hint ?? "has an invalid format");
  };
}
function integer(minimum, maximum) {
  return (value, path) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
      fail(path, `must be an integer between ${minimum} and ${maximum}`);
    }
  };
}
var identifierList = (value, path) => {
  if (!Array.isArray(value)) fail(path, 'must be a list such as ["ip", "discord"]');
  value.forEach(
    (entry, index) => string(32, /^[a-z][a-z0-9_]*$/i, "must be an identifier type such as ip")(
      entry,
      `${path}[${index}]`
    )
  );
};
function object(shape) {
  return (value, path) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      fail(path, "must be an object");
    }
    for (const [key, entry] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      const validator = Object.hasOwn(shape, key) ? shape[key] : void 0;
      if (!validator) {
        if (/key|token|secret|password/i.test(key)) {
          throw new Error(
            `${CONFIG_FILE_NAME}: ${childPath} is not allowed. Keep API keys in server.cfg, for example \`set FIVEMESH_API_KEY "fm_server_..."\`.`
          );
        }
        const known = Object.keys(shape).join(", ");
        fail(childPath, `is not a known option (expected one of: ${known})`);
      }
      validator(entry, childPath);
    }
  };
}
var schema = object({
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
        key,
        integer(bounds.min, bounds.max)
      ])
    )),
    hybridRecentMinutes: integer(5, 1440),
    cloudWriteValidation: boolean,
    persistence: object({
      enabled: boolean,
      ...Object.fromEntries(Object.entries({
        ...PERSISTENCE_STORAGE_SETTINGS,
        ...PERSISTENCE_QUEUE_SETTINGS
      }).map(([key, [, min, max]]) => [key, integer(min, max)]))
    }),
    apiUrl: url,
    environment: string(64),
    batchSize: integer(1, 50),
    flushIntervalMs: integer(1e3, 6e4),
    excludedIdentifiers: identifierList,
    integrations: object({
      fivem: boolean,
      baseevents: boolean,
      txadmin: boolean,
      ox_inventory: boolean
    })
  })
});
function fail(path, problem) {
  throw new Error(`${CONFIG_FILE_NAME}: ${path || "the file"} ${problem}.`);
}
function parseConfigFile(text) {
  var _a, _b, _c;
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error2) {
    throw new Error(
      `${CONFIG_FILE_NAME} is not valid JSON: ${error2 instanceof Error ? error2.message : String(error2)}`
    );
  }
  assertNoCredentials(parsed, "");
  schema(parsed, "");
  const config = parsed;
  if (((_a = config.logs) == null ? void 0 : _a.cloudWriteValidation) && config.logs.mode !== "hybrid") {
    fail("logs.cloudWriteValidation", "requires Hybrid mode");
  }
  if (config.offline && (((_b = config.logs) == null ? void 0 : _b.mode) === "cloud" || ((_c = config.logs) == null ? void 0 : _c.mode) === "hybrid")) {
    fail("logs.mode", "must be local or disabled when offline is enabled");
  }
  return config;
}
function assertNoCredentials(value, path) {
  if (typeof value === "string") {
    if (/^(bearer\s+)?fm_[a-z]+_/i.test(value.trim())) {
      throw new Error(
        `${CONFIG_FILE_NAME}: ${path || "the file"} looks like a FiveMesh API key. Keep API keys in server.cfg ConVars, never in ${CONFIG_FILE_NAME}.`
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
var cached;
function loadConfigFile() {
  if (cached) return cached.file;
  const text = typeof LoadResourceFile === "function" ? LoadResourceFile(GetCurrentResourceName(), CONFIG_FILE_NAME) : null;
  cached = { file: text && text.trim() ? parseConfigFile(text) : null };
  return cached.file;
}

// src/shared/errors.ts
function getErrorMessage(error2) {
  if (error2 instanceof Error) return error2.message;
  if (typeof error2 === "string") return error2;
  try {
    return JSON.stringify(error2);
  } catch {
    return "Unknown error";
  }
}
var FiveMeshApiError = class extends Error {
  code;
  status;
  requestId;
  details;
  constructor(input) {
    super(input.message);
    this.name = "FiveMeshApiError";
    this.code = input.code;
    this.status = input.status;
    this.requestId = input.requestId;
    this.details = input.details;
  }
};

// src/server/config.ts
var DEFAULT_API_BASE_URL = "https://api.fivemesh.io/v1";
var DEFAULT_LOGS_BASE_URL = "https://logs.fivemesh.io";
function readConvar(name, fallback = "") {
  return GetConvar(name, fallback).trim();
}
function readBooleanConvar(name) {
  const value = readConvar(name).toLowerCase();
  if (!value) return null;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(
    `Invalid boolean value for ${name}. Use true or false.`
  );
}
function readIntegerConvar(name, minimum, maximum) {
  const value = readConvar(name);
  if (!value) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `Invalid ${name}. Use an integer between ${minimum} and ${maximum}.`
    );
  }
  return parsed;
}
function file() {
  return loadConfigFile() ?? {};
}
function firstConvar(...names) {
  for (const name of names) {
    const value = readConvar(name);
    if (value) return value;
  }
  return null;
}
var LEGACY_CONVARS = [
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
  { convar: "FIVEMESH_LOGS_TXADMIN", setting: "logs.integrations.txadmin" }
];
function describeConfigSources() {
  var _a, _b, _c;
  const config = loadConfigFile();
  const notices = [
    {
      level: "info",
      message: config ? `Configuration loaded from ${CONFIG_FILE_NAME}.` : `No ${CONFIG_FILE_NAME} found; using ConVars and defaults. Copy config.example.json to ${CONFIG_FILE_NAME} to configure the SDK.`
    }
  ];
  for (const { convar, setting } of LEGACY_CONVARS) {
    if (!readConvar(convar)) continue;
    const overridden = config && hasSetting(config, setting);
    notices.push({
      level: "warn",
      message: overridden ? `ConVar ${convar} is ignored because ${CONFIG_FILE_NAME} sets ${settingOwner(setting)}. Remove it from server.cfg.` : `ConVar ${convar} is deprecated and will be removed in a future version. Move it to ${CONFIG_FILE_NAME} as ${setting}.`
    });
  }
  const mode = (_a = config == null ? void 0 : config.logs) == null ? void 0 : _a.mode;
  if (((_c = (_b = config == null ? void 0 : config.logs) == null ? void 0 : _b.persistence) == null ? void 0 : _c.enabled) !== void 0) {
    notices.push({
      level: "warn",
      message: `${CONFIG_FILE_NAME}: logs.persistence.enabled is no longer used and can be removed. SQLite storage is always on in local and hybrid mode.`
    });
  }
  if (mode === "local" || mode === "hybrid") {
    notices.push({
      level: "info",
      message: `Logs ${mode} mode stores events in SQLite through the fivemesh-logs-storage resource. Start it before fivemesh-sdk with \`ensure fivemesh-logs-storage\`.`
    });
  }
  return notices;
}
function settingOwner(setting) {
  return setting.startsWith("logs.integrations") ? "logs.integrations" : setting;
}
function hasSetting(config, setting) {
  const path = setting.startsWith("logs.integrations") ? ["logs", "integrations"] : setting.split(".");
  let value = config;
  for (const key of path) {
    if (typeof value !== "object" || value === null) return false;
    value = value[key];
  }
  return value !== void 0;
}
function getApiBaseUrl() {
  return (file().apiUrl ?? firstConvar("FIVEMESH_API_URL", "FIVEMESH_API_BASE_URL") ?? DEFAULT_API_BASE_URL).replace(/\/+$/g, "");
}
function findApiKey() {
  return firstConvar(
    "FIVEMESH_API_KEY",
    "FIVEMESH_CDN_API_KEY",
    "FIVEMESH_SERVICE_API_KEY",
    "FIVEMESH_LOGS_API_KEY"
  );
}
function missingKey(message) {
  return new FiveMeshApiError({ code: "MISSING_API_KEY", status: 401, message });
}
function getApiKey(keyProfile) {
  if (keyProfile) {
    const profileConvar = `FIVEMESH_API_KEY_${keyProfile}`;
    const profileKey = readConvar(profileConvar);
    if (!profileKey) {
      throw missingKey(
        `Missing FiveMesh API key profile "${keyProfile}". Add \`set ${profileConvar} fm_live_...\` to server.cfg, or remove \`keyProfile = "${keyProfile}"\` from this SDK call.`
      );
    }
    return profileKey;
  }
  const key = findApiKey();
  if (!key) {
    throw missingKey(
      'Missing FiveMesh API key. Add `set FIVEMESH_API_KEY "fm_server_..."` to server.cfg.'
    );
  }
  return key;
}
function assertRequiredConfig() {
  if (getLogsMode() === "cloud" && getAnyAutomaticLoggingEnabled()) {
    assertLogsWriteConfig();
  }
}
function getOfflineEnabled() {
  return file().offline ?? false;
}
function assertNetworkEnabled() {
  if (getOfflineEnabled()) {
    throw new FiveMeshApiError({
      code: "SDK_OFFLINE",
      status: 503,
      message: "FiveMesh network features are disabled by config.json (offline)."
    });
  }
}
function shouldCheckApiKeyIdentity() {
  return !getOfflineEnabled() && getLogsMode() !== "local" && findApiKey() !== null;
}
function getLogsMode() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.mode) ?? (getOfflineEnabled() ? "disabled" : "cloud");
}
function getLocalLogsSettings() {
  var _a;
  return resolveLocalLogsSettings((_a = file().logs) == null ? void 0 : _a.local);
}
function getHybridRecentMinutes() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.hybridRecentMinutes) ?? 60;
}
function getCloudWriteValidationEnabled() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.cloudWriteValidation) === true;
}
function defaultRetentionMinutes(mode) {
  return mode === "hybrid" ? getHybridRecentMinutes() : 1440;
}
function getLogsPersistenceConfig() {
  var _a;
  const config = ((_a = file().logs) == null ? void 0 : _a.persistence) ?? {};
  return {
    ...config,
    retentionMinutes: config.retentionMinutes ?? defaultRetentionMinutes(getLogsMode())
  };
}
function getLocalLogsServerId() {
  var _a;
  return ((_a = file().serverId) == null ? void 0 : _a.toLowerCase()) ?? null;
}
function getDebugEnabled() {
  const configured = file().debug;
  if (configured !== void 0) return configured;
  return ["1", "true", "yes", "on"].includes(
    readConvar("FIVEMESH_SDK_DEBUG").toLowerCase()
  );
}
function getVersionCheckEnabled() {
  return !getOfflineEnabled() && getLogsMode() !== "local" && (file().versionCheck ?? true);
}
function getBearerToken(keyProfile) {
  const key = getApiKey(keyProfile);
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}
function getLogsBearerToken() {
  const key = readConvar("FIVEMESH_LOGS_API_KEY") || getApiKey();
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}
function assertLogsWriteConfig() {
  try {
    getLogsBearerToken();
  } catch {
    throw missingKey(
      "Automatic FiveMesh Logs ingestion requires a Server API Key in `FIVEMESH_API_KEY`, or a compatible Logs key with `logs:write`."
    );
  }
}
function getLogsQueryBearerToken(keyProfile) {
  if (keyProfile) return getBearerToken(keyProfile);
  const key = readConvar("FIVEMESH_LOGS_QUERY_API_KEY") || readConvar("FIVEMESH_LOGS_API_KEY") || getApiKey();
  return key.toLowerCase().startsWith("bearer ") ? key : `Bearer ${key}`;
}
function getLogsBaseUrl() {
  var _a;
  return (((_a = file().logs) == null ? void 0 : _a.apiUrl) ?? firstConvar("FIVEMESH_LOGS_API_URL") ?? DEFAULT_LOGS_BASE_URL).replace(/\/+$/g, "");
}
function getLogsServerId() {
  const serverId = file().serverId ?? firstConvar("FIVEMESH_SERVER_ID", "FIVEMESH_LOGS_SERVER_ID");
  if (!serverId) return null;
  if (!/^[A-Za-z0-9-]{3,64}$/.test(serverId)) {
    throw new Error(
      "Invalid FiveMesh server ID. Use the connected cfx.re server ID shown in the FiveMesh Logs dashboard."
    );
  }
  return serverId.toLowerCase();
}
function getLogsEnvironment() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.environment) ?? firstConvar("FIVEMESH_LOGS_ENVIRONMENT") ?? "production";
}
function getLogsIntegrations() {
  var _a;
  const configured = (_a = file().logs) == null ? void 0 : _a.integrations;
  if (configured) return resolveIntegrations(configured);
  const automatic = readBooleanConvar("FIVEMESH_LOGS_AUTOMATIC") ?? readBooleanConvar("ENABLE_AUTOMATIC_LOGGING") ?? false;
  return {
    fivem: automatic,
    baseevents: readBooleanConvar("FIVEMESH_LOGS_BASEEVENTS") ?? automatic,
    txadmin: readBooleanConvar("FIVEMESH_LOGS_TXADMIN") ?? automatic,
    ox_inventory: readBooleanConvar("FIVEMESH_LOGS_OX_INVENTORY") ?? automatic
  };
}
function resolveIntegrations(configured) {
  return {
    fivem: configured.fivem ?? false,
    baseevents: configured.baseevents ?? false,
    txadmin: configured.txadmin ?? false,
    ox_inventory: configured.ox_inventory ?? false
  };
}
function getAnyAutomaticLoggingEnabled() {
  const integrations = getLogsIntegrations();
  return integrations.fivem || integrations.baseevents || integrations.txadmin || integrations.ox_inventory;
}
function getLogsBatchSize() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.batchSize) ?? readIntegerConvar("FIVEMESH_LOGS_BATCH_SIZE", 1, 50) ?? 50;
}
function getLogsFlushIntervalMs() {
  var _a;
  return ((_a = file().logs) == null ? void 0 : _a.flushIntervalMs) ?? readIntegerConvar("FIVEMESH_LOGS_FLUSH_INTERVAL", 1e3, 6e4) ?? 5e3;
}
function getExcludedPlayerIdentifiers() {
  var _a;
  const configured = ((_a = file().logs) == null ? void 0 : _a.excludedIdentifiers) ?? readConvar("FIVEMESH_LOGS_EXCLUDED_IDENTIFIERS").split(",");
  return new Set(
    configured.map((value) => value.trim().toLowerCase()).filter(Boolean)
  );
}

// src/server/files.ts
function containsBinaryCodeUnits(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0 || code > 127) return true;
  }
  return false;
}
function parseStringInput(value, encoding) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
  if (!match) {
    const resolvedEncoding = encoding ?? (containsBinaryCodeUnits(value) ? "binary" : "utf8");
    return {
      bytes: Buffer.from(
        value,
        resolvedEncoding === "binary" ? "latin1" : resolvedEncoding
      )
    };
  }
  const [, contentType, base64Flag, body] = match;
  return {
    bytes: Buffer.from(decodeURIComponent(body ?? ""), base64Flag ? "base64" : "utf8"),
    contentType
  };
}
function toBlobFile(input, options = {}) {
  if (input instanceof Blob) {
    return {
      blob: input,
      filename: options.filename ?? "file"
    };
  }
  if (typeof input === "string") {
    const parsed = parseStringInput(input, options.dataEncoding);
    return {
      blob: new Blob([new Uint8Array(parsed.bytes)], {
        type: options.contentType ?? parsed.contentType ?? "application/octet-stream"
      }),
      filename: options.filename ?? "file"
    };
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const arrayBuffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(arrayBuffer).set(bytes);
  return {
    blob: new Blob([arrayBuffer], {
      type: options.contentType ?? "application/octet-stream"
    }),
    filename: options.filename ?? "file"
  };
}
function appendMetadata(form, metadata) {
  if (metadata && Object.keys(metadata).length > 0) {
    form.append("metadata", JSON.stringify(metadata));
  }
}

// src/server/http.ts
var DEFAULT_REQUEST_TIMEOUT_MS = 3e4;
function buildUrl(baseUrl, path, query) {
  const suffix = path === "" ? "" : path.startsWith("/") ? path : `/${path}`;
  const url2 = new URL(`${baseUrl}${suffix}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) url2.searchParams.append(key, item);
      continue;
    }
    url2.searchParams.set(key, String(value));
  }
  return url2;
}
async function requestJson(baseUrl, path, options = {}) {
  var _a, _b, _c;
  assertNetworkEnabled();
  const headers = {
    accept: "application/json",
    ...options.headers
  };
  if (options.authenticated !== false) {
    headers.authorization = options.authorization ?? getBearerToken(options.keyProfile);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const abort = () => {
    var _a2;
    return controller.abort((_a2 = options.signal) == null ? void 0 : _a2.reason);
  };
  (_a = options.signal) == null ? void 0 : _a.throwIfAborted();
  (_b = options.signal) == null ? void 0 : _b.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(new FiveMeshApiError({
      code: "REQUEST_TIMEOUT",
      status: 504,
      message: `Request timed out after ${timeoutMs}ms.`
    })),
    Math.max(1, timeoutMs)
  );
  let response;
  let payload = null;
  try {
    response = await fetch(buildUrl(baseUrl, path, options.query), {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      signal: controller.signal
    });
    try {
      payload = options.responseLimitBytes === void 0 ? await response.json() : await readBoundedJson(response, options.responseLimitBytes, options.onResponseBytes);
    } catch (error2) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error2 instanceof FiveMeshApiError) throw error2;
    }
  } catch (error2) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error2;
  } finally {
    clearTimeout(timeout);
    (_c = options.signal) == null ? void 0 : _c.removeEventListener("abort", abort);
  }
  const requestId = response.headers.get("x-request-id") ?? void 0;
  if (!response.ok || !(payload == null ? void 0 : payload.success)) {
    const apiError = payload == null ? void 0 : payload.error;
    throw new FiveMeshApiError({
      code: (apiError == null ? void 0 : apiError.code) ?? "REQUEST_FAILED",
      message: (apiError == null ? void 0 : apiError.message) ?? `FiveMesh API request failed with HTTP ${response.status}.`,
      status: response.status,
      requestId: (payload == null ? void 0 : payload.requestId) ?? requestId,
      details: apiError == null ? void 0 : apiError.details
    });
  }
  return payload;
}
async function readBoundedJson(response, limit, onBytes) {
  var _a;
  const reader = (_a = response.body) == null ? void 0 : _a.getReader();
  if (!reader) return null;
  const chunks = [];
  let bytes = 0;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => void 0);
        throw new FiveMeshApiError({
          code: "LOGS_CLOUD_RESPONSE_LIMIT",
          status: 502,
          message: "The Cloud Logs response exceeded its size limit."
        });
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    onBytes == null ? void 0 : onBytes(bytes);
    reader.releaseLock();
  }
}

// src/server/api.ts
function idempotencyHeaders(idempotencyKey) {
  return idempotencyKey ? { "idempotency-key": idempotencyKey } : {};
}
function listObjects(options = {}) {
  const { keyProfile, ...query } = options;
  return requestJson(getApiBaseUrl(), "/objects", {
    query,
    keyProfile
  });
}
function uploadFile(data, options = {}) {
  const file2 = toBlobFile(data, {
    filename: options.filename,
    contentType: options.contentType,
    dataEncoding: options.dataEncoding
  });
  const form = new FormData();
  form.append("file", file2.blob, file2.filename);
  if (options.filename) form.append("filename", options.filename);
  if (options.path) form.append("path", options.path);
  appendMetadata(form, options.metadata);
  return requestJson(getApiBaseUrl(), "/objects", {
    method: "POST",
    body: form,
    headers: idempotencyHeaders(options.idempotencyKey),
    keyProfile: options.keyProfile,
    timeoutMs: 12e4
  });
}
function uploadImage(data, metadata, options = {}) {
  return uploadFile(data, {
    filename: options.filename ?? "image.webp",
    ...options,
    metadata: metadata ?? options.metadata
  });
}
function bulkUpload(items, options = {}) {
  const form = new FormData();
  const payload = {
    items: items.map((item, index) => {
      const fieldName = `files[${index}]`;
      const file2 = toBlobFile(item.data, {
        filename: item.filename,
        contentType: item.contentType,
        dataEncoding: item.dataEncoding
      });
      form.append(fieldName, file2.blob, file2.filename);
      return {
        fieldName,
        filename: item.filename,
        path: item.path,
        metadata: item.metadata
      };
    })
  };
  form.append("payload", JSON.stringify(payload));
  return requestJson(getApiBaseUrl(), "/objects/bulk", {
    method: "POST",
    body: form,
    headers: idempotencyHeaders(options.idempotencyKey),
    keyProfile: options.keyProfile,
    timeoutMs: 12e4
  });
}
function deleteObject(path, options = {}) {
  return requestJson(getApiBaseUrl(), "/objects", {
    method: "DELETE",
    query: { path },
    headers: idempotencyHeaders(options.idempotencyKey),
    keyProfile: options.keyProfile
  });
}
function bulkDelete(paths, options = {}) {
  return requestJson(getApiBaseUrl(), "/objects/bulk-delete", {
    method: "POST",
    body: JSON.stringify({ paths }),
    headers: { "content-type": "application/json" },
    keyProfile: options.keyProfile
  });
}
function purgeObjects(paths, options = {}) {
  return requestJson(getApiBaseUrl(), "/objects/purge", {
    method: "POST",
    body: JSON.stringify({ paths }),
    headers: {
      "content-type": "application/json",
      ...idempotencyHeaders(options.idempotencyKey)
    },
    keyProfile: options.keyProfile
  });
}
function createPresignedUrl(options = {}) {
  const { keyProfile, ...query } = options;
  return requestJson(getApiBaseUrl(), "/presigned-url", {
    query,
    keyProfile
  });
}
function uploadWithPresignedUrl(uploadUrlOrToken, data, options = {}) {
  const file2 = toBlobFile(data, {
    filename: options.filename,
    contentType: options.contentType,
    dataEncoding: options.dataEncoding
  });
  const form = new FormData();
  form.append("file", file2.blob, file2.filename);
  if (options.filename) form.append("filename", options.filename);
  if (options.path) form.append("path", options.path);
  appendMetadata(form, options.metadata);
  const url2 = resolvePresignedUploadUrl(uploadUrlOrToken);
  return requestJson(url2, "", {
    method: "POST",
    body: form,
    authenticated: false,
    timeoutMs: 12e4
  });
}
function resolvePresignedUploadUrl(uploadUrlOrToken) {
  if (/^https?:\/\//i.test(uploadUrlOrToken)) {
    const url2 = new URL(uploadUrlOrToken);
    const loopback = url2.hostname === "localhost" || url2.hostname === "127.0.0.1" || url2.hostname === "[::1]";
    if (url2.protocol !== "https:" && !(url2.protocol === "http:" && loopback)) {
      throw new Error("Presigned upload URLs must use HTTPS.");
    }
    return url2.toString();
  }
  if (!/^[A-Za-z0-9_-]{16,512}$/.test(uploadUrlOrToken)) {
    throw new Error("Invalid presigned upload token.");
  }
  return `${getApiBaseUrl()}/presigned-url/${encodeURIComponent(uploadUrlOrToken)}`;
}

// src/server/logs/logger.ts
var import_node_crypto6 = require("node:crypto");

// src/server/logs/automatic.ts
var coreRegistered = false;
var baseEventsRegistered = false;
var BASE_EVENT_MIN_INTERVAL_MS = 5e3;
var baseEventThrottle = createAutomaticEventThrottle(
  BASE_EVENT_MIN_INTERVAL_MS
);
function createAutomaticEventThrottle(minimumIntervalMs) {
  const lastAcceptedAt = /* @__PURE__ */ new Map();
  return {
    accept(playerId2, now = Date.now()) {
      const previous = lastAcceptedAt.get(playerId2);
      if (previous !== void 0 && now - previous < Math.max(0, minimumIntervalMs)) {
        return false;
      }
      lastAcceptedAt.set(playerId2, now);
      return true;
    },
    clear(playerId2) {
      lastAcceptedAt.delete(playerId2);
    }
  };
}
function startAutomaticLogging(write, options) {
  if (options.core && !coreRegistered) {
    coreRegistered = true;
    registerCoreEvents(write);
  }
  if (options.baseEvents && !baseEventsRegistered) {
    baseEventsRegistered = true;
    registerBaseEvents(write);
  }
}
function registerCoreEvents(write) {
  on("playerConnecting", (playerName) => {
    const playerId2 = String(global.source);
    write("info", `Player ${playerName} is connecting`, {
      eventType: "player.connecting",
      playerId: playerId2,
      resource: "fivem",
      data: {
        player_name: playerName
      }
    });
  });
  on("playerJoining", (oldPlayerId) => {
    const playerId2 = String(global.source);
    const playerName = GetPlayerName(playerId2) || "Unknown";
    write("info", `Player ${playerName} joined`, {
      eventType: "player.joined",
      playerId: playerId2,
      resource: "fivem",
      data: {
        player_name: playerName,
        previous_player_id: oldPlayerId
      }
    });
  });
  on(
    "playerDropped",
    (reason, resourceName, clientDropReason) => {
      const playerId2 = String(global.source);
      const playerName = GetPlayerName(playerId2) || "Unknown";
      write("info", `Player ${playerName} disconnected`, {
        eventType: "player.disconnected",
        playerId: playerId2,
        resource: "fivem",
        data: {
          player_name: playerName,
          reason,
          resource_name: resourceName,
          client_drop_reason: clientDropReason
        }
      });
    }
  );
}
function registerBaseEvents(write) {
  on("playerDropped", () => {
    baseEventThrottle.clear(String(global.source));
  });
  on(
    "baseevents:onPlayerDied",
    (killerType, deathCoordinates) => {
      const playerId2 = String(global.source);
      if (!baseEventThrottle.accept(playerId2)) return;
      const playerName = GetPlayerName(playerId2) || "Unknown";
      write("info", `Player ${playerName} died`, {
        eventType: "player.died",
        playerId: playerId2,
        resource: "baseevents",
        data: {
          event_trust: "client_reported",
          player_name: playerName,
          killer_type: killerType,
          death_coordinates: compactJsonValue(deathCoordinates)
        }
      });
    }
  );
  on(
    "baseevents:onPlayerKilled",
    (killerId, deathData) => {
      const victimId = String(global.source);
      if (!baseEventThrottle.accept(victimId)) return;
      const killerPlayerId = Number.isInteger(killerId) && killerId >= 0 ? String(killerId) : void 0;
      const victimName = GetPlayerName(victimId) || "Unknown";
      const killerName = killerPlayerId ? GetPlayerName(killerPlayerId) || "Unknown" : "Unknown";
      write("info", `Player ${victimName} was killed by ${killerName}`, {
        eventType: "player.killed",
        playerId: killerPlayerId ?? victimId,
        targetPlayerId: killerPlayerId ? victimId : void 0,
        resource: "baseevents",
        data: {
          event_trust: "client_reported",
          victim_name: victimName,
          killer_name: killerName,
          killer_type: deathData == null ? void 0 : deathData.killertype,
          weapon_hash: deathData == null ? void 0 : deathData.weaponhash,
          killer_in_vehicle: deathData == null ? void 0 : deathData.killerinveh,
          killer_vehicle_name: deathData == null ? void 0 : deathData.killervehname,
          killer_vehicle_seat: deathData == null ? void 0 : deathData.killervehseat,
          killer_position: compactJsonValue(deathData == null ? void 0 : deathData.killerpos)
        }
      });
    }
  );
}
function compactJsonValue(value) {
  if (value === void 0) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= 2048) return JSON.parse(serialized);
    return {
      truncated: true,
      preview: serialized.slice(0, 2048)
    };
  } catch {
    return String(value);
  }
}

// src/server/logs/cloud-write-validation.ts
var import_node_crypto3 = require("node:crypto");
var import_node_perf_hooks2 = require("node:perf_hooks");

// src/server/logs/cloud-query.ts
var import_node_crypto = require("node:crypto");

// src/server/logs/diagnostics.ts
var import_node_perf_hooks = require("node:perf_hooks");
var SAMPLE_LIMIT = 1024;
var samples = /* @__PURE__ */ new Map();
var enabled = false;
var windowStart = "";
function diagnosticStart() {
  return enabled ? import_node_perf_hooks.performance.now() : void 0;
}
function diagnosticEnd(name, start) {
  if (start !== void 0) recordLogsDiagnostic(name, import_node_perf_hooks.performance.now() - start);
}
function recordLogsDiagnostic(name, value) {
  if (!enabled || !Number.isFinite(value) || value < 0) return;
  let series = samples.get(name);
  if (!series) {
    series = { values: [], count: 0, max: 0 };
    samples.set(name, series);
  }
  series.values[series.count++ % SAMPLE_LIMIT] = value;
  series.max = Math.max(series.max, value);
}
function logsDiagnostics() {
  const metrics = Object.fromEntries([...samples].map(([name, series]) => {
    const values = [...series.values].sort((a, b) => a - b);
    const percentile = (fraction) => values[Math.ceil(values.length * fraction) - 1];
    return [name, {
      count: series.count,
      samples: values.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: series.max
    }];
  }));
  const { rss, heapUsed, heapTotal } = process.memoryUsage();
  return {
    success: true,
    enabled,
    windowStart,
    at: (/* @__PURE__ */ new Date()).toISOString(),
    sdkHeap: { heapUsed, heapTotal },
    processRssBytes: rss,
    metrics
  };
}
function startLogsDiagnostics(state) {
  enabled = GetConvar("fm_logs_diagnostics", "0") === "1";
  if (!enabled) return;
  windowStart = (/* @__PURE__ */ new Date()).toISOString();
  let previous = import_node_perf_hooks.performance.now();
  setTick(() => {
    const now = import_node_perf_hooks.performance.now();
    recordLogsDiagnostic("fxserver.tickGapMs", now - previous);
    previous = now;
  });
  let saving = false;
  RegisterCommand("fm_logs_sdk_diagnostics", (source, args) => {
    if (source !== 0 || saving) return;
    saving = true;
    const snapshot = logsDiagnostics();
    void state().then((status) => {
      setImmediate(() => {
        try {
          const name = "fm-logs-sdk-diagnostics.json";
          const saved = SaveResourceFile(GetCurrentResourceName(), name, JSON.stringify({ ...snapshot, status }), -1);
          console.log(`[FiveMesh SDK] Logs diagnostics ${saved ? "saved to " + name : "could not be saved"}.`);
          if (args[0] === "reset" && saved) {
            samples.clear();
            windowStart = (/* @__PURE__ */ new Date()).toISOString();
          }
        } finally {
          saving = false;
        }
      });
    }).catch(() => {
      saving = false;
    });
  }, true);
}

// src/server/logs/cloud-query.ts
var MAX_ACTIVE_SEARCHES = 5;
var MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
var scopeKey = (0, import_node_crypto.randomBytes)(32);
var EVENT_ID = /^[A-Za-z0-9:_-]{8,64}$/;
var SERVER_ID = /^[a-z0-9-]{3,64}$/;
function configuredCloudScope() {
  const baseUrl = getApiBaseUrl();
  let serverId = null;
  let authorization;
  let failure;
  try {
    serverId = getLogsServerId();
    authorization = getLogsQueryBearerToken();
  } catch (error2) {
    failure = error2;
  }
  const fingerprint = (0, import_node_crypto.createHmac)("sha256", scopeKey).update(JSON.stringify([baseUrl, serverId, authorization, Boolean(failure)])).digest("base64url");
  return { baseUrl, serverId, authorization, fingerprint, failure };
}
async function fetchPage(body, baseUrl, authorization, signal, bounded = false) {
  const started2 = diagnosticStart();
  recordLogsDiagnostic("sdk.cloudRequests", 1);
  try {
    return await requestJson(baseUrl, "/logs/query", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      authorization,
      signal,
      timeoutMs: 3e4,
      ...bounded && {
        responseLimitBytes: MAX_RESPONSE_BYTES,
        onResponseBytes: (bytes) => recordLogsDiagnostic("sdk.hybridCloudResponseBytes", bytes)
      }
    });
  } finally {
    diagnosticEnd("sdk.cloudRequestMs", started2);
  }
}
function queryExplicitCloud(body, keyProfile, signal) {
  return fetchPage(body, getApiBaseUrl(), getLogsQueryBearerToken(keyProfile), signal);
}
function validatePage(response, body) {
  var _a;
  const { range, events, pagination } = response;
  const serverId = body.serverId ?? ((_a = events == null ? void 0 : events[0]) == null ? void 0 : _a.server_id);
  if (!range || typeof range.from !== "string" || typeof range.to !== "string" || !(Date.parse(range.from) >= Date.parse(body.from) && Date.parse(range.from) <= Date.parse(range.to)) || Date.parse(range.to) !== Date.parse(body.to) || !Array.isArray(events) || events.length > body.limit || typeof (pagination == null ? void 0 : pagination.hasMore) !== "boolean" || (pagination.hasMore ? !events.length || typeof pagination.nextCursor !== "string" || !pagination.nextCursor.length || pagination.nextCursor.length > 2048 : pagination.nextCursor !== null) || events.length && (!serverId || !SERVER_ID.test(serverId)) || !events.every((event, index) => {
    if (!event || event.server_id !== serverId || typeof event.event_id !== "string" || !EVENT_ID.test(event.event_id) || typeof event.occurred_at !== "string" || typeof event.message !== "string" || typeof event.event_type !== "string" || !["debug", "info", "warn", "error", "fatal"].includes(event.level)) return false;
    const time = Date.parse(event.occurred_at);
    const previous = events[index - 1];
    return time >= Date.parse(range.from) && time <= Date.parse(range.to) && (!previous || time < Date.parse(previous.occurred_at) || time === Date.parse(previous.occurred_at) && event.event_id <= previous.event_id);
  })) {
    throw new FiveMeshApiError({
      code: "LOGS_CLOUD_INVALID_RESPONSE",
      status: 502,
      message: "Cloud Logs returned an invalid history page."
    });
  }
  return { page: response, serverId: serverId ?? void 0 };
}
var activeReads = /* @__PURE__ */ new Map();
async function queryHybridCloud(body, scope, signal) {
  signal.throwIfAborted();
  if (!scope.authorization) throw scope.failure;
  const key = JSON.stringify([scope.fingerprint, body]);
  let active = activeReads.get(key);
  if (!active) {
    if (activeReads.size >= MAX_ACTIVE_SEARCHES) {
      throw new FiveMeshApiError({ code: "LOGS_QUERY_BUSY", status: 429, message: "Cloud Logs searches are busy." });
    }
    const controller = new AbortController();
    const result = fetchPage(body, scope.baseUrl, scope.authorization, controller.signal, true).then((response) => validatePage(response, body)).finally(() => {
      var _a;
      if (((_a = activeReads.get(key)) == null ? void 0 : _a.controller) === controller) activeReads.delete(key);
    });
    active = { controller, result, readers: 0 };
    activeReads.set(key, active);
  } else {
    recordLogsDiagnostic("sdk.hybridCoalescedReads", 1);
  }
  active.readers++;
  let abort = () => {
  };
  const cancelled = new Promise((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([active.result, cancelled]);
    if (configuredCloudScope().fingerprint !== scope.fingerprint) {
      throw new FiveMeshApiError({
        code: "LOGS_STALE_CURSOR",
        status: 403,
        message: "Cloud Logs configuration changed. Start a new search."
      });
    }
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    if (--active.readers === 0 && activeReads.get(key) === active) {
      activeReads.delete(key);
      active.controller.abort();
      recordLogsDiagnostic("sdk.hybridCancelledCloudReads", 1);
    }
  }
}

// src/server/logs/transport.ts
var import_node_crypto2 = require("node:crypto");
var MAX_PENDING_EVENTS = 2e3;
var REQUEST_TIMEOUT_MS = 18e4;
var DEFAULT_IN_PROGRESS_RETRY_MS = 5e3;
var MAX_RETRY_AFTER_MS = 3e4;
function resolveLogsIngestionUrl(serverId, baseUrl = getLogsBaseUrl()) {
  return serverId ? `${baseUrl}/v1/servers/${encodeURIComponent(serverId)}/logs` : `${baseUrl}/v1/logs`;
}
var LogsTransportError = class extends Error {
  code;
  details;
  requestId;
  retryAfterMs;
  retryable;
  status;
  constructor(input) {
    super(input.message);
    this.name = "LogsTransportError";
    this.code = input.code;
    this.details = input.details;
    this.requestId = input.requestId;
    this.retryAfterMs = input.retryAfterMs;
    this.retryable = input.retryable;
    this.status = input.status;
  }
};
var LogsTransport = class {
  batchSize;
  flushIntervalMs;
  sendBatch;
  stopOnFailure;
  totals = {
    acceptedEvents: 0,
    acceptedBatches: 0,
    failedBatches: 0,
    droppedEvents: 0,
    lastHttpStatus: null
  };
  flushPromise;
  interval;
  pending = [];
  retryBatch;
  lastReportedFailure = "";
  lastReportedFailureAt = 0;
  constructor(options) {
    this.batchSize = options.batchSize;
    this.flushIntervalMs = options.flushIntervalMs;
    this.sendBatch = options.sendBatch ?? sendLogsBatch;
    this.stopOnFailure = options.stopOnFailure ?? false;
  }
  enqueue(event) {
    if (this.stopOnFailure && this.totals.failedBatches) {
      throw new LogsTransportError({ code: "LOGS_VALIDATION_HALTED", message: "Cloud validation halted.", retryable: false });
    }
    if (this.pendingEvents >= MAX_PENDING_EVENTS) {
      throw new Error(
        `FiveMesh Logs queue is full (${MAX_PENDING_EVENTS} events).`
      );
    }
    this.pending.push(event);
    this.start();
    if (this.pending.length >= this.batchSize) {
      this.flushInBackground();
    }
    return this.pending.length;
  }
  get pendingEvents() {
    var _a;
    return this.pending.length + (((_a = this.retryBatch) == null ? void 0 : _a.events.length) ?? 0);
  }
  status() {
    return { ...this.totals, pendingEvents: this.pendingEvents };
  }
  start() {
    if (this.interval) return;
    this.interval = setInterval(() => {
      if (this.pendingEvents > 0) this.flushInBackground();
    }, this.flushIntervalMs);
  }
  async flush() {
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.flushPending();
    try {
      return await this.flushPromise;
    } finally {
      this.flushPromise = void 0;
    }
  }
  async close() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = void 0;
    }
    return this.flush();
  }
  flushInBackground() {
    void this.flush().catch((error2) => this.reportFailure(error2));
  }
  async flushPending() {
    let acceptedEvents = 0;
    let batches = 0;
    while (this.retryBatch || this.pending.length > 0) {
      const batch = this.retryBatch ?? {
        batchId: `batch_${(0, import_node_crypto2.randomUUID)()}`,
        events: this.pending.splice(0, this.batchSize)
      };
      this.retryBatch = batch;
      try {
        const accepted = await this.sendBatch(batch);
        this.retryBatch = void 0;
        acceptedEvents += accepted;
        batches += 1;
        this.totals.acceptedEvents += accepted;
        this.totals.acceptedBatches++;
        this.totals.lastHttpStatus = 202;
      } catch (error2) {
        this.totals.failedBatches++;
        this.totals.lastHttpStatus = error2 instanceof LogsTransportError ? error2.status ?? null : null;
        if (this.stopOnFailure) {
          this.totals.droppedEvents += this.pendingEvents;
          this.retryBatch = void 0;
          this.pending = [];
          throw error2;
        }
        if (error2 instanceof LogsTransportError && error2.retryable && (error2.code === "batch_in_progress" || error2.code === "LOGS_REQUEST_TIMEOUT")) {
          await delay(error2.retryAfterMs ?? DEFAULT_IN_PROGRESS_RETRY_MS);
          continue;
        }
        if (!(error2 instanceof LogsTransportError && error2.retryable)) {
          this.totals.droppedEvents += batch.events.length;
          this.retryBatch = void 0;
        }
        throw error2;
      }
    }
    return {
      success: true,
      acceptedEvents,
      batches,
      pendingEvents: this.pending.length
    };
  }
  reportFailure(error2) {
    const message = getErrorMessage2(error2);
    const now = Date.now();
    if (message === this.lastReportedFailure && now - this.lastReportedFailureAt < 3e4) {
      return;
    }
    this.lastReportedFailure = message;
    this.lastReportedFailureAt = now;
    console.error(
      `[FiveMesh SDK] Logs batch failed: ${message}. Pending events: ${this.pendingEvents}.`
    );
  }
};
async function sendLogsBatch(batch, validation) {
  const serverId = (validation == null ? void 0 : validation.serverId) ?? getLogsServerId();
  const baseUrl = (validation == null ? void 0 : validation.baseUrl) ?? getLogsBaseUrl();
  const controller = new AbortController();
  const timeoutMs = validation ? 1e4 : REQUEST_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let payload;
  try {
    response = await fetch(
      resolveLogsIngestionUrl(serverId, baseUrl),
      {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: (validation == null ? void 0 : validation.authorization) ?? getLogsBearerToken(),
          "content-type": "application/json"
        },
        body: JSON.stringify({
          batch_id: batch.batchId,
          events: batch.events
        }),
        signal: controller.signal,
        ...(validation || baseUrl.startsWith("http://127.0.0.1:")) && { redirect: "error" }
      }
    );
    if (!validation) clearTimeout(timeout);
    payload = await response.json().catch(() => null);
    controller.signal.throwIfAborted();
  } catch (error2) {
    const timedOut = controller.signal.aborted;
    throw new LogsTransportError({
      code: timedOut ? "LOGS_REQUEST_TIMEOUT" : "LOGS_NETWORK_ERROR",
      message: timedOut ? `FiveMesh Logs acknowledgement timed out after ${timeoutMs}ms.` + (validation ? "" : " The batch will be reconciled automatically.") : `FiveMesh Logs request failed: ${getErrorMessage2(error2)}`,
      retryable: true
    });
  } finally {
    clearTimeout(timeout);
  }
  const requestId = response.headers.get("x-request-id") ?? void 0;
  if (response.status !== 202 || !(payload == null ? void 0 : payload.accepted) || payload.accepted_events !== batch.events.length) {
    throw new LogsTransportError({
      code: (payload == null ? void 0 : payload.error) ?? "LOGS_INGESTION_FAILED",
      message: (payload == null ? void 0 : payload.message) ?? `FiveMesh Logs ingestion failed with HTTP ${response.status}.`,
      details: payload,
      requestId: (payload == null ? void 0 : payload.request_id) ?? requestId,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      retryable: response.status === 429 || response.status >= 500,
      status: response.status
    });
  }
  return payload.accepted_events;
}
function getErrorMessage2(error2) {
  return error2 instanceof Error ? error2.message : String(error2);
}
function parseRetryAfterMs(value) {
  if (!value) return void 0;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1e3 : Date.parse(value) - Date.now();
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return void 0;
  return Math.min(milliseconds, MAX_RETRY_AFTER_MS);
}
function delay(milliseconds) {
  return new Promise((resolve2) => setTimeout(resolve2, milliseconds));
}

// src/server/logs/cloud-write-validation.ts
var VALIDATION_RESOURCE = "fm-logs-testbench";
var OFFICIAL_API = "https://api.fivemesh.io/v1";
var OFFICIAL_WRITER = "https://logs.fivemesh.io";
var CAMPAIGN_STAGES = {
  "1000": { maxEvents: 1e3, maxEventsPerSecond: 10 },
  "5000": { maxEvents: 5e3, maxEventsPerSecond: 25 },
  "10000": { maxEvents: 1e4, maxEventsPerSecond: 50 }
};
var SMOKE_LIMITS = { maxEvents: 200, maxEventsPerSecond: 5 };
var session = (0, import_node_crypto3.randomUUID)();
var preflightStarted = false;
var grant;
var enqueued = 0;
var lastEnqueueAt = -Infinity;
var credits = 0;
var lastRefillAt = 0;
function optIn() {
  return GetConvar("fm_logs_bench_cloud", "0") === "1";
}
function expectedSource() {
  return GetConvar("fm_logs_bench_cloud_source", "").trim().toLowerCase();
}
function denied(code) {
  throw new FiveMeshApiError({ code, status: 403, message: "Cloud validation interlock refused the operation." });
}
function cloudWriteBoundary() {
  var _a;
  const loopback = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
  const config = loadConfigFile();
  return (config == null ? void 0 : config.apiUrl) && ((_a = config.logs) == null ? void 0 : _a.apiUrl) && loopback.test(getLogsBaseUrl()) && loopback.test(getApiBaseUrl()) ? "loopback" : getLogsBaseUrl() === OFFICIAL_WRITER && getApiBaseUrl() === OFFICIAL_API ? "remote" : "unsupported";
}
function cloudValidationStatus() {
  return {
    session,
    boundary: cloudWriteBoundary(),
    validationArmed: Boolean(grant && !grant.halted && optIn() && import_node_perf_hooks2.performance.now() < grant.expiresAt),
    validationHalt: (grant == null ? void 0 : grant.halted) ?? null,
    ...(grant == null ? void 0 : grant.limits) ?? SMOKE_LIMITS
  };
}
async function armCloudWriteValidation() {
  var _a, _b, _c, _d;
  if (GetInvokingResource() !== VALIDATION_RESOURCE || !getCloudWriteValidationEnabled() || getLogsMode() !== "hybrid" || getHybridRecentMinutes() !== 60 || !optIn() || cloudWriteBoundary() !== "remote" || preflightStarted) {
    return denied("LOGS_VALIDATION_UNAVAILABLE");
  }
  const scope = configuredCloudScope();
  const stage = GetConvar("fm_logs_bench_stage", "");
  const limits = stage === "" ? SMOKE_LIMITS : Object.hasOwn(CAMPAIGN_STAGES, stage) ? CAMPAIGN_STAGES[stage] : void 0;
  if (!limits) return denied("LOGS_VALIDATION_LIMIT");
  if (!scope.serverId || scope.serverId !== expectedSource() || !scope.authorization) {
    return denied("LOGS_VALIDATION_SCOPE");
  }
  const authorization = getLogsBearerToken();
  preflightStarted = true;
  const identity = await requestJson(OFFICIAL_API, "/whoami", {
    authorization,
    timeoutMs: 1e4,
    responseLimitBytes: 64 * 1024
  });
  if (identity.credentialType !== "server" || ((_b = (_a = identity.server) == null ? void 0 : _a.cfxId) == null ? void 0 : _b.toLowerCase()) !== scope.serverId || !((_d = (_c = identity.permissions) == null ? void 0 : _c.logs) == null ? void 0 : _d.includes("write"))) {
    return denied("LOGS_VALIDATION_WRITE_SCOPE");
  }
  const now = Date.now();
  await queryHybridCloud({
    serverId: scope.serverId,
    from: new Date(now - 2 * 36e5).toISOString(),
    to: new Date(now - 36e5).toISOString(),
    message: "phase35-preflight-sentinel",
    limit: 1
  }, scope, AbortSignal.timeout(1e4));
  if (!optIn() || scope.serverId !== expectedSource() || configuredCloudScope().fingerprint !== scope.fingerprint || getLogsBearerToken() !== authorization) {
    return denied("LOGS_VALIDATION_SCOPE");
  }
  lastRefillAt = import_node_perf_hooks2.performance.now();
  credits = Math.ceil(limits.maxEventsPerSecond / 10) + 2;
  grant = {
    serverId: scope.serverId,
    baseUrl: OFFICIAL_WRITER,
    stage,
    limits,
    authorization,
    queryScope: scope.fingerprint,
    expiresAt: lastRefillAt + Math.max(12e4, limits.maxEvents / limits.maxEventsPerSecond * 1e3 + 6e4)
  };
  return { success: true, sourceVerified: true, queryAuthorized: true, ...limits };
}
function assertGrant() {
  if (!grant || grant.halted || !optIn() || import_node_perf_hooks2.performance.now() >= grant.expiresAt || getLogsBearerToken() !== grant.authorization || configuredCloudScope().fingerprint !== grant.queryScope || GetConvar("fm_logs_bench_stage", "") !== grant.stage || cloudWriteBoundary() !== "remote" || getLogsServerId() !== grant.serverId || expectedSource() !== grant.serverId) {
    return denied("LOGS_VALIDATION_HALTED");
  }
  return grant;
}
function checkValidationAdmission(event) {
  const { limits, stage } = assertGrant();
  if (GetInvokingResource() !== VALIDATION_RESOURCE || event.environment !== "phase35-testbench" || !/^fm35:bench35-[a-f0-9]{12}:\d{5}$/.test(event.event_id) || !event.event_type.startsWith("bench.")) {
    return denied("LOGS_VALIDATION_NAMESPACE");
  }
  const now = import_node_perf_hooks2.performance.now();
  if (enqueued >= limits.maxEvents) return denied("LOGS_VALIDATION_LIMIT");
  if (stage === "") {
    if (now - lastEnqueueAt < 200) return denied("LOGS_VALIDATION_LIMIT");
    lastEnqueueAt = now;
  } else {
    credits = Math.min(
      Math.ceil(limits.maxEventsPerSecond / 10) + 2,
      credits + (now - lastRefillAt) * limits.maxEventsPerSecond / 1e3
    );
    lastRefillAt = now;
    if (credits < 1) return denied("LOGS_VALIDATION_LIMIT");
    credits--;
  }
  enqueued++;
}
async function sendValidationBatch(batch) {
  const active = assertGrant();
  const started2 = import_node_perf_hooks2.performance.now();
  const accepted = await sendLogsBatch(batch, active);
  if (active.stage && import_node_perf_hooks2.performance.now() - started2 > 5e3) active.halted = "slow-write";
  return accepted;
}

// src/server/logs/event.ts
var LOG_LEVELS = /* @__PURE__ */ new Set([
  "debug",
  "info",
  "warn",
  "error",
  "fatal"
]);
var EVENT_ID_PATTERN = /^[A-Za-z0-9:_-]{8,64}$/;
var EVENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,95}$/;
var IDENTIFIER_KEY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
var MAX_PAST_AGE_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_FUTURE_SKEW_MS = 5 * 60 * 1e3;
var MAX_EVENT_BYTES = 16 * 1024;
function buildValidatedLogEvent(level, message, options, context) {
  if (!LOG_LEVELS.has(level)) {
    throw new Error("Log level must be debug, info, warn, error, or fatal.");
  }
  if (typeof message !== "string" || !message.trim()) {
    throw new Error("Log message must be a non-empty string.");
  }
  if (message.length > 2048) {
    throw new Error("Log message must be at most 2,048 characters.");
  }
  const eventId = options.eventId ?? context.eventId;
  if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId)) {
    throw new Error(
      "Log eventId must contain 8-64 letters, digits, colons, underscores, or hyphens."
    );
  }
  const eventType = options.eventType ?? "log";
  if (typeof eventType !== "string" || !EVENT_TYPE_PATTERN.test(eventType)) {
    throw new Error(
      "Log eventType must be lowercase and use letters, digits, dots, colons, underscores, or hyphens."
    );
  }
  const occurredAt = options.occurredAt ? new Date(options.occurredAt) : context.now;
  if (Number.isNaN(occurredAt.getTime())) {
    throw new Error("Log occurredAt must be a valid RFC 3339 timestamp.");
  }
  if (occurredAt.getTime() < context.now.getTime() - MAX_PAST_AGE_MS) {
    throw new Error("Log occurredAt cannot be more than seven days old.");
  }
  if (occurredAt.getTime() > context.now.getTime() + MAX_FUTURE_SKEW_MS) {
    throw new Error("Log occurredAt cannot be more than five minutes ahead.");
  }
  const resource = optionalString(
    options.resource ?? context.resource,
    "resource",
    96
  );
  const playerId2 = optionalPlayerId(options.playerId, "playerId");
  const targetPlayerId = optionalPlayerId(
    options.targetPlayerId,
    "targetPlayerId"
  );
  const playerIdentifiers = mergeIdentifiers(
    playerId2 ? context.getIdentifiers(playerId2) : void 0,
    options.playerIdentifiers,
    "playerIdentifiers"
  );
  const targetPlayerIdentifiers = mergeIdentifiers(
    targetPlayerId ? context.getIdentifiers(targetPlayerId) : void 0,
    options.targetPlayerIdentifiers,
    "targetPlayerIdentifiers"
  );
  const data = normalizeData(options.data);
  const event = {
    event_id: eventId,
    event_type: eventType,
    level,
    message,
    occurred_at: occurredAt.toISOString()
  };
  if (resource) event.resource = resource;
  if (playerId2) event.player_id = playerId2;
  if (targetPlayerId) event.target_player_id = targetPlayerId;
  if (playerIdentifiers) event.player_identifiers = playerIdentifiers;
  if (targetPlayerIdentifiers) {
    event.target_player_identifiers = targetPlayerIdentifiers;
  }
  const traceId = optionalString(options.traceId, "traceId", 128);
  if (traceId) event.trace_id = traceId;
  const environment = optionalString(
    options.environment ?? context.environment,
    "environment",
    64
  );
  if (environment) event.environment = environment;
  if (data) event.data = data;
  const serializedBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
  if (serializedBytes > MAX_EVENT_BYTES) {
    throw new Error("Log event exceeds the 16 KiB ingestion limit.");
  }
  return { event, serializedBytes, occurredAt: occurredAt.getTime() };
}
function optionalPlayerId(value, field) {
  if (value === void 0 || value === null) return void 0;
  return optionalString(String(value), field, 128);
}
function optionalString(value, field, maximumLength) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Log ${field} must be a non-empty string.`);
  }
  if (value.length > maximumLength) {
    throw new Error(
      `Log ${field} must be at most ${maximumLength} characters.`
    );
  }
  return value;
}
function mergeIdentifiers(discovered, explicit, field) {
  if (explicit != null && !isPlainObject(explicit)) {
    throw new Error(`Log ${field} must be an object.`);
  }
  const identifiers = {
    ...discovered ?? {},
    ...explicit ?? {}
  };
  const entries = Object.entries(identifiers);
  if (entries.length === 0) return void 0;
  if (entries.length > 16) {
    throw new Error(`Log ${field} cannot contain more than 16 identifiers.`);
  }
  for (const [key, value] of entries) {
    if (!IDENTIFIER_KEY_PATTERN.test(key)) {
      throw new Error(`Log ${field} contains an invalid identifier key.`);
    }
    if (typeof value !== "string" || !value || value.length > 256) {
      throw new Error(
        `Log ${field}.${key} must be a non-empty string up to 256 characters.`
      );
    }
  }
  return identifiers;
}
function normalizeData(value) {
  if (value === void 0 || value === null) return void 0;
  if (!isPlainObject(value)) {
    throw new Error("Log data must be an object.");
  }
  let normalized;
  try {
    normalized = JSON.parse(JSON.stringify(value));
  } catch {
    throw new Error("Log data must be JSON serializable.");
  }
  if (!isPlainObject(normalized)) throw new Error("Log data must serialize as an object.");
  return normalized;
}
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// src/server/logs/identifier-format.ts
var IDENTIFIER_KEY_PATTERN2 = /^[a-z][a-z0-9_]{0,31}$/;
var MAX_IDENTIFIER_COUNT = 16;
var MAX_IDENTIFIER_VALUE_LENGTH = 256;
function formatPlayerIdentifiers(rawIdentifiers, excluded = /* @__PURE__ */ new Set()) {
  const identifiers = {};
  for (const rawIdentifier of rawIdentifiers) {
    if (Object.keys(identifiers).length >= MAX_IDENTIFIER_COUNT) break;
    const separator = rawIdentifier.indexOf(":");
    if (separator <= 0) continue;
    const key = rawIdentifier.slice(0, separator).toLowerCase();
    const value = rawIdentifier.slice(separator + 1);
    if (!IDENTIFIER_KEY_PATTERN2.test(key) || excluded.has(key) || !value || value.length > MAX_IDENTIFIER_VALUE_LENGTH) {
      continue;
    }
    identifiers[key] = value;
  }
  return identifiers;
}

// src/server/logs/identifiers.ts
var IDENTIFIER_CACHE_TTL_MS = 5 * 60 * 1e3;
var MAX_CACHED_PLAYERS = 512;
var identifierCache = /* @__PURE__ */ new Map();
var lifecycleRegistered = false;
function getPlayerIdentifiers(playerId2, options = {}) {
  const source = normalizePlayerId(playerId2);
  const cached2 = identifierCache.get(source);
  if (!options.force && cached2 && Date.now() - cached2.capturedAt < IDENTIFIER_CACHE_TTL_MS) {
    return { ...cached2.identifiers };
  }
  const rawIdentifiers = [];
  try {
    const count = GetNumPlayerIdentifiers(source);
    for (let index = 0; index < count; index += 1) {
      const identifier = GetPlayerIdentifier(source, index);
      if (identifier) rawIdentifiers.push(identifier);
    }
  } catch {
    cacheIdentifiers(source, {});
    return {};
  }
  const identifiers = formatPlayerIdentifiers(
    rawIdentifiers,
    getExcludedPlayerIdentifiers()
  );
  cacheIdentifiers(source, identifiers);
  return { ...identifiers };
}
function clearPlayerIdentifiers(playerId2) {
  identifierCache.delete(normalizePlayerId(playerId2));
}
function movePlayerIdentifiers(previousPlayerId, nextPlayerId) {
  const previous = identifierCache.get(normalizePlayerId(previousPlayerId));
  if (!previous) return;
  identifierCache.set(normalizePlayerId(nextPlayerId), previous);
  identifierCache.delete(normalizePlayerId(previousPlayerId));
}
function registerIdentifierLifecycle() {
  if (lifecycleRegistered) return;
  lifecycleRegistered = true;
  on("playerJoining", (oldPlayerId) => {
    const playerId2 = String(global.source);
    movePlayerIdentifiers(oldPlayerId, playerId2);
    getPlayerIdentifiers(playerId2, { force: true });
  });
  on("playerDropped", () => {
    const playerId2 = String(global.source);
    setImmediate(() => clearPlayerIdentifiers(playerId2));
  });
}
function cacheIdentifiers(playerId2, identifiers) {
  if (identifierCache.size >= MAX_CACHED_PLAYERS) {
    const oldest = identifierCache.keys().next().value;
    if (oldest !== void 0) identifierCache.delete(oldest);
  }
  identifierCache.set(playerId2, {
    identifiers,
    capturedAt: Date.now()
  });
}
function normalizePlayerId(playerId2) {
  const normalized = String(playerId2).trim();
  if (!normalized || normalized.length > 128) {
    throw new Error("Player IDs must be non-empty and at most 128 characters.");
  }
  return normalized;
}

// src/server/logs/ox-inventory.ts
var POST_HOOK_MINIMUM_VERSION = [2, 47, 0];
var postHookListeners = /* @__PURE__ */ new Map();
var lifecycleRegistered2 = false;
var hooksRegistered = false;
function startOxInventoryLogging(write) {
  if (!lifecycleRegistered2) {
    lifecycleRegistered2 = true;
    on("onServerResourceStart", (resourceName) => {
      if (resourceName !== "ox_inventory") return;
      hooksRegistered = false;
      setImmediate(() => registerOxInventoryHooks(write));
    });
    on("onServerResourceStop", (resourceName) => {
      if (resourceName !== "ox_inventory") return;
      hooksRegistered = false;
      clearPostHookListeners();
    });
  }
  if (GetResourceState("ox_inventory") === "started") {
    registerOxInventoryHooks(write);
  } else {
    console.log(
      "[FiveMesh SDK] ox_inventory automatic logging is enabled and will attach when ox_inventory starts."
    );
  }
}
function registerOxInventoryHooks(write) {
  if (hooksRegistered || GetResourceState("ox_inventory") !== "started") {
    return;
  }
  try {
    const oxInventory = global.exports["ox_inventory"];
    const version = GetResourceMetadata("ox_inventory", "version", 0) || "unknown";
    const supportsPostHooks = versionAtLeast(
      version,
      POST_HOOK_MINIMUM_VERSION
    );
    registerHook(
      oxInventory,
      "buyItem",
      supportsPostHooks,
      (payload) => logPurchase(write, payload)
    );
    registerHook(
      oxInventory,
      "craftItem",
      supportsPostHooks,
      (payload) => logCraft(write, payload)
    );
    registerHook(
      oxInventory,
      "swapItems",
      supportsPostHooks,
      (payload) => logTransfer(write, payload)
    );
    registerHook(
      oxInventory,
      "usingItem",
      supportsPostHooks,
      (payload) => logUse(write, payload)
    );
    hooksRegistered = true;
    console.log(
      `[FiveMesh SDK] ox_inventory logging attached (${version}, ${supportsPostHooks ? "successful actions" : "observed attempts"}).`
    );
  } catch (error2) {
    console.error(
      `[FiveMesh SDK] Failed to attach ox_inventory logging: ${getErrorMessage3(error2)}`
    );
  }
}
function registerHook(oxInventory, eventName, supportsPostHooks, handler) {
  if (!supportsPostHooks) {
    oxInventory.registerHook(eventName, handler);
    return;
  }
  const hookId = oxInventory.registerHook(eventName, null);
  const hookEvent = String(hookId);
  const listener = (...args) => {
    const success = args[0] === true;
    const payload = args[1];
    if (!isRecord(payload)) return;
    if (success) handler(payload);
  };
  postHookListeners.set(hookEvent, listener);
  on(hookEvent, listener);
}
function logPurchase(write, payload) {
  const playerId2 = playerIdFrom(payload.source) ?? playerIdFrom(payload.toInventory);
  const itemName = displayString(payload.itemName, "item");
  const count = finiteNumber(payload.count);
  write("info", `Player ${playerId2 ?? "unknown"} purchased ${count ?? 1}x ${itemName}`, {
    eventType: "ox_inventory.item_purchased",
    playerId: playerId2,
    resource: "ox_inventory",
    data: {
      item_name: itemName,
      count,
      unit_price: finiteNumber(payload.price),
      total_price: finiteNumber(payload.totalPrice),
      currency: optionalString2(payload.currency),
      shop_type: optionalString2(payload.shopType),
      shop_id: primitiveValue(payload.shopId),
      destination_slot: finiteNumber(payload.toSlot),
      metadata: compactJsonValue2(payload.metadata)
    }
  });
}
function logCraft(write, payload) {
  const playerId2 = playerIdFrom(payload.source) ?? playerIdFrom(payload.toInventory);
  const recipe = isRecord(payload.recipe) ? payload.recipe : {};
  const itemName = displayString(recipe.name, "item");
  const count = finiteNumber(recipe.count);
  write("info", `Player ${playerId2 ?? "unknown"} crafted ${count ?? 1}x ${itemName}`, {
    eventType: "ox_inventory.item_crafted",
    playerId: playerId2,
    resource: "ox_inventory",
    data: {
      item_name: itemName,
      count,
      duration: finiteNumber(recipe.duration),
      ingredients: compactJsonValue2(recipe.ingredients),
      bench_id: primitiveValue(payload.benchId),
      bench_index: finiteNumber(payload.benchIndex),
      destination_slot: finiteNumber(payload.toSlot)
    }
  });
}
function logTransfer(write, payload) {
  const sourcePlayerId = playerIdFrom(payload.source);
  const fromPlayerId = playerIdFrom(payload.fromInventory);
  const toPlayerId = playerIdFrom(payload.toInventory);
  const targetPlayerId = [toPlayerId, fromPlayerId].find(
    (candidate) => candidate && candidate !== sourcePlayerId
  );
  const fromInventory = inventoryReference(payload.fromInventory);
  const toInventory = inventoryReference(payload.toInventory);
  if (payload.action !== "give" && JSON.stringify(fromInventory) === JSON.stringify(toInventory)) {
    return;
  }
  const fromSlot = slotSummary(payload.fromSlot);
  const toSlot = slotSummary(payload.toSlot);
  const itemName = optionalString2(fromSlot == null ? void 0 : fromSlot.name) ?? optionalString2(toSlot == null ? void 0 : toSlot.name) ?? "item";
  const count = finiteNumber(payload.count) ?? finiteNumber(fromSlot == null ? void 0 : fromSlot.count);
  write(
    "info",
    `Player ${sourcePlayerId ?? "unknown"} transferred ${count ?? 1}x ${itemName}`,
    {
      eventType: "ox_inventory.item_transferred",
      playerId: sourcePlayerId,
      targetPlayerId,
      resource: "ox_inventory",
      data: {
        action: optionalString2(payload.action),
        item_name: itemName,
        count,
        from_type: optionalString2(payload.fromType),
        to_type: optionalString2(payload.toType),
        from_inventory: fromInventory,
        to_inventory: toInventory,
        from_slot: fromSlot,
        to_slot: toSlot
      }
    }
  );
}
function logUse(write, payload) {
  const playerId2 = playerIdFrom(payload.source) ?? playerIdFrom(payload.inventoryId);
  const item = isRecord(payload.item) ? payload.item : {};
  const itemName = displayString(item.name, "item");
  write("info", `Player ${playerId2 ?? "unknown"} used ${itemName}`, {
    eventType: "ox_inventory.item_used",
    playerId: playerId2,
    resource: "ox_inventory",
    data: {
      item_name: itemName,
      item_label: optionalString2(item.label),
      slot: finiteNumber(item.slot),
      consume: finiteNumber(payload.consume),
      metadata: compactJsonValue2(item.metadata)
    }
  });
}
function playerIdFrom(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (isRecord(value)) {
    if (value.type === "player" || value.player === true || typeof value.player === "object") {
      return playerIdFrom(value.id) ?? playerIdFrom(value.owner);
    }
  }
  return void 0;
}
function inventoryReference(value) {
  if (typeof value === "string" || typeof value === "number") return value;
  if (!isRecord(value)) return null;
  return {
    id: primitiveValue(value.id),
    type: optionalString2(value.type),
    owner: primitiveValue(value.owner),
    label: optionalString2(value.label)
  };
}
function slotSummary(value) {
  if (typeof value === "number") return { slot: value };
  if (!isRecord(value)) return null;
  return {
    name: optionalString2(value.name),
    label: optionalString2(value.label),
    count: finiteNumber(value.count),
    slot: finiteNumber(value.slot),
    metadata: compactJsonValue2(value.metadata)
  };
}
function compactJsonValue2(value) {
  if (value === void 0) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= 4096) return JSON.parse(serialized);
    return {
      truncated: true,
      preview: serialized.slice(0, 4096)
    };
  } catch {
    return String(value);
  }
}
function primitiveValue(value) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
}
function optionalString2(value) {
  return typeof value === "string" && value ? value : void 0;
}
function displayString(value, fallback) {
  return optionalString2(value) ?? fallback;
}
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function clearPostHookListeners() {
  for (const [eventName, listener] of postHookListeners) {
    removeEventListener(eventName, listener);
  }
  postHookListeners.clear();
}
function versionAtLeast(version, minimum) {
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const parsed = match.slice(1, 4).map(Number);
  for (let index = 0; index < minimum.length; index += 1) {
    const current = parsed[index] ?? 0;
    const expected = minimum[index];
    if (current > expected) return true;
    if (current < expected) return false;
  }
  return true;
}
function getErrorMessage3(error2) {
  return error2 instanceof Error ? error2.message : String(error2);
}

// src/server/logs/memory-store.ts
var import_node_crypto4 = require("node:crypto");

// src/server/logs/query-request.ts
var DEFAULT_LOOKBACK_MINUTES = 6 * 60;
var MAX_LOOKBACK_MINUTES = 7 * 24 * 60;
function buildLogsQueryRequest(options, context) {
  const requestedServerId = options.serverId ?? context.serverId ?? void 0;
  const serverId = requestedServerId == null ? void 0 : requestedServerId.trim().toLowerCase();
  if (serverId !== void 0 && !/^[a-z0-9-]{3,64}$/.test(serverId)) {
    throw new Error("A valid FiveMesh CFX server ID is required.");
  }
  if (options.from && options.lookbackMinutes !== void 0) {
    throw new Error("Use either from or lookbackMinutes, not both.");
  }
  const to = parseQueryDate(options.to, "to", context.now);
  const lookbackMinutes = options.lookbackMinutes ?? context.defaultLookbackMinutes ?? DEFAULT_LOOKBACK_MINUTES;
  if (!Number.isInteger(lookbackMinutes) || lookbackMinutes < 1 || lookbackMinutes > MAX_LOOKBACK_MINUTES) {
    throw new Error(
      `lookbackMinutes must be an integer between 1 and ${MAX_LOOKBACK_MINUTES}.`
    );
  }
  const from = options.from ? parseQueryDate(options.from, "from") : new Date(to.getTime() - lookbackMinutes * 60 * 1e3);
  if (from > to) {
    throw new Error("The FiveMesh Logs query time range is invalid.");
  }
  if (to.getTime() - from.getTime() > MAX_LOOKBACK_MINUTES * 60 * 1e3) {
    throw new Error("FiveMesh Logs queries may span at most seven days.");
  }
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer between 1 and 100.");
  }
  const request = {
    from: from.toISOString(),
    to: to.toISOString(),
    limit
  };
  if (serverId !== void 0) request.serverId = serverId;
  const level = options.level ?? void 0;
  const eventType = optionalString3(options.eventType);
  const resource = optionalString3(options.resource);
  const message = optionalString3(options.message);
  const playerId2 = options.playerId == null ? void 0 : optionalString3(String(options.playerId));
  const identifier = options.identifier ?? void 0;
  const cursor = optionalString3(options.cursor);
  if (level) request.level = level;
  if (eventType) request.eventType = eventType;
  if (resource) request.resource = resource;
  if (message) request.message = message;
  if (playerId2) request.playerId = playerId2;
  if (identifier) request.identifier = identifier;
  if (cursor) request.cursor = cursor;
  return request;
}
function parseQueryDate(value, label, fallback) {
  const date = value ? new Date(value) : fallback;
  if (!date || Number.isNaN(date.getTime())) {
    throw new Error(`${label} must be a valid RFC 3339 timestamp.`);
  }
  return date;
}
function optionalString3(value) {
  const normalized = value == null ? void 0 : value.trim();
  return normalized || void 0;
}

// src/server/logs/local-history.ts
function compareHistoryKeys(a, b) {
  return a.occurredAt - b.occurredAt || (a.eventId < b.eventId ? -1 : a.eventId === b.eventId ? 0 : 1);
}
function localHistoryEvent(event, serverId) {
  const { event_id, occurred_at, event_type, message, level } = event;
  return {
    event_id,
    occurred_at,
    event_type,
    message,
    level,
    server_id: serverId,
    ingested_at: null,
    received_at: event.received_at,
    player_id: event.player_id ?? null,
    target_player_id: event.target_player_id ?? null,
    player_identifiers: event.player_identifiers ?? null,
    target_player_identifiers: event.target_player_identifiers ?? null,
    resource: event.resource ?? null,
    trace_id: event.trace_id ?? null,
    environment: event.environment ?? null,
    data: event.data ?? null
  };
}
function keyed(event) {
  return { event, key: { eventId: event.event_id, occurredAt: Date.parse(event.occurred_at) } };
}
function mergeLocalHistory(memory, memoryThrough, sqlite, limit, serverId) {
  var _a;
  const conflicts = new Set(sqlite.merge.conflicts);
  const left = memory.map(keyed).filter(({ key }) => !conflicts.has(key.eventId));
  const right = sqlite.events.map((event) => keyed(localHistoryEvent(event, serverId)));
  const sqliteThrough = sqlite.pagination.hasMore ? (_a = right.at(-1)) == null ? void 0 : _a.key : void 0;
  const through = [memoryThrough, sqliteThrough].reduce(
    (newest, key) => key && (!newest || compareHistoryKeys(key, newest) > 0) ? key : newest,
    void 0
  );
  const events = [];
  const origins = { memory: 0, sqlite: 0, deduplicated: 0 };
  let a = 0;
  let b = 0;
  let last;
  while (events.length < limit && (a < left.length || b < right.length)) {
    const m = left[a];
    const s = right[b];
    const order = !s ? 1 : !m ? -1 : compareHistoryKeys(m.key, s.key);
    const row = order > 0 ? m : s;
    if (through && compareHistoryKeys(row.key, through) < 0) break;
    if (order >= 0) a++;
    if (order <= 0) b++;
    origins[order > 0 ? "memory" : order < 0 ? "sqlite" : "deduplicated"]++;
    events.push(row.event);
    last = row.key;
  }
  const next = events.length === limit && (a < left.length || b < right.length) ? last : through;
  return { events, next, origins };
}
function historyCoverage(local, sqlite, from, lossThrough) {
  const flags = new Set(
    local.coverage.filter((flag) => flag !== "before_startup" && flag !== "age_expired")
  );
  if (from < Date.parse(sqlite.createdAt)) flags.add("before_persistence");
  if (from < Date.parse(local.retentionCutoff) && from < Date.parse(sqlite.retentionCutoff)) flags.add("age_expired");
  if (from < Date.parse(sqlite.retentionCutoff)) flags.add("persistent_retention");
  if (sqlite.capacityLossThrough && from <= Date.parse(sqlite.capacityLossThrough)) flags.add("capacity_evicted");
  if (lossThrough !== null && from <= lossThrough) flags.add("admission_dropped");
  return [...flags];
}
function historyError(code, message, status = 400) {
  return new FiveMeshApiError({ code, message, status });
}

// src/server/logs/memory-store.ts
var MINUTE_MS = 6e4;
var BLOCK_SIZE = 128;
var MAX_EVICTIONS_PER_CALL = 128;
var MAX_ROWS_PER_SLICE = 4096;
var CURSOR_LIFETIME_MS = 15 * MINUTE_MS;
var EVENT_ID2 = /^[A-Za-z0-9:_-]{8,64}$/;
function logsError(code, message, status = 400) {
  return new FiveMeshApiError({ code, message, status });
}
function lowerBound(items, before) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = lo + hi >>> 1;
    if (before(items[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
var Chronology = class {
  blocks = [];
  get oldest() {
    var _a;
    return (_a = this.blocks[0]) == null ? void 0 : _a[0];
  }
  get newest() {
    var _a;
    return (_a = this.blocks.at(-1)) == null ? void 0 : _a.at(-1);
  }
  insert(entry) {
    const index = this.newest && compareHistoryKeys(entry, this.newest) <= 0 ? this.blockFor(entry) : Math.max(0, this.blocks.length - 1);
    const block = this.blocks[index] ?? (this.blocks[index] = []);
    if (!block.length || compareHistoryKeys(block.at(-1), entry) < 0) block.push(entry);
    else block.splice(lowerBound(block, (row) => compareHistoryKeys(row, entry) < 0), 0, entry);
    if (block.length > BLOCK_SIZE) {
      this.blocks.splice(index + 1, 0, block.splice(BLOCK_SIZE / 2));
    }
  }
  removeOldest() {
    const block = this.blocks[0];
    const entry = block.shift();
    if (block.length === 0) this.blocks.splice(0, 1);
    return entry;
  }
  *ascending() {
    for (const block of this.blocks) yield* block;
  }
  *descending(key, inclusive) {
    let index = Math.min(this.blocks.length - 1, this.blockFor(key));
    if (index < 0) return;
    const block = this.blocks[index];
    const end = lowerBound(block, (entry) => {
      const order = compareHistoryKeys(entry, key);
      return order < 0 || inclusive && order === 0;
    });
    for (let row = end - 1; row >= 0; row--) yield block[row];
    while (--index >= 0) {
      const earlier = this.blocks[index];
      for (let row = earlier.length - 1; row >= 0; row--) yield earlier[row];
    }
  }
  blockFor(key) {
    return lowerBound(this.blocks, (block) => compareHistoryKeys(block.at(-1), key) < 0);
  }
};
function yieldServerTick() {
  return new Promise((resolve2) => {
    const tick = setTick(() => {
      clearTick(tick);
      resolve2();
    });
  });
}
var MemoryLogsStore = class {
  constructor(settings, serverId, now = Date.now, yieldTick = yieldServerTick) {
    this.settings = settings;
    this.serverId = serverId;
    this.now = now;
    this.yieldTick = yieldTick;
    this.initializedAt = now();
  }
  chronology = new Chronology();
  byId = /* @__PURE__ */ new Map();
  cursorKey = (0, import_node_crypto4.randomBytes)(32);
  generation = (0, import_node_crypto4.randomUUID)();
  initializedAt;
  sequence = 0;
  bytes = 0;
  activeReaders = 0;
  evicted = { age: 0, capacity: 0 };
  dropped = { age: 0, capacity: 0, duplicates: 0 };
  capacityLossThrough = null;
  admissionLossThrough = null;
  lastQuery = null;
  admit(validated, receivedAt) {
    const eventId = validated.event.event_id;
    const cutoff = this.cutoff(receivedAt);
    this.expireAt(cutoff);
    if (this.byId.has(eventId)) {
      this.dropped.duplicates++;
      return "duplicate";
    }
    const { occurredAt, serializedBytes } = validated;
    if (occurredAt < cutoff) {
      this.dropped.age++;
      this.recordAdmissionLoss(occurredAt);
      return "expired";
    }
    const key = { occurredAt, eventId };
    let removals = 0;
    let candidateBytes = this.bytes + serializedBytes;
    if (this.byId.size + 1 > this.settings.maxEvents || candidateBytes > this.settings.maxSerializedBytes) {
      for (const oldest of this.chronology.ascending()) {
        if (compareHistoryKeys(oldest, key) >= 0 || removals === MAX_EVICTIONS_PER_CALL) break;
        candidateBytes -= oldest.serializedBytes;
        removals++;
        if (this.byId.size + 1 - removals <= this.settings.maxEvents && candidateBytes <= this.settings.maxSerializedBytes) break;
      }
    }
    if (this.byId.size + 1 - removals > this.settings.maxEvents || candidateBytes > this.settings.maxSerializedBytes) {
      this.dropped.capacity++;
      this.recordAdmissionLoss(occurredAt);
      return "capacity";
    }
    for (let i = 0; i < removals; i++) this.evictOldest(cutoff);
    const entry = { ...validated, ...key, receivedAt, sequence: ++this.sequence };
    this.chronology.insert(entry);
    this.byId.set(eventId, entry);
    this.bytes += serializedBytes;
    return "stored";
  }
  expire() {
    this.expireAt(this.cutoff(this.now()));
  }
  detail(eventId) {
    if (typeof eventId !== "string" || !EVENT_ID2.test(eventId)) {
      throw logsError("LOGS_INVALID_EVENT_ID", "The local Logs event ID is invalid.");
    }
    const row = this.byId.get(eventId);
    if (!row || row.occurredAt < this.cutoff(this.now())) {
      throw logsError("LOGS_EVENT_UNAVAILABLE", "The event is outside retained local history or was never stored.", 404);
    }
    return this.project(row, false);
  }
  status() {
    var _a;
    const cutoff = this.cutoff(this.now());
    const oldest = this.chronology.oldest;
    return {
      ...this.settings,
      generation: this.generation,
      initializedAt: new Date(this.initializedAt).toISOString(),
      retentionCutoff: new Date(cutoff).toISOString(),
      oldestOccurredAt: (oldest == null ? void 0 : oldest.event.occurred_at) ?? null,
      newestOccurredAt: ((_a = this.chronology.newest) == null ? void 0 : _a.event.occurred_at) ?? null,
      eventCount: this.byId.size,
      serializedBytes: this.bytes,
      activeReaders: this.activeReaders,
      expirationPending: Boolean(oldest && oldest.occurredAt < cutoff),
      evicted: { ...this.evicted },
      dropped: { ...this.dropped },
      capacityLossThrough: isoOrNull(this.capacityLossThrough),
      admissionLossThrough: isoOrNull(this.admissionLossThrough),
      lastQuery: this.lastQuery && { ...this.lastQuery }
    };
  }
  async query(options, control, history) {
    if (this.activeReaders >= this.settings.maxReaders) {
      throw logsError("LOGS_QUERY_BUSY", "The local Logs reader limit has been reached. Try again shortly.", 429);
    }
    this.activeReaders++;
    const started2 = diagnosticStart();
    try {
      return await this.scan(options, control, history);
    } finally {
      this.activeReaders--;
      diagnosticEnd("sdk.localQueryMs", started2);
    }
  }
  async scan(options, control, history) {
    const started2 = performance.now();
    const now = this.now();
    const cursor = options.cursor == null ? void 0 : this.decode(options.cursor, now);
    const { request, targetPlayerId, summary, fingerprint } = this.normalize(options, now, cursor);
    if (cursor && cursor.fingerprint !== fingerprint) {
      throw logsError("LOGS_INVALID_CURSOR", "The local Logs cursor belongs to a different search.");
    }
    const watermark = (cursor == null ? void 0 : cursor.watermark) ?? this.sequence;
    const expires = (cursor == null ? void 0 : cursor.expires) ?? now + CURSOR_LIFETIME_MS;
    const from = Date.parse(request.from);
    const to = Date.parse(request.to);
    const matchesByPage = [];
    const metrics = { elapsedMs: 0, cpuMs: 0, maxSliceMs: 0, scanned: 0, yields: 0 };
    const matches = createPredicate(request, targetPlayerId);
    const firstKey = (cursor == null ? void 0 : cursor.key) ?? { occurredAt: to, eventId: "\uFFFF" };
    let key = firstKey;
    let lastMatch;
    let drained = false;
    let nextKey;
    let search = "complete";
    let sliceStart = started2;
    while (!drained && !nextKey) {
      if (control == null ? void 0 : control.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
      const lower = Math.max(from, this.cutoff(this.now()));
      let rows = 0;
      let sliceBudgetReached = false;
      for (const entry of this.chronology.descending(key, false)) {
        if (entry.occurredAt < lower) break;
        metrics.scanned++;
        if (entry.sequence <= watermark && matches(entry.event)) {
          if (matchesByPage.length === request.limit) {
            nextKey = lastMatch;
            break;
          }
          matchesByPage.push({ row: entry, event: this.project(entry, summary) });
          lastMatch = { occurredAt: entry.occurredAt, eventId: entry.eventId };
        }
        key = { occurredAt: entry.occurredAt, eventId: entry.eventId };
        rows++;
        const elapsed = performance.now();
        if (metrics.scanned >= this.settings.maxScanEvents || elapsed - started2 >= this.settings.queryTimeoutMs) {
          const following = this.chronology.descending(key, false).next().value;
          if (following && following.occurredAt >= lower) {
            search = metrics.scanned >= this.settings.maxScanEvents ? "scan_limit" : "time_limit";
            nextKey = key;
          }
          break;
        }
        if (rows >= MAX_ROWS_PER_SLICE || elapsed - sliceStart >= this.settings.querySliceMs) {
          sliceBudgetReached = true;
          break;
        }
      }
      const sliceMs = performance.now() - sliceStart;
      metrics.cpuMs += sliceMs;
      metrics.maxSliceMs = Math.max(metrics.maxSliceMs, sliceMs);
      drained = !sliceBudgetReached;
      if (!nextKey && !drained) {
        metrics.yields++;
        await this.yieldTick();
        sliceStart = performance.now();
        if (control == null ? void 0 : control.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
        if (sliceStart - started2 >= this.settings.queryTimeoutMs) {
          search = "time_limit";
          nextKey = key;
        }
      }
    }
    const finalSlice = performance.now();
    const cutoff = this.cutoff(this.now());
    const coverage = [];
    if (from < this.initializedAt) coverage.push("before_startup");
    if (from < cutoff) coverage.push("age_expired");
    if (this.capacityLossThrough !== null && from <= this.capacityLossThrough) coverage.push("capacity_evicted");
    if (this.admissionLossThrough !== null && from <= this.admissionLossThrough) coverage.push("admission_dropped");
    const cursorAt = (key2, storage2) => this.encode({
      key: key2,
      from: request.from,
      to: request.to,
      watermark,
      expires,
      fingerprint,
      storage: storage2
    });
    let storage = cursor == null ? void 0 : cursor.storage;
    let pageStorage = storage;
    let events = matchesByPage.filter(({ row }) => row.occurredAt >= cutoff && this.byId.get(row.eventId) === row).map(({ event }) => event);
    metrics.elapsedMs = performance.now() - started2;
    metrics.cpuMs += performance.now() - finalSlice;
    metrics.maxSliceMs = Math.max(metrics.maxSliceMs, performance.now() - sliceStart);
    this.lastQuery = { ...metrics };
    recordLogsDiagnostic("sdk.memoryScanMs", metrics.elapsedMs);
    const local = {
      version: 1,
      generation: this.generation,
      search,
      pageCursor: "",
      coverage,
      initializedAt: new Date(this.initializedAt).toISOString(),
      retentionCutoff: new Date(cutoff).toISOString(),
      metrics
    };
    if (history || storage !== void 0) {
      const result = history && storage !== false ? await history({
        ...request,
        targetPlayerId,
        projection: summary ? "summary" : "full",
        merge: {
          snapshot: storage ?? null,
          before: firstKey.eventId === "\uFFFF" ? null : [firstKey.occurredAt, firstKey.eventId],
          memory: events.map((event) => [event.event_id, Date.parse(event.occurred_at)])
        }
      }) : { success: false, code: "STORAGE_UNAVAILABLE" };
      if (control == null ? void 0 : control.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
      if (result.success) {
        const mergeStarted = diagnosticStart();
        const merged = mergeLocalHistory(events, nextKey, result.page, request.limit, this.serverId);
        events = merged.events;
        nextKey = merged.next;
        storage = pageStorage = result.page.merge.snapshot;
        local.coverage = historyCoverage(local, result.page.merge, from, result.lossThrough);
        local.retentionCutoff = new Date(Math.min(cutoff, Date.parse(result.page.merge.retentionCutoff))).toISOString();
        local.persistence = { state: "observed", origins: merged.origins };
        diagnosticEnd("sdk.mergeMs", mergeStarted);
      } else {
        if (result.code === "INVALID_CURSOR") {
          throw logsError("LOGS_STALE_CURSOR", "The SQLite database changed. Start a new search.");
        }
        local.coverage.push("persistence_unavailable");
        local.persistence = {
          state: "unavailable",
          code: result.code,
          origins: { memory: events.length, sqlite: 0, deduplicated: 0 }
        };
        if (storage) {
          local.persistence.continuationBlocked = true;
          nextKey = void 0;
        } else storage = false;
      }
    }
    local.pageCursor = cursorAt(firstKey, pageStorage);
    const nextCursor = nextKey ? cursorAt(nextKey, storage) : null;
    return {
      success: true,
      source: "local",
      events,
      pagination: {
        hasMore: nextKey !== void 0,
        nextCursor
      },
      range: { from: request.from, to: request.to },
      local
    };
  }
  normalize(options, now, cursor) {
    var _a, _b, _c, _d, _e;
    if (options.serverId !== void 0 && (typeof options.serverId !== "string" || options.serverId.trim().toLowerCase() !== this.serverId)) {
      throw logsError("LOGS_INVALID_SCOPE", "The requested server is outside the scope of the local store.");
    }
    if (options.keyProfile !== void 0) {
      throw logsError("LOGS_INVALID_SCOPE", "Key profiles apply to Cloud Logs queries.");
    }
    if (options.projection !== void 0 && options.projection !== "summary" && options.projection !== "full") {
      throw logsError("LOGS_INVALID_QUERY", "The local Logs projection is invalid.");
    }
    const { identifier, targetPlayerId, serverId: _serverId, ...base } = options;
    if (identifier && (identifier.owner !== "player" && identifier.owner !== "target" || typeof identifier.key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(identifier.key.trim()) || typeof identifier.value !== "string" || !identifier.value.trim() || identifier.value.length > 256)) {
      throw logsError("LOGS_INVALID_QUERY", "The exact identifier filter is invalid.");
    }
    const canonicalIdentifier = identifier && {
      owner: identifier.owner,
      key: identifier.key.trim(),
      value: identifier.value.trim()
    };
    let request;
    try {
      request = buildLogsQueryRequest({
        ...base,
        to: base.to ?? (cursor == null ? void 0 : cursor.to),
        from: base.from ?? (base.lookbackMinutes === void 0 ? cursor == null ? void 0 : cursor.from : void 0),
        limit: base.limit ?? this.settings.maxPageSize,
        identifier: canonicalIdentifier,
        cursor: void 0
      }, { now: new Date(now), serverId: null, defaultLookbackMinutes: this.settings.defaultQueryMinutes });
    } catch (error2) {
      throw logsError("LOGS_INVALID_QUERY", error2 instanceof Error ? error2.message : "The local Logs query is invalid.");
    }
    const target = targetPlayerId == null ? void 0 : String(targetPlayerId).trim() || void 0;
    if (request.level && !["debug", "info", "warn", "error", "fatal"].includes(request.level) || (((_a = request.eventType) == null ? void 0 : _a.length) ?? 0) > 256 || (((_b = request.resource) == null ? void 0 : _b.length) ?? 0) > 256 || (((_c = request.message) == null ? void 0 : _c.length) ?? 0) > 512 || (((_d = request.playerId) == null ? void 0 : _d.length) ?? 0) > 128 || ((target == null ? void 0 : target.length) ?? 0) > 128 || request.limit > this.settings.maxPageSize) {
      throw logsError("LOGS_INVALID_QUERY", "A local Logs filter or page size exceeds its allowed limit.");
    }
    const summary = options.projection === "summary";
    const fingerprint = (0, import_node_crypto4.createHash)("sha256").update(JSON.stringify([{ ...request, message: (_e = request.message) == null ? void 0 : _e.toLowerCase() }, target ?? null, summary])).digest("base64url");
    return { request, targetPlayerId: target, summary, fingerprint };
  }
  encode(cursor) {
    const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
    return `local1.${this.generation}.${payload}.${this.sign(payload)}`;
  }
  decode(value, now) {
    const invalid = () => logsError("LOGS_INVALID_CURSOR", "The local Logs cursor is invalid.");
    if (typeof value !== "string" || value.length > 1024) throw invalid();
    const [version, generation, payload, signature, extra] = value.split(".");
    if (version !== "local1" || !generation || !payload || !signature || extra !== void 0 || !/^[0-9a-f-]{36}$/.test(generation) || !/^[\w-]+$/.test(payload) || !/^[\w-]{43}$/.test(signature)) {
      throw invalid();
    }
    if (generation !== this.generation) {
      throw logsError("LOGS_STALE_CURSOR", "The local Logs store has restarted. Start a new search.");
    }
    if (!(0, import_node_crypto4.timingSafeEqual)(Buffer.from(signature), Buffer.from(this.sign(payload)))) throw invalid();
    const cursor = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (cursor.expires <= now) {
      throw logsError("LOGS_STALE_CURSOR", "The local Logs cursor has expired. Start a new search.");
    }
    return cursor;
  }
  sign(payload) {
    return (0, import_node_crypto4.createHmac)("sha256", this.cursorKey).update(payload).digest("base64url");
  }
  cutoff(now) {
    return now - this.settings.maxAgeMinutes * MINUTE_MS;
  }
  recordAdmissionLoss(occurredAt) {
    this.admissionLossThrough = Math.max(this.admissionLossThrough ?? -Infinity, occurredAt);
  }
  expireAt(cutoff) {
    for (let i = 0; i < MAX_EVICTIONS_PER_CALL; i++) {
      const oldest = this.chronology.oldest;
      if (!oldest || oldest.occurredAt >= cutoff) break;
      this.evictOldest(cutoff);
    }
  }
  evictOldest(cutoff) {
    const removed = this.chronology.removeOldest();
    this.byId.delete(removed.eventId);
    this.bytes -= removed.serializedBytes;
    if (removed.occurredAt < cutoff) this.evicted.age++;
    else {
      this.evicted.capacity++;
      this.capacityLossThrough = Math.max(this.capacityLossThrough ?? -Infinity, removed.occurredAt);
    }
  }
  project(entry, summary) {
    const row = entry.event;
    return {
      event_id: row.event_id,
      server_id: this.serverId,
      level: row.level,
      event_type: row.event_type,
      occurred_at: row.occurred_at,
      ingested_at: null,
      received_at: new Date(entry.receivedAt).toISOString(),
      player_id: row.player_id ?? null,
      target_player_id: row.target_player_id ?? null,
      player_identifiers: summary || !row.player_identifiers ? null : { ...row.player_identifiers },
      target_player_identifiers: summary || !row.target_player_identifiers ? null : { ...row.target_player_identifiers },
      resource: row.resource ?? null,
      trace_id: row.trace_id ?? null,
      environment: row.environment ?? null,
      message: row.message,
      data: summary || !row.data ? null : JSON.parse(JSON.stringify(row.data))
    };
  }
};
function createPredicate(query, targetPlayerId) {
  const { level, eventType, resource, playerId: playerId2, identifier, message } = query;
  const folded = message == null ? void 0 : message.toLowerCase();
  return (event) => {
    var _a;
    return (!level || event.level === level) && (!eventType || event.event_type === eventType) && (!resource || event.resource === resource) && (!playerId2 || event.player_id === playerId2 || event.target_player_id === playerId2) && (!targetPlayerId || event.target_player_id === targetPlayerId) && (!identifier || ((_a = identifier.owner === "player" ? event.player_identifiers : event.target_player_identifiers) == null ? void 0 : _a[identifier.key]) === identifier.value) && (!folded || event.message.toLowerCase().includes(folded));
  };
}
function isoOrNull(value) {
  return value === null ? null : new Date(value).toISOString();
}

// src/server/logs/persistence.ts
var import_node_crypto5 = require("node:crypto");
var import_node_perf_hooks3 = require("node:perf_hooks");

// src/server/logs/persistence-boundary.ts
var STORAGE_RESOURCE = "fivemesh-logs-storage";
var persistenceBoundary = {
  resource: STORAGE_RESOURCE,
  isStarted: () => GetResourceState(STORAGE_RESOURCE) === "started",
  invoke(name, raw, reply) {
    const storage = exports[STORAGE_RESOURCE];
    return reply ? storage[name](raw, reply) : storage[name](raw);
  }
};

// src/server/logs/persistence.ts
var RETRYABLE = /* @__PURE__ */ new Set([
  "STORAGE_BUSY",
  "STORAGE_UNAVAILABLE",
  "STORAGE_CAPACITY",
  "STORAGE_IO",
  "WORKER_EXIT",
  "WORKER_SEND_FAILED",
  "TIMEOUT",
  "STORAGE_UNREACHABLE",
  "INVALID_ACK"
]);
var UNCERTAIN = /* @__PURE__ */ new Set(["TIMEOUT", "WORKER_EXIT", "STORAGE_UNREACHABLE", "INVALID_ACK", "STORAGE_IO"]);
var QUERY_FIELDS = /* @__PURE__ */ new Set([
  "from",
  "to",
  "lookbackMinutes",
  "level",
  "eventType",
  "resource",
  "message",
  "playerId",
  "targetPlayerId",
  "identifier",
  "cursor",
  "limit",
  "projection"
]);
function fail2(code, message) {
  return { success: false, code, message };
}
function decode(raw) {
  const value = typeof raw === "string" && raw.length <= 2 * 1024 ** 2 ? JSON.parse(raw) : null;
  if ((value == null ? void 0 : value.success) === true || (value == null ? void 0 : value.success) === false && typeof value.code === "string" && typeof value.message === "string") {
    return value;
  }
  throw new Error("Invalid SQLite storage response.");
}
function receipt(result, expected) {
  const { inserted, duplicates, expired, capacity, evicted } = result;
  if (![inserted, duplicates, expired, capacity, evicted].every(
    (count) => Number.isInteger(count) && count >= 0 && count <= expected
  ) || inserted + duplicates + expired + capacity !== expected) return null;
  return { inserted, duplicates, expired, capacity, evicted };
}
var LogsPersistence = class {
  constructor(config, boundary = persistenceBoundary) {
    this.boundary = boundary;
    this.config = resolvePersistenceSettings(config);
  }
  config;
  session = (0, import_node_crypto5.randomUUID)();
  initializedAt = (/* @__PURE__ */ new Date()).toISOString();
  queue = [];
  totals = {
    inserted: 0,
    duplicates: 0,
    expired: 0,
    capacity: 0,
    evicted: 0,
    queueFull: 0,
    queueExpired: 0,
    failed: 0,
    uncertain: 0,
    retries: 0,
    shutdownDropped: 0
  };
  cancellation = /* @__PURE__ */ new Set();
  timer;
  queuedBytes = 0;
  sequence = 0;
  attempts = 0;
  retryAt = 0;
  retryBatchCount = 0;
  hadUncertainAttempt = false;
  lastProbe = 0;
  running = false;
  stopped = false;
  flushing = false;
  closing = false;
  linkState = "starting";
  linkReason = null;
  storageHealth = null;
  lastLossAt = null;
  lossThrough = null;
  lastWrite = null;
  lastWriteError = null;
  activeReads = 0;
  reads = { started: 0, busy: 0, failed: 0, timedOut: 0, peak: 0 };
  start() {
    this.timer = setInterval(() => this.pump(), this.config.queue.flushIntervalMs);
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.resourceChanged("stopped");
    this.queue.length = 0;
    this.queuedBytes = 0;
  }
  resourceChanged(state) {
    if (state === "starting") this.closing = false;
    this.linkState = state;
    this.linkReason = null;
    this.storageHealth = null;
    this.lastProbe = 0;
    for (const cancel of this.cancellation) cancel();
  }
  enqueue(event) {
    const occurredAt = Date.parse(event.occurred_at);
    if (this.closing) {
      this.totals.shutdownDropped++;
      this.recordLoss(occurredAt);
      return false;
    }
    const raw = JSON.stringify(event);
    const bytes = Buffer.byteLength(raw) + 1;
    const { maxQueuedBytes, maxQueuedEvents } = this.config.queue;
    if (this.queue.length >= maxQueuedEvents || this.queuedBytes + bytes > maxQueuedBytes) {
      this.totals.queueFull++;
      this.recordLoss(occurredAt);
      return false;
    }
    this.queue.push({ raw, bytes, at: Date.now(), sequence: ++this.sequence, occurredAt });
    this.queuedBytes += bytes;
    return true;
  }
  status() {
    return {
      success: true,
      version: 1,
      enabled: true,
      state: this.linkState,
      reason: this.linkReason,
      session: this.session,
      initializedAt: this.initializedAt,
      pendingEvents: this.queue.length,
      pendingBytes: this.queuedBytes,
      lastLossAt: this.lastLossAt,
      lastWrite: this.lastWrite,
      lastWriteError: this.lastWriteError,
      totals: { ...this.totals },
      limits: this.config,
      storage: this.storageHealth,
      reads: { ...this.reads, active: this.activeReads }
    };
  }
  probe(now) {
    var _a;
    if (now - this.lastProbe < 500) return;
    this.lastProbe = now;
    if (!this.boundary.isStarted()) {
      this.linkState = "unavailable";
      this.linkReason = "RESOURCE_NOT_STARTED";
      this.storageHealth = null;
      return;
    }
    try {
      const current = decode(this.boundary.invoke("inspectV1", ""));
      if (!current.success || current.version !== 1) throw new Error("Incompatible storage API.");
      const health = current.state === "unconfigured" ? decode(this.boundary.invoke("configureV1", JSON.stringify(this.config.storage))) : current;
      this.storageHealth = health;
      const limitsMatch = health.success && Object.entries(this.config.storage).every(
        ([key, value]) => {
          var _a2;
          return ((_a2 = health.limits) == null ? void 0 : _a2[key]) === value;
        }
      );
      if (!health.success || !limitsMatch || health.state === "ready" && ((_a = health.worker) == null ? void 0 : _a.schemaVersion) !== 1) {
        this.linkState = "incompatible";
        this.linkReason = !health.success ? health.code : !limitsMatch ? "CONFIG_MISMATCH" : "SCHEMA_INCOMPATIBLE";
        return;
      }
      this.linkState = String(health.state);
      this.linkReason = typeof health.reason === "string" ? health.reason : null;
    } catch {
      this.linkState = "incompatible";
      this.linkReason = "STORAGE_API_UNAVAILABLE";
      this.storageHealth = null;
    }
  }
  call(method, raw, waitMs) {
    const started2 = import_node_perf_hooks3.performance.now();
    return new Promise((resolve2) => {
      let settled = false;
      let dispatchMs = 0;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancellation.delete(cancel);
        const timing = result.success ? result.timing : void 0;
        const prefix = "storage." + method;
        recordLogsDiagnostic(prefix + ".sdkMs", import_node_perf_hooks3.performance.now() - started2);
        recordLogsDiagnostic(prefix + ".dispatchMs", dispatchMs);
        if (timing) {
          recordLogsDiagnostic(prefix + ".workerQueueMs", timing.workerQueueMs);
          recordLogsDiagnostic(prefix + ".dbMs", timing.dbMs);
          recordLogsDiagnostic(prefix + ".hostMs", timing.hostMs);
          recordLogsDiagnostic(prefix + ".callbackResidualMs", timing.sdkMs - timing.hostMs);
        }
        resolve2(result);
      };
      const cancel = () => finish(fail2("STORAGE_UNREACHABLE", "SQLite resource stopped during the request."));
      const timer = setTimeout(
        () => finish(fail2("TIMEOUT", "No SQLite response reached the SDK before its deadline.")),
        waitMs + 500
      );
      this.cancellation.add(cancel);
      try {
        this.boundary.invoke(method, raw, (response) => {
          if (settled) return;
          const sdkMs = import_node_perf_hooks3.performance.now() - started2;
          try {
            const result = decode(response);
            finish(result.success && result.timing && typeof result.timing === "object" ? { ...result, timing: { ...result.timing, sdkMs, dispatchMs } } : result);
          } catch {
            finish(fail2("INVALID_ACK", "SQLite returned an invalid response."));
          }
        });
        dispatchMs = import_node_perf_hooks3.performance.now() - started2;
      } catch {
        finish(fail2("STORAGE_UNREACHABLE", "Could not invoke the SQLite resource."));
      }
    });
  }
  recordLoss(occurredAt) {
    this.lastLossAt = (/* @__PURE__ */ new Date()).toISOString();
    if (occurredAt !== void 0) this.lossThrough = Math.max(this.lossThrough ?? -Infinity, occurredAt);
  }
  recordBatchLoss(count) {
    for (let index = 0; index < count; index++) this.recordLoss(this.queue[index].occurredAt);
  }
  consume(count) {
    for (const entry of this.queue.splice(0, count)) this.queuedBytes -= entry.bytes;
    this.attempts = 0;
    this.retryAt = 0;
    this.retryBatchCount = 0;
    this.hadUncertainAttempt = false;
  }
  pump() {
    if (this.stopped || this.running) return;
    const now = Date.now();
    this.probe(now);
    let expired = 0;
    while (this.queue[expired] && now - this.queue[expired].at >= this.config.queue.maxQueueAgeMs) expired++;
    if (expired) {
      expired = Math.max(expired, this.retryBatchCount);
      this.totals[this.hadUncertainAttempt ? "uncertain" : "queueExpired"] += expired;
      this.recordBatchLoss(expired);
      this.consume(expired);
    }
    if (!this.queue.length || this.linkState !== "ready" || now < this.retryAt) return;
    this.running = true;
    void this.writeBatch();
  }
  async writeBatch() {
    try {
      const count = this.retryBatchCount || Math.min(this.queue.length, this.config.storage.batchSize);
      const raw = "[" + this.queue.slice(0, count).map((entry) => entry.raw).join(",") + "]";
      this.attempts++;
      const response = await this.call("ingestV1", raw, this.config.storage.writeTimeoutMs);
      if (this.stopped) return;
      const counts = response.success ? receipt(response, count) : null;
      if (counts && response.success) {
        recordLogsDiagnostic("storage.writeEnqueueToAckMs", Date.now() - this.queue[0].at);
        for (const key of Object.keys(counts)) this.totals[key] += counts[key];
        if (counts.expired || counts.capacity || counts.evicted) this.recordLoss();
        this.lastWrite = { counts, timing: response.timing };
        this.lastWriteError = null;
        this.consume(count);
        return;
      }
      const code = response.success ? "INVALID_ACK" : response.code;
      this.lastWriteError = code;
      this.hadUncertainAttempt ||= UNCERTAIN.has(code);
      if (RETRYABLE.has(code) && this.attempts < this.config.queue.maxAttempts) {
        this.retryBatchCount = count;
        this.totals.retries++;
        this.retryAt = Date.now() + 250 * 2 ** (this.attempts - 1);
      } else {
        this.totals[this.hadUncertainAttempt ? "uncertain" : "failed"] += count;
        this.recordBatchLoss(count);
        this.consume(count);
      }
    } finally {
      this.running = false;
    }
  }
  read(method, raw) {
    this.probe(Date.now());
    if (this.linkState !== "ready") return fail2("STORAGE_UNAVAILABLE", "SQLite persistence is " + this.linkState + ".");
    if (this.activeReads >= this.config.storage.maxReaders) {
      this.reads.busy++;
      return fail2("STORAGE_BUSY", "SQLite reader limit reached.");
    }
    this.activeReads++;
    this.reads.started++;
    this.reads.peak = Math.max(this.reads.peak, this.activeReads);
    return this.call(method, raw, this.config.storage.queryTimeoutMs).then((result) => {
      if (!result.success) {
        this.reads.failed++;
        if (result.code === "TIMEOUT") this.reads.timedOut++;
        if (result.code === "STORAGE_BUSY") this.reads.busy++;
      }
      return result;
    }).finally(() => {
      this.activeReads--;
    });
  }
  query(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => !QUERY_FIELDS.has(key))) {
      return fail2("INVALID_REQUEST", "Invalid SQLite query fields.");
    }
    try {
      const request = buildLogsQueryRequest(options, {
        now: /* @__PURE__ */ new Date(),
        serverId: null,
        defaultLookbackMinutes: this.config.storage.retentionMinutes
      });
      return this.read("queryV1", JSON.stringify({
        ...request,
        targetPlayerId: options.targetPlayerId == null ? void 0 : String(options.targetPlayerId),
        projection: options.projection ?? "summary"
      }));
    } catch (error2) {
      return fail2("INVALID_REQUEST", error2 instanceof Error ? error2.message : "Invalid SQLite query.");
    }
  }
  queryHistory = async (request) => {
    var _a, _b;
    const result = await this.read("queryV1", JSON.stringify(request));
    if (!result.success) return result;
    const page = result;
    if (!Array.isArray(page.events) || page.events.length > request.limit || typeof ((_a = page.pagination) == null ? void 0 : _a.hasMore) !== "boolean" || !Array.isArray((_b = page.merge) == null ? void 0 : _b.snapshot) || !Array.isArray(page.merge.conflicts) || !Number.isFinite(Date.parse(page.merge.createdAt)) || !Number.isFinite(Date.parse(page.merge.retentionCutoff))) {
      return fail2("INVALID_ACK", "SQLite does not support unified history queries.");
    }
    return { success: true, page, lossThrough: this.lossThrough };
  };
  detail(id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9:_-]{8,64}$/.test(id)) {
      return fail2("INVALID_REQUEST", "Invalid SQLite event ID.");
    }
    return this.read("detailV1", id);
  }
  async coverage() {
    const storage = await this.read("coverageV1", "");
    return storage.success ? { ...storage, sdk: this.status() } : storage;
  }
  async flush() {
    if (this.flushing) return fail2("STORAGE_BUSY", "A SQLite flush is already pending.");
    this.flushing = true;
    const through = this.sequence;
    const deadline = Date.now() + this.config.storage.writeTimeoutMs + 1e3;
    try {
      while (this.queue[0] && this.queue[0].sequence <= through && !this.stopped && Date.now() < deadline) {
        this.pump();
        await new Promise((resolve2) => setTimeout(resolve2, Math.min(this.config.queue.flushIntervalMs, 50)));
      }
      if (this.stopped || this.queue[0] && this.queue[0].sequence <= through) {
        return fail2("TIMEOUT", "SQLite flush has unsettled events. Inspect persistence status.");
      }
      return { ...this.status(), settledThrough: through };
    } finally {
      this.flushing = false;
    }
  }
  async shutdown() {
    if (this.closing || this.flushing) return fail2("STORAGE_BUSY", "A SQLite flush or shutdown is already pending.");
    this.closing = true;
    const flushed = await this.flush();
    if (!flushed.success || this.linkState !== "ready") {
      this.closing = false;
      return flushed.success ? fail2("STORAGE_UNAVAILABLE", "SQLite persistence is " + this.linkState + ".") : flushed;
    }
    const closed = await this.call("shutdownV1", "", this.config.storage.writeTimeoutMs + 1e3);
    this.lastProbe = 0;
    this.probe(Date.now());
    return closed;
  }
};
var persistence;
var STORAGE_WARNING_DELAY_MS = 1e4;
function warnIfStorageMissing(mode) {
  const status = persistence == null ? void 0 : persistence.status();
  if (!status || status.state === "ready") return;
  const reason = status.reason ?? "unknown";
  console.warn(reason === "RESOURCE_NOT_STARTED" ? `[FiveMesh SDK] Logs ${mode} mode needs the fivemesh-logs-storage resource, which is not started. Events are only kept in a short memory buffer until it runs. Add \`ensure fivemesh-logs-storage\` and \`add_unsafe_worker_permission fivemesh-logs-storage\` to server.cfg.` : `[FiveMesh SDK] SQLite Logs storage is ${status.state} (${reason}). Events are only kept in a short memory buffer until it recovers. Run fm_logs_sdk_diagnostics for details.`);
}
function startLogsPersistence() {
  var _a;
  const mode = getLogsMode();
  if (mode !== "local" && mode !== "hybrid") return;
  const { enabled: _ignored, ...config } = getLogsPersistenceConfig();
  persistence = new LogsPersistence(config);
  persistence.start();
  const warning = setTimeout(() => warnIfStorageMissing(mode), STORAGE_WARNING_DELAY_MS);
  (_a = warning.unref) == null ? void 0 : _a.call(warning);
  on("onResourceStart", (name) => {
    if (name === persistenceBoundary.resource) persistence == null ? void 0 : persistence.resourceChanged("starting");
  });
  on("onResourceStop", (name) => {
    if (name === GetCurrentResourceName()) persistence == null ? void 0 : persistence.stop();
    else if (name === persistenceBoundary.resource) persistence == null ? void 0 : persistence.resourceChanged("stopped");
  });
}
function persistLogEvent(event) {
  if (!persistence) return false;
  const started2 = diagnosticStart();
  const queued = persistence.enqueue(event);
  diagnosticEnd("sdk.sqliteQueueAdmissionMs", started2);
  return queued;
}
async function persistenceDiagnostics() {
  if (!persistence) return { enabled: false };
  const coverage = await persistence.coverage();
  return coverage.success ? coverage : { coverage, sdk: persistence.status() };
}
function getPersistenceHistoryAccess() {
  if (!persistence) return void 0;
  const allowed = authorized("fivemesh.logs.query") || authorized("fivemesh.logs.persistence");
  return {
    retentionMinutes: persistence.status().limits.storage.retentionMinutes,
    query: allowed ? persistence.queryHistory : void 0,
    detail: allowed ? async (id) => {
      const result = await persistence.detail(id);
      return result.success ? { success: true, event: result.event } : result;
    } : void 0
  };
}
function authorized(permission) {
  const caller = GetInvokingResource();
  return caller && IsPrincipalAceAllowed("resource." + caller, permission);
}
function withLogsPersistence(handler, { showDisabled = false, permission = "fivemesh.logs.persistence" } = {}) {
  return () => {
    if (!authorized(permission)) return fail2("FORBIDDEN", "The calling resource needs " + permission + ".");
    if (!persistence) return showDisabled ? { success: true, version: 1, enabled: false, state: "disabled" } : fail2("STORAGE_DISABLED", "SQLite persistence is disabled.");
    return handler(persistence);
  };
}
function withLogsPersistenceArg(handler) {
  return (arg) => withLogsPersistence((store) => handler(store, arg))();
}

// src/server/logs/txadmin.ts
var TXADMIN_EVENTS = [
  "announcement",
  "serverShuttingDown",
  "scheduledRestart",
  "scheduledRestartSkipped",
  "playerBanned",
  "playerDirectMessage",
  "playerHealed",
  "playerKicked",
  "playerWarned",
  "whitelistPlayer",
  "whitelistPreApproval",
  "whitelistRequest",
  "actionRevoked",
  "adminAuth",
  "adminsUpdated",
  "configChanged",
  "consoleCommand"
];
var registered = false;
function startTxAdminLogging(write) {
  if (registered) return;
  registered = true;
  for (const eventName of TXADMIN_EVENTS) {
    on(`txAdmin:events:${eventName}`, (eventData) => {
      try {
        const log = buildTxAdminLog(
          eventName,
          eventData,
          getExcludedPlayerIdentifiers()
        );
        if (log) write(log.level, log.message, log.options);
      } catch (error2) {
        console.error(
          `[FiveMesh SDK] txAdmin event "${eventName}" was skipped: ${getErrorMessage4(error2)}`
        );
      }
    });
  }
  console.log("[FiveMesh SDK] txAdmin automatic logging attached.");
}
function buildTxAdminLog(eventName, eventData, excludedIdentifiers = /* @__PURE__ */ new Set()) {
  const data = isRecord2(eventData) ? eventData : {};
  const baseData = {
    event_source: "txadmin"
  };
  switch (eventName) {
    case "announcement": {
      const author = displayString2(data.author, "txAdmin");
      const announcement = displayString2(data.message, "Announcement");
      return txAdminLog(
        "info",
        `txAdmin announcement from ${author}: ${announcement}`,
        "txadmin.announcement",
        {
          ...baseData,
          author,
          message: optionalString4(data.message)
        }
      );
    }
    case "serverShuttingDown": {
      const author = displayString2(data.author, "txAdmin");
      return txAdminLog(
        "warn",
        `Server shutdown initiated by ${author}`,
        "txadmin.server.shutting_down",
        {
          ...baseData,
          author,
          delay_ms: finiteNumber2(data.delay),
          message: optionalString4(data.message)
        }
      );
    }
    case "scheduledRestart": {
      const secondsRemaining = finiteNumber2(data.secondsRemaining);
      return txAdminLog(
        "warn",
        secondsRemaining === void 0 ? "Scheduled server restart approaching" : `Scheduled server restart in ${formatDuration(secondsRemaining)}`,
        "txadmin.server.scheduled_restart",
        {
          ...baseData,
          seconds_remaining: secondsRemaining,
          translated_message: optionalString4(data.translatedMessage)
        }
      );
    }
    case "scheduledRestartSkipped": {
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "info",
        `Scheduled server restart skipped by ${author}`,
        "txadmin.server.scheduled_restart_skipped",
        {
          ...baseData,
          author,
          seconds_remaining: finiteNumber2(data.secondsRemaining),
          temporary: optionalBoolean(data.temporary)
        }
      );
    }
    case "playerBanned": {
      const targetPlayerId = playerId(data.targetNetId);
      const targetName = displayString2(
        data.targetName,
        targetPlayerId ? `player ${targetPlayerId}` : "identifiers"
      );
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "warn",
        `${targetName} was banned by ${author}`,
        "txadmin.player.banned",
        {
          ...baseData,
          action_id: primitiveValue2(data.actionId),
          author,
          duration_input: optionalString4(data.durationInput),
          duration_translated: optionalString4(data.durationTranslated),
          expiration: primitiveValue2(data.expiration),
          hardware_identifier_count: arrayLength(data.targetHwids),
          kick_message: optionalString4(data.kickMessage),
          reason: optionalString4(data.reason),
          target_name: targetName
        },
        {
          targetPlayerId,
          targetPlayerIdentifiers: identifiersFrom(
            data.targetIds,
            excludedIdentifiers
          )
        }
      );
    }
    case "playerDirectMessage": {
      const targetPlayerId = playerId(data.target);
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "info",
        `${author} sent a direct message to player ${targetPlayerId ?? "unknown"}`,
        "txadmin.player.direct_message",
        {
          ...baseData,
          author,
          message: optionalString4(data.message)
        },
        { targetPlayerId }
      );
    }
    case "playerHealed": {
      const targetPlayerId = playerId(data.target);
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "info",
        targetPlayerId ? `Player ${targetPlayerId} was healed by ${author}` : `All players were healed by ${author}`,
        "txadmin.player.healed",
        {
          ...baseData,
          author,
          all_players: targetPlayerId === void 0
        },
        { targetPlayerId }
      );
    }
    case "playerKicked": {
      const targetPlayerId = playerId(data.target);
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "warn",
        targetPlayerId ? `Player ${targetPlayerId} was kicked by ${author}` : `All players were kicked by ${author}`,
        "txadmin.player.kicked",
        {
          ...baseData,
          all_players: targetPlayerId === void 0,
          author,
          drop_message: optionalString4(data.dropMessage),
          reason: optionalString4(data.reason)
        },
        { targetPlayerId }
      );
    }
    case "playerWarned": {
      const targetPlayerId = playerId(data.targetNetId);
      const targetName = displayString2(
        data.targetName,
        targetPlayerId ? `player ${targetPlayerId}` : "offline player"
      );
      const author = displayString2(data.author, "txAdmin admin");
      return txAdminLog(
        "warn",
        `${targetName} was warned by ${author}`,
        "txadmin.player.warned",
        {
          ...baseData,
          action_id: primitiveValue2(data.actionId),
          author,
          reason: optionalString4(data.reason),
          target_name: targetName
        },
        {
          targetPlayerId,
          targetPlayerIdentifiers: identifiersFrom(
            data.targetIds,
            excludedIdentifiers
          )
        }
      );
    }
    case "whitelistPlayer": {
      const action = displayString2(data.action, "updated");
      const playerName = displayString2(data.playerName, "Player");
      const adminName = displayString2(data.adminName, "txAdmin admin");
      return txAdminLog(
        "info",
        `${playerName} whitelist access was ${action} by ${adminName}`,
        "txadmin.whitelist.player_updated",
        {
          ...baseData,
          action,
          admin_name: adminName,
          player_name: playerName
        },
        {
          targetPlayerIdentifiers: licenseIdentifier(
            data.license,
            excludedIdentifiers
          )
        }
      );
    }
    case "whitelistPreApproval": {
      const action = displayString2(data.action, "updated");
      const adminName = displayString2(data.adminName, "txAdmin admin");
      return txAdminLog(
        "info",
        `Whitelist pre-approval was ${action} by ${adminName}`,
        "txadmin.whitelist.preapproval_updated",
        {
          ...baseData,
          action,
          admin_name: adminName,
          player_name: optionalString4(data.playerName)
        },
        {
          targetPlayerIdentifiers: identifiersFrom(
            [data.identifier],
            excludedIdentifiers
          )
        }
      );
    }
    case "whitelistRequest": {
      const action = displayString2(data.action, "updated");
      const playerName = displayString2(data.playerName, "Whitelist request");
      return txAdminLog(
        "info",
        `${playerName} was ${action}`,
        "txadmin.whitelist.request_updated",
        {
          ...baseData,
          action,
          admin_name: optionalString4(data.adminName),
          player_name: optionalString4(data.playerName),
          request_id: primitiveValue2(data.requestId)
        },
        {
          targetPlayerIdentifiers: licenseIdentifier(
            data.license,
            excludedIdentifiers
          )
        }
      );
    }
    case "actionRevoked": {
      const actionType = displayString2(data.actionType, "action");
      const playerName = displayString2(data.playerName, "player");
      const revokedBy = displayString2(data.revokedBy, "txAdmin admin");
      return txAdminLog(
        "info",
        `${actionType} for ${playerName} was revoked by ${revokedBy}`,
        "txadmin.action.revoked",
        {
          ...baseData,
          action_author: optionalString4(data.actionAuthor),
          action_id: primitiveValue2(data.actionId),
          action_reason: optionalString4(data.actionReason),
          action_type: actionType,
          hardware_identifier_count: arrayLength(data.playerHwids),
          player_name: optionalString4(data.playerName),
          revoked_by: revokedBy
        },
        {
          targetPlayerIdentifiers: identifiersFrom(
            data.playerIds,
            excludedIdentifiers
          )
        }
      );
    }
    case "adminAuth": {
      const playerIdValue = playerId(data.netid);
      const authenticated = data.isAdmin === true;
      const username = displayString2(data.username, "Admin");
      return txAdminLog(
        "info",
        playerIdValue ? `${username} ${authenticated ? "authenticated" : "lost authentication"} in game` : "All txAdmin in-game authentications were revoked",
        "txadmin.admin.auth_changed",
        {
          ...baseData,
          all_admins: playerIdValue === void 0,
          is_admin: authenticated,
          username: optionalString4(data.username)
        },
        { playerId: playerIdValue }
      );
    }
    case "adminsUpdated": {
      return txAdminLog(
        "info",
        "txAdmin administrator configuration was updated",
        "txadmin.admins.updated",
        {
          ...baseData,
          online_admin_count: arrayLength(eventData)
        }
      );
    }
    case "configChanged": {
      return txAdminLog(
        "info",
        "txAdmin server configuration changed",
        "txadmin.config.changed",
        baseData
      );
    }
    case "consoleCommand": {
      const author = displayString2(data.author, "txAdmin admin");
      const command = commandSummary(data.command);
      return txAdminLog(
        "info",
        `${author} executed the ${command.name ?? "unknown"} console command`,
        "txadmin.console.command",
        {
          ...baseData,
          arguments_redacted: command.argumentsRedacted,
          author,
          channel: optionalString4(data.channel),
          command_name: command.name
        }
      );
    }
    default:
      return null;
  }
}
function txAdminLog(level, message, eventType, data, player = {}) {
  return {
    level,
    message: truncate(message, 2048),
    options: {
      eventType,
      resource: "txadmin",
      data,
      ...player
    }
  };
}
function identifiersFrom(value, excludedIdentifiers) {
  const values = Array.isArray(value) ? value : [];
  const identifiers = formatPlayerIdentifiers(
    values.filter((entry) => typeof entry === "string"),
    excludedIdentifiers
  );
  return Object.keys(identifiers).length > 0 ? identifiers : void 0;
}
function licenseIdentifier(value, excludedIdentifiers) {
  if (excludedIdentifiers.has("license")) return void 0;
  const license = optionalString4(value, 256);
  if (!license) return void 0;
  const normalized = license.startsWith("license:") ? license.slice("license:".length) : license;
  if (!normalized) return void 0;
  return {
    license: normalized
  };
}
function playerId(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) >= 0) {
    return value;
  }
  return void 0;
}
function commandSummary(value) {
  var _a;
  const command = (_a = optionalString4(value, 2048)) == null ? void 0 : _a.trim();
  if (!command) return { argumentsRedacted: false };
  const separator = command.search(/[\s=]/);
  return {
    argumentsRedacted: separator >= 0,
    name: truncate(separator >= 0 ? command.slice(0, separator) : command, 128)
  };
}
function formatDuration(seconds) {
  if (seconds >= 60 && seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}
function optionalString4(value, maximumLength = 1024) {
  return typeof value === "string" && value.trim() ? truncate(value, maximumLength) : void 0;
}
function displayString2(value, fallback) {
  return optionalString4(value, 256) ?? fallback;
}
function optionalBoolean(value) {
  return typeof value === "boolean" ? value : void 0;
}
function finiteNumber2(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function primitiveValue2(value) {
  if (typeof value === "string") return truncate(value, 1024);
  return typeof value === "number" || typeof value === "boolean" ? value : null;
}
function arrayLength(value) {
  return Array.isArray(value) ? value.length : 0;
}
function truncate(value, maximumLength) {
  return value.length <= maximumLength ? value : `${value.slice(0, Math.max(0, maximumLength - 1))}\u2026`;
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function getErrorMessage4(error2) {
  return error2 instanceof Error ? error2.message : String(error2);
}

// src/server/logs/logger.ts
var transport = null;
var localStore = null;
var retentionTimer;
var started = false;
function queueLog(level, message, options = {}) {
  var _a;
  const admittedAt = diagnosticStart();
  if (!isRecord3(options)) {
    throw new Error("Log options must be an object.");
  }
  const mode = getLogsMode();
  if (mode === "disabled") {
    throw new FiveMeshApiError({ code: "LOGS_DISABLED", status: 503, message: "FiveMesh Logs is disabled." });
  }
  if (mode === "cloud") assertCloudWrite();
  const now = /* @__PURE__ */ new Date();
  const builderStarted = diagnosticStart();
  const validated = buildValidatedLogEvent(level, message, options, {
    eventId: options.eventId ?? (0, import_node_crypto6.randomUUID)(),
    environment: getLogsEnvironment(),
    getIdentifiers: options.capturePlayerIdentifiers === false ? () => ({}) : getPlayerIdentifiers,
    now,
    resource: options.resource || GetInvokingResource() || GetCurrentResourceName()
  });
  diagnosticEnd("sdk.eventBuilderMs", builderStarted);
  const destinations = {};
  let pendingEvents = 0;
  if (mode === "hybrid" || mode === "local") {
    const memoryStarted = diagnosticStart();
    destinations.local = { status: getLocalLogsStore().admit(validated, now.getTime()) };
    diagnosticEnd("sdk.memoryAdmissionMs", memoryStarted);
  }
  if (mode === "cloud") {
    pendingEvents = getTransport().enqueue(validated.event);
  } else if (mode === "hybrid") {
    try {
      assertCloudWrite();
      if (getCloudWriteValidationEnabled()) checkValidationAdmission(validated.event);
      pendingEvents = getTransport().enqueue(validated.event);
      destinations.cloud = { status: "queued" };
    } catch (error2) {
      pendingEvents = (transport == null ? void 0 : transport.pendingEvents) ?? 0;
      destinations.cloud = {
        status: "rejected",
        code: error2 instanceof FiveMeshApiError ? error2.code : "LOGS_CLOUD_REJECTED"
      };
    }
  }
  const queuedForPersistence = persistLogEvent(validated.event);
  diagnosticEnd("sdk.logAdmissionMs", admittedAt);
  if (destinations.local && destinations.local.status !== "stored" && destinations.local.status !== "duplicate" && ((_a = destinations.cloud) == null ? void 0 : _a.status) !== "queued" && !queuedForPersistence) {
    throw new FiveMeshApiError({
      code: "LOGS_NOT_ADMITTED",
      status: 503,
      message: "No Logs destination admitted the event.",
      details: destinations
    });
  }
  return {
    success: true,
    queued: true,
    eventId: validated.event.event_id,
    pendingEvents,
    ...mode !== "cloud" && { destinations }
  };
}
function queueLocalLog(level, message, options) {
  if (getLogsMode() !== "local") {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE",
      status: 503,
      message: "This export requires local-only Logs mode."
    });
  }
  return queueLog(level, message, options);
}
function queueHybridLog(level, message, options) {
  if (getLogsMode() !== "hybrid") {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE",
      status: 503,
      message: "This export requires hybrid Logs mode."
    });
  }
  return queueLog(level, message, options);
}
function debug(message, options = {}) {
  return queueLog("debug", message, options);
}
function info(message, options = {}) {
  return queueLog("info", message, options);
}
function warn(message, options = {}) {
  return queueLog("warn", message, options);
}
function error(message, options = {}) {
  return queueLog("error", message, options);
}
function fatal(message, options = {}) {
  return queueLog("fatal", message, options);
}
function flushLogs() {
  const mode = getLogsMode();
  if (mode === "disabled") {
    throw new FiveMeshApiError({ code: "LOGS_DISABLED", status: 503, message: "FiveMesh Logs is disabled." });
  }
  if (mode === "local") {
    return Promise.resolve({ success: true, acceptedEvents: 0, batches: 0, pendingEvents: 0 });
  }
  assertCloudWrite();
  return getTransport().flush();
}
function getLogsCloudWriteStatus() {
  const caller = GetInvokingResource();
  if (!caller || !IsPrincipalAceAllowed("resource." + caller, "fivemesh.logs.diagnostics")) {
    return { success: false, code: "FORBIDDEN" };
  }
  return {
    success: true,
    ...cloudValidationStatus(),
    ...(transport == null ? void 0 : transport.status()) ?? {
      acceptedEvents: 0,
      acceptedBatches: 0,
      failedBatches: 0,
      droppedEvents: 0,
      lastHttpStatus: null,
      pendingEvents: 0
    }
  };
}
function getLocalLogsStore() {
  const mode = getLogsMode();
  if (mode !== "local" && mode !== "hybrid") {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE",
      status: 503,
      message: "Local Logs storage is unavailable."
    });
  }
  localStore ??= new MemoryLogsStore(getLocalLogsSettings(), getLocalLogsServerId());
  return localStore;
}
function getLogsCapabilities() {
  const mode = getLogsMode();
  const persistence2 = getPersistenceHistoryAccess();
  return {
    version: 1,
    mode,
    offline: getOfflineEnabled(),
    defaultSource: mode === "disabled" ? null : mode,
    sources: mode === "disabled" ? [] : mode === "hybrid" ? ["hybrid", "local", "cloud"] : [mode],
    ...mode === "hybrid" && { hybridRecentMinutes: getHybridRecentMinutes() },
    local: mode === "local" || mode === "hybrid" ? getLocalLogsStore().status() : null,
    ...(persistence2 == null ? void 0 : persistence2.query) && { localHistory: { asyncDetail: true, retentionMinutes: persistence2.retentionMinutes } }
  };
}
function assertCloudWrite() {
  assertLogsWriteConfig();
  getLogsServerId();
}
function startLogsFeature() {
  if (started) return;
  started = true;
  const mode = getLogsMode();
  if (mode === "disabled") return;
  if (mode === "local" || mode === "hybrid") {
    const store = getLocalLogsStore();
    retentionTimer = setInterval(() => store.expire(), 100);
    console.log(`[FiveMesh SDK] Local Logs ready (${mode} mode, in memory).`);
  }
  const integrations = getLogsIntegrations();
  const automatic = integrations.fivem;
  const baseEvents = integrations.baseevents;
  const oxInventory = integrations.ox_inventory;
  const txAdmin = integrations.txadmin;
  const anyAutomatic = automatic || baseEvents || oxInventory || txAdmin;
  registerIdentifierLifecycle();
  if (anyAutomatic && mode === "cloud") {
    assertCloudWrite();
    getTransport().start();
  } else if (mode === "hybrid") {
    try {
      assertCloudWrite();
    } catch {
      console.warn("[FiveMesh SDK] Hybrid Cloud Logs is unavailable. Check the Cloud write key and server ID.");
    }
  }
  const writeAutomatic = createAutomaticWriter();
  if (automatic || baseEvents) {
    startAutomaticLogging(writeAutomatic, {
      baseEvents,
      core: automatic
    });
  }
  if (oxInventory) {
    startOxInventoryLogging(writeAutomatic);
  }
  if (txAdmin) {
    startTxAdminLogging(writeAutomatic);
  }
  on("onResourceStop", (resourceName) => {
    if (resourceName !== GetCurrentResourceName()) return;
    clearInterval(retentionTimer);
    if (!transport) return;
    void transport.close().catch((closeError) => {
      console.error(
        `[FiveMesh SDK] Final Logs flush failed: ${getErrorMessage5(closeError)}`
      );
    });
  });
  if (anyAutomatic) {
    console.log(
      `[FiveMesh SDK] Logs ready. FiveM: ${onOff(automatic)}; baseevents: ${onOff(baseEvents)}; ox_inventory: ${onOff(oxInventory)}; txAdmin: ${onOff(txAdmin)}.`
    );
  }
}
var SKIPPED_REPORT_INTERVAL_MS = 3e4;
function createAutomaticWriter(enqueue = queueLog, report = (message) => console.error(message), now = Date.now) {
  const suppressed = /* @__PURE__ */ new Map();
  return (level, message, options) => {
    try {
      enqueue(level, message, options);
    } catch (logError) {
      const eventType = options.eventType ?? "log";
      const reason = getErrorMessage5(logError);
      const key = `${eventType} | ${reason}`;
      const entry = suppressed.get(key);
      const at = now();
      if (entry && at - entry.reportedAt < SKIPPED_REPORT_INTERVAL_MS) {
        entry.count += 1;
        return;
      }
      const repeats = (entry == null ? void 0 : entry.count) ?? 0;
      if (suppressed.size >= 256 && !entry) suppressed.clear();
      suppressed.set(key, { count: 0, reportedAt: at });
      report(
        `[FiveMesh SDK] Automatic log "${eventType}" was skipped: ${reason}` + (repeats > 0 ? ` (${repeats} more since the last report)` : "")
      );
    }
  };
}
function onOff(value) {
  return value ? "on" : "off";
}
function getTransport() {
  transport ??= new LogsTransport({
    batchSize: getLogsBatchSize(),
    flushIntervalMs: getLogsFlushIntervalMs(),
    ...getCloudWriteValidationEnabled() && { sendBatch: sendValidationBatch, stopOnFailure: true }
  });
  return transport;
}
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function getErrorMessage5(logError) {
  return logError instanceof Error ? logError.message : String(logError);
}

// src/server/logs/hybrid-query.ts
var import_node_crypto7 = require("node:crypto");
var cursorKey = (0, import_node_crypto7.randomBytes)(32);
var MAX_CURSOR_LENGTH = 4096;
var CURSOR_TTL_MS = 15 * 6e4;
function sign(payload) {
  return (0, import_node_crypto7.createHmac)("sha256", cursorKey).update(payload).digest("base64url");
}
function encode(cursor) {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `hybrid2.${payload}.${sign(payload)}`;
}
function decode2(value, now) {
  const invalid = () => historyError("LOGS_INVALID_CURSOR", "The Hybrid cursor is invalid.");
  if (typeof value !== "string" || value.length > MAX_CURSOR_LENGTH) throw invalid();
  const [version, payload, signature, extra] = value.split(".");
  if (version !== "hybrid2" || !payload || !/^[\w-]+$/.test(payload) || !signature || !/^[\w-]{43}$/.test(signature) || extra !== void 0) throw invalid();
  if (!(0, import_node_crypto7.timingSafeEqual)(Buffer.from(signature), Buffer.from(sign(payload)))) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid cursor changed or the SDK restarted. Start a new search.");
  }
  const state = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (!state || typeof state.from !== "string" || typeof state.to !== "string" || !(Date.parse(state.from) <= Date.parse(state.to)) || !Number.isSafeInteger(state.cutoff) || !Number.isSafeInteger(state.expires) || !/^[\w-]{43}$/.test(state.binding) || state.phase !== "local" && state.phase !== "cloud" || state.cursor !== null && (typeof state.cursor !== "string" || !state.cursor.length || state.cursor.length > (state.phase === "local" ? 1024 : 2048)) || state.fill !== void 0 && (state.phase !== "cloud" || !Number.isInteger(state.fill) || state.fill < 1 || state.fill > 100) || state.serverId !== void 0 && !/^[a-z0-9-]{3,64}$/.test(state.serverId)) throw invalid();
  if (state.expires <= now) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid cursor expired. Start a new search.");
  }
  return state;
}
function normalize(options, now, cursor) {
  var _a, _b, _c, _d;
  const invalid = () => historyError("LOGS_INVALID_QUERY", "A Hybrid Logs filter or page size is invalid.");
  const settings = getLocalLogsSettings();
  if (options.serverId != null || options.keyProfile != null || options.targetPlayerId != null) {
    throw historyError("LOGS_INVALID_QUERY", "Hybrid uses the configured server and key. Use Local for exact target ID.");
  }
  if (options.projection != null && options.projection !== "summary" && options.projection !== "full") throw invalid();
  const identifier = options.identifier;
  if (identifier != null && (identifier.owner !== "player" && identifier.owner !== "target" || typeof identifier.key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(identifier.key.trim()) || typeof identifier.value !== "string" || !identifier.value.trim() || identifier.value.length > 256)) throw invalid();
  const request = buildLogsQueryRequest({
    ...options,
    from: options.from ?? (options.lookbackMinutes === void 0 ? cursor == null ? void 0 : cursor.from : void 0),
    to: options.to ?? (cursor == null ? void 0 : cursor.to),
    limit: options.limit ?? settings.maxPageSize,
    cursor: void 0,
    identifier: identifier == null ? void 0 : {
      owner: identifier.owner,
      key: identifier.key.trim(),
      value: identifier.value.trim()
    }
  }, { now: new Date(now), serverId: null, defaultLookbackMinutes: settings.defaultQueryMinutes });
  if (request.level && !["debug", "info", "warn", "error", "fatal"].includes(request.level) || (((_a = request.eventType) == null ? void 0 : _a.length) ?? 0) > 256 || (((_b = request.resource) == null ? void 0 : _b.length) ?? 0) > 256 || (((_c = request.message) == null ? void 0 : _c.length) ?? 0) > 512 || (((_d = request.playerId) == null ? void 0 : _d.length) ?? 0) > 128 || request.limit > settings.maxPageSize || Date.parse(request.to) > now + 5 * 6e4) throw invalid();
  return request;
}
async function queryHybrid(options, readLocal, signal, caller) {
  var _a, _b;
  const now = Date.now();
  const previous = options.cursor == null ? void 0 : decode2(options.cursor, now);
  const scope = configuredCloudScope();
  const request = normalize(options, now, previous);
  const { from, to, limit } = request;
  const range = { from, to };
  const binding = (0, import_node_crypto7.createHash)("sha256").update(JSON.stringify([caller, scope.fingerprint, request, options.projection ?? "full"])).digest("base64url");
  if (previous && previous.binding !== binding) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid search or Cloud configuration changed. Start a new search.");
  }
  const cutoff = (previous == null ? void 0 : previous.cutoff) ?? now - getHybridRecentMinutes() * 6e4;
  const hasHistory = Date.parse(from) < cutoff;
  const state = previous ?? {
    ...range,
    cutoff,
    expires: now + CURSOR_TTL_MS,
    binding,
    cursor: null,
    phase: Date.parse(to) >= cutoff ? "local" : "cloud"
  };
  const hybrid = {
    version: 2,
    cutoff: new Date(cutoff).toISOString(),
    phase: state.phase,
    pageCursor: encode(state),
    historical: hasHistory ? "available" : "outside_range"
  };
  const result = (events, nextCursor) => ({
    success: true,
    source: "hybrid",
    range,
    events,
    hybrid,
    pagination: { hasMore: nextCursor !== null, nextCursor }
  });
  if (state.phase === "local") {
    const local = await readLocal({
      ...request,
      from: new Date(Math.max(Date.parse(from), cutoff)).toISOString(),
      cursor: state.cursor ?? void 0,
      projection: options.projection ?? void 0
    });
    signal.throwIfAborted();
    hybrid.pageCursor = encode({ ...state, cursor: local.local.pageCursor });
    let next = local.pagination.nextCursor;
    if (next) {
      next = encode({ ...state, cursor: next });
    } else if (hasHistory && !((_b = (_a = local.local) == null ? void 0 : _a.persistence) == null ? void 0 : _b.continuationBlocked)) {
      const fill = limit - local.events.length;
      if (fill > 0) hybrid.historical = "pending";
      next = encode({ ...state, phase: "cloud", cursor: null, ...fill > 0 && { fill } });
    }
    return {
      ...result(local.events.map((row) => ({ ...row, server_id: scope.serverId ?? row.server_id, origin: "local" })), next),
      local: local.local
    };
  }
  try {
    const { page, serverId } = await queryHybridCloud({
      ...request,
      to: new Date(Math.min(Date.parse(to), cutoff - 1)).toISOString(),
      serverId: state.serverId ?? scope.serverId ?? void 0,
      cursor: state.cursor ?? void 0,
      limit: state.fill ?? limit
    }, scope, signal);
    hybrid.historical = "observed";
    hybrid.cloud = { state: "observed", range: page.range, retentionClipped: Date.parse(page.range.from) > Date.parse(from) };
    const next = page.pagination.nextCursor;
    return { ...result(
      page.events.map((row) => ({ ...row, origin: "cloud" })),
      next ? encode({ ...state, cursor: next, fill: void 0, serverId }) : null
    ), requestId: page.requestId };
  } catch (error2) {
    signal.throwIfAborted();
    hybrid.historical = "failed";
    hybrid.cloud = { state: "failed", code: cloudFailureCode(error2) };
    return result([], null);
  }
}
function cloudFailureCode(error2) {
  if (!(error2 instanceof FiveMeshApiError)) return "LOGS_CLOUD_UNREACHABLE";
  if (error2.code === "LOGS_STALE_CURSOR") return error2.code;
  switch (error2.status) {
    case 401:
      return "LOGS_CLOUD_CREDENTIALS";
    case 403:
    case 404:
      return "LOGS_CLOUD_ACCESS_DENIED";
    case 429:
      return "LOGS_CLOUD_BUSY";
    case 504:
      return "LOGS_CLOUD_TIMEOUT";
    case 400:
      return /cursor/i.test(error2.message) ? "LOGS_STALE_CURSOR" : "LOGS_CLOUD_RANGE_REJECTED";
    default:
      return error2.code === "LOGS_CLOUD_INVALID_RESPONSE" || error2.code === "LOGS_CLOUD_RESPONSE_LIMIT" ? error2.code : "LOGS_CLOUD_UNAVAILABLE";
  }
}

// src/server/logs/query.ts
var activeQueries = /* @__PURE__ */ new Map();
var REQUEST_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
function tokenKey(token) {
  if (typeof token !== "string" || !REQUEST_TOKEN.test(token)) {
    throw new FiveMeshApiError({
      code: "LOGS_INVALID_QUERY",
      status: 400,
      message: "The Logs request token is invalid."
    });
  }
  return `${GetInvokingResource() || GetCurrentResourceName()}:${token}`;
}
function cancelLocalLogsQuery(token) {
  const running = activeQueries.get(tokenKey(token));
  if (running && !running.signal.aborted) {
    running.abort(historyError("LOGS_QUERY_CANCELLED", "The Logs search was cancelled."));
    recordLogsDiagnostic("sdk.queryCancelled", 1);
  }
  return running !== void 0;
}
async function queryLogs(options = {}) {
  const mode = getLogsMode();
  const source = options.source ?? mode;
  if (mode === "disabled" || source !== "local" && source !== "cloud" && source !== "hybrid" || mode !== "hybrid" && source !== mode || source !== "local" && getOfflineEnabled()) {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE",
      status: 503,
      message: "The requested Logs source is unavailable in the configured Logs mode."
    });
  }
  const controller = new AbortController();
  const key = options.requestToken == null ? void 0 : tokenKey(options.requestToken);
  if (key !== void 0) {
    if (activeQueries.has(key) || activeQueries.size >= getLocalLogsSettings().maxReaders) {
      throw new FiveMeshApiError({
        code: "LOGS_QUERY_BUSY",
        status: 429,
        message: "Too many active Logs requests."
      });
    }
    activeQueries.set(key, controller);
  }
  try {
    if (source === "cloud") return await readCloud(options, controller.signal);
    const control = { get cancelled() {
      return controller.signal.aborted;
    } };
    const readLocal = (query) => {
      const persistence2 = getPersistenceHistoryAccess();
      const forbidden = async () => ({ success: false, code: "FORBIDDEN" });
      return getLocalLogsStore().query(query, control, persistence2 && (persistence2.query ?? forbidden));
    };
    if (source === "hybrid") {
      return await queryHybrid(options, readLocal, controller.signal, GetInvokingResource() || GetCurrentResourceName());
    }
    return await readLocal(options);
  } finally {
    if (key !== void 0) activeQueries.delete(key);
  }
}
async function readCloud(options, signal) {
  if (options.targetPlayerId != null || options.projection != null) {
    throw new FiveMeshApiError({
      code: "LOGS_INVALID_QUERY",
      status: 400,
      message: "Cloud Logs does not support exact target filtering or list projections."
    });
  }
  const body = buildLogsQueryRequest(options, { now: /* @__PURE__ */ new Date(), serverId: getLogsServerId() });
  return queryExplicitCloud(body, options.keyProfile, signal);
}
function getLocalLogsEvent(eventId) {
  return { success: true, source: "local", event: getLocalLogsStore().detail(eventId) };
}
async function getLocalLogsEventAsync(eventId) {
  var _a;
  const storage = (_a = getPersistenceHistoryAccess()) == null ? void 0 : _a.detail;
  let memory;
  try {
    memory = getLocalLogsEvent(eventId);
  } catch (error2) {
    if (!(error2 instanceof FiveMeshApiError) || error2.code !== "LOGS_EVENT_UNAVAILABLE" || !storage) throw error2;
  }
  if (!storage) return memory;
  const result = await storage(eventId);
  if (result.success && result.event) {
    return {
      success: true,
      source: "local",
      event: localHistoryEvent(result.event, getLocalLogsServerId())
    };
  }
  if (memory) return memory;
  if (!result.success) throw historyError("LOGS_HISTORY_UNAVAILABLE", "SQLite history is temporarily unavailable.", 503);
  throw historyError("LOGS_EVENT_UNAVAILABLE", "The event is outside retained local history or was never stored.", 404);
}

// src/server/identity.ts
async function whoami() {
  const { success: _success, requestId: _requestId, error: _error, ...identity } = await requestJson(getApiBaseUrl(), "/whoami", {
    timeoutMs: 1e4
  });
  void _success;
  void _requestId;
  void _error;
  return {
    allowedMimeTypes: identity.allowedMimeTypes ?? null,
    keyId: identity.keyId ?? "unknown",
    credentialType: identity.credentialType ?? "developer",
    organization: identity.organization ?? { id: "unknown", name: null },
    permissions: identity.permissions ?? {},
    restrictions: identity.restrictions ?? { allowedPrefixes: [], deniedPrefixes: [] },
    server: identity.server ?? null
  };
}
function describePermissions(identity, service) {
  const actions = identity.permissions[service];
  return Array.isArray(actions) && actions.length ? actions.join(", ") : "none";
}
async function logApiKeyIdentity() {
  let identity;
  try {
    identity = await whoami();
  } catch (error2) {
    if (error2 instanceof FiveMeshApiError) {
      console.error(
        `[FiveMesh SDK] API key check failed: ${error2.message} (code=${error2.code} requestId=${error2.requestId ?? "unknown"}). Verify the key in the FiveMesh dashboard and that it is enabled.`
      );
      return;
    }
    console.error(
      `[FiveMesh SDK] API key check failed: the FiveMesh API is unreachable (${error2 instanceof Error ? error2.message : String(error2)}).`
    );
    return;
  }
  const organization = identity.organization.name ? `${identity.organization.name} (${identity.organization.id})` : identity.organization.id;
  let configuredServerId;
  try {
    configuredServerId = getLogsServerId();
  } catch {
    console.warn("[FiveMesh SDK] The configured Cloud Logs server ID is invalid.");
    return;
  }
  if (!identity.server) {
    if (configuredServerId) {
      console.warn(
        `[FiveMesh SDK] API key is global to ${organization}; Logs features use FIVEMESH_SERVER_ID "${configuredServerId}".`
      );
      return;
    }
    console.error(
      `[FiveMesh SDK] API key is global to ${organization} and no server is configured. Logs ingestion and queries need \`set FIVEMESH_SERVER_ID "your-cfx-server-id"\`, or a key that is specific to this server.`
    );
    return;
  }
  if (configuredServerId && identity.server.cfxId && configuredServerId !== identity.server.cfxId) {
    console.warn(
      `[FiveMesh SDK] API key is bound to server "${identity.server.cfxId}" but FIVEMESH_SERVER_ID is "${configuredServerId}". The binding wins; requests for another server are refused.`
    );
  }
  const server = identity.server.name ? `${identity.server.name} (${identity.server.id})` : identity.server.id;
  console.log(
    `[FiveMesh SDK] API key ready. Organization: ${organization}. Server: ${server}. Logs: ${describePermissions(identity, "logs")}. CDN: ${describePermissions(identity, "cdn")}.`
  );
}

// src/server/rpc.ts
function registerRpc(eventName, handler) {
  onNet(eventName, (responseEvent, payload) => {
    const playerSource = global.source;
    Promise.resolve().then(() => handler(playerSource, payload)).then((data) => {
      emitNet(responseEvent, playerSource, {
        success: true,
        data
      });
    }).catch((error2) => {
      emitNet(responseEvent, playerSource, {
        success: false,
        error: getErrorMessage(error2)
      });
    });
  });
}

// src/server/screenshots.ts
function ensureScreenshotBasic() {
  const screenshot = exports["screenshot-basic"];
  if (!(screenshot == null ? void 0 : screenshot.requestClientScreenshot)) {
    throw new Error(
      "screenshot-basic is required for FiveMesh screenshot exports."
    );
  }
  return screenshot;
}
function takeServerImage(playerSource, metadata, options = {}, timeoutMs = 15e3) {
  assertNetworkEnabled();
  getApiKey(options.keyProfile);
  const screenshot = ensureScreenshotBasic();
  const encoding = options.encoding ?? "webp";
  const quality = options.quality ?? 0.82;
  return new Promise((resolve2, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      settled = true;
      reject(new Error(`Screenshot capture timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    screenshot.requestClientScreenshot(
      playerSource,
      { encoding, quality },
      (error2, data) => {
        if (settled) return;
        if (error2) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(error2));
          return;
        }
        uploadImage(data, metadata, {
          ...options,
          filename: options.filename ?? `screenshot.${encoding}`
        }).then((response) => {
          settled = true;
          clearTimeout(timeout);
          resolve2(response);
        }).catch((uploadError) => {
          settled = true;
          clearTimeout(timeout);
          reject(uploadError);
        });
      }
    );
  });
}
function uploadImageData(payload) {
  return uploadImage(payload.data, payload.metadata, payload.options);
}
function takeImageFromRpc(playerSource, payload = {}) {
  return takeServerImage(playerSource, payload.metadata, payload.options);
}

// src/server/version-check.ts
var LATEST_RELEASE_URL = "https://api.github.com/repos/FiveMesh/sdk/releases/latest";
var REQUEST_TIMEOUT_MS2 = 1e4;
function compareVersions(left, right) {
  const parse = (value) => {
    const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i);
    if (!match) return null;
    return {
      core: match.slice(1, 4).map(Number),
      prerelease: match[4] ? match[4].split(".") : []
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index] - b.core[index];
    if (difference !== 0) return Math.sign(difference);
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === void 0) return -1;
    if (y === void 0) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return Math.sign(difference);
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
async function checkForUpdate(currentVersion, fetchLatest = fetchLatestRelease) {
  let latest;
  try {
    latest = await fetchLatest();
  } catch (error2) {
    return {
      status: "unknown",
      reason: error2 instanceof Error ? error2.message : String(error2)
    };
  }
  const comparison = compareVersions(latest.version, currentVersion);
  if (comparison === null) {
    return {
      status: "unknown",
      reason: `cannot compare "${currentVersion}" with "${latest.version}"`
    };
  }
  return comparison > 0 ? { status: "update-available", current: currentVersion, latest } : { status: "up-to-date", current: currentVersion };
}
async function fetchLatestRelease() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS2);
  try {
    const response = await fetch(LATEST_RELEASE_URL, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "fivemesh-sdk-version-check"
      },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`GitHub responded with HTTP ${response.status}`);
    const payload = await response.json();
    if (typeof payload.tag_name !== "string") {
      throw new Error("GitHub returned no release tag");
    }
    return {
      version: payload.tag_name,
      url: typeof payload.html_url === "string" ? payload.html_url : "https://github.com/FiveMesh/sdk/releases/latest"
    };
  } finally {
    clearTimeout(timeout);
  }
}
function startVersionCheck(options) {
  const current = GetResourceMetadata(GetCurrentResourceName(), "version", 0) || "";
  void checkForUpdate(current).then((result) => {
    if (result.status === "update-available") {
      console.warn(
        `[FiveMesh SDK] Update available: ${result.current} -> ${result.latest.version.replace(/^v/i, "")}. Download: ${result.latest.url}`
      );
    } else if (options.debug) {
      console.log(
        result.status === "up-to-date" ? `[FiveMesh SDK] Version ${result.current} is up to date.` : `[FiveMesh SDK] Version check skipped: ${result.reason}.`
      );
    }
  }).catch(() => void 0);
}

// src/shared/exports.ts
function toExportFailure(error2) {
  const apiError = error2;
  const failure = {
    success: false,
    error: {
      code: typeof (apiError == null ? void 0 : apiError.code) === "string" ? apiError.code : "SDK_EXPORT_FAILED",
      message: getErrorMessage(error2)
    }
  };
  if (typeof (apiError == null ? void 0 : apiError.requestId) === "string") {
    failure.requestId = apiError.requestId;
  }
  if ((apiError == null ? void 0 : apiError.details) !== void 0) {
    failure.error.details = apiError.details;
  } else if (typeof (apiError == null ? void 0 : apiError.status) === "number") {
    failure.error.details = { status: apiError.status };
  }
  return failure;
}
function reportExportFailure(name, error2) {
  var _a, _b;
  const failure = toExportFailure(error2);
  const request = failure.requestId ? ` requestId=${failure.requestId}` : "";
  console.error(
    `[FiveMesh SDK] Export "${name}" failed: ${(_a = failure.error) == null ? void 0 : _a.message} (code=${(_b = failure.error) == null ? void 0 : _b.code}${request})`
  );
  return failure;
}
function wrapExport(name, handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error2) {
      return reportExportFailure(name, error2);
    }
  };
}
function wrapSyncExport(name, handler) {
  return (...args) => {
    try {
      return handler(...args);
    } catch (error2) {
      return reportExportFailure(name, error2);
    }
  };
}

// src/server/client-uploads.ts
var MAX_CLIENT_IMAGE_DATA_LENGTH = 10 * 1024 * 1024;
var MIN_CLIENT_UPLOAD_INTERVAL_MS = 1e3;
function sanitizeClientUploadOptions(options) {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return void 0;
  }
  const { keyProfile: _keyProfile, ...safe } = options;
  void _keyProfile;
  return safe;
}
function assertClientImageData(data) {
  if (typeof data !== "string" || !data) {
    throw new Error("Image data must be a non-empty string.");
  }
  if (data.length > MAX_CLIENT_IMAGE_DATA_LENGTH) {
    throw new Error("Image data exceeds the client upload limit.");
  }
}
function createClientRequestGate(minimumIntervalMs = MIN_CLIENT_UPLOAD_INTERVAL_MS, now = Date.now) {
  const inFlight = /* @__PURE__ */ new Set();
  const lastStartedAt = /* @__PURE__ */ new Map();
  return async function run(playerId2, task) {
    const key = String(playerId2);
    const startedAt = now();
    const previous = lastStartedAt.get(key);
    if (inFlight.has(key) || previous !== void 0 && startedAt - previous < minimumIntervalMs) {
      throw new Error("Too many FiveMesh upload requests; try again shortly.");
    }
    if (lastStartedAt.size >= 4096) lastStartedAt.clear();
    inFlight.add(key);
    lastStartedAt.set(key, startedAt);
    try {
      return await task();
    } finally {
      inFlight.delete(key);
    }
  };
}

// src/server/index.ts
try {
  assertRequiredConfig();
} catch (error2) {
  console.error(
    `[FiveMesh SDK] Configuration check failed: ${error2 instanceof Error ? error2.message : String(error2)}`
  );
  throw error2;
}
for (const notice of describeConfigSources()) {
  const line = `[FiveMesh SDK] ${notice.message}`;
  if (notice.level === "warn") console.warn(line);
  else console.log(line);
}
var clientUploadGate = createClientRequestGate();
registerRpc(
  "fivemesh:sdk:takeImage",
  (source, payload) => clientUploadGate(
    source,
    () => takeImageFromRpc(source, {
      metadata: payload == null ? void 0 : payload.metadata,
      options: sanitizeClientUploadOptions(payload == null ? void 0 : payload.options)
    })
  )
);
registerRpc("fivemesh:sdk:uploadImageData", (source, payload) => {
  assertClientImageData(payload == null ? void 0 : payload.data);
  return clientUploadGate(
    source,
    () => uploadImageData({
      data: payload.data,
      metadata: payload.metadata,
      options: sanitizeClientUploadOptions(payload.options)
    })
  );
});
startLogsFeature();
startLogsPersistence();
startLogsDiagnostics(async () => ({
  memory: getLogsCapabilities().local,
  persistence: await persistenceDiagnostics()
}));
exports("listObjects", wrapExport("listObjects", listObjects));
exports("uploadFile", wrapExport("uploadFile", uploadFile));
exports("uploadImage", wrapExport("uploadImage", uploadImage));
exports("bulkUpload", wrapExport("bulkUpload", bulkUpload));
exports("deleteObject", wrapExport("deleteObject", deleteObject));
exports("bulkDelete", wrapExport("bulkDelete", bulkDelete));
exports("purgeObjects", wrapExport("purgeObjects", purgeObjects));
exports("createPresignedUrl", wrapExport("createPresignedUrl", createPresignedUrl));
exports(
  "uploadWithPresignedUrl",
  wrapExport("uploadWithPresignedUrl", uploadWithPresignedUrl)
);
exports("takeServerImage", wrapExport("takeServerImage", takeServerImage));
exports("log", wrapExport("log", queueLog));
exports("logLocal", wrapSyncExport("logLocal", queueLocalLog));
exports("logHybrid", wrapSyncExport("logHybrid", queueHybridLog));
exports("debug", wrapExport("debug", debug));
exports("info", wrapExport("info", info));
exports("warn", wrapExport("warn", warn));
exports("error", wrapExport("error", error));
exports("fatal", wrapExport("fatal", fatal));
exports("flushLogs", wrapExport("flushLogs", flushLogs));
exports("queryLogs", wrapExport("queryLogs", queryLogs));
exports("getLogsCapabilities", getLogsCapabilities);
exports("getLogsCloudWriteStatusV1", getLogsCloudWriteStatus);
exports("armLogsCloudWriteValidationV1", wrapExport("armLogsCloudWriteValidationV1", armCloudWriteValidation));
exports("getLogsCloudQueryScope", () => configuredCloudScope().fingerprint);
exports("getLocalLogsEvent", wrapSyncExport("getLocalLogsEvent", getLocalLogsEvent));
exports("getLocalLogsEventAsync", wrapExport("getLocalLogsEventAsync", getLocalLogsEventAsync));
exports("cancelLocalLogsQuery", cancelLocalLogsQuery);
exports("getLogsPersistenceStatusV1", withLogsPersistence((store) => store.status(), { showDisabled: true }));
exports("flushLogsPersistenceV1", withLogsPersistence((store) => store.flush()));
exports("queryLogsPersistenceV1", withLogsPersistenceArg((store, options) => store.query(options)));
exports("getLogsPersistenceEventV1", withLogsPersistenceArg((store, id) => store.detail(id)));
exports("getLogsPersistenceCoverageV1", withLogsPersistence((store) => store.coverage()));
exports("getLogsDiagnosticsV1", withLogsPersistence(() => logsDiagnostics(), { permission: "fivemesh.logs.diagnostics" }));
exports("shutdownLogsPersistenceV1", withLogsPersistence(
  (store) => store.shutdown(),
  { permission: "fivemesh.logs.persistence.admin" }
));
exports("whoami", wrapExport("whoami", whoami));
if (shouldCheckApiKeyIdentity()) void logApiKeyIdentity();
if (getVersionCheckEnabled()) startVersionCheck({ debug: getDebugEnabled() });
if (getDebugEnabled()) {
  console.log(`[FiveMesh SDK] Ready. API base URL: ${getApiBaseUrl()}`);
} else {
  console.log("[FiveMesh SDK] Ready.");
}

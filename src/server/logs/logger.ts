import { randomUUID } from "node:crypto";

import {
  assertLogsWriteConfig,
  getCloudWriteValidationEnabled,
  getLocalLogsServerId,
  getLocalLogsSettings,
  getHybridRecentMinutes,
  getLogsBatchSize,
  getLogsEnvironment,
  getLogsFlushIntervalMs,
  getLogsIntegrations,
  getLogsMode,
  getLogsServerId,
  getOfflineEnabled,
} from "../config";
import { FiveMeshApiError } from "../../shared/errors";
import type { LogsCapabilities } from "../../shared/types";
import { startAutomaticLogging } from "./automatic";
import { checkValidationAdmission, cloudValidationStatus, sendValidationBatch } from "./cloud-write-validation";
import { diagnosticEnd, diagnosticStart } from "./diagnostics";
import { buildValidatedLogEvent } from "./event";
import {
  getPlayerIdentifiers,
  registerIdentifierLifecycle,
} from "./identifiers";
import { startOxInventoryLogging } from "./ox-inventory";
import { MemoryLogsStore, type LocalLogsStore } from "./memory-store";
import { getPersistenceHistoryAccess, persistLogEvent } from "./persistence";
import { startTxAdminLogging } from "./txadmin";
import { LogsTransport } from "./transport";
import type {
  FlushLogsResponse,
  LogLevel,
  LogOptions,
  QueueLogResponse,
} from "./types";

let transport: LogsTransport | null = null;
let localStore: LocalLogsStore | null = null;
let retentionTimer: ReturnType<typeof setInterval> | undefined;
let started = false;

export function queueLog(
  level: LogLevel,
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  const admittedAt = diagnosticStart();
  if (!isRecord(options)) {
    throw new Error("Log options must be an object.");
  }

  const mode = getLogsMode();
  if (mode === "disabled") {
    throw new FiveMeshApiError({ code: "LOGS_DISABLED", status: 503, message: "FiveMesh Logs is disabled." });
  }
  if (mode === "cloud") assertCloudWrite();
  const now = new Date();
  const builderStarted = diagnosticStart();
  const validated = buildValidatedLogEvent(level, message, options, {
    eventId: options.eventId ?? randomUUID(),
    environment: getLogsEnvironment(),
    getIdentifiers: options.capturePlayerIdentifiers === false ? () => ({}) : getPlayerIdentifiers,
    now,
    resource:
      options.resource ||
      GetInvokingResource() ||
      GetCurrentResourceName(),
  });
  diagnosticEnd("sdk.eventBuilderMs", builderStarted);
  const destinations: NonNullable<QueueLogResponse["destinations"]> = {};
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
    } catch (error) {
      pendingEvents = transport?.pendingEvents ?? 0;
      destinations.cloud = {
        status: "rejected",
        code: error instanceof FiveMeshApiError ? error.code : "LOGS_CLOUD_REJECTED",
      };
    }
  }
  const queuedForPersistence = persistLogEvent(validated.event);
  diagnosticEnd("sdk.logAdmissionMs", admittedAt);
  if (destinations.local && destinations.local.status !== "stored" && destinations.local.status !== "duplicate" &&
      destinations.cloud?.status !== "queued" && !queuedForPersistence) {
    throw new FiveMeshApiError({
      code: "LOGS_NOT_ADMITTED", status: 503, message: "No Logs destination admitted the event.",
      details: destinations,
    });
  }
  return {
    success: true,
    queued: true,
    eventId: validated.event.event_id,
    pendingEvents,
    ...(mode !== "cloud" && { destinations }),
  };
}

export function queueLocalLog(level: LogLevel, message: string, options?: LogOptions): QueueLogResponse {
  if (getLogsMode() !== "local") {
    throw new FiveMeshApiError({ code: "LOGS_SOURCE_UNAVAILABLE", status: 503,
      message: "This export requires local-only Logs mode." });
  }
  return queueLog(level, message, options);
}

export function queueHybridLog(level: LogLevel, message: string, options?: LogOptions): QueueLogResponse {
  if (getLogsMode() !== "hybrid") {
    throw new FiveMeshApiError({ code: "LOGS_SOURCE_UNAVAILABLE", status: 503,
      message: "This export requires hybrid Logs mode." });
  }
  return queueLog(level, message, options);
}

export function debug(
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  return queueLog("debug", message, options);
}

export function info(
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  return queueLog("info", message, options);
}

export function warn(
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  return queueLog("warn", message, options);
}

export function error(
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  return queueLog("error", message, options);
}

export function fatal(
  message: string,
  options: LogOptions = {},
): QueueLogResponse {
  return queueLog("fatal", message, options);
}

export function flushLogs(): Promise<FlushLogsResponse> {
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

export function getLogsCloudWriteStatus() {
  const caller = GetInvokingResource();
  if (!caller || !IsPrincipalAceAllowed("resource." + caller, "fivemesh.logs.diagnostics")) {
    return { success: false as const, code: "FORBIDDEN" };
  }
  return {
    success: true as const, ...cloudValidationStatus(),
    ...(transport?.status() ?? { acceptedEvents: 0, acceptedBatches: 0, failedBatches: 0,
      droppedEvents: 0, lastHttpStatus: null, pendingEvents: 0 }),
  };
}

export function getLocalLogsStore(): LocalLogsStore {
  const mode = getLogsMode();
  if (mode !== "local" && mode !== "hybrid") {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE", status: 503, message: "Local Logs storage is unavailable.",
    });
  }
  localStore ??= new MemoryLogsStore(getLocalLogsSettings(), getLocalLogsServerId());
  return localStore;
}

export function getLogsCapabilities(): LogsCapabilities {
  const mode = getLogsMode();
  const persistence = getPersistenceHistoryAccess();
  return {
    version: 1,
    mode,
    offline: getOfflineEnabled(),
    defaultSource: mode === "disabled" ? null : mode,
    sources: mode === "disabled" ? [] : mode === "hybrid"
      ? ["hybrid", "local", "cloud"] : [mode],
    ...(mode === "hybrid" && { hybridRecentMinutes: getHybridRecentMinutes() }),
    local: mode === "local" || mode === "hybrid" ? getLocalLogsStore().status() : null,
    ...(persistence?.query && { localHistory: { asyncDetail: true, retentionMinutes: persistence.retentionMinutes } }),
  };
}

function assertCloudWrite(): void {
  assertLogsWriteConfig();
  getLogsServerId();
}

export function startLogsFeature(): void {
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
      core: automatic,
    });
  }
  if (oxInventory) {
    startOxInventoryLogging(writeAutomatic);
  }
  if (txAdmin) {
    startTxAdminLogging(writeAutomatic);
  }

  on("onResourceStop", (resourceName: string) => {
    if (resourceName !== GetCurrentResourceName()) return;
    clearInterval(retentionTimer);
    if (!transport) return;
    void transport.close().catch((closeError) => {
      console.error(
        `[FiveMesh SDK] Final Logs flush failed: ${getErrorMessage(closeError)}`,
      );
    });
  });

  if (anyAutomatic) {
    console.log(
      `[FiveMesh SDK] Logs ready. FiveM: ${onOff(automatic)}; baseevents: ${onOff(baseEvents)}; ox_inventory: ${onOff(oxInventory)}; txAdmin: ${onOff(txAdmin)}.`,
    );
  }
}

const SKIPPED_REPORT_INTERVAL_MS = 30_000;

/**
 * Automatic integrations must never throw into the event that triggered them.
 * Skipped events are reported at most once per interval per reason, so an
 * unreachable Logs API or a full queue cannot flood the server console.
 */
export function createAutomaticWriter(
  enqueue: typeof queueLog = queueLog,
  report: (message: string) => void = (message) => console.error(message),
  now: () => number = Date.now,
) {
  const suppressed = new Map<string, { count: number; reportedAt: number }>();

  return (level: LogLevel, message: string, options: LogOptions): void => {
    try {
      enqueue(level, message, options);
    } catch (logError) {
      const eventType = options.eventType ?? "log";
      const reason = getErrorMessage(logError);
      const key = `${eventType} | ${reason}`;
      const entry = suppressed.get(key);
      const at = now();
      if (entry && at - entry.reportedAt < SKIPPED_REPORT_INTERVAL_MS) {
        entry.count += 1;
        return;
      }
      const repeats = entry?.count ?? 0;
      if (suppressed.size >= 256 && !entry) suppressed.clear();
      suppressed.set(key, { count: 0, reportedAt: at });
      report(
        `[FiveMesh SDK] Automatic log "${eventType}" was skipped: ${reason}` +
          (repeats > 0 ? ` (${repeats} more since the last report)` : ""),
      );
    }
  };
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function getTransport(): LogsTransport {
  transport ??= new LogsTransport({
    batchSize: getLogsBatchSize(),
    flushIntervalMs: getLogsFlushIntervalMs(),
    ...(getCloudWriteValidationEnabled() && { sendBatch: sendValidationBatch, stopOnFailure: true }),
  });
  return transport;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrorMessage(logError: unknown): string {
  return logError instanceof Error ? logError.message : String(logError);
}

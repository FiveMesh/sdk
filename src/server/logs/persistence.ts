import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { getLogsMode, getLogsPersistenceConfig } from "../config";
import type { LogsEvent as QueryEvent, QueryLogsOptions } from "../../shared/types";
import type { HistoryPage, HistoryRequest, ReadHistory } from "./local-history";
import { diagnosticEnd, diagnosticStart, recordLogsDiagnostic } from "./diagnostics";
import { buildLogsQueryRequest } from "./query-request";
import { persistenceBoundary } from "./persistence-boundary";
import { resolvePersistenceSettings, type PersistenceConfig } from "./persistence-settings";
import type { LogsEvent } from "./types";

type Failure = { success: false; code: string; message: string };
type Receipt = { inserted: number; duplicates: number; expired: number; capacity: number; evicted: number };
type Queued = { raw: string; bytes: number; at: number; sequence: number; occurredAt: number };
type WireResult = { success: true; [key: string]: unknown } | Failure;

const RETRYABLE = new Set([
  "STORAGE_BUSY", "STORAGE_UNAVAILABLE", "STORAGE_CAPACITY", "STORAGE_IO",
  "WORKER_EXIT", "WORKER_SEND_FAILED", "TIMEOUT", "STORAGE_UNREACHABLE", "INVALID_ACK",
]);
const UNCERTAIN = new Set(["TIMEOUT", "WORKER_EXIT", "STORAGE_UNREACHABLE", "INVALID_ACK", "STORAGE_IO"]);
const QUERY_FIELDS = new Set([
  "from", "to", "lookbackMinutes", "level", "eventType", "resource", "message", "playerId",
  "targetPlayerId", "identifier", "cursor", "limit", "projection",
]);

function fail(code: string, message: string): Failure {
  return { success: false, code, message };
}

function decode(raw: unknown): WireResult {
  const value = typeof raw === "string" && raw.length <= 2 * 1024 ** 2 ? JSON.parse(raw) : null;
  if (value?.success === true ||
      (value?.success === false && typeof value.code === "string" && typeof value.message === "string")) {
    return value;
  }
  throw new Error("Invalid SQLite storage response.");
}

function receipt(result: Record<string, unknown>, expected: number): Receipt | null {
  const { inserted, duplicates, expired, capacity, evicted } = result as Receipt;
  if (![inserted, duplicates, expired, capacity, evicted].every(
    (count) => Number.isInteger(count) && count >= 0 && count <= expected,
  ) || inserted + duplicates + expired + capacity !== expected) return null;
  return { inserted, duplicates, expired, capacity, evicted };
}

export class LogsPersistence {
  private readonly config;
  private readonly session = randomUUID();
  private readonly initializedAt = new Date().toISOString();
  private readonly queue: Queued[] = [];
  private readonly totals = { inserted: 0, duplicates: 0, expired: 0, capacity: 0, evicted: 0,
    queueFull: 0, queueExpired: 0, failed: 0, uncertain: 0, retries: 0, shutdownDropped: 0 };
  private readonly cancellation = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  private queuedBytes = 0;
  private sequence = 0;
  private attempts = 0;
  private retryAt = 0;
  private retryBatchCount = 0;
  private hadUncertainAttempt = false;
  private lastProbe = 0;
  private running = false;
  private stopped = false;
  private flushing = false;
  private closing = false;
  private linkState = "starting";
  private linkReason: string | null = null;
  private storageHealth: WireResult | null = null;
  private lastLossAt: string | null = null;
  private lossThrough: number | null = null;
  private lastWrite: { counts: Receipt; timing: unknown } | null = null;
  private lastWriteError: string | null = null;
  private activeReads = 0;
  private readonly reads = { started: 0, busy: 0, failed: 0, timedOut: 0, peak: 0 };

  constructor(config: PersistenceConfig, private readonly boundary = persistenceBoundary) {
    this.config = resolvePersistenceSettings(config);
  }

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

  resourceChanged(state: "stopped" | "starting") {
    if (state === "starting") this.closing = false;
    this.linkState = state;
    this.linkReason = null;
    this.storageHealth = null;
    this.lastProbe = 0;
    for (const cancel of this.cancellation) cancel();
  }

  enqueue(event: LogsEvent) {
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
    return { success: true as const, version: 1, enabled: true, state: this.linkState, reason: this.linkReason,
      session: this.session, initializedAt: this.initializedAt, pendingEvents: this.queue.length,
      pendingBytes: this.queuedBytes, lastLossAt: this.lastLossAt, lastWrite: this.lastWrite,
      lastWriteError: this.lastWriteError, totals: { ...this.totals },
      limits: this.config, storage: this.storageHealth, reads: { ...this.reads, active: this.activeReads } };
  }

  private probe(now: number) {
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
      const health = current.state === "unconfigured"
        ? decode(this.boundary.invoke("configureV1", JSON.stringify(this.config.storage)))
        : current;
      this.storageHealth = health;
      const limitsMatch = health.success && Object.entries(this.config.storage).every(
        ([key, value]) => (health.limits as Record<string, unknown> | null)?.[key] === value,
      );
      if (!health.success || !limitsMatch || (health.state === "ready" &&
          (health.worker as { schemaVersion?: number } | null)?.schemaVersion !== 1)) {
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

  private call(method: string, raw: string, waitMs: number): Promise<WireResult> {
    const started = performance.now();
    return new Promise((resolve) => {
      let settled = false;
      let dispatchMs = 0;
      const finish = (result: WireResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancellation.delete(cancel);
        const timing = result.success ? result.timing as Record<string, number> | undefined : undefined;
        const prefix = "storage." + method;
        recordLogsDiagnostic(prefix + ".sdkMs", performance.now() - started);
        recordLogsDiagnostic(prefix + ".dispatchMs", dispatchMs);
        if (timing) {
          recordLogsDiagnostic(prefix + ".workerQueueMs", timing.workerQueueMs!);
          recordLogsDiagnostic(prefix + ".dbMs", timing.dbMs!);
          recordLogsDiagnostic(prefix + ".hostMs", timing.hostMs!);
          recordLogsDiagnostic(prefix + ".callbackResidualMs", timing.sdkMs! - timing.hostMs!);
        }
        resolve(result);
      };
      const cancel = () => finish(fail("STORAGE_UNREACHABLE", "SQLite resource stopped during the request."));
      const timer = setTimeout(
        () => finish(fail("TIMEOUT", "No SQLite response reached the SDK before its deadline.")), waitMs + 500,
      );
      this.cancellation.add(cancel);
      try {
        this.boundary.invoke(method, raw, (response) => {
          if (settled) return;
          const sdkMs = performance.now() - started;
          try {
            const result = decode(response);
            finish(result.success && result.timing && typeof result.timing === "object"
              ? { ...result, timing: { ...result.timing, sdkMs, dispatchMs } } : result);
          } catch {
            finish(fail("INVALID_ACK", "SQLite returned an invalid response."));
          }
        });
        dispatchMs = performance.now() - started;
      } catch {
        finish(fail("STORAGE_UNREACHABLE", "Could not invoke the SQLite resource."));
      }
    });
  }

  private recordLoss(occurredAt?: number) {
    this.lastLossAt = new Date().toISOString();
    if (occurredAt !== undefined) this.lossThrough = Math.max(this.lossThrough ?? -Infinity, occurredAt);
  }

  private recordBatchLoss(count: number) {
    for (let index = 0; index < count; index++) this.recordLoss(this.queue[index]!.occurredAt);
  }

  private consume(count: number) {
    for (const entry of this.queue.splice(0, count)) this.queuedBytes -= entry.bytes;
    this.attempts = 0;
    this.retryAt = 0;
    this.retryBatchCount = 0;
    this.hadUncertainAttempt = false;
  }

  private pump() {
    if (this.stopped || this.running) return;
    const now = Date.now();
    this.probe(now);
    let expired = 0;
    while (this.queue[expired] && now - this.queue[expired]!.at >= this.config.queue.maxQueueAgeMs) expired++;
    if (expired) {
      // A retry is tied to the exact original batch. Retire that unit together.
      expired = Math.max(expired, this.retryBatchCount);
      this.totals[this.hadUncertainAttempt ? "uncertain" : "queueExpired"] += expired;
      this.recordBatchLoss(expired);
      this.consume(expired);
    }
    if (!this.queue.length || this.linkState !== "ready" || now < this.retryAt) return;
    this.running = true;
    void this.writeBatch();
  }

  private async writeBatch() {
    try {
      const count = this.retryBatchCount || Math.min(this.queue.length, this.config.storage.batchSize);
      const raw = "[" + this.queue.slice(0, count).map((entry) => entry.raw).join(",") + "]";
      this.attempts++;
      const response = await this.call("ingestV1", raw, this.config.storage.writeTimeoutMs);
      if (this.stopped) return;
      const counts = response.success ? receipt(response, count) : null;
      if (counts && response.success) {
        recordLogsDiagnostic("storage.writeEnqueueToAckMs", Date.now() - this.queue[0]!.at);
        for (const key of Object.keys(counts) as Array<keyof Receipt>) this.totals[key] += counts[key];
        // A capacity-rejected late event is covered by SQLite's durable eviction
        // floor. Queue failures have no such durable record.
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

  private read(method: string, raw: string) {
    this.probe(Date.now());
    if (this.linkState !== "ready") return fail("STORAGE_UNAVAILABLE", "SQLite persistence is " + this.linkState + ".");
    if (this.activeReads >= this.config.storage.maxReaders) {
      this.reads.busy++;
      return fail("STORAGE_BUSY", "SQLite reader limit reached.");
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
    }).finally(() => { this.activeReads--; });
  }

  query(options: QueryLogsOptions = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options) ||
        Object.keys(options).some((key) => !QUERY_FIELDS.has(key))) {
      return fail("INVALID_REQUEST", "Invalid SQLite query fields.");
    }
    try {
      const request = buildLogsQueryRequest(options, {
        now: new Date(), serverId: null, defaultLookbackMinutes: this.config.storage.retentionMinutes,
      });
      return this.read("queryV1", JSON.stringify({
        ...request, targetPlayerId: options.targetPlayerId == null ? undefined : String(options.targetPlayerId),
        projection: options.projection ?? "summary",
      }));
    } catch (error) {
      return fail("INVALID_REQUEST", error instanceof Error ? error.message : "Invalid SQLite query.");
    }
  }

  queryHistory: ReadHistory = async (request: HistoryRequest) => {
    const result = await this.read("queryV1", JSON.stringify(request));
    if (!result.success) return result;
    const page = result as unknown as HistoryPage;
    if (!Array.isArray(page.events) || page.events.length > request.limit ||
        typeof page.pagination?.hasMore !== "boolean" ||
        !Array.isArray(page.merge?.snapshot) || !Array.isArray(page.merge.conflicts) ||
        !Number.isFinite(Date.parse(page.merge.createdAt)) || !Number.isFinite(Date.parse(page.merge.retentionCutoff))) {
      return fail("INVALID_ACK", "SQLite does not support unified history queries.");
    }
    return { success: true, page, lossThrough: this.lossThrough };
  };

  detail(id: string) {
    if (typeof id !== "string" || !/^[A-Za-z0-9:_-]{8,64}$/.test(id)) {
      return fail("INVALID_REQUEST", "Invalid SQLite event ID.");
    }
    return this.read("detailV1", id);
  }

  async coverage() {
    const storage = await this.read("coverageV1", "");
    return storage.success ? { ...storage, sdk: this.status() } : storage;
  }

  async flush() {
    if (this.flushing) return fail("STORAGE_BUSY", "A SQLite flush is already pending.");
    this.flushing = true;
    const through = this.sequence;
    const deadline = Date.now() + this.config.storage.writeTimeoutMs + 1000;
    try {
      while (this.queue[0] && this.queue[0].sequence <= through && !this.stopped && Date.now() < deadline) {
        this.pump();
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(this.config.queue.flushIntervalMs, 50)));
      }
      if (this.stopped || (this.queue[0] && this.queue[0].sequence <= through)) {
        return fail("TIMEOUT", "SQLite flush has unsettled events. Inspect persistence status.");
      }
      return { ...this.status(), settledThrough: through };
    } finally {
      this.flushing = false;
    }
  }

  async shutdown() {
    if (this.closing || this.flushing) return fail("STORAGE_BUSY", "A SQLite flush or shutdown is already pending.");
    this.closing = true;
    const flushed = await this.flush();
    if (!flushed.success || this.linkState !== "ready") {
      this.closing = false;
      return flushed.success ? fail("STORAGE_UNAVAILABLE", "SQLite persistence is " + this.linkState + ".") : flushed;
    }
    const closed = await this.call("shutdownV1", "", this.config.storage.writeTimeoutMs + 1000);
    this.lastProbe = 0;
    this.probe(Date.now());
    return closed;
  }
}

let persistence: LogsPersistence | undefined;
const STORAGE_WARNING_DELAY_MS = 10_000;

function warnIfStorageMissing(mode: string) {
  const status = persistence?.status();
  if (!status || status.state === "ready") return;
  const reason = status.reason ?? "unknown";
  console.warn(reason === "RESOURCE_NOT_STARTED"
    ? `[FiveMesh SDK] Logs ${mode} mode needs the fivemesh-logs-storage resource, which is not started. ` +
      "Events are only kept in a short memory buffer until it runs. Add `ensure fivemesh-logs-storage` " +
      "and `add_unsafe_worker_permission fivemesh-logs-storage` to server.cfg."
    : `[FiveMesh SDK] SQLite Logs storage is ${status.state} (${reason}). ` +
      "Events are only kept in a short memory buffer until it recovers. Run fm_logs_sdk_diagnostics for details.");
}

export function startLogsPersistence(): void {
  const mode = getLogsMode();
  if (mode !== "local" && mode !== "hybrid") return;
  // SQLite is the Local and Hybrid history; memory only buffers recent events.
  const { enabled: _ignored, ...config } = getLogsPersistenceConfig();
  persistence = new LogsPersistence(config);
  persistence.start();
  const warning = setTimeout(() => warnIfStorageMissing(mode), STORAGE_WARNING_DELAY_MS);
  (warning as { unref?: () => void }).unref?.();
  on("onResourceStart", (name: string) => {
    if (name === persistenceBoundary.resource) persistence?.resourceChanged("starting");
  });
  on("onResourceStop", (name: string) => {
    if (name === GetCurrentResourceName()) persistence?.stop();
    else if (name === persistenceBoundary.resource) persistence?.resourceChanged("stopped");
  });
}

export function persistLogEvent(event: LogsEvent): boolean {
  if (!persistence) return false;
  const started = diagnosticStart();
  const queued = persistence.enqueue(event);
  diagnosticEnd("sdk.sqliteQueueAdmissionMs", started);
  return queued;
}

export async function persistenceDiagnostics() {
  if (!persistence) return { enabled: false };
  const coverage = await persistence.coverage();
  return coverage.success ? coverage : { coverage, sdk: persistence.status() };
}

export function getPersistenceHistoryAccess() {
  if (!persistence) return undefined;
  const allowed = authorized("fivemesh.logs.query") || authorized("fivemesh.logs.persistence");
  return {
    retentionMinutes: persistence.status().limits.storage.retentionMinutes,
    query: allowed ? persistence.queryHistory : undefined,
    detail: allowed ? async (id: string) => {
      const result = await persistence!.detail(id);
      return result.success
        ? { success: true as const, event: result.event as Partial<QueryEvent> | null }
        : result;
    } : undefined,
  };
}

function authorized(permission: string) {
  const caller = GetInvokingResource();
  return caller && IsPrincipalAceAllowed("resource." + caller, permission);
}

export function withLogsPersistence<T>(
  handler: (store: LogsPersistence) => T,
  { showDisabled = false, permission = "fivemesh.logs.persistence" } = {},
) {
  return () => {
    if (!authorized(permission)) return fail("FORBIDDEN", "The calling resource needs " + permission + ".");
    if (!persistence) return showDisabled
      ? { success: true, version: 1, enabled: false, state: "disabled" }
      : fail("STORAGE_DISABLED", "SQLite persistence is disabled.");
    return handler(persistence);
  };
}

export function withLogsPersistenceArg<A, T>(handler: (store: LogsPersistence, arg: A) => T) {
  return (arg: A) => withLogsPersistence((store) => handler(store, arg))();
}

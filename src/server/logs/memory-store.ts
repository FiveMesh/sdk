import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type {
  LocalLogsQueryMetadata,
  LocalLogsQueryMetrics,
  LocalLogsStatus,
  LogsEvent as QueryEvent,
  QueryLogsOptions,
  QueryLogsResponse,
} from "../../shared/types";
import { FiveMeshApiError } from "../../shared/errors";
import type { buildValidatedLogEvent } from "./event";
import type { LocalLogsSettings } from "./local-settings";
import { buildLogsQueryRequest, type LogsQueryRequestBody } from "./query-request";
import type { LogsEvent } from "./types";
import { diagnosticEnd, diagnosticStart, recordLogsDiagnostic } from "./diagnostics";
import { compareHistoryKeys as compare, historyCoverage, mergeLocalHistory, type HistoryKey as Key,
  type HistorySnapshot, type ReadHistory } from "./local-history";

type Entry = Key & ReturnType<typeof buildValidatedLogEvent> & {
  receivedAt: number;
  sequence: number;
};
type Admission = "stored" | "duplicate" | "expired" | "capacity";
type QueryControl = { cancelled: boolean };

export interface LocalLogsStore {
  admit(event: ReturnType<typeof buildValidatedLogEvent>, receivedAt: number): Admission;
  expire(): void;
  query(options: QueryLogsOptions, control?: QueryControl, history?: ReadHistory): Promise<QueryLogsResponse>;
  detail(eventId: string): QueryEvent;
  status(): LocalLogsStatus;
}

const MINUTE_MS = 60_000;
const BLOCK_SIZE = 128;
const MAX_EVICTIONS_PER_CALL = 128;
const MAX_ROWS_PER_SLICE = 4_096;
const CURSOR_LIFETIME_MS = 15 * MINUTE_MS;
const EVENT_ID = /^[A-Za-z0-9:_-]{8,64}$/;

type Cursor = {
  key: Key;
  from: string;
  to: string;
  watermark: number;
  expires: number;
  fingerprint: string;
  storage?: HistorySnapshot | false;
};

function logsError(code: string, message: string, status = 400) {
  return new FiveMeshApiError({ code, message, status });
}

function lowerBound<T>(items: readonly T[], before: (item: T) => boolean): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(items[mid]!)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Bounded, ordered time blocks. Insertion and eviction only move short arrays. */
class Chronology {
  private blocks: Entry[][] = [];

  get oldest(): Entry | undefined { return this.blocks[0]?.[0]; }
  get newest(): Entry | undefined { return this.blocks.at(-1)?.at(-1); }

  insert(entry: Entry): void {
    const index = this.newest && compare(entry, this.newest) <= 0
      ? this.blockFor(entry)
      : Math.max(0, this.blocks.length - 1);
    const block = this.blocks[index] ?? (this.blocks[index] = []);
    if (!block.length || compare(block.at(-1)!, entry) < 0) block.push(entry);
    else block.splice(lowerBound(block, (row) => compare(row, entry) < 0), 0, entry);
    if (block.length > BLOCK_SIZE) {
      this.blocks.splice(index + 1, 0, block.splice(BLOCK_SIZE / 2));
    }
  }

  removeOldest(): Entry {
    const block = this.blocks[0]!;
    const entry = block.shift()!;
    if (block.length === 0) this.blocks.splice(0, 1);
    return entry;
  }

  *ascending(): IterableIterator<Entry> {
    for (const block of this.blocks) yield* block;
  }

  *descending(key: Key, inclusive: boolean): IterableIterator<Entry> {
    let index = Math.min(this.blocks.length - 1, this.blockFor(key));
    if (index < 0) return;
    const block = this.blocks[index]!;
    const end = lowerBound(block, (entry) => {
      const order = compare(entry, key);
      return order < 0 || (inclusive && order === 0);
    });
    for (let row = end - 1; row >= 0; row--) yield block[row]!;
    while (--index >= 0) {
      const earlier = this.blocks[index]!;
      for (let row = earlier.length - 1; row >= 0; row--) yield earlier[row]!;
    }
  }

  private blockFor(key: Key): number {
    return lowerBound(this.blocks, (block) => compare(block.at(-1)!, key) < 0);
  }
}

export function yieldServerTick(): Promise<void> {
  return new Promise((resolve) => {
    const tick = setTick(() => {
      clearTick(tick);
      resolve();
    });
  });
}

export class MemoryLogsStore implements LocalLogsStore {
  private readonly chronology = new Chronology();
  private readonly byId = new Map<string, Entry>();
  private readonly cursorKey = randomBytes(32);
  private readonly generation = randomUUID();
  private readonly initializedAt: number;
  private sequence = 0;
  private bytes = 0;
  private activeReaders = 0;
  private evicted = { age: 0, capacity: 0 };
  private dropped = { age: 0, capacity: 0, duplicates: 0 };
  private capacityLossThrough: number | null = null;
  private admissionLossThrough: number | null = null;
  private lastQuery: LocalLogsQueryMetrics | null = null;

  constructor(
    private readonly settings: LocalLogsSettings,
    private readonly serverId: string | null,
    private readonly now = Date.now,
    private readonly yieldTick = yieldServerTick,
  ) {
    this.initializedAt = now();
  }

  admit(validated: ReturnType<typeof buildValidatedLogEvent>, receivedAt: number): Admission {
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

    // Work out which older rows fit before removing any. A late event must
    // never displace newer history or cause an unbounded eviction on admission.
    const key = { occurredAt, eventId };
    let removals = 0;
    let candidateBytes = this.bytes + serializedBytes;
    if (this.byId.size + 1 > this.settings.maxEvents || candidateBytes > this.settings.maxSerializedBytes) {
      for (const oldest of this.chronology.ascending()) {
        if (compare(oldest, key) >= 0 || removals === MAX_EVICTIONS_PER_CALL) break;
        candidateBytes -= oldest.serializedBytes;
        removals++;
        if (this.byId.size + 1 - removals <= this.settings.maxEvents &&
            candidateBytes <= this.settings.maxSerializedBytes) break;
      }
    }
    if (this.byId.size + 1 - removals > this.settings.maxEvents ||
        candidateBytes > this.settings.maxSerializedBytes) {
      this.dropped.capacity++;
      this.recordAdmissionLoss(occurredAt);
      return "capacity";
    }

    for (let i = 0; i < removals; i++) this.evictOldest(cutoff);
    const entry: Entry = { ...validated, ...key, receivedAt, sequence: ++this.sequence };
    this.chronology.insert(entry);
    this.byId.set(eventId, entry);
    this.bytes += serializedBytes;
    return "stored";
  }

  expire(): void {
    this.expireAt(this.cutoff(this.now()));
  }

  detail(eventId: string): QueryEvent {
    if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
      throw logsError("LOGS_INVALID_EVENT_ID", "The local Logs event ID is invalid.");
    }
    const row = this.byId.get(eventId);
    if (!row || row.occurredAt < this.cutoff(this.now())) {
      throw logsError("LOGS_EVENT_UNAVAILABLE", "The event is outside retained local history or was never stored.", 404);
    }
    return this.project(row, false);
  }

  status(): LocalLogsStatus {
    const cutoff = this.cutoff(this.now());
    const oldest = this.chronology.oldest;
    return {
      ...this.settings,
      generation: this.generation,
      initializedAt: new Date(this.initializedAt).toISOString(),
      retentionCutoff: new Date(cutoff).toISOString(),
      oldestOccurredAt: oldest?.event.occurred_at ?? null,
      newestOccurredAt: this.chronology.newest?.event.occurred_at ?? null,
      eventCount: this.byId.size,
      serializedBytes: this.bytes,
      activeReaders: this.activeReaders,
      expirationPending: Boolean(oldest && oldest.occurredAt < cutoff),
      evicted: { ...this.evicted },
      dropped: { ...this.dropped },
      capacityLossThrough: isoOrNull(this.capacityLossThrough),
      admissionLossThrough: isoOrNull(this.admissionLossThrough),
      lastQuery: this.lastQuery && { ...this.lastQuery },
    };
  }

  async query(options: QueryLogsOptions, control?: QueryControl, history?: ReadHistory): Promise<QueryLogsResponse> {
    if (this.activeReaders >= this.settings.maxReaders) {
      throw logsError("LOGS_QUERY_BUSY", "The local Logs reader limit has been reached. Try again shortly.", 429);
    }
    this.activeReaders++;
    const started = diagnosticStart();
    try {
      return await this.scan(options, control, history);
    } finally {
      this.activeReaders--;
      diagnosticEnd("sdk.localQueryMs", started);
    }
  }

  private async scan(options: QueryLogsOptions, control?: QueryControl, history?: ReadHistory): Promise<QueryLogsResponse> {
    const started = performance.now();
    const now = this.now();
    const cursor = options.cursor == null ? undefined : this.decode(options.cursor, now);
    const { request, targetPlayerId, summary, fingerprint } = this.normalize(options, now, cursor);
    if (cursor && cursor.fingerprint !== fingerprint) {
      throw logsError("LOGS_INVALID_CURSOR", "The local Logs cursor belongs to a different search.");
    }
    const watermark = cursor?.watermark ?? this.sequence;
    const expires = cursor?.expires ?? now + CURSOR_LIFETIME_MS;
    const from = Date.parse(request.from);
    const to = Date.parse(request.to);
    const matchesByPage: Array<{ row: Entry; event: QueryEvent }> = [];
    const metrics: LocalLogsQueryMetrics = { elapsedMs: 0, cpuMs: 0, maxSliceMs: 0, scanned: 0, yields: 0 };
    const matches = createPredicate(request, targetPlayerId);
    // Event IDs are restricted to ASCII. U+FFFF sorts after any valid ID.
    const firstKey = cursor?.key ?? { occurredAt: to, eventId: "\uffff" };
    let key = firstKey;
    let lastMatch: Key | undefined;
    let drained = false;
    let nextKey: Key | undefined;
    let search: LocalLogsQueryMetadata["search"] = "complete";
    let sliceStart = started;

    while (!drained && !nextKey) {
      if (control?.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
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
        if (metrics.scanned >= this.settings.maxScanEvents || elapsed - started >= this.settings.queryTimeoutMs) {
          const following = this.chronology.descending(key, false).next().value as Entry | undefined;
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
        if (control?.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
        if (sliceStart - started >= this.settings.queryTimeoutMs) {
          search = "time_limit";
          nextKey = key;
        }
      }
    }

    const finalSlice = performance.now();
    const cutoff = this.cutoff(this.now());
    const coverage: LocalLogsQueryMetadata["coverage"] = [];
    if (from < this.initializedAt) coverage.push("before_startup");
    if (from < cutoff) coverage.push("age_expired");
    if (this.capacityLossThrough !== null && from <= this.capacityLossThrough) coverage.push("capacity_evicted");
    if (this.admissionLossThrough !== null && from <= this.admissionLossThrough) coverage.push("admission_dropped");
    const cursorAt = (key: Key, storage?: Cursor["storage"]) => this.encode({
      key, from: request.from, to: request.to, watermark, expires, fingerprint, storage,
    });
    let storage = cursor?.storage;
    let pageStorage = storage;
    let events = matchesByPage
      .filter(({ row }) => row.occurredAt >= cutoff && this.byId.get(row.eventId) === row)
      .map(({ event }) => event);
    metrics.elapsedMs = performance.now() - started;
    metrics.cpuMs += performance.now() - finalSlice;
    metrics.maxSliceMs = Math.max(metrics.maxSliceMs, performance.now() - sliceStart);
    this.lastQuery = { ...metrics };
    recordLogsDiagnostic("sdk.memoryScanMs", metrics.elapsedMs);
    const local: LocalLogsQueryMetadata = {
      version: 1, generation: this.generation, search, pageCursor: "",
      coverage, initializedAt: new Date(this.initializedAt).toISOString(),
      retentionCutoff: new Date(cutoff).toISOString(), metrics,
    };
    if (history || storage !== undefined) {
      const result = history && storage !== false
        ? await history({
          ...request, targetPlayerId, projection: summary ? "summary" : "full",
          merge: {
            snapshot: storage ?? null,
            before: firstKey.eventId === "\uffff" ? null : [firstKey.occurredAt, firstKey.eventId],
            memory: events.map((event) => [event.event_id, Date.parse(event.occurred_at)]),
          },
        })
        : { success: false as const, code: "STORAGE_UNAVAILABLE" };
      if (control?.cancelled) throw logsError("LOGS_QUERY_CANCELLED", "The local Logs search was cancelled.");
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
        local.persistence = { state: "unavailable", code: result.code,
          origins: { memory: events.length, sqlite: 0, deduplicated: 0 } };
        // A failed continuation must stay on the same boundary. A fresh fallback
        // can page through Memory without adding SQLite halfway through the search.
        if (storage) {
          local.persistence.continuationBlocked = true;
          nextKey = undefined;
        }
        else storage = false;
      }
    }
    local.pageCursor = cursorAt(firstKey, pageStorage);
    const nextCursor = nextKey ? cursorAt(nextKey, storage) : null;
    return {
      success: true,
      source: "local",
      events,
      pagination: {
        hasMore: nextKey !== undefined,
        nextCursor,
      },
      range: { from: request.from, to: request.to },
      local,
    };
  }

  private normalize(options: QueryLogsOptions, now: number, cursor?: Cursor) {
    if (options.serverId !== undefined &&
        (typeof options.serverId !== "string" || options.serverId.trim().toLowerCase() !== this.serverId)) {
      throw logsError("LOGS_INVALID_SCOPE", "The requested server is outside the scope of the local store.");
    }
    if (options.keyProfile !== undefined) {
      throw logsError("LOGS_INVALID_SCOPE", "Key profiles apply to Cloud Logs queries.");
    }
    if (options.projection !== undefined && options.projection !== "summary" && options.projection !== "full") {
      throw logsError("LOGS_INVALID_QUERY", "The local Logs projection is invalid.");
    }
    const { identifier, targetPlayerId, serverId: _serverId, ...base } = options;
    if (identifier && (
      (identifier.owner !== "player" && identifier.owner !== "target") ||
      typeof identifier.key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(identifier.key.trim()) ||
      typeof identifier.value !== "string" || !identifier.value.trim() || identifier.value.length > 256
    )) {
      throw logsError("LOGS_INVALID_QUERY", "The exact identifier filter is invalid.");
    }
    const canonicalIdentifier = identifier && {
      owner: identifier.owner, key: identifier.key.trim(), value: identifier.value.trim(),
    };
    let request: LogsQueryRequestBody;
    try {
      request = buildLogsQueryRequest({
        ...base,
        to: base.to ?? cursor?.to,
        from: base.from ?? (base.lookbackMinutes === undefined ? cursor?.from : undefined),
        limit: base.limit ?? this.settings.maxPageSize,
        identifier: canonicalIdentifier,
        cursor: undefined,
      }, { now: new Date(now), serverId: null, defaultLookbackMinutes: this.settings.defaultQueryMinutes });
    } catch (error) {
      throw logsError("LOGS_INVALID_QUERY", error instanceof Error ? error.message : "The local Logs query is invalid.");
    }
    const target = targetPlayerId == null ? undefined : String(targetPlayerId).trim() || undefined;
    if ((request.level && !["debug", "info", "warn", "error", "fatal"].includes(request.level)) ||
        (request.eventType?.length ?? 0) > 256 || (request.resource?.length ?? 0) > 256 ||
        (request.message?.length ?? 0) > 512 || (request.playerId?.length ?? 0) > 128 ||
        (target?.length ?? 0) > 128 || request.limit > this.settings.maxPageSize) {
      throw logsError("LOGS_INVALID_QUERY", "A local Logs filter or page size exceeds its allowed limit.");
    }
    const summary = options.projection === "summary";
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([{ ...request, message: request.message?.toLowerCase() }, target ?? null, summary]))
      .digest("base64url");
    return { request, targetPlayerId: target, summary, fingerprint };
  }

  private encode(cursor: Cursor): string {
    const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
    return `local1.${this.generation}.${payload}.${this.sign(payload)}`;
  }

  private decode(value: string, now: number): Cursor {
    const invalid = () => logsError("LOGS_INVALID_CURSOR", "The local Logs cursor is invalid.");
    if (typeof value !== "string" || value.length > 1_024) throw invalid();
    const [version, generation, payload, signature, extra] = value.split(".");
    if (version !== "local1" || !generation || !payload || !signature || extra !== undefined ||
        !/^[0-9a-f-]{36}$/.test(generation) || !/^[\w-]+$/.test(payload) || !/^[\w-]{43}$/.test(signature)) {
      throw invalid();
    }
    if (generation !== this.generation) {
      throw logsError("LOGS_STALE_CURSOR", "The local Logs store has restarted. Start a new search.");
    }
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(payload)))) throw invalid();
    const cursor = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Cursor;
    if (cursor.expires <= now) {
      throw logsError("LOGS_STALE_CURSOR", "The local Logs cursor has expired. Start a new search.");
    }
    return cursor;
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.cursorKey).update(payload).digest("base64url");
  }

  private cutoff(now: number): number {
    return now - this.settings.maxAgeMinutes * MINUTE_MS;
  }

  private recordAdmissionLoss(occurredAt: number): void {
    this.admissionLossThrough = Math.max(this.admissionLossThrough ?? -Infinity, occurredAt);
  }

  private expireAt(cutoff: number): void {
    for (let i = 0; i < MAX_EVICTIONS_PER_CALL; i++) {
      const oldest = this.chronology.oldest;
      if (!oldest || oldest.occurredAt >= cutoff) break;
      this.evictOldest(cutoff);
    }
  }

  private evictOldest(cutoff: number): void {
    const removed = this.chronology.removeOldest();
    this.byId.delete(removed.eventId);
    this.bytes -= removed.serializedBytes;
    if (removed.occurredAt < cutoff) this.evicted.age++;
    else {
      this.evicted.capacity++;
      this.capacityLossThrough = Math.max(this.capacityLossThrough ?? -Infinity, removed.occurredAt);
    }
  }

  private project(entry: Entry, summary: boolean): QueryEvent {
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
      data: summary || !row.data ? null : JSON.parse(JSON.stringify(row.data)),
    };
  }
}

function createPredicate(query: LogsQueryRequestBody, targetPlayerId: string | undefined) {
  const { level, eventType, resource, playerId, identifier, message } = query;
  const folded = message?.toLowerCase();
  return (event: LogsEvent) =>
    (!level || event.level === level) &&
    (!eventType || event.event_type === eventType) &&
    (!resource || event.resource === resource) &&
    (!playerId || event.player_id === playerId || event.target_player_id === playerId) &&
    (!targetPlayerId || event.target_player_id === targetPlayerId) &&
    (!identifier || (identifier.owner === "player" ? event.player_identifiers : event.target_player_identifiers)
      ?.[identifier.key] === identifier.value) &&
    (!folded || event.message.toLowerCase().includes(folded));
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

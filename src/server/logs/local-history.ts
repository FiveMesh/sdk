import { FiveMeshApiError } from "../../shared/errors";
import type { LocalLogsQueryMetadata, LogsEvent } from "../../shared/types";
import type { LogsQueryRequestBody } from "./query-request";

export type HistoryKey = { occurredAt: number; eventId: string };
export type HistorySnapshot = [databaseId: string, sequence: number];
export type HistoryRequest = LogsQueryRequestBody & {
  targetPlayerId?: string;
  projection: "summary" | "full";
  merge: {
    snapshot: HistorySnapshot | null;
    before: [number, string] | null;
    memory: [string, number][];
  };
};
export type HistoryPage = {
  events: Partial<LogsEvent>[];
  pagination: { hasMore: boolean };
  merge: {
    snapshot: HistorySnapshot;
    conflicts: string[];
    createdAt: string;
    retentionCutoff: string;
    capacityLossThrough: string | null;
  };
};
export type ReadHistory = (request: HistoryRequest) => Promise<
  { success: true; page: HistoryPage; lossThrough: number | null } | { success: false; code: string }
>;

export function compareHistoryKeys(a: HistoryKey, b: HistoryKey): number {
  return a.occurredAt - b.occurredAt ||
    (a.eventId < b.eventId ? -1 : a.eventId === b.eventId ? 0 : 1);
}

export function localHistoryEvent(event: Partial<LogsEvent>, serverId: string | null): LogsEvent {
  const { event_id, occurred_at, event_type, message, level } = event;
  return {
    event_id: event_id!, occurred_at: occurred_at!, event_type: event_type!, message: message!, level: level!,
    server_id: serverId, ingested_at: null, received_at: event.received_at,
    player_id: event.player_id ?? null, target_player_id: event.target_player_id ?? null,
    player_identifiers: event.player_identifiers ?? null, target_player_identifiers: event.target_player_identifiers ?? null,
    resource: event.resource ?? null, trace_id: event.trace_id ?? null, environment: event.environment ?? null,
    data: event.data ?? null,
  };
}

function keyed(event: LogsEvent) {
  return { event, key: { eventId: event.event_id, occurredAt: Date.parse(event.occurred_at) } };
}

export function mergeLocalHistory(
  memory: LogsEvent[], memoryThrough: HistoryKey | undefined, sqlite: HistoryPage,
  limit: number, serverId: string | null,
) {
  const conflicts = new Set(sqlite.merge.conflicts);
  const left = memory.map(keyed).filter(({ key }) => !conflicts.has(key.eventId));
  const right = sqlite.events.map((event) => keyed(localHistoryEvent(event, serverId)));
  const sqliteThrough = sqlite.pagination.hasMore ? right.at(-1)?.key : undefined;
  // An unfinished source establishes how far this page can safely consume either source.
  const through = [memoryThrough, sqliteThrough].reduce<HistoryKey | undefined>(
    (newest, key) => key && (!newest || compareHistoryKeys(key, newest) > 0) ? key : newest, undefined,
  );
  const events: LogsEvent[] = [];
  const origins = { memory: 0, sqlite: 0, deduplicated: 0 };
  let a = 0;
  let b = 0;
  let last: HistoryKey | undefined;
  while (events.length < limit && (a < left.length || b < right.length)) {
    const m = left[a];
    const s = right[b];
    const order = !s ? 1 : !m ? -1 : compareHistoryKeys(m.key, s.key);
    const row = order > 0 ? m! : s!;
    if (through && compareHistoryKeys(row.key, through) < 0) break;
    if (order >= 0) a++;
    if (order <= 0) b++;
    origins[order > 0 ? "memory" : order < 0 ? "sqlite" : "deduplicated"]++;
    events.push(row.event);
    last = row.key;
  }
  const next = events.length === limit && (a < left.length || b < right.length)
    ? last : through;
  return { events, next, origins };
}

export function historyCoverage(
  local: LocalLogsQueryMetadata, sqlite: HistoryPage["merge"], from: number, lossThrough: number | null,
): LocalLogsQueryMetadata["coverage"] {
  const flags = new Set<LocalLogsQueryMetadata["coverage"][number]>(
    local.coverage.filter((flag) => flag !== "before_startup" && flag !== "age_expired"),
  );
  if (from < Date.parse(sqlite.createdAt)) flags.add("before_persistence");
  if (from < Date.parse(local.retentionCutoff) && from < Date.parse(sqlite.retentionCutoff)) flags.add("age_expired");
  if (from < Date.parse(sqlite.retentionCutoff)) flags.add("persistent_retention");
  if (sqlite.capacityLossThrough && from <= Date.parse(sqlite.capacityLossThrough)) flags.add("capacity_evicted");
  if (lossThrough !== null && from <= lossThrough) flags.add("admission_dropped");
  return [...flags];
}

export function historyError(code: string, message: string, status = 400) {
  return new FiveMeshApiError({ code, message, status });
}

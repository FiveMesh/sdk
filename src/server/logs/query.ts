import { FiveMeshApiError } from "../../shared/errors";
import type { QueryLogsOptions, QueryLogsResponse } from "../../shared/types";
import { getLocalLogsServerId, getLocalLogsSettings, getLogsMode, getLogsServerId, getOfflineEnabled } from "../config";
import { getLocalLogsStore } from "./logger";
import { buildLogsQueryRequest } from "./query-request";
import { getPersistenceHistoryAccess } from "./persistence";
import { historyError, localHistoryEvent, type ReadHistory } from "./local-history";
import { queryExplicitCloud } from "./cloud-query";
import { queryHybrid } from "./hybrid-query";
import { recordLogsDiagnostic } from "./diagnostics";

export { buildLogsQueryRequest } from "./query-request";

const activeQueries = new Map<string, AbortController>();
const REQUEST_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;

function tokenKey(token: string): string {
  if (typeof token !== "string" || !REQUEST_TOKEN.test(token)) {
    throw new FiveMeshApiError({
      code: "LOGS_INVALID_QUERY", status: 400, message: "The Logs request token is invalid.",
    });
  }
  return `${GetInvokingResource() || GetCurrentResourceName()}:${token}`;
}

export function cancelLocalLogsQuery(token: string): boolean {
  const running = activeQueries.get(tokenKey(token));
  if (running && !running.signal.aborted) {
    running.abort(historyError("LOGS_QUERY_CANCELLED", "The Logs search was cancelled."));
    recordLogsDiagnostic("sdk.queryCancelled", 1);
  }
  return running !== undefined;
}

export async function queryLogs(options: QueryLogsOptions = {}): Promise<QueryLogsResponse> {
  const mode = getLogsMode();
  const source = options.source ?? mode;
  if (mode === "disabled" || (source !== "local" && source !== "cloud" && source !== "hybrid") ||
      (mode !== "hybrid" && source !== mode) || (source !== "local" && getOfflineEnabled())) {
    throw new FiveMeshApiError({
      code: "LOGS_SOURCE_UNAVAILABLE", status: 503,
      message: "The requested Logs source is unavailable in the configured Logs mode.",
    });
  }

  const controller = new AbortController();
  const key = options.requestToken == null ? undefined : tokenKey(options.requestToken);
  if (key !== undefined) {
    if (activeQueries.has(key) || activeQueries.size >= getLocalLogsSettings().maxReaders) {
      throw new FiveMeshApiError({
        code: "LOGS_QUERY_BUSY", status: 429, message: "Too many active Logs requests.",
      });
    }
    activeQueries.set(key, controller);
  }
  try {
    if (source === "cloud") return await readCloud(options, controller.signal);
    const control = { get cancelled() { return controller.signal.aborted; } };
    const readLocal = (query: QueryLogsOptions) => {
      const persistence = getPersistenceHistoryAccess();
      const forbidden: ReadHistory = async () => ({ success: false, code: "FORBIDDEN" });
      return getLocalLogsStore().query(query, control, persistence && (persistence.query ?? forbidden));
    };
    if (source === "hybrid") {
      return await queryHybrid(options, readLocal, controller.signal, GetInvokingResource() || GetCurrentResourceName());
    }
    return await readLocal(options);
  } finally {
    if (key !== undefined) activeQueries.delete(key);
  }
}

async function readCloud(options: QueryLogsOptions, signal: AbortSignal) {
  if (options.targetPlayerId != null || options.projection != null) {
    throw new FiveMeshApiError({
      code: "LOGS_INVALID_QUERY", status: 400,
      message: "Cloud Logs does not support exact target filtering or list projections.",
    });
  }
  const body = buildLogsQueryRequest(options, { now: new Date(), serverId: getLogsServerId() });
  return queryExplicitCloud(body, options.keyProfile, signal);
}

export function getLocalLogsEvent(eventId: string) {
  return { success: true as const, source: "local" as const, event: getLocalLogsStore().detail(eventId) };
}

export async function getLocalLogsEventAsync(eventId: string) {
  const storage = getPersistenceHistoryAccess()?.detail;
  let memory;
  try {
    memory = getLocalLogsEvent(eventId);
  } catch (error) {
    if (!(error instanceof FiveMeshApiError) || error.code !== "LOGS_EVENT_UNAVAILABLE" || !storage) throw error;
  }
  if (!storage) return memory!;
  const result = await storage(eventId);
  if (result.success && result.event) {
    return { success: true as const, source: "local" as const,
      event: localHistoryEvent(result.event, getLocalLogsServerId()) };
  }
  if (memory) return memory;
  if (!result.success) throw historyError("LOGS_HISTORY_UNAVAILABLE", "SQLite history is temporarily unavailable.", 503);
  throw historyError("LOGS_EVENT_UNAVAILABLE", "The event is outside retained local history or was never stored.", 404);
}

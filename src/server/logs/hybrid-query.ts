import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { FiveMeshApiError } from "../../shared/errors";
import type { HybridLogsQueryMetadata, QueryLogsOptions, QueryLogsResponse } from "../../shared/types";
import { getHybridRecentMinutes, getLocalLogsSettings } from "../config";
import { configuredCloudScope, queryHybridCloud } from "./cloud-query";
import { buildLogsQueryRequest } from "./query-request";
import { historyError } from "./local-history";

type ReadLocal = (query: QueryLogsOptions) => Promise<QueryLogsResponse>;
type Cursor = {
  from: string;
  to: string;
  cutoff: number;
  expires: number;
  binding: string;
  phase: "local" | "cloud";
  cursor: string | null;
  fill?: number;
  serverId?: string;
};

const cursorKey = randomBytes(32);
const MAX_CURSOR_LENGTH = 4096;
const CURSOR_TTL_MS = 15 * 60_000;

function sign(payload: string) {
  return createHmac("sha256", cursorKey).update(payload).digest("base64url");
}

function encode(cursor: Cursor): string {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `hybrid2.${payload}.${sign(payload)}`;
}

function decode(value: string, now: number): Cursor {
  const invalid = () => historyError("LOGS_INVALID_CURSOR", "The Hybrid cursor is invalid.");
  if (typeof value !== "string" || value.length > MAX_CURSOR_LENGTH) throw invalid();
  const [version, payload, signature, extra] = value.split(".");
  if (version !== "hybrid2" || !payload || !/^[\w-]+$/.test(payload) || !signature ||
      !/^[\w-]{43}$/.test(signature) || extra !== undefined) throw invalid();
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid cursor changed or the SDK restarted. Start a new search.");
  }
  const state = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Cursor;
  if (!state || typeof state.from !== "string" || typeof state.to !== "string" ||
      !(Date.parse(state.from) <= Date.parse(state.to)) || !Number.isSafeInteger(state.cutoff) ||
      !Number.isSafeInteger(state.expires) || !/^[\w-]{43}$/.test(state.binding) ||
      (state.phase !== "local" && state.phase !== "cloud") ||
      (state.cursor !== null && (typeof state.cursor !== "string" || !state.cursor.length ||
        state.cursor.length > (state.phase === "local" ? 1024 : 2048))) ||
      (state.fill !== undefined && (state.phase !== "cloud" || !Number.isInteger(state.fill) ||
        state.fill < 1 || state.fill > 100)) ||
      (state.serverId !== undefined && !/^[a-z0-9-]{3,64}$/.test(state.serverId))) throw invalid();
  if (state.expires <= now) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid cursor expired. Start a new search.");
  }
  return state;
}

function normalize(options: QueryLogsOptions, now: number, cursor?: Cursor) {
  const invalid = () => historyError("LOGS_INVALID_QUERY", "A Hybrid Logs filter or page size is invalid.");
  const settings = getLocalLogsSettings();
  if (options.serverId != null || options.keyProfile != null || options.targetPlayerId != null) {
    throw historyError("LOGS_INVALID_QUERY", "Hybrid uses the configured server and key. Use Local for exact target ID.");
  }
  if (options.projection != null && options.projection !== "summary" && options.projection !== "full") throw invalid();
  const identifier = options.identifier;
  if (identifier != null && (
    (identifier.owner !== "player" && identifier.owner !== "target") ||
    typeof identifier.key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(identifier.key.trim()) ||
    typeof identifier.value !== "string" || !identifier.value.trim() || identifier.value.length > 256
  )) throw invalid();

  const request = buildLogsQueryRequest({
    ...options,
    from: options.from ?? (options.lookbackMinutes === undefined ? cursor?.from : undefined),
    to: options.to ?? cursor?.to,
    limit: options.limit ?? settings.maxPageSize,
    cursor: undefined,
    identifier: identifier == null ? undefined : {
      owner: identifier.owner, key: identifier.key.trim(), value: identifier.value.trim(),
    },
  }, { now: new Date(now), serverId: null, defaultLookbackMinutes: settings.defaultQueryMinutes });
  if ((request.level && !["debug", "info", "warn", "error", "fatal"].includes(request.level)) ||
      (request.eventType?.length ?? 0) > 256 || (request.resource?.length ?? 0) > 256 ||
      (request.message?.length ?? 0) > 512 || (request.playerId?.length ?? 0) > 128 ||
      request.limit > settings.maxPageSize || Date.parse(request.to) > now + 5 * 60_000) throw invalid();
  return request;
}

export async function queryHybrid(
  options: QueryLogsOptions, readLocal: ReadLocal, signal: AbortSignal, caller: string,
): Promise<QueryLogsResponse> {
  const now = Date.now();
  const previous = options.cursor == null ? undefined : decode(options.cursor, now);
  const scope = configuredCloudScope();
  const request = normalize(options, now, previous);
  const { from, to, limit } = request;
  const range = { from, to };
  const binding = createHash("sha256")
    .update(JSON.stringify([caller, scope.fingerprint, request, options.projection ?? "full"])).digest("base64url");
  if (previous && previous.binding !== binding) {
    throw historyError("LOGS_STALE_CURSOR", "The Hybrid search or Cloud configuration changed. Start a new search.");
  }
  const cutoff = previous?.cutoff ?? now - getHybridRecentMinutes() * 60_000;
  const hasHistory = Date.parse(from) < cutoff;
  const state: Cursor = previous ?? {
    ...range, cutoff, expires: now + CURSOR_TTL_MS, binding, cursor: null,
    phase: Date.parse(to) >= cutoff ? "local" : "cloud",
  };
  const hybrid: HybridLogsQueryMetadata = {
    version: 2, cutoff: new Date(cutoff).toISOString(), phase: state.phase,
    pageCursor: encode(state), historical: hasHistory ? "available" : "outside_range",
  };
  const result = (events: QueryLogsResponse["events"], nextCursor: string | null): QueryLogsResponse => ({
    success: true, source: "hybrid", range, events, hybrid,
    pagination: { hasMore: nextCursor !== null, nextCursor },
  });

  if (state.phase === "local") {
    const local = await readLocal({
      ...request, from: new Date(Math.max(Date.parse(from), cutoff)).toISOString(),
      cursor: state.cursor ?? undefined, projection: options.projection ?? undefined,
    });
    signal.throwIfAborted();
    hybrid.pageCursor = encode({ ...state, cursor: local.local!.pageCursor });
    let next = local.pagination.nextCursor;
    if (next) {
      next = encode({ ...state, cursor: next });
    } else if (hasHistory && !local.local?.persistence?.continuationBlocked) {
      const fill = limit - local.events.length;
      if (fill > 0) hybrid.historical = "pending";
      next = encode({ ...state, phase: "cloud", cursor: null, ...(fill > 0 && { fill }) });
    }
    return {
      ...result(local.events.map((row) => ({ ...row, server_id: scope.serverId ?? row.server_id, origin: "local" })), next),
      local: local.local,
    };
  }

  try {
    const { page, serverId } = await queryHybridCloud({
      ...request, to: new Date(Math.min(Date.parse(to), cutoff - 1)).toISOString(),
      serverId: state.serverId ?? scope.serverId ?? undefined,
      cursor: state.cursor ?? undefined, limit: state.fill ?? limit,
    }, scope, signal);
    hybrid.historical = "observed";
    hybrid.cloud = { state: "observed", range: page.range, retentionClipped: Date.parse(page.range.from) > Date.parse(from) };
    const next = page.pagination.nextCursor;
    return { ...result(page.events.map((row) => ({ ...row, origin: "cloud" })),
      next ? encode({ ...state, cursor: next, fill: undefined, serverId }) : null), requestId: page.requestId };
  } catch (error) {
    signal.throwIfAborted();
    hybrid.historical = "failed";
    hybrid.cloud = { state: "failed", code: cloudFailureCode(error) };
    return result([], null);
  }
}

function cloudFailureCode(error: unknown) {
  if (!(error instanceof FiveMeshApiError)) return "LOGS_CLOUD_UNREACHABLE";
  if (error.code === "LOGS_STALE_CURSOR") return error.code;
  switch (error.status) {
    case 401: return "LOGS_CLOUD_CREDENTIALS";
    case 403:
    case 404: return "LOGS_CLOUD_ACCESS_DENIED";
    case 429: return "LOGS_CLOUD_BUSY";
    case 504: return "LOGS_CLOUD_TIMEOUT";
    case 400: return /cursor/i.test(error.message) ? "LOGS_STALE_CURSOR" : "LOGS_CLOUD_RANGE_REJECTED";
    default: return error.code === "LOGS_CLOUD_INVALID_RESPONSE" || error.code === "LOGS_CLOUD_RESPONSE_LIMIT"
      ? error.code : "LOGS_CLOUD_UNAVAILABLE";
  }
}

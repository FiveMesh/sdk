import { createHmac, randomBytes } from "node:crypto";
import { FiveMeshApiError } from "../../shared/errors";
import type { QueryLogsOptions, QueryLogsResponse } from "../../shared/types";
import { getApiBaseUrl, getLogsQueryBearerToken, getLogsServerId } from "../config";
import { requestJson } from "../http";
import { diagnosticEnd, diagnosticStart, recordLogsDiagnostic } from "./diagnostics";
import type { LogsQueryRequestBody } from "./query-request";

const MAX_ACTIVE_SEARCHES = 5;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const scopeKey = randomBytes(32);
const EVENT_ID = /^[A-Za-z0-9:_-]{8,64}$/;
const SERVER_ID = /^[a-z0-9-]{3,64}$/;

export function configuredCloudScope() {
  const baseUrl = getApiBaseUrl();
  let serverId: string | null = null;
  let authorization: string | undefined;
  let failure: unknown;
  try {
    serverId = getLogsServerId();
    authorization = getLogsQueryBearerToken();
  } catch (error) {
    failure = error;
  }
  const fingerprint = createHmac("sha256", scopeKey)
    .update(JSON.stringify([baseUrl, serverId, authorization, Boolean(failure)])).digest("base64url");
  return { baseUrl, serverId, authorization, fingerprint, failure };
}

type CloudScope = ReturnType<typeof configuredCloudScope>;

async function fetchPage(
  body: LogsQueryRequestBody, baseUrl: string, authorization: string, signal?: AbortSignal, bounded = false,
) {
  const started = diagnosticStart();
  recordLogsDiagnostic("sdk.cloudRequests", 1);
  try {
    return await requestJson<QueryLogsResponse>(baseUrl, "/logs/query", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      authorization,
      signal,
      timeoutMs: 30_000,
      ...(bounded && {
        responseLimitBytes: MAX_RESPONSE_BYTES,
        onResponseBytes: (bytes: number) => recordLogsDiagnostic("sdk.hybridCloudResponseBytes", bytes),
      }),
    });
  } finally {
    diagnosticEnd("sdk.cloudRequestMs", started);
  }
}

export function queryExplicitCloud(body: LogsQueryRequestBody, keyProfile: QueryLogsOptions["keyProfile"], signal?: AbortSignal) {
  return fetchPage(body, getApiBaseUrl(), getLogsQueryBearerToken(keyProfile), signal);
}

function validatePage(response: QueryLogsResponse, body: LogsQueryRequestBody) {
  const { range, events, pagination } = response;
  const serverId = body.serverId ?? events?.[0]?.server_id;
  if (!range || typeof range.from !== "string" || typeof range.to !== "string" ||
      !(Date.parse(range.from) >= Date.parse(body.from) && Date.parse(range.from) <= Date.parse(range.to)) ||
      Date.parse(range.to) !== Date.parse(body.to) || !Array.isArray(events) || events.length > body.limit ||
      typeof pagination?.hasMore !== "boolean" ||
      (pagination.hasMore
        ? !events.length || typeof pagination.nextCursor !== "string" ||
          !pagination.nextCursor.length || pagination.nextCursor.length > 2048
        : pagination.nextCursor !== null) ||
      (events.length && (!serverId || !SERVER_ID.test(serverId))) ||
      !events.every((event, index) => {
        if (!event || event.server_id !== serverId || typeof event.event_id !== "string" ||
            !EVENT_ID.test(event.event_id) || typeof event.occurred_at !== "string" ||
            typeof event.message !== "string" || typeof event.event_type !== "string" ||
            !["debug", "info", "warn", "error", "fatal"].includes(event.level)) return false;
        const time = Date.parse(event.occurred_at);
        const previous = events[index - 1];
        return time >= Date.parse(range.from) && time <= Date.parse(range.to) &&
          (!previous || time < Date.parse(previous.occurred_at) ||
            (time === Date.parse(previous.occurred_at) && event.event_id <= previous.event_id));
      })) {
    throw new FiveMeshApiError({
      code: "LOGS_CLOUD_INVALID_RESPONSE", status: 502, message: "Cloud Logs returned an invalid history page.",
    });
  }
  return { page: response, serverId: serverId ?? undefined };
}

type ActiveRead = {
  controller: AbortController;
  result: Promise<ReturnType<typeof validatePage>>;
  readers: number;
};
const activeReads = new Map<string, ActiveRead>();

export async function queryHybridCloud(body: LogsQueryRequestBody, scope: CloudScope, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!scope.authorization) throw scope.failure;
  const key = JSON.stringify([scope.fingerprint, body]);
  let active = activeReads.get(key);
  if (!active) {
    if (activeReads.size >= MAX_ACTIVE_SEARCHES) {
      throw new FiveMeshApiError({ code: "LOGS_QUERY_BUSY", status: 429, message: "Cloud Logs searches are busy." });
    }
    const controller = new AbortController();
    const result = fetchPage(body, scope.baseUrl, scope.authorization, controller.signal, true)
      .then((response) => validatePage(response, body))
      .finally(() => { if (activeReads.get(key)?.controller === controller) activeReads.delete(key); });
    active = { controller, result, readers: 0 };
    activeReads.set(key, active);
  } else {
    recordLogsDiagnostic("sdk.hybridCoalescedReads", 1);
  }
  active.readers++;
  let abort = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([active.result, cancelled]);
    if (configuredCloudScope().fingerprint !== scope.fingerprint) {
      throw new FiveMeshApiError({ code: "LOGS_STALE_CURSOR", status: 403,
        message: "Cloud Logs configuration changed. Start a new search." });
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

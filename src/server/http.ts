import { FiveMeshApiError } from "../shared/errors";
import type { ApiEnvelope } from "../shared/types";
import { assertNetworkEnabled, getBearerToken } from "./config";

type RequestOptions = {
  method?: string;
  query?: Record<string, string | number | boolean | string[] | null | undefined>;
  body?: BodyInit | null;
  headers?: Record<string, string>;
  authenticated?: boolean;
  keyProfile?: string;
  authorization?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  responseLimitBytes?: number;
  onResponseBytes?: (bytes: number) => void;
};

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function buildUrl(baseUrl: string, path: string, query?: RequestOptions["query"]) {
  const suffix = path === "" ? "" : path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${suffix}`);

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, item);
      continue;
    }
    url.searchParams.set(key, String(value));
  }

  return url;
}

export async function requestJson<T extends ApiEnvelope>(
  baseUrl: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  assertNetworkEnabled();
  const headers: Record<string, string> = {
    accept: "application/json",
    ...options.headers,
  };

  if (options.authenticated !== false) {
    headers.authorization =
      options.authorization ?? getBearerToken(options.keyProfile);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(new FiveMeshApiError({
      code: "REQUEST_TIMEOUT", status: 504, message: `Request timed out after ${timeoutMs}ms.`,
    })),
    Math.max(1, timeoutMs),
  );
  let response: Response;
  let payload: ApiEnvelope | null = null;
  try {
    response = await fetch(buildUrl(baseUrl, path, options.query), {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      signal: controller.signal,
    });
    try {
      payload = (options.responseLimitBytes === undefined
        ? await response.json()
        : await readBoundedJson(response, options.responseLimitBytes, options.onResponseBytes)) as ApiEnvelope;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof FiveMeshApiError) throw error;
    }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }

  const requestId = response.headers.get("x-request-id") ?? undefined;

  if (!response.ok || !payload?.success) {
    const apiError = payload?.error;
    throw new FiveMeshApiError({
      code: apiError?.code ?? "REQUEST_FAILED",
      message:
        apiError?.message ??
        `FiveMesh API request failed with HTTP ${response.status}.`,
      status: response.status,
      requestId: payload?.requestId ?? requestId,
      details: apiError?.details,
    });
  }

  return payload as T;
}

async function readBoundedJson(response: Response, limit: number, onBytes?: (bytes: number) => void) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => undefined);
        throw new FiveMeshApiError({
          code: "LOGS_CLOUD_RESPONSE_LIMIT", status: 502, message: "The Cloud Logs response exceeded its size limit.",
        });
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    onBytes?.(bytes);
    reader.releaseLock();
  }
}

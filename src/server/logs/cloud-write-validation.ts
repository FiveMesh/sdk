import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  getApiBaseUrl, getCloudWriteValidationEnabled, getHybridRecentMinutes,
  getLogsBaseUrl, getLogsBearerToken, getLogsMode, getLogsServerId,
} from "../config";
import { loadConfigFile } from "../config-file";
import { requestJson } from "../http";
import type { ApiKeyIdentity } from "../identity";
import { FiveMeshApiError } from "../../shared/errors";
import type { ApiEnvelope } from "../../shared/types";
import { configuredCloudScope, queryHybridCloud } from "./cloud-query";
import { sendLogsBatch, type LogsBatch } from "./transport";
import type { LogsEvent } from "./types";

const VALIDATION_RESOURCE = "fm-logs-testbench";
const OFFICIAL_API = "https://api.fivemesh.io/v1";
const OFFICIAL_WRITER = "https://logs.fivemesh.io";
const CAMPAIGN_STAGES = {
  "1000": { maxEvents: 1_000, maxEventsPerSecond: 10 },
  "5000": { maxEvents: 5_000, maxEventsPerSecond: 25 },
  "10000": { maxEvents: 10_000, maxEventsPerSecond: 50 },
} as const;
const SMOKE_LIMITS = { maxEvents: 200, maxEventsPerSecond: 5 };
type StageLimits = { maxEvents: number; maxEventsPerSecond: number };
const session = randomUUID();
let preflightStarted = false;
let grant: { serverId: string; baseUrl: string; authorization: string; queryScope: string;
  expiresAt: number; stage: string; limits: StageLimits; halted?: "slow-write" } | undefined;
let enqueued = 0;
let lastEnqueueAt = -Infinity;
let credits = 0;
let lastRefillAt = 0;

function optIn() {
  return GetConvar("fm_logs_bench_cloud", "0") === "1";
}

function expectedSource() {
  return GetConvar("fm_logs_bench_cloud_source", "").trim().toLowerCase();
}

function denied(code: string): never {
  throw new FiveMeshApiError({ code, status: 403, message: "Cloud validation interlock refused the operation." });
}

export function cloudWriteBoundary() {
  const loopback = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
  const config = loadConfigFile();
  // Both endpoints must be pinned in the resource config for isolated Hybrid.
  return config?.apiUrl && config.logs?.apiUrl && loopback.test(getLogsBaseUrl()) && loopback.test(getApiBaseUrl()) ? "loopback"
    : getLogsBaseUrl() === OFFICIAL_WRITER && getApiBaseUrl() === OFFICIAL_API ? "remote" : "unsupported";
}

export function cloudValidationStatus() {
  return {
    session, boundary: cloudWriteBoundary(),
    validationArmed: Boolean(grant && !grant.halted && optIn() && performance.now() < grant.expiresAt),
    validationHalt: grant?.halted ?? null,
    ...(grant?.limits ?? SMOKE_LIMITS),
  };
}

export async function armCloudWriteValidation() {
  if (GetInvokingResource() !== VALIDATION_RESOURCE || !getCloudWriteValidationEnabled() ||
      getLogsMode() !== "hybrid" || getHybridRecentMinutes() !== 60 || !optIn() ||
      cloudWriteBoundary() !== "remote" || preflightStarted) {
    return denied("LOGS_VALIDATION_UNAVAILABLE");
  }
  const scope = configuredCloudScope();
  const stage = GetConvar("fm_logs_bench_stage", "");
  const limits = stage === "" ? SMOKE_LIMITS : Object.hasOwn(CAMPAIGN_STAGES, stage)
    ? CAMPAIGN_STAGES[stage as keyof typeof CAMPAIGN_STAGES] : undefined;
  if (!limits) return denied("LOGS_VALIDATION_LIMIT");
  if (!scope.serverId || scope.serverId !== expectedSource() || !scope.authorization) {
    return denied("LOGS_VALIDATION_SCOPE");
  }
  const authorization = getLogsBearerToken();
  preflightStarted = true;
  const identity = await requestJson<ApiEnvelope & ApiKeyIdentity>(OFFICIAL_API, "/whoami", {
    authorization, timeoutMs: 10_000, responseLimitBytes: 64 * 1024,
  });
  if (identity.credentialType !== "server" || identity.server?.cfxId?.toLowerCase() !== scope.serverId ||
      !identity.permissions?.logs?.includes("write")) {
    return denied("LOGS_VALIDATION_WRITE_SCOPE");
  }
  const now = Date.now();
  await queryHybridCloud({
    serverId: scope.serverId, from: new Date(now - 2 * 3_600_000).toISOString(),
    to: new Date(now - 3_600_000).toISOString(), message: "phase35-preflight-sentinel", limit: 1,
  }, scope, AbortSignal.timeout(10_000));
  if (!optIn() || scope.serverId !== expectedSource() ||
      configuredCloudScope().fingerprint !== scope.fingerprint || getLogsBearerToken() !== authorization) {
    return denied("LOGS_VALIDATION_SCOPE");
  }
  lastRefillAt = performance.now();
  credits = Math.ceil(limits.maxEventsPerSecond / 10) + 2;
  grant = { serverId: scope.serverId, baseUrl: OFFICIAL_WRITER, stage, limits,
    authorization, queryScope: scope.fingerprint,
    expiresAt: lastRefillAt + Math.max(120_000, limits.maxEvents / limits.maxEventsPerSecond * 1000 + 60_000) };
  return { success: true as const, sourceVerified: true, queryAuthorized: true, ...limits };
}

function assertGrant() {
  if (!grant || grant.halted || !optIn() || performance.now() >= grant.expiresAt ||
      getLogsBearerToken() !== grant.authorization || configuredCloudScope().fingerprint !== grant.queryScope ||
      GetConvar("fm_logs_bench_stage", "") !== grant.stage ||
      cloudWriteBoundary() !== "remote" || getLogsServerId() !== grant.serverId || expectedSource() !== grant.serverId) {
    return denied("LOGS_VALIDATION_HALTED");
  }
  return grant;
}

export function checkValidationAdmission(event: LogsEvent) {
  const { limits, stage } = assertGrant();
  if (GetInvokingResource() !== VALIDATION_RESOURCE || event.environment !== "phase35-testbench" ||
      !/^fm35:bench35-[a-f0-9]{12}:\d{5}$/.test(event.event_id) || !event.event_type.startsWith("bench.")) {
    return denied("LOGS_VALIDATION_NAMESPACE");
  }
  const now = performance.now();
  if (enqueued >= limits.maxEvents) return denied("LOGS_VALIDATION_LIMIT");
  if (stage === "") {
    if (now - lastEnqueueAt < 200) return denied("LOGS_VALIDATION_LIMIT");
    lastEnqueueAt = now;
  } else {
    credits = Math.min(Math.ceil(limits.maxEventsPerSecond / 10) + 2,
      credits + (now - lastRefillAt) * limits.maxEventsPerSecond / 1000);
    lastRefillAt = now;
    if (credits < 1) return denied("LOGS_VALIDATION_LIMIT");
    credits--;
  }
  enqueued++;
}

export async function sendValidationBatch(batch: LogsBatch) {
  const active = assertGrant();
  const started = performance.now();
  const accepted = await sendLogsBatch(batch, active);
  if (active.stage && performance.now() - started > 5_000) active.halted = "slow-write";
  return accepted;
}

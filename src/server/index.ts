import {
  bulkDelete,
  bulkUpload,
  createPresignedUrl,
  deleteObject,
  listObjects,
  purgeObjects,
  uploadFile,
  uploadImage,
  uploadWithPresignedUrl,
} from "./api";
import {
  assertRequiredConfig,
  describeConfigSources,
  getApiBaseUrl,
  getDebugEnabled,
  getVersionCheckEnabled,
  shouldCheckApiKeyIdentity,
} from "./config";
import {
  debug,
  error,
  fatal,
  flushLogs,
  getLogsCapabilities,
  getLogsCloudWriteStatus,
  queueHybridLog,
  info,
  queueLocalLog,
  queueLog,
  startLogsFeature,
  warn,
} from "./logs/logger";
import { cancelLocalLogsQuery, getLocalLogsEvent, getLocalLogsEventAsync, queryLogs } from "./logs/query";
import { configuredCloudScope } from "./logs/cloud-query";
import { armCloudWriteValidation } from "./logs/cloud-write-validation";
import { persistenceDiagnostics, startLogsPersistence, withLogsPersistence, withLogsPersistenceArg } from "./logs/persistence";
import { logsDiagnostics, startLogsDiagnostics } from "./logs/diagnostics";
import type { QueryLogsOptions } from "../shared/types";
import { logApiKeyIdentity, whoami } from "./identity";
import { registerRpc } from "./rpc";
import { takeImageFromRpc, takeServerImage, uploadImageData } from "./screenshots";
import { startVersionCheck } from "./version-check";
import { wrapExport, wrapSyncExport } from "../shared/exports";
import {
  assertClientImageData,
  createClientRequestGate,
  sanitizeClientUploadOptions,
} from "./client-uploads";
import type {
  ScreenshotOptions,
  UploadObjectResponse,
  UploadOptions,
} from "../shared/types";

try {
  assertRequiredConfig();
} catch (error) {
  console.error(
    `[FiveMesh SDK] Configuration check failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  throw error;
}

for (const notice of describeConfigSources()) {
  const line = `[FiveMesh SDK] ${notice.message}`;
  if (notice.level === "warn") console.warn(line);
  else console.log(line);
}

// Client RPCs are reachable by any connected client: never let the payload pick
// a server key profile, and bound how often one player can upload.
const clientUploadGate = createClientRequestGate();
registerRpc<
  { metadata?: Record<string, unknown>; options?: ScreenshotOptions } | undefined,
  UploadObjectResponse
>("fivemesh:sdk:takeImage", (source, payload) =>
  clientUploadGate(source, () =>
    takeImageFromRpc(source, {
      metadata: payload?.metadata,
      options: sanitizeClientUploadOptions<ScreenshotOptions>(payload?.options),
    }),
  ),
);
registerRpc<
  { data: string; metadata?: Record<string, unknown>; options?: UploadOptions },
  UploadObjectResponse
>("fivemesh:sdk:uploadImageData", (source, payload) => {
  assertClientImageData(payload?.data);
  return clientUploadGate(source, () =>
    uploadImageData({
      data: payload.data,
      metadata: payload.metadata,
      options: sanitizeClientUploadOptions<UploadOptions>(payload.options),
    }),
  );
});

startLogsFeature();
startLogsPersistence();
startLogsDiagnostics(async () => ({
  memory: getLogsCapabilities().local,
  persistence: await persistenceDiagnostics(),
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
  wrapExport("uploadWithPresignedUrl", uploadWithPresignedUrl),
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
exports("queryLogsPersistenceV1", withLogsPersistenceArg((store, options: QueryLogsOptions) => store.query(options)));
exports("getLogsPersistenceEventV1", withLogsPersistenceArg((store, id: string) => store.detail(id)));
exports("getLogsPersistenceCoverageV1", withLogsPersistence((store) => store.coverage()));
exports("getLogsDiagnosticsV1", withLogsPersistence(() => logsDiagnostics(), { permission: "fivemesh.logs.diagnostics" }));
exports("shutdownLogsPersistenceV1", withLogsPersistence(
  (store) => store.shutdown(), { permission: "fivemesh.logs.persistence.admin" },
));
exports("whoami", wrapExport("whoami", whoami));

if (shouldCheckApiKeyIdentity()) void logApiKeyIdentity();
if (getVersionCheckEnabled()) startVersionCheck({ debug: getDebugEnabled() });

if (getDebugEnabled()) {
  console.log(`[FiveMesh SDK] Ready. API base URL: ${getApiBaseUrl()}`);
} else {
  console.log("[FiveMesh SDK] Ready.");
}

export type Metadata = Record<string, unknown>;

export type ApiEnvelope = {
  success: boolean;
  requestId?: string;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
};

export type CdnObject = {
  key: string;
  size: number;
  contentType?: string;
  etag?: string;
  lastModified?: string | null;
  metadata?: Metadata;
  publicUrl?: string;
};

export type UploadedObject = CdnObject;

export type ListObjectsOptions = {
  path?: string;
  limit?: number;
  continuationToken?: string;
  keyProfile?: string;
};

export type ListObjectsResponse = ApiEnvelope & {
  objects: CdnObject[];
  continuationToken: string | null;
};

export type UploadOptions = {
  path?: string;
  filename?: string;
  metadata?: Metadata;
  contentType?: string;
  dataEncoding?: "utf8" | "base64" | "binary";
  idempotencyKey?: string;
  keyProfile?: string;
};

export type UploadFileInput =
  | ArrayBuffer
  | Uint8Array
  | string
  | Blob;

export type UploadObjectResponse = ApiEnvelope & {
  object: UploadedObject;
};

export type BulkUploadItem = {
  data: UploadFileInput;
  filename?: string;
  path?: string;
  metadata?: Metadata;
  contentType?: string;
  dataEncoding?: "utf8" | "base64" | "binary";
};

export type BulkUploadResult = {
  success: boolean;
  fieldName: string;
  key?: string;
  size?: number;
  publicUrl?: string;
  error?: string;
};

export type BulkUploadResponse = ApiEnvelope & {
  results: BulkUploadResult[];
};

export type DeleteObjectResponse = ApiEnvelope & {
  key: string;
  status: "deleted" | "not_found" | string;
};

export type BulkDeleteResult = {
  success: boolean;
  path: string;
  key?: string;
  status?: string;
  error?: string;
};

export type BulkDeleteResponse = ApiEnvelope & {
  results: BulkDeleteResult[];
};

export type PurgeObjectsResponse = ApiEnvelope & {
  paths: string[];
  purged: number;
};

export type PresignedUrlOptions = {
  expiresIn?: number;
  path?: string;
  /** Pins the URL to this one object. Cannot be combined with randomizeName. */
  filename?: string;
  maxFiles?: number;
  maxFileSize?: number;
  allowedMimeTypes?: string[];
  allowCustomMetadata?: boolean;
  /** Stores each file under a random name, keeping its extension. */
  randomizeName?: boolean;
  /** Lets uploads replace an existing file. Without it they fail with CONFLICT. */
  allowOverwrite?: boolean;
  keyProfile?: string;
};

export type PresignedUrlResponse = ApiEnvelope & {
  uploadUrl: string;
  method: "POST";
  token: string;
  expiresAt: string;
  maxFiles: number;
  maxFileSize: number;
  allowedMimeTypes: string[] | null;
  allowCustomMetadata: boolean;
  allowOverwrite: boolean;
  randomizeName: boolean;
  path: string | null;
  /** Set only when the URL was created with a filename. */
  filename: string | null;
  key: string | null;
  publicUrl: string | null;
  publicUrlPrefix: string;
};

export type ScreenshotOptions = UploadOptions & {
  quality?: number;
  encoding?: "png" | "jpg" | "webp";
};

export type RpcResponse<T> =
  | {
      success: true;
      data: T;
    }
  | {
      success: false;
      error: string;
    };

export type LogsLevel = "debug" | "info" | "warn" | "error" | "fatal";
export type LogsMode = "disabled" | "local" | "cloud" | "hybrid";
export type LogsSource = "local" | "cloud" | "hybrid";

export type LogsIdentifierFilter = {
  owner: "player" | "target";
  key: string;
  value: string;
};

export type QueryLogsOptions = {
  /** Defaults to FIVEMESH_SERVER_ID. */
  serverId?: string;
  /** RFC 3339 start time. Defaults to `lookbackMinutes` before `to`. */
  from?: string;
  /** RFC 3339 end time. Defaults to now. */
  to?: string;
  /** Used only when `from` is omitted. Defaults to six hours for Cloud. */
  lookbackMinutes?: number;
  level?: LogsLevel;
  eventType?: string;
  resource?: string;
  message?: string;
  playerId?: string | number;
  /** Exact target filter for local queries. playerId alone matches either role. */
  targetPlayerId?: string | number;
  identifier?: LogsIdentifierFilter;
  cursor?: string;
  limit?: number;
  keyProfile?: string;
  source?: LogsSource;
  /** Omit structured data and identifiers from local copies, including in Hybrid. */
  projection?: "full" | "summary";
  /** Optional query cancellation token, scoped to the calling server resource. */
  requestToken?: string;
};

export type LogsEvent = {
  event_id: string;
  server_id: string | null;
  level: LogsLevel;
  event_type: string;
  occurred_at: string;
  ingested_at: string | null;
  received_at?: string;
  /** Backend that supplied this Hybrid result. */
  origin?: "local" | "cloud";
  player_id: string | null;
  target_player_id: string | null;
  player_identifiers: Record<string, string> | null;
  target_player_identifiers: Record<string, string> | null;
  resource: string | null;
  trace_id: string | null;
  environment: string | null;
  message: string;
  data: Record<string, unknown> | null;
};

export type QueryLogsResponse = ApiEnvelope & {
  events: LogsEvent[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
  range: {
    from: string;
    to: string;
  };
  source?: LogsSource;
  local?: LocalLogsQueryMetadata;
  hybrid?: HybridLogsQueryMetadata;
};

export type HybridLogsQueryMetadata = {
  version: 2;
  cutoff: string;
  pageCursor: string;
  phase: "local" | "cloud";
  historical: "outside_range" | "available" | "pending" | "observed" | "failed";
  cloud?: { state: "observed"; range: { from: string; to: string }; retentionClipped: boolean }
    | { state: "failed"; code: string };
};

export type LocalLogsQueryMetrics = {
  elapsedMs: number;
  cpuMs: number;
  maxSliceMs: number;
  scanned: number;
  yields: number;
};

export type LocalLogsQueryMetadata = {
  version: 1;
  generation: string;
  search: "complete" | "scan_limit" | "time_limit";
  pageCursor: string;
  coverage: Array<"before_startup" | "age_expired" | "capacity_evicted" | "admission_dropped" |
    "before_persistence" | "persistent_retention" | "persistence_unavailable">;
  persistence?: {
    state: "observed" | "unavailable";
    code?: string;
    continuationBlocked?: true;
    origins: { memory: number; sqlite: number; deduplicated: number };
  };
  initializedAt: string;
  retentionCutoff: string;
  metrics: LocalLogsQueryMetrics;
};

export type LocalLogsStatus = {
  generation: string;
  initializedAt: string;
  retentionCutoff: string;
  oldestOccurredAt: string | null;
  newestOccurredAt: string | null;
  eventCount: number;
  serializedBytes: number;
  maxEvents: number;
  maxSerializedBytes: number;
  maxAgeMinutes: number;
  defaultQueryMinutes: number;
  maxPageSize: number;
  maxReaders: number;
  maxScanEvents: number;
  querySliceMs: number;
  queryTimeoutMs: number;
  activeReaders: number;
  expirationPending: boolean;
  evicted: { age: number; capacity: number };
  dropped: { age: number; capacity: number; duplicates: number };
  capacityLossThrough: string | null;
  admissionLossThrough: string | null;
  lastQuery: LocalLogsQueryMetrics | null;
};

export type LogsCapabilities = {
  version: 1;
  mode: LogsMode;
  offline: boolean;
  defaultSource: LogsSource | null;
  sources: LogsSource[];
  hybridRecentMinutes?: number;
  local: LocalLogsStatus | null;
  localHistory?: { asyncDetail: true; retentionMinutes: number };
};

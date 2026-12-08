export const PERSISTENCE_STORAGE_SETTINGS = {
  maxEvents: [100_000, 100, 100_000],
  maxDiskBytes: [256 * 1024 ** 2, 8 * 1024 ** 2, 512 * 1024 ** 2],
  retentionMinutes: [120, 1, 10_080],
  batchSize: [100, 1, 100],
  expirationBatchSize: [250, 100, 250],
  maxReaders: [4, 1, 4],
  maxRequests: [16, 2, 64],
  maxPendingBytes: [8 * 1024 ** 2, 2 * 1024 ** 2, 16 * 1024 ** 2],
  queryTimeoutMs: [2_000, 50, 5_000],
  writeTimeoutMs: [5_000, 100, 10_000],
} as const;

export const PERSISTENCE_QUEUE_SETTINGS = {
  flushIntervalMs: [100, 25, 1000],
  maxQueuedEvents: [2000, 100, 10_000],
  maxQueuedBytes: [8 * 1024 ** 2, 2 * 1024 ** 2, 32 * 1024 ** 2],
  maxAttempts: [3, 1, 5],
  maxQueueAgeMs: [30_000, 1000, 120_000],
} as const;

type StorageSettings = Record<keyof typeof PERSISTENCE_STORAGE_SETTINGS, number>;
type QueueSettings = Record<keyof typeof PERSISTENCE_QUEUE_SETTINGS, number>;
export type PersistenceConfig = Partial<StorageSettings & QueueSettings> & { enabled?: boolean };

function resolve<T extends Record<string, readonly [number, number, number]>>(
  bounds: T, config: Partial<Record<keyof T, number>>,
): Record<keyof T, number> {
  return Object.fromEntries(Object.entries(bounds).map(([key, [fallback]]) =>
    [key, config[key] ?? fallback],
  )) as Record<keyof T, number>;
}

export function resolvePersistenceSettings(config: PersistenceConfig) {
  return {
    storage: resolve(PERSISTENCE_STORAGE_SETTINGS, config),
    queue: resolve(PERSISTENCE_QUEUE_SETTINGS, config),
  };
}

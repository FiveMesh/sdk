type StorageExports = {
  [name: string]: (raw: string, reply?: (raw: string) => void) => unknown;
};

const STORAGE_RESOURCE = "fivemesh-logs-storage";

export const persistenceBoundary = {
  resource: STORAGE_RESOURCE,
  isStarted: () => GetResourceState(STORAGE_RESOURCE) === "started",
  invoke(name: string, raw: string, reply?: (raw: string) => void): unknown {
    const storage = exports[STORAGE_RESOURCE] as StorageExports;
    return reply ? storage[name]!(raw, reply) : storage[name]!(raw);
  },
};

export const LOCAL_LOGS_SETTINGS = {
  maxEvents: { default: 25_000, min: 1, max: 50_000 },
  maxSerializedBytes: { default: 32 * 1_024 ** 2, min: 16_384, max: 64 * 1_024 ** 2 },
  maxAgeMinutes: { default: 360, min: 1, max: 10_080 },
  defaultQueryMinutes: { default: 5, min: 1, max: 10_080 },
  maxPageSize: { default: 100, min: 1, max: 100 },
  maxReaders: { default: 5, min: 1, max: 5 },
  maxScanEvents: { default: 25_000, min: 1, max: 50_000 },
  querySliceMs: { default: 1, min: 1, max: 2 },
  queryTimeoutMs: { default: 2_000, min: 50, max: 5_000 },
} as const;

export type LocalLogsSettings = Record<keyof typeof LOCAL_LOGS_SETTINGS, number>;

export function resolveLocalLogsSettings(config: Partial<LocalLogsSettings> = {}): LocalLogsSettings {
  const settings = { ...config } as LocalLogsSettings;
  for (const key of Object.keys(LOCAL_LOGS_SETTINGS) as Array<keyof LocalLogsSettings>) {
    settings[key] ??= LOCAL_LOGS_SETTINGS[key].default;
  }
  settings.defaultQueryMinutes = Math.min(settings.defaultQueryMinutes, settings.maxAgeMinutes);
  return settings;
}

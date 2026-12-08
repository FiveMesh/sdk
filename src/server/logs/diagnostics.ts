import { performance } from "node:perf_hooks";

const SAMPLE_LIMIT = 1024;
const samples = new Map<string, { values: number[]; count: number; max: number }>();
let enabled = false;
let windowStart = "";

export function diagnosticStart(): number | undefined {
  return enabled ? performance.now() : undefined;
}

export function diagnosticEnd(name: string, start: number | undefined): void {
  if (start !== undefined) recordLogsDiagnostic(name, performance.now() - start);
}

export function recordLogsDiagnostic(name: string, value: number): void {
  if (!enabled || !Number.isFinite(value) || value < 0) return;
  let series = samples.get(name);
  if (!series) {
    series = { values: [], count: 0, max: 0 };
    samples.set(name, series);
  }
  series.values[series.count++ % SAMPLE_LIMIT] = value;
  series.max = Math.max(series.max, value);
}

export function logsDiagnostics() {
  const metrics = Object.fromEntries([...samples].map(([name, series]) => {
    const values = [...series.values].sort((a, b) => a - b);
    const percentile = (fraction: number) => values[Math.ceil(values.length * fraction) - 1];
    return [name, { count: series.count, samples: values.length,
      p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: series.max }];
  }));
  const { rss, heapUsed, heapTotal } = process.memoryUsage();
  return { success: true as const, enabled, windowStart, at: new Date().toISOString(),
    sdkHeap: { heapUsed, heapTotal }, processRssBytes: rss, metrics };
}

export function startLogsDiagnostics(state: () => Promise<object>): void {
  enabled = GetConvar("fm_logs_diagnostics", "0") === "1";
  if (!enabled) return;
  windowStart = new Date().toISOString();
  let previous = performance.now();
  setTick(() => {
    const now = performance.now();
    recordLogsDiagnostic("fxserver.tickGapMs", now - previous);
    previous = now;
  });
  let saving = false;
  RegisterCommand("fm_logs_sdk_diagnostics", (source: number, args: string[]) => {
    if (source !== 0 || saving) return;
    saving = true;
    const snapshot = logsDiagnostics();
    void state().then((status) => {
      setImmediate(() => {
        try {
          const name = "fm-logs-sdk-diagnostics.json";
          const saved = SaveResourceFile(GetCurrentResourceName(), name, JSON.stringify({ ...snapshot, status }), -1);
          console.log(`[FiveMesh SDK] Logs diagnostics ${saved ? "saved to " + name : "could not be saved"}.`);
          if (args[0] === "reset" && saved) {
            samples.clear();
            windowStart = new Date().toISOString();
          }
        } finally {
          saving = false;
        }
      });
    }).catch(() => { saving = false; });
  }, true);
}

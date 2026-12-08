import type { UploadOptions } from "../shared/types";

/**
 * Guards for the client-facing upload RPCs. Any connected client can emit
 * these net events with arbitrary payloads, so the server must not let a
 * client pick server credentials or run uploads without limits.
 */

/** Data URL characters accepted from a client (roughly 7.5 MB of image bytes). */
export const MAX_CLIENT_IMAGE_DATA_LENGTH = 10 * 1024 * 1024;
const MIN_CLIENT_UPLOAD_INTERVAL_MS = 1_000;

/**
 * Removes options a client must never control. `keyProfile` selects a server
 * credential, which would let a client escalate to a more privileged key.
 */
export function sanitizeClientUploadOptions<T extends UploadOptions>(
  options: unknown,
): T | undefined {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return undefined;
  }
  const { keyProfile: _keyProfile, ...safe } = options as T;
  void _keyProfile;
  return safe as T;
}

export function assertClientImageData(data: unknown): asserts data is string {
  if (typeof data !== "string" || !data) {
    throw new Error("Image data must be a non-empty string.");
  }
  if (data.length > MAX_CLIENT_IMAGE_DATA_LENGTH) {
    throw new Error("Image data exceeds the client upload limit.");
  }
}

/** Allows one in-flight request per player, with a short cooldown. */
export function createClientRequestGate(
  minimumIntervalMs = MIN_CLIENT_UPLOAD_INTERVAL_MS,
  now: () => number = Date.now,
) {
  const inFlight = new Set<string>();
  const lastStartedAt = new Map<string, number>();

  return async function run<T>(
    playerId: string | number,
    task: () => Promise<T>,
  ): Promise<T> {
    const key = String(playerId);
    const startedAt = now();
    const previous = lastStartedAt.get(key);
    if (
      inFlight.has(key) ||
      (previous !== undefined && startedAt - previous < minimumIntervalMs)
    ) {
      throw new Error("Too many FiveMesh upload requests; try again shortly.");
    }
    if (lastStartedAt.size >= 4_096) lastStartedAt.clear();
    inFlight.add(key);
    lastStartedAt.set(key, startedAt);
    try {
      return await task();
    } finally {
      inFlight.delete(key);
    }
  };
}

/**
 * Startup update notice. One unauthenticated request to the public GitHub
 * releases API; it sends no server, player or key data and never affects
 * startup. Disable with `"versionCheck": false` in config.json.
 */

const LATEST_RELEASE_URL =
  "https://api.github.com/repos/FiveMesh/sdk/releases/latest";
const REQUEST_TIMEOUT_MS = 10_000;

export type LatestRelease = { version: string; url: string };

export type VersionCheckResult =
  | { status: "update-available"; current: string; latest: LatestRelease }
  | { status: "up-to-date"; current: string }
  | { status: "unknown"; reason: string };

/** Compares dotted numeric versions; a leading "v" and suffixes are ignored. */
export function compareVersions(left: string, right: string): number | null {
  const parse = (value: string) => {
    const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/i);
    return match ? match.slice(1, 4).map(Number) : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export async function checkForUpdate(
  currentVersion: string,
  fetchLatest: () => Promise<LatestRelease> = fetchLatestRelease,
): Promise<VersionCheckResult> {
  let latest: LatestRelease;
  try {
    latest = await fetchLatest();
  } catch (error) {
    return {
      status: "unknown",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const comparison = compareVersions(latest.version, currentVersion);
  if (comparison === null) {
    return {
      status: "unknown",
      reason: `cannot compare "${currentVersion}" with "${latest.version}"`,
    };
  }
  return comparison > 0
    ? { status: "update-available", current: currentVersion, latest }
    : { status: "up-to-date", current: currentVersion };
}

async function fetchLatestRelease(): Promise<LatestRelease> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(LATEST_RELEASE_URL, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "fivemesh-sdk-version-check",
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`GitHub responded with HTTP ${response.status}`);
    const payload = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
    if (typeof payload.tag_name !== "string") {
      throw new Error("GitHub returned no release tag");
    }
    return {
      version: payload.tag_name,
      url:
        typeof payload.html_url === "string"
          ? payload.html_url
          : "https://github.com/FiveMesh/sdk/releases/latest",
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** Fire-and-forget startup check. Never throws. */
export function startVersionCheck(options: { debug: boolean }): void {
  const current =
    GetResourceMetadata(GetCurrentResourceName(), "version", 0) || "";
  void checkForUpdate(current)
    .then((result) => {
      if (result.status === "update-available") {
        console.warn(
          `[FiveMesh SDK] Update available: ${result.current} -> ${result.latest.version.replace(/^v/i, "")}. Download: ${result.latest.url}`,
        );
      } else if (options.debug) {
        console.log(
          result.status === "up-to-date"
            ? `[FiveMesh SDK] Version ${result.current} is up to date.`
            : `[FiveMesh SDK] Version check skipped: ${result.reason}.`,
        );
      }
    })
    .catch(() => undefined);
}

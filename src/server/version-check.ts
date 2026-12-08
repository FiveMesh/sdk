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

/**
 * Compares semantic versions with SemVer precedence: a leading "v" and build
 * metadata are ignored, and a prerelease ranks below its release, so
 * 0.2.0-rc.1 users are told about 0.2.0.
 */
export function compareVersions(left: string, right: string): number | null {
  const parse = (value: string) => {
    const match = value
      .trim()
      .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i);
    if (!match) return null;
    return {
      core: match.slice(1, 4).map(Number),
      prerelease: match[4] ? match[4].split(".") : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index]! - b.core[index]!;
    if (difference !== 0) return Math.sign(difference);
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return Math.sign(difference);
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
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

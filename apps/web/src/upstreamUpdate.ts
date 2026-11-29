import serverPackage from "../../server/package.json" with { type: "json" };

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";

/**
 * The upstream release this tree was last merged up to. Upstream stamps its release version in
 * the server's package.json, so merging upstream moves it without anyone editing a constant.
 */
export const UPSTREAM_BASE_VERSION: string = serverPackage.version;

const STABLE_TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;

const parse = (version: string) => {
  const match = STABLE_TAG.exec(version.trim());
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};

/** Whether `latestTag` is a stable release strictly newer than `baseVersion`. */
export function isNewerRelease(latestTag: string, baseVersion: string): boolean {
  const latest = parse(latestTag);
  const base = parse(baseVersion);
  if (latest === null || base === null) return false;
  for (let i = 0; i < 3; i++) {
    if (latest[i]! !== base[i]!) return latest[i]! > base[i]!;
  }
  return false;
}

export interface UpstreamRelease {
  readonly tag: string;
  readonly url: string;
}

/** The newest stable upstream release (GitHub's "latest" skips nightlies), or null on any failure. */
export async function fetchLatestUpstreamRelease(
  signal: AbortSignal,
): Promise<UpstreamRelease | null> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${UPSTREAM_REPOSITORY}/releases/latest`,
      {
        headers: { accept: "application/vnd.github+json" },
        signal,
      },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
    return typeof body.tag_name === "string" && typeof body.html_url === "string"
      ? { tag: body.tag_name, url: body.html_url }
      : null;
  } catch {
    return null;
  }
}

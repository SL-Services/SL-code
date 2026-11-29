import { useGT } from "gt-react";
import { useEffect } from "react";

import { readLocalApi } from "../localApi";
import {
  fetchLatestUpstreamRelease,
  isNewerRelease,
  UPSTREAM_BASE_VERSION,
  type UpstreamRelease,
} from "../upstreamUpdate";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

const CACHE_KEY = "sl-code:upstream-release";
const DISMISSED_KEY = "sl-code:upstream-release-dismissed";
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

function readCached(): { release: UpstreamRelease; checkedAt: number } | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * At launch, tells the maintainer when upstream T3 Code has a stable release newer than the one
 * this fork last merged, so they can merge upstream and tag a new version. Checks at most every
 * six hours, and stays quiet about a release once dismissed.
 */
export function UpstreamUpdateToast() {
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a launch-time check against GitHub and the toast it may raise are outside-world effects
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    void (async () => {
      const cached = readCached();
      const fresh = cached !== null && Date.now() - cached.checkedAt < CHECK_EVERY_MS;
      const release = fresh ? cached.release : await fetchLatestUpstreamRelease(controller.signal);
      clearTimeout(timeout);
      if (release === null || controller.signal.aborted) return;
      if (!fresh) {
        window.localStorage.setItem(CACHE_KEY, JSON.stringify({ release, checkedAt: Date.now() }));
      }
      if (!isNewerRelease(release.tag, UPSTREAM_BASE_VERSION)) return;
      if (window.localStorage.getItem(DISMISSED_KEY) === release.tag) return;
      toastManager.add({
        ...stackedThreadToast({
          type: "info",
          title: gt("T3 Code {version} is available upstream", { version: release.tag }),
          description: gt(
            "Merge upstream/main into your fork, then push a new tag to publish the update.",
          ),
          timeout: 0,
          actionProps: {
            children: gt("View release"),
            onClick: () => void readLocalApi()?.shell.openExternal(release.url),
          },
        }),
        onClose: () => window.localStorage.setItem(DISMISSED_KEY, release.tag),
      });
    })();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [gt]);
  return null;
}

// The dashboard's "update available" notice. A compiled onebase server asks GitHub for the latest
// release a little after it starts and then once a day, and keeps the answer in memory. It only
// looks: installing is `onebase upgrade` (or a new image), run by whoever runs the server.

import { existsSync } from "node:fs";
import { fetchRelease, releaseUrl, type UpgradeOptions } from "./upgrade";
import { compareVersions, parseVersion, VERSION } from "./version";

/** A newer release than this one. `docker`: this server runs in a container, so upgrading is pulling a new image. */
export type UpdateInfo = { current: string; latest: string; url: string; docker: boolean };

export type UpdateCheckOptions = {
  /** The running version (default: this onebase's). */
  current?: string;
  fetch?: UpgradeOptions["fetch"];
  /** Where a failed check is mentioned (once per failure; nothing else is ever logged). */
  log?: (line: string) => void;
  /** The first check, this long after startup (default 30s). */
  delayMs?: number;
  /** Then every (default: a day). */
  everyMs?: number;
  /** Give up on GitHub after (default 10s). */
  timeoutMs?: number;
  docker?: boolean;
};

/**
 * Whether a server should check at all: only a compiled binary (from source, `git pull` is the
 * upgrade), never in `onebase dev`, and not with $ONEBASE_UPDATE_CHECK=off (or --no-update-check).
 */
export function shouldCheckForUpdates(opts: { compiled: boolean; dev: boolean; optedOut: boolean }): boolean {
  return opts.compiled && !opts.dev && !opts.optedOut;
}

/** Asks GitHub once: the newer release, or null when this is the latest (or newer). Throws when GitHub can't say. */
export async function checkForUpdate(opts: UpdateCheckOptions = {}): Promise<UpdateInfo | null> {
  const current = opts.current ?? VERSION;
  const release = await fetchRelease(opts.fetch ?? fetch, null, AbortSignal.timeout(opts.timeoutMs ?? 10_000));
  const latest = release.tag_name.replace(/^v/, "");
  // GitHub's "latest" is never a prerelease; a tag like 0.4.0-rc.1 isn't announced either.
  if (release.prerelease || parseVersion(latest)?.join(".") !== latest || compareVersions(latest, current) <= 0) return null;
  return { current, latest, url: releaseUrl(release.tag_name), docker: opts.docker ?? existsSync("/.dockerenv") };
}

/** Starts the daily check. `latest()` is what the dashboard shows: null until a check finds a newer release. */
export function startUpdateCheck(opts: UpdateCheckOptions = {}) {
  let found: UpdateInfo | null = null;
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      found = await checkForUpdate(opts);
    } catch (err) {
      // Offline, rate limited, timed out: no notice. A release found earlier still stands.
      opts.log?.(`Couldn't check for a newer onebase: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };
  let daily: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void check();
    daily = setInterval(() => void check(), opts.everyMs ?? 86_400_000);
    daily.unref?.();
  }, opts.delayMs ?? 30_000);
  first.unref?.();
  return {
    latest: () => found,
    check,
    stop: () => {
      clearTimeout(first);
      clearInterval(daily);
    },
  };
}

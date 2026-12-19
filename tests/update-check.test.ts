// The dashboard's "update available" notice: when the server checks at all, what counts as newer,
// what the request sends, and that a failed check stays quiet. No real network.

import { describe, expect, test } from "bun:test";
import { checkForUpdate, shouldCheckForUpdates, startUpdateCheck } from "../src/update-check";

type Seen = { url: string; init?: RequestInit };

/** A GitHub that answers /releases/latest with this tag (or this status). */
function github(answer: { tag?: string; prerelease?: boolean; status?: number } | Error, seen: Seen[] = []) {
  return async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    if (answer instanceof Error) throw answer;
    if (answer.status) return new Response("{}", { status: answer.status });
    return Response.json({ tag_name: answer.tag, prerelease: answer.prerelease ?? false, assets: [] });
  };
}

describe("when the server checks", () => {
  test("only a compiled binary, outside dev, not opted out", () => {
    expect(shouldCheckForUpdates({ compiled: true, dev: false, optedOut: false })).toBe(true);
    expect(shouldCheckForUpdates({ compiled: false, dev: false, optedOut: false })).toBe(false);
    expect(shouldCheckForUpdates({ compiled: true, dev: true, optedOut: false })).toBe(false);
    expect(shouldCheckForUpdates({ compiled: true, dev: false, optedOut: true })).toBe(false);
  });
});

describe("what counts as newer", () => {
  const check = (tag: string, current = "0.3.1", prerelease = false) => checkForUpdate({ current, fetch: github({ tag, prerelease }), docker: false });

  test("a newer release is announced, with its release notes", async () => {
    expect(await check("v0.3.2")).toEqual({ current: "0.3.1", latest: "0.3.2", url: "https://github.com/abdullah-bl/onebase/releases/tag/v0.3.2", docker: false });
    expect((await check("v0.10.0"))?.latest).toBe("0.10.0");
    expect((await check("v1.0.0"))?.latest).toBe("1.0.0");
  });

  test("the same or an older release isn't", async () => {
    expect(await check("v0.3.1")).toBeNull();
    expect(await check("v0.3.0")).toBeNull();
    expect(await check("v0.2.9", "0.10.0")).toBeNull();
  });

  test("prereleases and tags that aren't versions aren't", async () => {
    expect(await check("v0.4.0", "0.3.1", true)).toBeNull();
    expect(await check("v0.4.0-rc.1")).toBeNull();
    expect(await check("nightly")).toBeNull();
  });

  test("the request is a plain GET of the latest release with a generic User-Agent", async () => {
    const seen: Seen[] = [];
    await checkForUpdate({ current: "0.3.1", fetch: github({ tag: "v0.3.2" }, seen) });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.github.com/repos/abdullah-bl/onebase/releases/latest");
    expect(seen[0]!.init?.method).toBeUndefined();
    expect(seen[0]!.init?.body).toBeUndefined();
    expect(seen[0]!.init?.headers).toEqual({ Accept: "application/vnd.github+json", "User-Agent": "onebase-cli" });
  });
});

describe("the daily check", () => {
  test("finds a newer release a little after it starts, and only then", async () => {
    const seen: Seen[] = [];
    const updates = startUpdateCheck({ current: "0.3.1", fetch: github({ tag: "v0.3.2" }, seen), delayMs: 20, docker: true });
    expect(updates.latest()).toBeNull();
    expect(seen).toHaveLength(0);
    await Bun.sleep(80);
    updates.stop();
    expect(updates.latest()).toMatchObject({ latest: "0.3.2", docker: true });
    expect(seen).toHaveLength(1);
  });

  test("stopped before its first check, it never asks", async () => {
    const seen: Seen[] = [];
    startUpdateCheck({ fetch: github({ tag: "v9.9.9" }, seen), delayMs: 10 }).stop();
    await Bun.sleep(40);
    expect(seen).toHaveLength(0);
  });

  for (const [name, answer] of [
    ["rate limited", { status: 403 }],
    ["offline", new TypeError("Unable to connect")],
    ["timed out", new DOMException("The operation timed out.", "TimeoutError")],
  ] as const) {
    test(`${name}: no notice, one quiet line, nothing thrown`, async () => {
      const lines: string[] = [];
      const updates = startUpdateCheck({ current: "0.3.1", fetch: github(answer), log: (line) => lines.push(line), delayMs: 60_000 });
      await updates.check();
      updates.stop();
      expect(updates.latest()).toBeNull();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith("Couldn't check for a newer onebase");
    });
  }

  test("a GitHub that doesn't answer is given up on", async () => {
    const lines: string[] = [];
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    const updates = startUpdateCheck({ fetch: hang, log: (line) => lines.push(line), delayMs: 60_000, timeoutMs: 20 });
    await updates.check();
    updates.stop();
    expect(updates.latest()).toBeNull();
    expect(lines).toHaveLength(1);
  });

  test("a failed check keeps the release an earlier one found", async () => {
    let answer: Parameters<typeof github>[0] = { tag: "v0.3.2" };
    const updates = startUpdateCheck({ current: "0.3.1", fetch: (url, init) => github(answer)(url, init), log: () => {}, delayMs: 60_000 });
    await updates.check();
    answer = { status: 500 };
    await updates.check();
    updates.stop();
    expect(updates.latest()?.latest).toBe("0.3.2");
  });
});

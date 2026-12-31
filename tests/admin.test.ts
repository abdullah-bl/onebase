import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { describeConfig } from "../src/engine/admin";
import { CallLog } from "../src/engine/calllog";
import { OnebaseError } from "../src/engine/database";
import { SubscriptionManager } from "../src/engine/sync";
import { tool } from "../src/mcp";
import { cronJobs, defineSchema, defineTable, httpAction, internalMutation, mutation, query } from "../src/server";
import { OneBaseError, v } from "../src/values";
import { defineComponents } from "../src/components";
import { aggregate } from "../src/components/aggregate";
import { rateLimiter } from "../src/components/rate-limiter";

const schema = defineSchema({
  notes: defineTable({ text: v.string(), done: v.boolean() }),
});

let flakyWorks = false;

const modules = {
  notes: {
    list: query({ args: {}, handler: (ctx) => ctx.db.query("notes").collect() }),
    // Long by nature (say, a model streaming an answer): the dashboard judges it against this.
    summarize: query({ args: {}, expectedMs: 5_000, handler: () => "ok" }),
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx, { text }) => {
        console.log("adding", text);
        return ctx.db.insert("notes", { text, done: false });
      },
    }),
    whoami: query({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null }),
    secret: internalMutation({ args: {}, handler: async () => "internal ok" }),
    later: mutation({ args: {}, handler: (ctx) => ctx.scheduler.runAfter(60_000, "notes:secret", {}) }),
    flaky: internalMutation({
      args: {},
      handler: async () => {
        if (!flakyWorks) throw new Error("flaky failed");
        return "fine";
      },
    }),
    flakyLater: mutation({ args: {}, handler: (ctx) => ctx.scheduler.runAfter(0, "notes:flaky", {}) }),
  },
};

describe("dashboard admin API", () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let base: string;
  const KEY = "test-admin-key-0123456789";

  const admin = async (name: string, body: unknown = {}, key = KEY) => {
    const res = await fetch(`${base}/_admin/api/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any, res };
  };
  const ok = async (name: string, body: unknown = {}) => {
    const { body: r } = await admin(name, body);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };

  beforeAll(async () => {
    process.env.ONEBASE_ADMIN_KEY = KEY;
    dataDir = mkdtempSync(join(tmpdir(), "onebase-admin-"));
    const crons = cronJobs();
    crons.daily("nightly", { hourUTC: 2, minuteUTC: 0 }, "notes:secret");
    app = await startApp({ schema, modules, crons, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    base = `http://127.0.0.1:${app.server.port}`;
  });

  afterAll(async () => {
    delete process.env.ONEBASE_ADMIN_KEY;
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("serves the app and rejects requests without the key", async () => {
    const page = await fetch(`${base}/_admin`);
    expect(await page.text()).toContain("/_admin/app.js");
    expect((await fetch(`${base}/_admin/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await admin("overview", {}, "wrong")).status).toBe(401);
    expect((await admin("overview", {}, "")).status).toBe(401);
  });

  test("can't be framed, opened and scripted, or made to run injected script", async () => {
    const page = await fetch(`${base}/_admin`);
    const html = await page.text();
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-eval");
    // The only inline script (the theme) is allowed by its hash; nothing else inline runs.
    const scriptSrc = /script-src ([^;]+)/.exec(csp)![1]!;
    expect(scriptSrc).not.toContain("unsafe-inline");
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(inline.length).toBe(1);
    const hash = new Bun.CryptoHasher("sha256").update(inline[0]!).digest("base64");
    expect(scriptSrc).toContain(`'sha256-${hash}'`);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    // The API and assets carry the same headers.
    for (const res of [await fetch(`${base}/_admin/app.js`), (await admin("overview", {}, "wrong")).res, await fetch(`${base}/_admin/nope`)]) {
      expect(res.headers.get("content-security-policy")).toBe(csp);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  test("serves its own fonts, cached for good under hashed names", async () => {
    const css = await (await fetch(`${base}/_admin/app.css`)).text();
    const names = [...css.matchAll(/fonts\/(plex-[a-z0-9-]+\.woff2)/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThanOrEqual(4);
    const res = await fetch(`${base}/_admin/fonts/${names[0]}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("font/woff2");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 4))).toBe("wOF2");
    expect((await fetch(`${base}/_admin/fonts/nope.woff2`)).status).toBe(404);
    expect(await (await fetch(`${base}/_admin`)).text()).toContain(`/_admin/fonts/plex-sans-`);
  });

  test("the dashboard keeps the key out of localStorage", async () => {
    const source = await Bun.file(new URL("../src/dashboard/api.ts", import.meta.url)).text();
    expect(source).not.toMatch(/localStorage\.setItem/);
    expect(source).toMatch(/sessionStorage\.setItem\(STORAGE_KEY/);
    // And the shipped bundle is built from it.
    const { dashboardAssets } = await import("../src/dashboard/bundle.generated");
    expect(dashboardAssets.js).not.toMatch(/localStorage\.setItem\("ob-admin-key"/);
    expect(dashboardAssets.js).toContain('localStorage.removeItem("ob-admin-key")');
  });

  test("every answer says how long the server worked, which sets the dashboard's pace", async () => {
    for (const [name, body] of [["documents", { table: "notes" }], ["documents", {}]] as const) {
      const { res } = await admin(name, body);
      expect(res.headers.get("Server-Timing")).toMatch(/^total;dur=\d+\.\d$/);
    }
  });

  test("documents: finds text in any field, and sorts by any field without losing rows", async () => {
    await ok("insert", { table: "notes", doc: { text: "Sara: hello", done: true } });
    await ok("insert", { table: "notes", doc: { text: "ali says HELLO", done: false } });
    const third = await ok("insert", { table: "notes", doc: { text: "bye", done: false } });

    const texts = (r: any) => r.page.map((d: any) => d.text);
    expect(texts(await ok("documents", { table: "notes", search: "hello" })).sort()).toEqual(["Sara: hello", "ali says HELLO"]);
    expect(texts(await ok("documents", { table: "notes", search: "sara", searchField: "text" }))).toEqual(["Sara: hello"]);
    expect(texts(await ok("documents", { table: "notes", search: "true", searchField: "text" }))).toEqual([]);
    expect(texts(await ok("documents", { table: "notes", search: "hello", filter: { done: false } }))).toEqual(["ali says HELLO"]);
    // A whole id finds its document.
    expect(texts(await ok("documents", { table: "notes", search: third }))).toEqual(["bye"]);

    expect(texts(await ok("documents", { table: "notes", sort: "text", order: "asc" }))).toEqual(["Sara: hello", "ali says HELLO", "bye"]);
    const sorted: string[] = [];
    for (let cursor: string | null = null, done = false; !done; ) {
      const page: any = await ok("documents", { table: "notes", sort: "text", order: "desc", numItems: 1, cursor });
      sorted.push(...texts(page));
      cursor = page.continueCursor;
      done = page.isDone;
    }
    expect(sorted).toEqual(["bye", "ali says HELLO", "Sara: hello"]);
    // Nobody has this field: every document still comes back, a page at a time.
    const first = await ok("documents", { table: "notes", sort: "missing", numItems: 2 });
    const rest = await ok("documents", { table: "notes", sort: "missing", numItems: 2, cursor: first.continueCursor });
    expect([...first.page, ...rest.page].length).toBe(3);
    expect(rest.isDone).toBe(true);
    await ok("delete", { ids: (await ok("documents", { table: "notes" })).page.map((d: any) => d._id) });
  });

  test("a client's bad arguments are told apart from a function's own failure", async () => {
    await expect(app.runtime.call("notes:add", { text: 1 }, { source: "client" })).rejects.toThrow("Invalid arguments");
    const [last] = (await ok("calls", { limit: 1 })) as any[];
    expect(last).toMatchObject({ name: "notes:add", ok: false, reason: "arguments" });
    expect((await ok("metrics")).functions.find((f: any) => f.name === "notes:add")).toMatchObject({ errors: 1, unexpected: 0, badArguments: 1 });
  });

  test("browses and edits documents, with schema validation", async () => {
    const id = await app.runtime.runMutation("notes:add", { text: "first" });
    const overview = await ok("overview");
    expect(overview.tables).toEqual([{ name: "notes", count: 1, inSchema: true }]);
    // No update check unless asked for (only `onebase serve` from a binary asks).
    expect(overview.update).toBeNull();

    const page = await ok("documents", { table: "notes", numItems: 10 });
    expect(page.page[0]).toMatchObject({ _id: id, text: "first", done: false });

    const newId = await ok("insert", { table: "notes", doc: { text: "from the dashboard", done: true } });
    expect((await ok("documents", { table: "notes", filter: { done: true } })).page.map((d: any) => d._id)).toEqual([newId]);

    const bad = await admin("replace", { id: newId, doc: { text: 42, done: true } });
    expect(bad.body.error).toContain("document.text must be v.string()");

    await ok("patch", { id: newId, fields: { text: "edited" } });
    expect((await ok("documents", { table: "notes", id: newId })).page[0].text).toBe("edited");

    await ok("delete", { ids: [newId] });
    expect((await ok("documents", { table: "notes", id: newId })).page).toEqual([]);
  });

  test("dashboard edits update live queries", async () => {
    const subs = new SubscriptionManager(app.runtime);
    const seen: number[] = [];
    subs.subscribe("notes:list", {}, null, (u) => u.ok && seen.push((u.value as unknown[]).length));
    await Bun.sleep(50);
    const before = seen.at(-1)!;
    await ok("insert", { table: "notes", doc: { text: "live", done: false } });
    await Bun.sleep(50);
    expect(seen.at(-1)).toBe(before + 1);
  });

  test("runs any function, including internal ones and as a user", async () => {
    const fns = await ok("functions");
    expect(fns.find((f: any) => f.name === "notes:add")).toMatchObject({ type: "mutation", visibility: "public", args: { kind: "object" } });
    expect(await ok("run", { name: "notes:secret", args: {} })).toMatchObject({ ok: true, value: "internal ok" });
    expect(await ok("run", { name: "notes:whoami", args: {}, identity: { subject: "user_7" } })).toMatchObject({ value: "user_7" });
    const failed = await ok("run", { name: "notes:add", args: { text: 5 } });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("args.text must be v.string()");
  });

  test("logs calls with their source and console output", async () => {
    await app.runtime.runMutation("notes:add", { text: "logged" }, { source: "client" });
    const calls = await ok("calls", { limit: 50 });
    const call = calls.filter((c: any) => c.name === "notes:add" && c.source === "client").at(-1);
    expect(call).toMatchObject({ type: "mutation", ok: true });
    expect(call.lines).toEqual([{ level: "log", text: "adding logged" }]);
  });

  test("streams calls and commits as server-sent events", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/_admin/api/events`, { headers: { Authorization: `Bearer ${KEY}` }, signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const read = (async () => {
      while (!text.includes("event: commit")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += value;
      }
    })();
    await Bun.sleep(50);
    await app.runtime.runMutation("notes:add", { text: "streamed" });
    await Promise.race([read, Bun.sleep(2000)]);
    controller.abort();
    expect(text).toContain("event: stats");
    expect(text).toContain("event: call");
    expect(text).toContain('event: commit\ndata: {"tables":["notes"]}');
  });

  test("a slow reader of the event stream misses calls, not which tables changed", async () => {
    const socket = net.connect(Number(new URL(base).port), "127.0.0.1");
    let text = "";
    socket.on("data", (d) => (text += d.toString()));
    socket.write(`GET /_admin/api/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\n\r\n`);
    while (!text.includes("event: stats")) await Bun.sleep(10);
    socket.pause();
    // 40 MB of calls: more than the system's buffers take, and than what may wait.
    const name = `many:${"x".repeat(100_000)}`;
    for (let i = 0; i < 400; i++) {
      app.runtime.calls.record(name, "query", "client");
      if (i % 20 === 0) await Bun.sleep(1);
    }
    await app.runtime.runMutation("notes:add", { text: "while it was away" });
    socket.resume();
    const commit = 'event: commit\ndata: {"tables":["notes"]}';
    for (let i = 0; i < 300 && !text.includes(commit); i++) await Bun.sleep(10);
    expect(text).toContain(commit);
    expect(text.length).toBeLessThan(20_000_000);
    socket.destroy();
  });

  test("scheduler jobs and crons", async () => {
    await app.runtime.runMutation("notes:later", {});
    const [job] = await ok("jobs", { state: "pending" });
    expect(job).toMatchObject({ fn: "notes:secret", state: "pending" });
    await ok("cancelJob", { id: job.id });
    expect(await ok("jobs", { state: "canceled" })).toHaveLength(1);
    const [cron] = await ok("crons");
    expect(cron).toMatchObject({ name: "nightly", fn: "notes:secret", schedule: "0 2 * * *" });
    expect(cron.nextRun).toBeGreaterThan(Date.now());
  });

  test("reports failed jobs and retries them", async () => {
    const until = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await check()); i++) await Bun.sleep(10);
    };
    const failedCount = async () => (await ok("scheduler")).jobs.failed ?? 0;

    await app.runtime.runMutation("notes:flakyLater", {});
    await app.runtime.runMutation("notes:flakyLater", {});
    await until(async () => (await failedCount()) === 2);
    const summary = await ok("scheduler");
    expect(summary.jobs.failed).toBe(2);
    expect(summary.lastFailed).toMatchObject({ fn: "notes:flaky", error: "flaky failed" });
    expect(summary.crons[0]).toMatchObject({ name: "nightly" });

    const [first, second] = await ok("jobs", { state: "failed" });
    expect(await ok("retryJob", { id: first.id })).toEqual({ retried: 1 });
    await until(async () => (await failedCount()) === 2 && !(await ok("jobs", { state: "pending" })).some((j: any) => j.id === first.id));
    expect(await ok("retryJob", { id: "not-a-job" })).toEqual({ retried: 0 });

    flakyWorks = true;
    expect(await ok("retryFailedJobs")).toEqual({ retried: 2 });
    await until(async () => (await ok("jobs", { state: "done" })).length >= 2);
    expect((await ok("jobs", { state: "done" })).map((j: any) => j.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(await failedCount()).toBe(0);
  });

  test("reports traffic and per-function latency", async () => {
    await app.runtime.runMutation("notes:add", { text: "measured" }, { source: "client" });
    await ok("run", { name: "notes:add", args: { text: 5 } });
    const metrics = await ok("metrics");
    expect(metrics.seconds).toHaveLength(60);
    expect(metrics.minutes).toHaveLength(60);
    expect(metrics.ranges["1m"].calls).toBeGreaterThanOrEqual(2);
    const add = metrics.functions.find((f: any) => f.name === "notes:add");
    expect(add).toMatchObject({ type: "mutation" });
    expect(add.errors).toBeGreaterThanOrEqual(1);
    expect(add.lastError).toContain("args.text must be v.string()");
    expect(add.p95).toBeGreaterThan(0);
    expect(add.expectedMs).toBeNull();
  });

  test("a function's expectedMs reaches the metrics, so the dashboard judges it against that", async () => {
    await app.runtime.runQuery("notes:summarize", {}, { source: "client" });
    const metrics = await ok("metrics");
    expect(metrics.functions.find((f: any) => f.name === "notes:summarize")).toMatchObject({ type: "query", expectedMs: 5_000 });
  });

  test("expectedMs must be a positive number of milliseconds", () => {
    for (const bad of [0, -5, Number.NaN, "60s"]) {
      expect(() => query({ args: {}, expectedMs: bad as any, handler: () => null })).toThrow("expectedMs must be a positive number");
      expect(() => httpAction(() => new Response(), { expectedMs: bad as any })).toThrow("expectedMs must be a positive number");
    }
    // Infinity turns the warning off.
    expect(query({ args: {}, expectedMs: Infinity, handler: () => null }).expectedMs).toBe(Infinity);
    expect(query({ args: {}, expectedMs: 1500, handler: () => null }).expectedMs).toBe(1500);
    expect("expectedMs" in query({ args: {}, handler: () => null })).toBe(false);
  });

  test("HTTP actions and MCP tools carry expectedMs too", () => {
    expect(httpAction(() => new Response(), { expectedMs: 60_000 }).expectedMs).toBe(60_000);
    expect("expectedMs" in httpAction(() => new Response())).toBe(false);
    expect(tool({ description: "d", expectedMs: 60_000, handler: async () => 1 }).expectedMs).toBe(60_000);
  });

  test("uploads a file with a token from the dashboard", async () => {
    const token = await ok("uploadToken");
    const res = await fetch(`${base}/api/storage/upload?token=${token}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "from the dashboard" });
    const { storageId } = (await res.json()) as { storageId: string };
    expect((await ok("files")).map((f: any) => f.id)).toContain(storageId);
    await ok("deleteFile", { id: storageId });
    expect((await fetch(`${base}/api/storage/upload?token=${token}`, { method: "POST", body: "again" })).ok).toBe(false);
  });

  test("lists and deletes files", async () => {
    const id = await app.runtime.actionCtx(null).storage.store(new Blob(["hello"], { type: "text/plain" }));
    const files = await ok("files");
    expect(files[0]).toMatchObject({ id, size: 5 });
    expect(files[0].contentType).toStartWith("text/plain");
    await ok("deleteFile", { id });
    expect(await ok("files")).toEqual([]);
    expect((await fetch(`${base}/api/storage/${id}`)).status).toBe(404);
  });
});

test("the dashboard can be turned off", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "onebase-admin-off-"));
  const app = await startApp({ schema: null, modules: {}, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, dashboard: false });
  try {
    expect((await fetch(`http://127.0.0.1:${app.server.port}/_admin`)).status).toBe(404);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

describe("call metrics", () => {
  const run = (log: CallLog, name: string, ms = 0, fail = false) =>
    log
      .track(name, "query", "client", async () => {
        if (ms) await Bun.sleep(ms);
        if (fail) throw new Error("no");
      })
      .catch(() => {});

  describe("slow functions", () => {
    const SLOW = 25;
    const timed = (log: CallLog, name: string, ms: number, expectedMs?: number) =>
      log.track(name, "query", "client", async () => (ms ? Bun.sleep(ms) : undefined), expectedMs);
    const stat = (log: CallLog, name: string) => log.metrics().functions.find((f) => f.name === name)!;

    test("a function is slow when its p95 is above its expectedMs", async () => {
      const log = new CallLog();
      await Promise.all([timed(log, "a:over", SLOW, 5), timed(log, "a:under", SLOW, 60_000), timed(log, "a:default", SLOW)]);
      expect(stat(log, "a:over")).toMatchObject({ slow: true, expectedMs: 5 });
      expect(stat(log, "a:under")).toMatchObject({ slow: false, expectedMs: 60_000 });
      // No expectedMs: the type's default (1s for a query).
      expect(stat(log, "a:default")).toMatchObject({ slow: false, expectedMs: null });
    });

    test("an expectedMs longer than the histogram's old 74s top can still be passed", () => {
      const log = new CallLog();
      const at = Date.now();
      const add = (name: string, ms: number, expectedMs: number) =>
        (log as any).add({ id: 0, at: at - ms, name, type: "action", source: "client", ms, ok: true, lines: [] }, false, expectedMs);
      add("a:stream", 10 * 60_000, 3 * 60_000);
      add("a:fine", 2 * 60_000, 3 * 60_000);
      expect(stat(log, "a:stream").slow).toBe(true);
      expect(stat(log, "a:stream").p95).toBe(10 * 60_000);
      expect(stat(log, "a:fine").slow).toBe(false);
    });

    test("one slow call in twenty is not a slow p95, two are", async () => {
      const log = new CallLog();
      for (const name of ["a:one", "a:two"]) await Promise.all(Array.from({ length: 18 }, () => timed(log, name, 0, 15)));
      await Promise.all([timed(log, "a:one", 0, 15), timed(log, "a:one", SLOW, 15), timed(log, "a:two", SLOW, 15), timed(log, "a:two", SLOW, 15)]);
      expect(stat(log, "a:one").slow).toBe(false);
      expect(stat(log, "a:two").slow).toBe(true);
    });

    test("expectedMs: Infinity never flags, and shows no expected duration", async () => {
      const log = new CallLog();
      await timed(log, "a:runner", SLOW, Infinity);
      expect(stat(log, "a:runner")).toMatchObject({ slow: false, expectedMs: null });
    });
  });

  test("adds up calls and errors per function", async () => {
    const log = new CallLog();
    await run(log, "a:one");
    await run(log, "a:one", 0, true);
    await run(log, "a:two");
    const m = log.metrics();
    expect(m.ranges["15m"]).toMatchObject({ calls: 3, errors: 1 });
    expect(m.functions.find((f) => f.name === "a:one")).toMatchObject({ calls: 2, errors: 1, lastError: "no" });
    expect(m.seconds.reduce((sum, p) => sum + p.ok + p.err, 0)).toBe(3);
  });

  test("only failures someone should look at count as unexpected", async () => {
    const log = new CallLog();
    const fail = (name: string, source: "client" | "function" | "dashboard", err: Error) =>
      log.track(name, "mutation", source, () => Promise.reject(err)).catch(() => {});
    const badArgs = (name: string) => Object.assign(new OnebaseError("Invalid arguments"), { argumentsOf: name });
    await fail("a:f", "client", new OneBaseError("Slow down."));
    await fail("a:f", "client", badArgs("a:f"));
    await fail("a:f", "dashboard", new Error("trying things"));
    const stat = () => log.metrics().functions[0]!;
    expect(stat()).toMatchObject({ errors: 3, unexpected: 0, badArguments: 1, lastUnexpected: null });
    expect(log.metrics().ranges["1h"]).toMatchObject({ errors: 3, unexpected: 0 });
    // A crash, bad arguments the app passed itself, and bad arguments to a function this one called.
    await fail("a:f", "client", new Error("boom"));
    await fail("a:f", "function", badArgs("a:f"));
    await fail("a:f", "client", badArgs("a:other"));
    expect(stat()).toMatchObject({ errors: 6, unexpected: 3, badArguments: 1, lastUnexpected: "Invalid arguments" });
    expect(log.recent(6).map((r) => r.reason)).toEqual(["refused", "arguments", undefined, undefined, undefined, undefined]);
  });

  test("cached answers count as calls but not as latency", () => {
    const log = new CallLog();
    log.record("a:cached", "query", "client");
    const [f] = log.metrics().functions;
    expect(f).toMatchObject({ calls: 1, cached: 1, p50: null, p95: null });
    expect(log.metrics().minutes.at(-1)).toMatchObject({ ok: 1, p95: null });
  });

  test("percentiles land near the real duration", async () => {
    const log = new CallLog();
    await run(log, "a:slow", 40);
    const [f] = log.metrics().functions;
    expect(f!.p95!).toBeGreaterThanOrEqual(30);
    expect(f!.p95!).toBeLessThan(100);
  });

  test("forgets what's older than the window", async () => {
    const log = new CallLog();
    await run(log, "a:one", 0, true);
    const later = log.metrics(Date.now() + 2 * 3_600_000);
    expect(later.functions).toEqual([]);
    expect(later.ranges["1h"].calls).toBe(0);
    expect(later.minutes.every((p) => p.ok + p.err === 0)).toBe(true);
  });

  test("keeps a bounded number of names, however many paths clients invent", async () => {
    const log = new CallLog();
    for (let i = 0; i < 600; i++) log.record(`GET /x/${i}`, "http", "http");
    const names = log.metrics().functions;
    expect(names).toHaveLength(501);
    expect(names.find((f) => f.name === "(other)")).toMatchObject({ calls: 100 });
    expect(log.metrics().ranges["1h"].calls).toBe(600);
  });
});

describe("recent calls", () => {
  const filled = (max: number, calls: number) => {
    const log = new CallLog(max);
    for (let i = 1; i <= calls; i++) log.record(`c${i}`, "query", "client");
    return log;
  };
  const names = (log: CallLog, limit?: number) => log.recent(limit).map((c) => c.name);

  test("returns everything oldest first until the log is full", () => {
    expect(names(filled(5, 0))).toEqual([]);
    expect(names(filled(5, 3))).toEqual(["c1", "c2", "c3"]);
    expect(names(filled(5, 3), 2)).toEqual(["c2", "c3"]);
    expect(names(filled(5, 3), 4)).toEqual(["c1", "c2", "c3"]);
    expect(names(filled(5, 5))).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  });

  test("keeps the newest records in order after wrapping around", () => {
    // After 7 calls in 5 slots the newest two sit at the start of the array.
    const log = filled(5, 7);
    expect(names(log)).toEqual(["c3", "c4", "c5", "c6", "c7"]);
    expect(names(log, 2)).toEqual(["c6", "c7"]); // Stops before the seam.
    expect(names(log, 3)).toEqual(["c5", "c6", "c7"]); // Crosses it.
    expect(names(log, 9)).toEqual(["c3", "c4", "c5", "c6", "c7"]);
  });

  test("agrees with slicing a plain array at every position", () => {
    for (let calls = 0; calls <= 12; calls++) {
      const all = Array.from({ length: calls }, (_, i) => `c${i + 1}`);
      const log = filled(5, calls);
      for (let limit = 1; limit <= 7; limit++) expect(names(log, limit)).toEqual(all.slice(-5).slice(-limit));
    }
  });

  test("handles limits that aren't positive whole numbers", () => {
    const log = filled(5, 7);
    expect(names(log, 0)).toEqual([]);
    expect(names(log, -2)).toEqual([]);
    expect(names(log, 2.5)).toEqual(["c6", "c7"]);
    expect(names(log, Infinity)).toEqual(["c3", "c4", "c5", "c6", "c7"]);
  });

  test("a log that keeps nothing still counts and notifies", () => {
    const log = new CallLog(0);
    const heard: string[] = [];
    log.listen((c) => heard.push(c.name));
    log.record("c1", "query", "client");
    expect(log.recent()).toEqual([]);
    expect(log.totals.calls).toBe(1);
    expect(heard).toEqual(["c1"]);
  });

  test("evicting old records leaves totals, listeners and metrics counting every call", () => {
    const log = new CallLog(2);
    const heard: number[] = [];
    log.listen((c) => heard.push(c.id));
    for (let i = 0; i < 5; i++) log.record("a:one", "query", "client");
    expect(log.recent().map((c) => c.id)).toEqual([4, 5]);
    expect(heard).toEqual([1, 2, 3, 4, 5]);
    expect(log.totals.calls).toBe(5);
    expect(log.metrics().ranges["1h"].calls).toBe(5);
  });
});

describe("dashboard admin API: components", () => {
  const KEY = "test-admin-key-0123456789";
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;

  beforeAll(async () => {
    process.env.ONEBASE_ADMIN_KEY = KEY;
    dataDir = mkdtempSync(join(tmpdir(), "onebase-admin-components-"));
    const components = defineComponents({
      counts: aggregate({ table: "notes", sortKey: (d: { text: string }) => d.text }),
      limiter: rateLimiter({ rates: { send: { kind: "fixed window", rate: 1, period: 1000 } } }),
    });
    app = await startApp({ schema, modules: {}, components: components as any, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
  });

  afterAll(async () => {
    delete process.env.ONEBASE_ADMIN_KEY;
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("lists each mount, what it is, and the app tables it follows", async () => {
    await app.runtime.hooksReady();
    const res = await fetch(`http://127.0.0.1:${app.server.port}/_admin/api/components`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "{}" });
    const { value } = (await res.json()) as any;
    expect(value).toEqual([
      expect.objectContaining({ name: "counts", component: "aggregate", auth: false, expose: [], httpPrefix: "/counts", follows: [{ table: "notes", state: "ready" }], routes: [] }),
      expect.objectContaining({ name: "limiter", component: "rateLimiter", auth: false, expose: [], httpPrefix: "/limiter", follows: [] }),
    ]);
    // Configuration comes back as JSON, with functions named rather than dropped.
    expect(value[0].config.sortKey).toBe("ƒ sortKey");
    expect(value[1].functions).toContainEqual({ name: "components/limiter:limit", type: "mutation", internal: false });
    expect(value[0].functions.some((f: any) => f.internal)).toBe(true);
    expect(value[1].config).toEqual({ rates: { send: { kind: "fixed window", rate: 1, period: 1000 } } });
  });

  test("describes any configuration as JSON", () => {
    const deep: any = {};
    let at = deep;
    for (let i = 0; i < 10; i++) at = at.next = {};
    const out: any = describeConfig({ fn: function named() {}, n: 10n, when: new Date(0), list: Array.from({ length: 60 }, (_, i) => i), deep, gone: undefined });
    expect(out.fn).toBe("ƒ named");
    expect(out.n).toBe("10n");
    expect(out.when).toBe("1970-01-01T00:00:00.000Z");
    expect(out.list).toHaveLength(51);
    expect(out.list.at(-1)).toBe("… 10 more");
    expect(JSON.stringify(out.deep)).toContain('"…"');
    expect(out.gone).toBeNull();
  });
});

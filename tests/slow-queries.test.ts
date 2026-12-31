// Queries that have proved slow run on the query workers (see query-pool.ts), so that they don't hold
// up every other call on the main thread. Nobody may be able to tell from the answers: the same
// values and errors, a client's own writes in everything it reads afterwards, whole snapshots, and
// nothing of the old code's after a deploy.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { bundleProject } from "../src/deploy";
import { SqliteDriver } from "../src/engine/driver";
import { SlowQueries } from "../src/engine/query-pool";
import type { Runtime, RuntimeOptions } from "../src/engine/runtime";
import { SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { importBundle, loadProjectCode } from "../src/project";
import { openRuntime } from "./helpers";

const LIMIT = 1500;

const files = (version = "v1"): Record<string, string> => ({
  "schema.ts": `
    import { defineSchema, defineTable } from "onebase/server";
    import { v } from "onebase/values";
    export default defineSchema({ accounts: defineTable({ n: v.number(), money: v.number(), rev: v.number() }).index("by_n", ["n"]) });
  `,
  "app.ts": `
    import { createFunctionHandle, internalQuery, mutation, query } from "onebase/server";
    import { OneBaseError, v } from "onebase/values";
    import { internal } from "./_generated/api";

    const where = () => (Bun.isMainThread ? "main" : "worker");
    /** Computation that never yields and doesn't read the clock: about a millisecond for each million. */
    const burn = (n: number) => { let x = 1; for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; } return x; };
    const account = (ctx: any, n: number) => ctx.db.query("accounts").withIndex("by_n", (q: any) => q.eq("n", n)).unique();

    export const seed = mutation({ args: { n: v.number() }, handler: async (ctx, { n }) => { for (let i = 0; i < n; i++) await ctx.db.insert("accounts", { n: i, money: 100, rev: 0 }); } });
    /** Moves money from one account to another: the sum of all stays the same. */
    export const move = mutation({
      args: { from: v.number(), to: v.number(), much: v.number() },
      handler: async (ctx, { from, to, much }) => {
        const a = await account(ctx, from);
        await ctx.db.patch(a._id, { money: a.money - much, rev: a.rev + 1 });
        const b = await account(ctx, to);
        await ctx.db.patch(b._id, { money: b.money + much });
        return a.rev + 1;
      },
    });
    export const one = query({ args: { n: v.number(), burns: v.optional(v.number()) }, handler: async (ctx, { n, burns }) => { burn(burns ?? 0); return { ...(await account(ctx, n)), where: where(), version: "${version}" }; } });
    /** The sum of all accounts, read in two halves. */
    export const sum = query({
      args: { salt: v.optional(v.number()) },
      handler: async (ctx) => {
        const low = await ctx.db.query("accounts").withIndex("by_n", (q: any) => q.lt("n", 20)).collect();
        burn(300_000);
        const high = await ctx.db.query("accounts").withIndex("by_n", (q: any) => q.gte("n", 20)).collect();
        const all = [...low, ...high];
        return { money: all.reduce((s, a) => s + a.money, 0), rev: all.reduce((s, a) => s + a.rev, 0), version: "${version}" };
      },
    });
    export const busy = query({ args: { burns: v.number(), salt: v.optional(v.any()) }, handler: async (ctx, { burns }) => { burn(burns); return where(); } });
    export const other = query({ args: { burns: v.number(), salt: v.optional(v.any()) }, handler: async (ctx, { burns }) => { burn(burns); return where(); } });
    export const who = query({ args: {}, handler: async (ctx) => { burn(5_000_000); return [(await ctx.auth.getUserIdentity())?.subject ?? null, where()]; } });
    export const kinds = query({
      args: { kind: v.string(), x: v.any() },
      handler: async (ctx, { kind, x }) => {
        burn(5_000_000);
        console.debug("asked for", kind, x);
        if (kind === "refuse") throw new OneBaseError({ code: "NO", x });
        if (kind === "crash") throw new Error("inner detail");
        if (kind === "nothing") return undefined;
        if (kind === "write") return (ctx.db as any).insert("accounts", x);
        if (kind === "missing") return (ctx as any).runQuery("app:nope", {});
        if (kind === "nested") return ctx.runQuery(internal.app.secret, { x });
        return { x, list: [1, "two", null], text: "\\u2028 \\ud83d\\ude00", none: undefined };
      },
    });
    export const secret = internalQuery({ args: { x: v.any() }, handler: async (ctx, { x }) => ({ secret: x }) });
    export const handled = query({ args: {}, handler: async () => { burn(5_000_000); await createFunctionHandle(internal.app.secret); return where(); } });
    export const spin = query({ args: { on: v.boolean() }, handler: async (ctx, { on }) => { burn(5_000_000); if (on) while (true) {} return where(); } });
    export const die = query({ args: { on: v.boolean() }, handler: async (ctx, { on }) => { burn(5_000_000); if (on && !Bun.isMainThread) process.exit(1); return where(); } });
  `,
});

const root = mkdtempSync(join(tmpdir(), "onebase-slow-queries-"));
const opened: { runtime: Runtime; driver: SqliteDriver }[] = [];

function writeProject(name: string, files: Record<string, string>): string {
  const project = join(root, name, "onebase");
  mkdirSync(join(project, "_generated"), { recursive: true });
  for (const [file, source] of Object.entries(files)) writeFileSync(join(project, file), source);
  writeFileSync(join(project, "_generated", "api.ts"), `import { anyApi } from "onebase/server"; export const api: any = anyApi; export const internal: any = anyApi;`);
  return project;
}

/** A runtime running the project from disk, as `onebase serve` does, with live queries on top. No cache: every read runs. */
async function start(name: string, opts: Partial<RuntimeOptions> & { cacheBytes?: number } = {}) {
  const { cacheBytes = 0, ...rest } = opts;
  const code = await loadProjectCode(writeProject(name, files()));
  const started = (await openRuntime(() => new SqliteDriver(join(root, name, "db.sqlite")), { ...code, queryWorkers: 2, timeLimits: { queryMs: LIMIT }, ...rest })) as { runtime: Runtime; driver: SqliteDriver };
  opened.push(started);
  const { runtime, driver } = started;
  const subs = new SubscriptionManager(runtime, { cacheBytes });
  runtime.onDeploy(() => subs.rerunAll());
  const ask = async (path: string, args: Record<string, unknown> = {}, subject?: string) =>
    JSON.parse(await subs.query(`app:${path}`, args, subject ? { subject, issuer: "t", tokenIdentifier: `t|${subject}` } : null, "client"));
  /** Asks until a worker answers: the query has proved slow, and a worker has loaded the code. */
  const untilOnWorker = async (path: string, args: Record<string, unknown> = {}) => {
    const before = runtime.queryWorkerRuns;
    for (let i = 0; runtime.queryWorkerRuns === before; i++) {
      if (i > 200) throw new Error(`${path} never ran on a worker`);
      await ask(path, args).catch(() => {});
      await Bun.sleep(5);
    }
  };
  /** Both workers up, and the query known to be slow for sure. */
  const ready = async (path: string, args: Record<string, unknown> = {}) => {
    for (let i = 0; runtime.queryPool!.size < 2 || !runtime.queryPool!.slow.patience(`app:${path}`); i++) {
      if (i > 200) throw new Error("the workers didn't start");
      await Promise.all([1, 2, 3, 4].map(() => ask(path, args)));
      await Bun.sleep(1);
    }
    await Bun.sleep(100);
  };
  return { runtime, driver, subs, ask, untilOnWorker, ready };
}

afterAll(async () => {
  for (const { runtime, driver } of opened) {
    runtime.stop();
    await driver.close();
  }
  rmSync(root, { recursive: true, force: true });
});

test("a query proves slow by two slow runs in a row, or a very slow first one, and quick by one or two quick ones", () => {
  const slow = new SlowQueries(2);
  const took = (name: string, ...ms: number[]) => ms.map((m) => slow.took(name, m)).at(-1);
  expect(took("a", 3)).toBe(false);
  expect(took("a", 3)).toBe(true);
  expect(slow.patience("a")).toBe(0); // may still have been chance: it doesn't wait for a worker
  expect(took("a", 3)).toBe(true);
  expect(slow.patience("a")).toBeCloseTo(9);
  expect(took("a", 0.1, 0.1)).toBe(false);
  expect(took("first", 40)).toBe(true);
  // A pause in the middle of quick runs, however long, isn't the query's.
  expect(took("b", 0.1, 500)).toBe(false);
  expect(took("b", 0.1, 3, 0.1, 3, 0.1)).toBe(false);
  // One quick answer among many slow ones doesn't bring it back.
  expect(took("c", 9, 9, 9, 9, 9, 9, 0.1)).toBe(true);
  expect(took("c", 0.1)).toBe(false);
  const off = new SlowQueries(0);
  expect([off.took("a", 1000), off.took("a", 1000), off.has("a")]).toEqual([false, false, false]);
});

test("only a slow query moves to a worker, and it comes back once it's quick", async () => {
  const { runtime, ask, untilOnWorker } = await start("moves");
  for (let i = 0; i < 30; i++) expect(await ask("other", { burns: 0 })).toBe("main");
  expect(runtime.queryPool!.size).toBe(0); // no worker for an app without slow queries
  await untilOnWorker("busy", { burns: 8_000_000 });
  for (let i = 0; i < 10; i++) expect(await ask("busy", { burns: 8_000_000 })).toBe("worker");
  expect(await ask("other", { burns: 0 })).toBe("main");
  // Quick from now on. (A worker may take long over the first ones, with code it hasn't run before.)
  for (let i = 0; i < 6; i++) await ask("busy", { burns: 0 });
  expect(await ask("busy", { burns: 0 })).toBe("main");
});

test("a live query that is slow runs on a worker, also when its own client's write waits for it", async () => {
  const { runtime, subs, ready } = await start("live");
  await runtime.runMutation("app:seed", { n: 2 });
  await ready("one", { n: 0, burns: 8_000_000 });
  const me = {};
  const got: any[] = [];
  subs.subscribe("app:one", { n: 0, burns: 8_000_000 }, null, (u) => got.push(u.ok ? u.value : u), me);
  while (!got.length) await Bun.sleep(5);
  expect(got).toMatchObject([{ rev: 0, where: "worker" }]);
  for (let rev = 1; rev <= 5; rev++) {
    await runtime.runMutation("app:move", { from: 0, to: 1, much: 1 }, { settle: me });
    expect(got.at(-1)).toMatchObject({ rev, where: "worker" });
  }
});

test("a worker gives the answers, errors and call records the main thread gives", async () => {
  const here = await start("same-main", { queryWorkers: 0 });
  const there = await start("same-worker");
  await there.ready("kinds", { kind: "value", x: 0 });
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const value = (depth = 0): unknown => {
    const pick = Math.floor(random() * (depth > 2 ? 5 : 7));
    if (pick === 5) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1));
    if (pick === 6) return Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, (_, i) => [`k${i}`, value(depth + 1)]));
    return [null, random() < 0.5, random() * 1e6 - 5e5, `t${random()} "\\ é`, Math.floor(random() * 10)][pick];
  };
  const outcome = async (app: typeof here, args: Record<string, unknown>) => {
    const result = await app.subs.query("app:kinds", args, null, "client").catch((err) => {
      const { message, data } = app.runtime.toClientError(err, "app:kinds");
      return { message, data, raw: (err as Error).message };
    });
    const { ok, error, lines, source, reason } = app.runtime.calls.recent().findLast((c) => c.name === "app:kinds")!;
    return { result, call: { ok, error, source, reason, lines: lines.map((l) => [l.level, l.text]) } };
  };
  for (const kind of ["value", "refuse", "crash", "nothing", "write", "missing", "nested", "value", "value"]) {
    const args = { kind, x: value() };
    expect(await outcome(there, args)).toEqual(await outcome(here, args));
  }
  // Arguments the validators refuse, and functions a client may not call.
  for (const args of [{ kind: 1, x: 1 }, { kind: "value" }, { kind: "value", x: 1, y: 2 }]) expect(await outcome(there, args)).toEqual(await outcome(here, args));
  expect(there.runtime.queryWorkerRuns).toBeGreaterThan(4);
  expect(here.runtime.queryWorkerRuns).toBe(0);
  await expect(there.ask("secret", { x: 1 })).rejects.toThrow();
});

test("a worker knows who is asking, with and without the cache", async () => {
  for (const cacheBytes of [0, 2 ** 20]) {
    const { runtime, ask, untilOnWorker } = await start(`who-${cacheBytes}`, { cacheBytes });
    await runtime.runMutation("app:seed", { n: 2 });
    for (let i = 0; i < 4; i++) await ask("who", {}, `warm-${i}`);
    await untilOnWorker("busy", { burns: 8_000_000, salt: 1 }).catch(() => {});
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`);
    const answers = await Promise.all(users.map((u) => ask("who", {}, u)));
    expect(answers.map(([who]) => who)).toEqual(users);
    expect(await ask("who")).toEqual([null, expect.any(String)]);
  }
});

test("while the workers are busy, the main thread runs what has waited long enough", async () => {
  const { runtime, ask, ready } = await start("full");
  await ready("busy", { burns: 8_000_000 });
  await ready("spin", { on: false });
  const stuck = [1, 2].map(() => ask("spin", { on: true }).catch((err) => err.message));
  await Bun.sleep(20);
  const started = performance.now();
  // Both workers are held for the whole time limit; these don't wait for that.
  expect(await Promise.all(Array.from({ length: 8 }, (_, salt) => ask("busy", { burns: 8_000_000, salt })))).toEqual(Array(8).fill("main"));
  expect(performance.now() - started).toBeLessThan(LIMIT - 100);
  expect(await Promise.all(stuck)).toEqual(Array(2).fill(`app:spin didn't finish within the query time limit (${LIMIT}ms).`));
  // New workers take the place of the stopped ones.
  for (let i = 0; i < 100 && (await ask("busy", { burns: 8_000_000 })) !== "worker"; i++) await Bun.sleep(5);
  expect(await ask("busy", { burns: 8_000_000 })).toBe("worker");
  expect(runtime.calls.active).toBe(0);
});

test("more slow queries than the workers can do are shared with the main thread, and all are answered", async () => {
  const { ask, ready } = await start("shared");
  await ready("busy", { burns: 6_000_000 });
  const answers = await Promise.all(Array.from({ length: 60 }, (_, salt) => ask("busy", { burns: 6_000_000, salt })));
  expect(answers.filter((a) => a === "worker").length).toBeGreaterThan(5);
  expect(answers.filter((a) => a === "main").length).toBeGreaterThan(5);
});

test("a worker that stops fails only the query it was running", async () => {
  const { ask, ready } = await start("crash");
  await ready("die", { on: false });
  await expect(ask("die", { on: true })).rejects.toThrow("The query failed");
  for (let i = 0; i < 100 && (await ask("die", { on: false })) !== "worker"; i++) await Bun.sleep(5);
  expect(await ask("die", { on: false })).toBe("worker");
});

test("a slow query that needs the main thread stays there", async () => {
  const { ask, runtime } = await start("handle");
  for (let i = 0; i < 20; i++) {
    expect(await ask("handled")).toBe("main");
    await Bun.sleep(10);
  }
  expect(runtime.queryPool!.accepts("app:handled")).toBe(false);
});

test("calls on one connection are answered in order, and nobody else waits for its slow query", async () => {
  const app = await startApp({ ...(await loadProjectCode(writeProject("order", files()))), crons: null, dataDir: join(root, "order-data"), port: 0, hostname: "127.0.0.1", dev: false, quiet: true, queryWorkers: 2 });
  try {
    await app.runtime.runMutation("app:seed", { n: 2 });
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/sync`);
      await new Promise((ok) => (ws.onopen = ok));
      const answers: { id: number; value: any }[] = [];
      ws.onmessage = ({ data }) => {
        const m = JSON.parse(data as string);
        for (const r of m.results ?? [m]) answers.push({ id: r.requestId, value: r.value });
      };
      const call = (requestId: number, kind: string, path: string, args: unknown) => ws.send(JSON.stringify({ type: "call", kind, path: `app:${path}`, args, requestId }));
      return { ws, answers, call };
    };
    const [mine, theirs] = await Promise.all([connect(), connect()]);
    const got = async (from: typeof mine, n: number) => {
      for (let i = 0; from.answers.length < n; i++) {
        if (i > 1000) throw new Error("timed out waiting for the answers");
        await Bun.sleep(5);
      }
      return from.answers.splice(0);
    };
    for (let i = 0; ; i++) {
      if (i > 200) throw new Error("the query never ran on a worker");
      mine.call(0, "query", "one", { n: 0, burns: 8_000_000 + i });
      if ((await got(mine, 1))[0]!.value.where === "worker") break;
    }
    // Each sees what was called before it, and nothing that was called later.
    for (let round = 0; round < 5; round++) {
      mine.call(1, "query", "one", { n: 0, burns: 100_000_000 + round });
      mine.call(2, "query", "busy", { burns: 0 });
      mine.call(3, "mutation", "move", { from: 0, to: 1, much: 1 });
      mine.call(4, "query", "one", { n: 0, burns: 30_000_000 + round });
      mine.call(5, "query", "sum", {});
      theirs.call(9, "query", "busy", { burns: 0, salt: round });
      expect(await got(theirs, 1)).toEqual([{ id: 9, value: "main" }]);
      expect(mine.answers).toEqual([]);
      const answers = await got(mine, 5);
      expect(answers.map((a) => a.id)).toEqual([1, 2, 3, 4, 5]);
      expect([answers[0], answers[3], answers[4]].map((a) => a!.value.rev)).toEqual([round, round + 1, round + 1]);
    }
    mine.ws.close();
    theirs.ws.close();
  } finally {
    await app.close();
  }
}, 20_000);

test("off: with ONEBASE_SLOW_QUERY_MS=0, or without workers, every read runs on the main thread", async () => {
  for (const opts of [{ slowQueryMs: 0 }, { queryWorkers: 0 }]) {
    const { ask, runtime } = await start(`off-${Object.keys(opts)}`, opts);
    for (let i = 0; i < 8; i++) expect(await ask("busy", { burns: 8_000_000 })).toBe("main");
    expect(runtime.queryPool?.size ?? 0).toBe(0);
  }
});

test("workers plan with the statistics as they are now", async () => {
  const { runtime, driver, ask, ready } = await start("statistics");
  await ready("busy", { burns: 8_000_000 });
  let told = 0;
  const reopen = runtime.queryPool!.reopen.bind(runtime.queryPool);
  runtime.queryPool!.reopen = () => (told++, reopen());
  await runtime.runMutation("app:seed", { n: 3000 });
  await driver.optimize();
  await driver.optimize(); // nothing changed since: nobody is told
  expect(told).toBe(1);
  expect(await ask("busy", { burns: 8_000_000 })).toBe("worker");
  await ready("one", { n: 7, burns: 8_000_000 });
  expect(await ask("one", { n: 7, burns: 8_000_000 })).toMatchObject({ n: 7, where: "worker" });
});

// Every query is taken for a slow one here, so all of them go through the workers' queue, and to the
// main thread when that is long. Takes a few seconds.
for (const cacheBytes of [0, 2 ** 20]) {
  test(`many clients writing and reading while deploys go on: their own writes, whole snapshots, the new code (${cacheBytes ? "with" : "without"} the cache)`, async () => {
    const app = await start(`stress-${cacheBytes}`, { cacheBytes, slowQueryMs: 0.000_001, loadCode: importBundle });
    const { runtime, subs, ask } = app;
    const ACCOUNTS = 40;
    const CLIENTS = 16;
    await runtime.runMutation("app:seed", { n: ACCOUNTS });
    const bundles = await Promise.all(["v1", "v2", "v3"].map(async (v) => (await bundleProject(writeProject(`stress-${cacheBytes}-${v}`, files(v)))).code));
    await runtime.deploy({ code: bundles[0]! });
    const wrong: string[] = [];
    const count: Record<string, number> = {};
    const check = (ok: boolean, what: string) => {
      count[what.split(":")[0]!] = (count[what.split(":")[0]!] ?? 0) + 1;
      if (!ok) wrong.push(what);
    };
    let stop = false;
    let newest = 1;
    const final = new Map<string, any>();
    const clients = Array.from({ length: CLIENTS }, async (_, me) => {
      const owner = {};
      let rev = 0; // of this client's account, which only it takes money from
      let live = 0;
      let seen = 0; // the highest sum of revs any answer had
      const update = (key: string, f: (value: any) => void) => (u: QueryUpdate) => {
        if (!u.ok) return check(false, `live: ${u.error}`);
        final.set(key, u.value);
        f(u.value);
      };
      subs.subscribe("app:one", { n: me }, null, update(`one ${me}`, (v) => (check(v.rev >= live, `live went back: ${v.rev} < ${live}`), (live = v.rev))), owner);
      subs.subscribe("app:sum", { salt: me % 4 }, null, update(`sum ${me}`, (v) => check(v.money === ACCOUNTS * 100, `live whole: ${v.money}`)), owner);
      for (let i = 0; !stop; i++) {
        const deployed = newest;
        const x = Math.random();
        if (x < 0.4) {
          rev = (await runtime.runMutation("app:move", { from: me, to: CLIENTS + Math.floor(Math.random() * (ACCOUNTS - CLIENTS)), much: 1 }, { settle: owner })) as number;
          check(live >= rev, `own live query: ${live} < ${rev}`);
          const read = await ask("one", { n: me });
          check(read.rev === rev, `own write: ${read.rev} != ${rev}`);
          check(Number(read.version.slice(1)) >= deployed, `new code: ${read.version} after v${deployed}`);
        } else if (x < 0.8) {
          const sum = await ask("sum", x < 0.6 ? {} : { salt: i });
          check(sum.money === ACCOUNTS * 100, `whole snapshot: ${sum.money}`);
          check(sum.rev >= seen, `went back: ${sum.rev} < ${seen}`);
          check(Number(sum.version.slice(1)) >= deployed, `new code: ${sum.version} after v${deployed}`);
          seen = sum.rev;
        } else {
          const n = Math.floor(Math.random() * ACCOUNTS);
          check((await ask("one", { n })).n === n, "right one");
        }
      }
    });
    const everyone = Promise.all(clients);
    for (const v of [2, 3]) {
      await Bun.sleep(500);
      await runtime.deploy({ code: bundles[v - 1]! });
      newest = v;
    }
    await Bun.sleep(500);
    stop = true;
    await everyone;
    while (subs.waiting || runtime.calls.active) await Bun.sleep(5);
    await Bun.sleep(50);
    expect(wrong.slice(0, 5)).toEqual([]);
    // Every live query ended at the latest state.
    const truth = await ask("sum", { salt: -1 });
    for (let me = 0; me < CLIENTS; me++) expect(final.get(`sum ${me}`)).toEqual(truth);
    expect(count["own write"]).toBeGreaterThan(50);
    expect(count["whole snapshot"]).toBeGreaterThan(50);
    expect(runtime.queryWorkerRuns).toBeGreaterThan(10); // on a busy machine the workers take a while to start
    expect(runtime.calls.recent().filter((c) => !c.ok)).toEqual([]); // a deploy fails no call
  }, 30_000);
}

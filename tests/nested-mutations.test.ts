// Mutations whose calls overlap or outlive them: nested mutations that run side by side, promises
// nobody awaited, and errors nobody handled. Each nested call is all or nothing whatever the
// timing, nothing runs in a transaction that has ended, and no function takes the server down.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentServer, defineComponent, defineComponents, tableChangesValidator } from "../src/components";
import { MysqlDriver, type Driver } from "../src/engine/driver";
import type { CommitEvent, Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

const schema = defineSchema({
  rows: defineTable({ text: v.string() }),
  users: defineTable({ name: v.string() }),
});

/** A component that follows the app's rows and keeps their texts. */
const followedSchema = defineSchema({ seen: defineTable({ text: v.string() }) });
const c = componentServer<any, {}>();
const onChange = c.internalMutation({
  args: tableChangesValidator,
  handler: async (ctx, { changes }) => {
    for (const change of changes) await ctx.db.insert("seen", { text: (change.after as any).text });
  },
});
const texts = c.query({ args: {}, handler: async (ctx) => (await ctx.db.query("seen").collect()).map((d) => d.text).sort() });
const follower = defineComponent({ name: "follower", schema: followedSchema, functions: { onChange, texts }, hooks: () => [{ table: "rows", onChange }] });

/** What a scripted mutation does, one step after the other; those in "together" start at once. */
type Step =
  | { read: number }
  | { add: string }
  | { call: Step[] }
  | { together: Step[] }
  | { fail: string };

/** Promises a function left running, for the tests to look at. */
let left: Promise<unknown>[] = [];
const reads = async (ctx: any, n: number) => {
  for (let i = 0; i < n; i++) await ctx.db.query("rows").first();
};
const outcome = (r: PromiseSettledResult<unknown>) => (r.status === "fulfilled" ? "ok" : (r.reason as Error).message);

async function perform(ctx: any, steps: Step[], log: string[]): Promise<void> {
  for (const step of steps) {
    if ("read" in step) await reads(ctx, step.read);
    else if ("add" in step) await ctx.db.insert("rows", { text: step.add });
    else if ("fail" in step) throw new Error(step.fail);
    else if ("call" in step) {
      // The names of what this call stored, unless it was undone.
      const stored = await ctx.runMutation("rows:script", { steps: step.call }).catch(() => []);
      log.push(...stored);
      continue;
    } else await Promise.all(step.together.map((one) => perform(ctx, [one], log)));
    if ("add" in step) log.push(step.add);
  }
}

const child = { text: v.string(), before: v.optional(v.number()), after: v.optional(v.number()), fail: v.optional(v.boolean()) };
const modules = {
  rows: {
    texts: query({ args: {}, handler: async (ctx) => (await ctx.db.query("rows").collect()).map((d: any) => d.text).sort() }),
    followed: query({ args: {}, handler: (ctx: any) => ctx.components.follower.texts() }),
    add: mutation({
      args: child,
      handler: async (ctx, { text, before = 0, after = 0, fail }) => {
        await reads(ctx, before);
        await ctx.db.insert("rows", { text });
        await reads(ctx, after);
        if (fail) throw new Error(`${text} failed`);
        return text;
      },
    }),
    /** Runs the calls side by side, and `own` inserts by itself after that many reads. */
    sideBySide: mutation({
      args: { calls: v.array(v.object(child)), own: v.optional(v.number()) },
      handler: async (ctx, { calls, own }) => {
        const running = calls.map((c) => ctx.runMutation("rows:add" as any, c));
        const mine = own === undefined ? [] : [reads(ctx, own).then(() => ctx.db.insert("rows", { text: "own" })).then(() => "own")];
        return (await Promise.allSettled([...running, ...mine])).map(outcome);
      },
    }),
    viaAnother: mutation({ args: child, handler: async (ctx, args): Promise<any> => ctx.runMutation("rows:sideBySide" as any, { calls: [args, { ...args, text: args.text + "2" }] }) }),
    nestedSideBySide: mutation({
      args: {},
      handler: async (ctx): Promise<any> =>
        Promise.all([
          ctx.runMutation("rows:viaAnother" as any, { text: "a", before: 2, after: 1 }),
          ctx.runMutation("rows:viaAnother" as any, { text: "b", after: 3 }),
        ]),
    }),
    /** Returns (or throws) while a chain of calls it never awaited is still going. */
    late: mutation({
      args: { fail: v.optional(v.boolean()), reads: v.number() },
      handler: async (ctx, { fail, reads: n }) => {
        const chain = reads(ctx, n).then(() => ctx.db.insert("rows", { text: "late" }));
        left.push(chain.then(() => "stored", (err) => err));
        if (fail) throw new Error("changed my mind");
        return "done";
      },
    }),
    callsLate: mutation({ args: { fail: v.optional(v.boolean()) }, handler: async (ctx, { fail }) => {
      const result = await ctx.runMutation("rows:late" as any, { reads: 3, fail }).catch((err: Error) => err.message);
      await reads(ctx, 10);
      return result;
    } }),
    forgotten: mutation({ args: {}, handler: async (ctx) => {
      void ctx.db.insert("rows", { text: "insert" });
      void ctx.runMutation("rows:add" as any, { text: "call", before: 3, after: 3 });
      return "done";
    } }),
    lateRead: query({ args: {}, handler: async (ctx) => {
      left.push(Bun.sleep(30).then(() => ctx.db.query("rows").first()).then(() => "read", (err) => err));
      return "done";
    } }),
    addThenRead: mutation({ args: {}, handler: async (ctx) => {
      await ctx.db.insert("rows", { text: "mine" });
      // The child reads the component, so it's in the child's savepoint that the component hears of "mine".
      const error = await ctx.runMutation("rows:readFollowedAndFail" as any, {}).catch((err: Error) => err.message);
      return { error, followed: await (ctx as any).components.follower.texts() };
    } }),
    readFollowedAndFail: mutation({ args: {}, handler: async (ctx) => {
      throw new Error(`saw ${await (ctx as any).components.follower.texts()}`);
    } }),
    followedSideBySide: mutation({ args: {}, handler: async (ctx: any) => {
      await ctx.db.insert("rows", { text: "first" });
      return Promise.all([
        ctx.components.follower.texts(),
        ctx.runMutation("rows:add", { text: "gone", fail: true, after: 2 }).catch(() => "failed"),
        ctx.components.follower.texts(),
      ]);
    } }),
    reused: mutation({ args: {}, handler: async (ctx) => {
      const nested = ctx.runMutation("rows:add" as any, { text: "a", after: 2 });
      const doc = { text: "before" };
      const own = ctx.db.insert("rows", doc);
      doc.text = "after";
      await Promise.all([nested, own]);
    } }),
    script: mutation({ args: { steps: v.any() }, handler: async (ctx, { steps }) => {
      const log: string[] = [];
      await perform(ctx, steps as Step[], log);
      return log;
    } }),
    removeFile: mutation({ args: { id: v.string(), after: v.number(), fail: v.boolean() }, handler: async (ctx, { id, after, fail }) => {
      await ctx.storage.delete(id as any);
      await reads(ctx, after);
      if (fail) throw new Error("kept");
    } }),
    removeFiles: mutation({ args: { keep: v.string(), drop: v.string() }, handler: async (ctx, { keep, drop }) =>
      (await Promise.allSettled([
        ctx.runMutation("rows:removeFile" as any, { id: keep, after: 4, fail: true }),
        ctx.runMutation("rows:removeFile" as any, { id: drop, after: 0, fail: false }),
      ])).map(outcome),
    }),
    removeUser: mutation({ args: { id: v.string(), after: v.number(), fail: v.boolean() }, handler: async (ctx, { id, after, fail }) => {
      await ctx.db.delete(id as any);
      await reads(ctx, after);
      if (fail) throw new Error("kept");
    } }),
    removeUsers: mutation({ args: { keep: v.string(), drop: v.string() }, handler: async (ctx, { keep, drop }) =>
      (await Promise.allSettled([
        ctx.runMutation("rows:removeUser" as any, { id: keep, after: 4, fail: true }),
        ctx.runMutation("rows:removeUser" as any, { id: drop, after: 0, fail: false }),
      ])).map(outcome),
    }),
    addUser: mutation({ args: { name: v.string() }, handler: (ctx, a) => ctx.db.insert("users", a) }),
  },
};

for (const D of DRIVERS) describe(D.name, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let commits: string[];

  beforeEach(async () => {
    left = [];
    commits = [];
    dir = mkdtempSync(join(tmpdir(), "onebase-nested-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, components: defineComponents({ follower: follower.mount({}) }) }));
    await runtime.hooksReady();
    // What live queries are told about.
    runtime.onCommit(async (event: CommitEvent) => {
      for (const w of event.writes ?? []) if (w.table === "rows") commits.push((w.after as any).text);
    });
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (name: string, args: object = {}) => runtime.runMutation(`rows:${name}`, args) as Promise<any>;
  /** What's stored; live queries and table hooks must have heard of exactly that. */
  const stored = async () => {
    const texts = (await runtime.runQuery("rows:texts", {})).value as string[];
    expect([...commits].sort()).toEqual(texts);
    expect((await runtime.runQuery("rows:followed", {})).value).toEqual(texts);
    return texts;
  };

  describe("nested mutations side by side", () => {
    test("one that fails after the other succeeded undoes only itself", async () => {
      expect(await run("sideBySide", { calls: [{ text: "a", after: 4, fail: true }, { text: "b" }] })).toEqual(["a failed", "ok"]);
      expect(await stored()).toEqual(["b"]);
    });

    test("one that fails doesn't undo what its caller wrote meanwhile", async () => {
      for (const own of [0, 1, 2]) await run("sideBySide", { calls: [{ text: "a", after: 6, fail: true }], own });
      expect(await stored()).toEqual(["own", "own", "own"]);
    });

    test("one that ends first doesn't end the other", async () => {
      expect(await run("sideBySide", { calls: [{ text: "a", before: 1 }, { text: "b", after: 5 }] })).toEqual(["ok", "ok"]);
      expect(await stored()).toEqual(["a", "b"]);
    });

    test("when both fail, each has its own error and the caller goes on", async () => {
      expect(await run("sideBySide", { calls: [{ text: "a", after: 1, fail: true }, { text: "b", after: 4, fail: true }], own: 2 })).toEqual(["a failed", "b failed", "ok"]);
      expect(await stored()).toEqual(["own"]);
    });

    test("they may call others, side by side too", async () => {
      expect(await run("nestedSideBySide")).toEqual([["ok", "ok"], ["ok", "ok"]]);
      expect(await stored()).toEqual(["a", "a2", "b", "b2"]);
    });

    test("a file and a user's sessions are only gone if the call that removed them succeeded", async () => {
      const file = async (text: string) => {
        const meta = await runtime.files.write(new Response(text).body!, "text/plain");
        await runtime.withWriter((tx) => runtime.files.insert(tx, meta));
        return meta._id;
      };
      const [keep, drop] = [await file("keep"), await file("drop")];
      expect(await run("removeFiles", { keep, drop })).toEqual(["kept", "ok"]);
      expect(await runtime.files.backend.stat(keep!)).not.toBeNull();
      expect(await runtime.files.backend.stat(drop!)).toBeNull();

      const signedOut: string[] = [];
      runtime.onSessionsRevoked((ids) => void signedOut.push(...ids));
      const users: Record<string, string> = {};
      for (const name of ["keep", "drop"]) {
        const id = (users[name] = await run("addUser", { name }));
        await runtime.withWriter((tx) => tx.run("INSERT INTO _auth_sessions (id, token_hash, user_id, created, expires, last_used) VALUES (?, ?, ?, ?, ?, ?)", [`session-${name}`, name, id, 1, Date.now() + 60_000, 1]));
      }
      expect(await run("removeUsers", users)).toEqual(["kept", "ok"]);
      expect(signedOut).toEqual(["session-drop"]);
    });

    test("table hooks see what stays, and only that", async () => {
      expect(await run("addThenRead")).toEqual({ error: "saw mine", followed: ["mine"] });
      expect(await stored()).toEqual(["mine"]);
      expect(await run("followedSideBySide")).toEqual([["first", "mine"], "failed", ["first", "mine"]]);
      expect(await stored()).toEqual(["first", "mine"]);
    });

    test("any mix of calls keeps what succeeded and nothing else", async () => {
      let seed = 42;
      const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), (seed >> 8) % n);
      let name = 0;
      const steps = (depth: number): Step[] =>
        Array.from({ length: 1 + rand(3) }, (): Step => {
          const kind = rand(depth ? 6 : 2);
          if (kind === 0) return { read: 1 + rand(3) };
          if (kind === 1) return { add: `r${name++}` };
          if (kind < 4) return { call: [...steps(depth - 1), ...(rand(3) === 0 ? [{ fail: "no" }] : [])] };
          return { together: Array.from({ length: 2 + rand(2) }, () => steps(depth - 1)[0]!) };
        });
      const expected: string[] = [];
      for (let i = 0; i < (D.name === "sqlite" ? 150 : 25); i++) expected.push(...(await run("script", { steps: steps(3) })));
      expect(expected.length).toBeGreaterThan(20);
      expect(await stored()).toEqual(expected.sort());
    }, 60_000);
  });

  describe("calls nobody awaited", () => {
    const refused = "rows:late had already finished";

    test("are refused once the mutation has failed", async () => {
      for (const reads of [1, 2, 3, 8]) {
        await expect(run("late", { reads, fail: true })).rejects.toThrow("changed my mind");
        await run("add", { text: "next" });
      }
      expect((await Promise.all(left)).map(String)).toEqual(Array(4).fill(expect.stringContaining(refused)));
      expect(await stored()).toEqual(["next", "next", "next", "next"]);
    });

    test("are refused once the mutation has returned", async () => {
      expect(await run("late", { reads: 3 })).toBe("done");
      expect(String(await left[0])).toContain(refused);
      expect(await stored()).toEqual([]);
    });

    test("are refused once a nested mutation has ended, whichever way", async () => {
      expect(await run("callsLate")).toBe("done");
      expect(await run("callsLate", { fail: true })).toBe("changed my mind");
      expect((await Promise.all(left)).map(String)).toEqual(Array(2).fill(expect.stringContaining(refused)));
      expect(await stored()).toEqual([]);
    });

    test("finish with the mutation when they began before it returned", async () => {
      expect(await run("forgotten")).toBe("done");
      expect(await stored()).toEqual(["call", "insert"]);
    });

    test("are refused once a query has returned", async () => {
      expect((await runtime.runQuery("rows:lateRead", {})).value).toBe("done");
      expect(String(await left[0])).toContain("rows:lateRead had already finished");
    });
  });

  test("the driver refuses statements for a transaction that has ended", async () => {
    let tx: any;
    const insert = () => tx.run(`INSERT INTO _meta ("key", value) VALUES (?, ?)`, ["late", "1"]).then(() => "ran", String);
    await driver.write(async (t) => void (tx = t));
    expect(await insert()).toContain("already finished");
    await driver.write(async (t) => {
      tx = t;
      throw new Error("no");
    }).catch(() => {});
    expect(await insert()).toContain("already finished");
    // Not in the next one either.
    await driver.write(async () => void (await insert()));
    await driver.read(async (t) => void (tx = t));
    expect(await tx.all("SELECT 1 AS n").then(() => "ran", String)).toContain("already finished");
    expect(await driver.read((t) => t.get(`SELECT value FROM _meta WHERE "key" = ?`, ["late"]))).toBeNull();
  });

  test("nothing commits when a nested mutation's writes couldn't be undone, even if its caller caught the error", async () => {
    const write = driver.write.bind(driver);
    driver.write = (fn) =>
      write((tx) => fn({ ...tx, run: (sql, params) => (sql.startsWith("ROLLBACK TO") ? Promise.reject(new Error("no such savepoint")) : tx.run(sql, params)) }));
    await expect(run("sideBySide", { calls: [{ text: "a", fail: true }, { text: "b" }], own: 1 })).rejects.toThrow("a failed");
    driver.write = write;
    expect(await stored()).toEqual([]);
  });

  test("a write that waits for a nested mutation stores the document as it was passed", async () => {
    await run("reused");
    expect(await stored()).toEqual(["a", "before"]);
  });
});

// A deadlock makes MySQL undo the whole transaction, savepoints and all. A function that caught the
// error used to go on in no transaction at all, each write of its own committed.
test.if(Boolean(process.env.TEST_MYSQL_URL))("mysql: nothing runs after a deadlock undid the transaction, and it's tried again", async () => {
  const driver = new MysqlDriver(process.env.TEST_MYSQL_URL!);
  const another = new MysqlDriver(process.env.TEST_MYSQL_URL!); // one server's writes run one after another
  try {
    await driver.init();
    const set = (tx: Parameters<Parameters<Driver["write"]>[0]>[0], key: string, value: string) =>
      tx.run(`INSERT INTO _meta ("key", value) VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET value = excluded.value`, [key, value]);
    await driver.write(async (tx) => {
      for (const key of ["dl:a", "dl:b", "dl:log1", "dl:log2"]) await set(tx, key, "0");
    });
    const attempts = [0, 0];
    const locked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const deadlocks: unknown[] = [];
    // Each locks one row, then wants the other's.
    const one = (i: 0 | 1) =>
      (i ? another : driver).write(async (tx) => {
        const first = ++attempts[i]! === 1;
        await set(tx, i ? "dl:b" : "dl:a", `${i}`);
        locked[i]!.resolve();
        if (first) await locked[1 - i]!.promise;
        await set(tx, i ? "dl:a" : "dl:b", `${i}`).catch((err) => void deadlocks.push(err)); // a function may catch it
        await set(tx, `dl:log${i + 1}`, `attempt ${attempts[i]}`).catch(() => {});
      });
    await Promise.all([one(0), one(1)]);
    expect(deadlocks.length).toBeGreaterThan(0);
    expect(attempts[0]! + attempts[1]!).toBe(2 + deadlocks.length);
    const rows = await driver.read((tx) => tx.all(`SELECT "key", value FROM _meta WHERE "key" LIKE 'dl:%' ORDER BY "key"`));
    const value = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    expect(value["dl:a"]).toBe(value["dl:b"]);
    expect([value["dl:log1"], value["dl:log2"]]).toEqual(attempts.map((n) => `attempt ${n}`));
  } finally {
    await driver.write((tx) => tx.run(`DELETE FROM _meta WHERE "key" LIKE 'dl:%'`));
    await driver.close();
    await another.close();
  }
}, 30_000);

// ---- A server of its own, since what's tested is whether it's still there ----

const root = mkdtempSync(join(tmpdir(), "onebase-stray-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SERVER = `
import { startApp } from ${JSON.stringify(join(import.meta.dir, "../src/app"))};
import { defineSchema, defineTable, mutation, query } from ${JSON.stringify(join(import.meta.dir, "../src/server"))};
import { v } from ${JSON.stringify(join(import.meta.dir, "../src/values"))};
const stray = {
  rejects: async () => { void Promise.reject(new Error("stray rejection")); return "done"; },
  throwsLater: async () => { setTimeout(() => { throw new Error("stray throw"); }, 1); return "done"; },
};
const modules = { rows: {
  ok: query({ args: {}, handler: async () => "fine" }),
  forgets: mutation({ args: {}, handler: async (ctx) => {
    (async () => { for (let i = 0; i < 3; i++) await ctx.db.query("rows").first(); await ctx.db.insert("rows", { text: "x" }); })();
    return "done";
  } }),
  queryRejects: query({ args: {}, handler: stray.rejects }),
  mutationRejects: mutation({ args: {}, handler: stray.rejects }),
  queryThrowsLater: query({ args: {}, handler: stray.throwsLater }),
  mutationThrowsLater: mutation({ args: {}, handler: stray.throwsLater }),
} };
const schema = defineSchema({ rows: defineTable({ text: v.string() }) });
const app = await startApp({ schema, modules, dataDir: process.argv[2], db: process.argv[3] || undefined, port: 0, hostname: "127.0.0.1", dev: false });
console.log("READY " + app.server.port);
`;

const SERVERS: [string, string | undefined][] = [
  ["sqlite", undefined],
  ["postgres", process.env.TEST_POSTGRES_URL],
  ["libsql", process.env.TEST_LIBSQL_URL],
  ["mysql", process.env.TEST_MYSQL_URL],
];
for (const [name, db] of SERVERS) test.if(name === "sqlite" || Boolean(db))(`${name}: an error nobody handled doesn't end the server`, async () => {
  const script = join(root, "server.ts");
  writeFileSync(script, SERVER);
  const proc = Bun.spawn([process.execPath, script, mkdtempSync(join(root, "data-")), db ?? ""], { stdout: "pipe", stderr: "pipe" });
  try {
    const errors = new Response(proc.stderr).text();
    const reader = proc.stdout.getReader();
    let out = "";
    while (!/READY \d+\n/.test(out)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The server didn't start: ${await errors}`);
      out += new TextDecoder().decode(value);
    }
    const base = `http://127.0.0.1:${/READY (\d+)/.exec(out)![1]}`;
    const call = (kind: string, path: string) =>
      fetch(`${base}/api/${kind}`, { method: "POST", body: JSON.stringify({ path, args: {} }) }).then((r) => r.json() as Promise<any>, () => "no answer");
    const calls = { forgets: "mutation", queryRejects: "query", mutationRejects: "mutation", queryThrowsLater: "query", mutationThrowsLater: "mutation" };
    for (const [fn, kind] of Object.entries(calls)) {
      expect([fn, await call(kind, `rows:${fn}`)]).toEqual([fn, { status: "success", value: "done" }]);
      await Bun.sleep(100);
      expect([fn, proc.exitCode, await call("query", "rows:ok")]).toEqual([fn, null, { status: "success", value: "fine" }]);
    }
    proc.kill();
    await proc.exited;
    const said = await errors;
    expect(said).toContain("rows:forgets had already finished");
    for (const fn of ["queryRejects", "mutationRejects"]) expect(said).toMatch(new RegExp(`rows:${fn}: .*stray rejection`));
    for (const fn of ["queryThrowsLater", "mutationThrowsLater"]) expect(said).toMatch(new RegExp(`rows:${fn}: .*stray throw`));
  } finally {
    proc.kill("SIGKILL");
  }
}, 60_000);

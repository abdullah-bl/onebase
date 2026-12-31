// Queries that wait for a Postgres connection together share a transaction (read-groups.ts), and
// nothing else: each gets the answer, the error and the log it would get in one of its own.
// The first part runs on a stand-in for Postgres, the second when TEST_POSTGRES_URL is set.

import { afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { password } from "../src/auth";
import { sha256 } from "../src/engine/auth";
import { addLine, callLines } from "../src/engine/calllog";
import { createDriver, whileOpen, type Exec } from "../src/engine/driver";
import { TimeLimitError } from "../src/engine/limits";
import { MAX_READ_GROUP, ReadGroups } from "../src/engine/read-groups";
import { SubscriptionManager } from "../src/engine/sync";
import { authTables, defineSchema, defineTable, getAuthUserId, mutation, query } from "../src/server";
import { OneBaseError, v } from "../src/values";
import { openRuntime, quiet } from "./helpers";

const times = <T>(n: number, fn: (i: number) => T) => Array.from({ length: n }, (_, i) => fn(i));
const outcome = (p: Promise<unknown>) => p.then((value) => ({ value }), (err) => ({ error: err.message as string }));
let seed = 20261230;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

/**
 * As PostgresDriver.read(): a few connections, on which statements are answered in turn. The first
 * takes the snapshot, and one that fails ends the transaction. A statement is what it does: "ok",
 * "fails" or "hangs". `committed` is the data.
 */
class Stand {
  committed = 0;
  transactions = 0;
  statements: string[] = [];
  down = false;
  private free: number;
  private queue: (() => void)[] = [];

  constructor(connections: number, private readonly ms = 1) {
    this.free = connections;
  }

  read = async <T>(fn: (tx: Exec) => Promise<T>): Promise<T> => {
    if (this.free) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    await Promise.resolve();
    const release = () => {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    };
    if (this.down) return release(), Promise.reject(new Error("no connection"));
    this.transactions++;
    let aborted = false;
    let snapshot: number | null = null;
    let turn: Promise<unknown> = Promise.resolve();
    const all = (sql: string, params: unknown[] = []) => {
      snapshot ??= this.committed;
      this.statements.push(sql);
      const answer = turn.then(async () => {
        await Bun.sleep(sql === "hangs" ? 1500 : this.ms);
        if (aborted) throw new Error("the transaction is aborted");
        if (sql === "fails") {
          aborted = true;
          throw new Error("division by zero");
        }
        return [{ snapshot, asked: params[0] }];
      });
      turn = answer.catch(() => {});
      return answer;
    };
    try {
      const result = await whileOpen({ all, get: async (sql, params) => (await all(sql, params))[0]!, run: async (sql, params) => (await all(sql, params), { changes: 0 }) }, fn);
      await turn;
      if (aborted) throw new Error("COMMIT was rolled back");
      return result;
    } finally {
      void turn.then(release);
    }
  };
}

/** Groups that grow however busy the machine is. */
const eager = (db: ConstructorParameters<typeof ReadGroups>[0]) => new ReadGroups(db, MAX_READ_GROUP, Infinity);

/** Groups on a stand-in, once they have seen that the function "f" is quick. */
async function warm(connections: number, ms?: number) {
  const db = new Stand(connections, ms);
  const groups = eager(db);
  for (let i = 0; i < 5; i++) await Promise.all(times(64, () => groups.run("f", (tx) => tx.get("ok"))));
  db.transactions = 0;
  db.statements = [];
  return { db, groups };
}

describe("runs that wait for a connection together", () => {
  test("share a transaction, and each asks for all it reads itself", async () => {
    const { db, groups } = await warm(2);
    const got = await Promise.all(times(200, (i) => groups.run("f", async (tx) => [await tx.get("ok", [i]), await tx.get("ok", [i])])));
    expect(got.map((rows) => rows.map((r) => r!.asked))).toEqual(times(200, (i) => [i, i]));
    expect(db.statements.length).toBe(400);
    expect(db.transactions).toBeLessThan(20);
  });

  test("read what was committed before they were asked for, from one snapshot", async () => {
    const { db, groups } = await warm(3);
    const wrong: unknown[] = [];
    let writing = true;
    const writes = (async () => { while (writing) { db.committed++; await Bun.sleep(0); } })();
    await Promise.all(times(40, async () => {
      for (let i = 0; i < 20; i++) {
        const before = db.committed;
        const [a, b] = await groups.run("f", async (tx) => [(await tx.get("ok"))!.snapshot, (await tx.get("ok"))!.snapshot]);
        if (a !== b || a < before) wrong.push([before, a, b]);
        await Bun.sleep(random(3));
      }
    }));
    writing = false;
    await writes;
    expect(wrong).toEqual([]);
    expect(db.transactions).toBeLessThan(400);
  });

  test("each keep their own async context", async () => {
    const { groups } = await warm(1);
    const who = new AsyncLocalStorage<number>();
    const seen = await Promise.all(times(50, (i) => who.run(i, () => groups.run("f", async (tx) => { const before = who.getStore(); await tx.get("ok"); return [before, who.getStore()]; }))));
    expect(seen).toEqual(times(50, (i) => [i, i]));
  });

  test("each get the result or error they'd get alone, whatever the others do", async () => {
    const mine = new Error("mine");
    const cases: ((tx: Exec) => Promise<unknown>)[] = [
      (tx) => tx.get("fails"),
      (tx) => Promise.all([tx.get("ok", [1]), tx.get("fails"), tx.get("ok", [2])]),
      async (tx) => void (await tx.get("fails").catch(() => {})),
      async (tx) => void tx.get("fails").catch(() => {}),
      async (tx) => (await tx.get("fails").catch(() => {}), tx.get("ok")),
      async (tx) => { await tx.get("ok"); throw mine; },
      async (tx) => { void tx.get("fails").catch(() => {}); throw mine; },
      async () => { throw mine; },
      async () => 5,
      async (tx) => void tx.get("ok").catch(() => {}),
      ...times(10, (i) => (tx: Exec) => tx.get("ok", [i])),
    ];
    const alone = new Stand(1);
    const expected: unknown[] = [];
    for (const fn of cases) expected.push(await outcome(alone.read(fn)));
    const { db, groups } = await warm(2);
    let together = 0;
    for (let round = 0; round < 30; round++) {
      // Failures make groups smaller: let them grow again.
      for (let i = 0; i < 3; i++) await Promise.all(times(16, () => groups.run("f", (tx) => tx.get("ok"))));
      const before = groups.counts.repeated;
      const picked = times(30, () => random(cases.length));
      expect(await Promise.all(picked.map((i) => outcome(groups.run("f", cases[i]!))))).toEqual(picked.map((i) => expected[i]) as any);
      together += groups.counts.repeated - before;
    }
    expect(together).toBeGreaterThan(50);
    expect(db.transactions).toBeGreaterThan(0);
  });

  test("don't stay behind a statement that hangs, which isn't sent again", async () => {
    const { db, groups } = await warm(4);
    const began = performance.now();
    const ask = (i: number) => groups.run("f", (tx) => tx.get("ok", [i]));
    const before = times(10, ask);
    const stuck = groups.run("f", (tx) => tx.get("hangs", ["slow"]));
    const others = await Promise.all([...before, ...times(10, (i) => ask(10 + i))]);
    expect(performance.now() - began).toBeLessThan(1000);
    expect(others.map((r) => r!.asked)).toEqual(times(20, (i) => i));
    expect((await stuck)!.asked).toBe("slow");
    expect(db.statements.filter((s) => s === "hangs").length).toBe(1);
  });

  test("that run out of time waiting for the database run again, and otherwise don't", async () => {
    const { groups } = await warm(1);
    const limited = (body: (tx: Exec, run: number) => Promise<unknown>) => {
      let runs = 0;
      const p = groups.run("f", (tx) => {
        const n = ++runs;
        return Promise.race([body(tx, n), Bun.sleep(60).then(() => Promise.reject(new TimeLimitError("too slow")))]);
      });
      return outcome(p).then((o) => ({ ...o, runs }));
    };
    const [waited, never] = await Promise.all([
      // It took too long among the others, and by itself doesn't.
      limited(async (tx, run) => { if (run === 1) for (;;) await tx.get("ok"); return "done"; }),
      limited(() => new Promise(() => {})),
      ...times(10, () => groups.run("f", (tx) => tx.get("ok"))),
    ]);
    expect(waited).toEqual({ value: "done", runs: 2 } as any);
    expect(never).toEqual({ error: "too slow", runs: 1 } as any);
  });

  test("of a function whose statements are slow soon go alone again", async () => {
    const db = new Stand(4, 45);
    const groups = new ReadGroups(db);
    let running = true;
    const load = times(12, async () => { while (running) await groups.run("slow", (tx) => tx.get("ok")); });
    await Bun.sleep(800);
    const before = { ...groups.counts };
    await Bun.sleep(1000);
    const [transactions, runs] = [groups.counts.groups - before.groups, groups.counts.runs - before.runs];
    running = false;
    await Promise.all(load);
    expect(runs - transactions).toBeLessThan(transactions / 5);
  });

  test("all hear that there's no connection, and the next ones get one", async () => {
    const { db, groups } = await warm(1);
    db.down = true;
    expect(await Promise.all(times(20, () => outcome(groups.run("f", (tx) => tx.get("ok")))))).toEqual(times(20, () => ({ error: "no connection" })));
    db.down = false;
    expect(await groups.run("f", (tx) => tx.get("ok", [1]))).toMatchObject({ asked: 1 });
  });
});

const URL_ = process.env.TEST_POSTGRES_URL;

describe.skipIf(!URL_)("postgres: queries of many users at once", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  const schema = defineSchema({
    ...authTables,
    staff: defineTable({ team: v.string(), salary: v.number(), tags: v.array(v.string()) }).index("by_team", ["team"]),
    secrets: defineTable({ owner: v.string() }).index("by_owner", ["owner"]),
    members: defineTable({ room: v.string(), user: v.string() }).index("by_room_user", ["room", "user"]),
    counters: defineTable({ n: v.number() }),
  });
  const caller = async (ctx: any): Promise<string> => {
    const id = await getAuthUserId(ctx);
    if (!id) throw new OneBaseError("Sign in first");
    return id;
  };
  /** What console.log() does in a function, without printing it. */
  const say = (text: string) => addLine(callLines()!, "log", text);
  const late = { answered: 0, refused: 0 };
  const m = {
    // Everyone reads the same documents, and spoils what they got for whoever would get the same objects.
    staff: query({
      args: {},
      handler: async (ctx: any) => {
        const me = await caller(ctx);
        const docs = await ctx.db.query("staff").withIndex("by_team", (q: any) => q.eq("team", "a")).collect();
        const seen = JSON.stringify(docs);
        for (const d of docs) {
          delete d.salary;
          d.tags.push(me);
        }
        return { me, seen };
      },
    }),
    secret: query({ args: {}, handler: async (ctx: any) => { const me = await caller(ctx); return ctx.db.query("secrets").withIndex("by_owner", (q: any) => q.eq("owner", me)).collect(); } }),
    room: query({
      args: { room: v.string() },
      handler: async (ctx: any, { room }: any) => {
        const me = await caller(ctx);
        if (!(await ctx.db.query("members").withIndex("by_room_user", (q: any) => q.eq("room", room).eq("user", me)).unique())) throw new OneBaseError("Not a member");
        return "welcome";
      },
    }),
    // A NUL fails the statement, and with it the transaction.
    poison: query({
      args: { mode: v.string() },
      handler: async (ctx: any, { mode }: any) => {
        const me = await caller(ctx);
        say(`first ${me}`);
        const own = () => ctx.db.query("secrets").withIndex("by_owner", (q: any) => q.eq("owner", mode === "ok" ? me : "a\u0000b")).collect();
        if (mode === "swallow") await own().catch(() => {});
        const rows = mode === "swallow" ? [] : await own();
        say(`then ${me}`);
        return rows.map((r: any) => r.owner);
      },
    }),
    late: query({ args: {}, handler: async (ctx: any) => { const me = await caller(ctx); setTimeout(() => ctx.db.get(me).then(() => late.answered++, () => late.refused++), 5); return me; } }),
    count: query({ args: {}, handler: async (ctx: any) => { await caller(ctx); const [a] = await ctx.db.query("counters").collect(); const [b] = await ctx.db.query("counters").collect(); return [a.n, b.n]; } }),
    bump: mutation({ args: {}, handler: async (ctx: any) => { const [c] = await ctx.db.query("counters").collect(); await ctx.db.patch(c._id, { n: c.n + 1 }); return c.n + 1; } }),
    join: mutation({ args: { room: v.string(), user: v.string() }, handler: (ctx: any, args: any) => ctx.db.insert("members", args) }),
    leave: mutation({ args: { room: v.string(), user: v.string() }, handler: async (ctx: any, { room, user }: any) => { for (const d of await ctx.db.query("members").withIndex("by_room_user", (q: any) => q.eq("room", room).eq("user", user)).collect()) await ctx.db.delete(d._id); } }),
    seed: mutation({
      args: {},
      handler: async (ctx: any) => {
        await ctx.db.insert("counters", { n: 0 });
        for (let i = 0; i < 5; i++) await ctx.db.insert("staff", { team: "a", salary: 1000 + i, tags: ["t"] });
        return Promise.all(times(30, async (i) => { const id = await ctx.db.insert("users", { email: `u${i}@example.com` }); await ctx.db.insert("secrets", { owner: id }); return id; }));
      },
    }),
  };

  async function start() {
    const { driver, runtime } = await openRuntime(() => createDriver(URL_!), { schema, modules: { m }, auth: { methods: [password()] }, actionWorkers: 0, queryWorkers: 0, log: quiet });
    // Files share the database, and the next one may have other fields in a table of the same name.
    cleanup.push(() => driver.close(), () => runtime.stop(), () => driver.write((tx) => tx.run("DELETE FROM documents")));
    (runtime as { readGroups: ReadGroups }).readGroups = eager(driver);
    const users = (await runtime.runMutation("m:seed", {})) as string[];
    const as = (i: number) => ({ subject: users[i]!, issuer: "onebase", tokenIdentifier: `onebase|${users[i]}` });
    const ask = (name: string, i: number, args = {}): Promise<{ value?: any; error?: string }> => outcome(runtime.runQuery(`m:${name}`, args, { identity: as(i) }).then((r) => r.value));
    return { runtime, users, as, ask };
  }

  test("each see their own data, as it is now, and log to their own call", async () => {
    const { runtime, users, ask } = await start();
    const wrong: unknown[] = [];
    const check = (ok: boolean, ...what: unknown[]) => { if (!ok && wrong.length < 5) wrong.push(what); };
    const clean = (await ask("staff", 0)).value.seen;
    runtime.calls.listen((call) => {
      if (call.name !== "m:poison") return;
      // One set of lines, its own, also when it ran twice.
      const texts = call.lines.map((l) => l.text);
      const [me] = texts.map((t) => t.split(" ")[1]);
      check(texts.length === (call.ok || call.error?.includes("COMMIT") ? 2 : 1) && texts.every((t) => t.endsWith(me!)), "log", call.error, texts);
    });
    const until = performance.now() + 1500;
    const jobs: Promise<void>[] = [];
    const loop = (n: number, fn: (i: number) => Promise<void>) => { for (let j = 0; j < n; j++) jobs.push((async () => { while (performance.now() < until) await fn(random(users.length)); })()); };
    let bumped = 0;
    loop(20, async (i) => { const { value } = await ask("staff", i); check(value?.me === users[i] && value.seen === clean, "staff", value); });
    loop(20, async (i) => { const { value } = await ask("secret", i); check(value?.length === 1 && value[0].owner === users[i], "secret", value); });
    loop(15, async (i) => { const { value } = await ask("poison", i, { mode: "ok" }); check(value?.length === 1 && value[0] === users[i], "beside a failure", value); });
    loop(1, async (i) => { const { error } = await ask("poison", i, { mode: random(2) ? "fail" : "swallow" }); check(!!error && !/aborted, commands/.test(error), "failure", error); await Bun.sleep(5); });
    loop(4, async (i) => check((await ask("late", i)).value === users[i], "late"));
    loop(10, async (i) => { const least = bumped; const { value } = await ask("count", i); check(value && value[0] === value[1] && value[0] >= least, "count", value, least); });
    loop(1, async () => { bumped = (await runtime.runMutation("m:bump", {}, { settle: "none" })) as number; });
    loop(3, async (i) => {
      const room = `r${random(1e9)}`;
      const member = { room, user: users[i]! };
      await runtime.runMutation("m:join", member, { settle: "none" });
      const [inside, outside] = await Promise.all([ask("room", i, { room }), ask("room", (i + 1) % users.length, { room })]);
      check(inside.value === "welcome" && outside.error === "Not a member", "room", inside, outside);
      const crowd = times(10, () => ask("room", i, { room }));
      await runtime.runMutation("m:leave", member, { settle: "none" });
      const after = await Promise.all(times(10, () => ask("room", i, { room })));
      check(after.every((a) => a.error === "Not a member"), "removed", after);
      await Promise.all(crowd);
    });
    const session = (id: string, user: string, expires: number) =>
      runtime.withWriter((tx) => tx.run("INSERT INTO _auth_sessions (id, token_hash, user_id, created, expires, last_used) VALUES (?,?,?,?,?,?)", [id, sha256(`ob_s_${id}`), user, Date.now(), expires, Date.now()]));
    for (const user of users) await session(`own-${user}`, user, Date.now() + 1e7);
    const identify = (id: string) => runtime.identify(`ob_s_${id}`).then((who) => who!.subject, () => "refused");
    loop(20, async (i) => check((await identify(`own-${users[i]}`)) === users[i], "session"));
    loop(2, async (i) => {
      const id = `s${random(1e9)}`;
      await session(id, users[i]!, Date.now() + 1e7);
      const crowd = times(5, () => identify(id));
      await runtime.withWriter((tx) => tx.run("DELETE FROM _auth_sessions WHERE id = ?", [id]));
      const after = await Promise.all(times(5, () => identify(id)));
      check(after.every((a) => a === "refused"), "signed out", after);
      await Promise.all(crowd);
      await session(`${id}-old`, users[i]!, Date.now() - 1);
      check((await identify(`${id}-old`)) === "refused", "expired");
    });
    await Promise.all(jobs);
    await Bun.sleep(50);
    expect(wrong).toEqual([]);
    expect(late.answered).toBe(0);
    expect(late.refused).toBeGreaterThan(0);
    const { groups, runs, repeated } = runtime.readGroups!.counts;
    expect(runs).toBeGreaterThan(groups * 1.5);
    expect(repeated).toBeGreaterThan(0);
  }, 20_000);

  test("a write that concerns all of them takes a few transactions, and everyone gets it", async () => {
    const { runtime, users, as } = await start();
    const subs = new SubscriptionManager(runtime);
    const latest = new Map<number, number>();
    for (const i of users.keys()) for (let j = 0; j < 10; j++) subs.subscribe("m:count", {}, as(i), (update) => { if (update.ok) latest.set(i, (update.value as number[])[0]!); });
    const all = async (n: number) => { for (let t = 0; t < 500 && !users.every((_, i) => latest.get(i) === n); t++) await Bun.sleep(5); return users.every((_, i) => latest.get(i) === n); };
    expect(await all(0)).toBe(true);
    for (let n = 1; n <= 10; n++) {
      const before = { ...runtime.readGroups!.counts };
      await runtime.runMutation("m:bump", {}, { settle: "none" });
      expect(await all(n)).toBe(true);
      const { groups, runs } = runtime.readGroups!.counts;
      expect(runs - before.runs).toBe(users.length);
      if (n === 10) expect(groups - before.groups).toBeLessThan(users.length / 2);
    }
  });
});

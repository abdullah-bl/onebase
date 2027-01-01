// How writes to Postgres share transactions (PgWrites in driver.ts). Runs when TEST_POSTGRES_URL is set.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDriver, SqliteDriver, type Driver, type Exec } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { password } from "../src/auth";
import { Scheduler } from "../src/engine/scheduler";
import { authTables, defineSchema, defineTable, internalMutation, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;

const schema = defineSchema({
  notes: defineTable({ text: v.string(), n: v.number() }).index("by_text", ["text"]),
  counters: defineTable({ value: v.number() }),
});

type Step = { op: "add" | "bump" | "drop" | "fail" | "nested" | "swallow" | "read" | "edit" | "together" | "byId" | "each"; at: number; steps?: Step[] };
const step = v.any();

/** A made-up mutation: what it does, and what it saw. */
async function perform(ctx: any, steps: Step[], seen: unknown[]) {
  for (const s of steps) {
    const all = async () => (await ctx.db.query("notes").order("asc").collect()) as { _id: string; text: string; n: number }[];
    if (s.op === "add") await ctx.db.insert("notes", { text: `t${s.at % 5}`, n: s.at });
    if (s.op === "fail") throw new Error(`failed at ${s.at}, having seen ${(await all()).length}`);
    if (s.op === "read") seen.push((await ctx.db.query("notes").withIndex("by_text", (q: any) => q.eq("text", `t${s.at % 5}`)).collect()).map((d: any) => d.n));
    if (s.op === "nested") seen.push(await ctx.runMutation("made:up", { steps: s.steps ?? [] }));
    if (s.op === "swallow") seen.push(await ctx.runMutation("made:up", { steps: s.steps ?? [] }).catch((err: Error) => `caught: ${err.message}`));
    if (s.op === "bump" || s.op === "drop") {
      const docs = await all();
      const doc = docs[s.at % (docs.length || 1)];
      if (doc && s.op === "bump") await ctx.db.patch(doc._id, { n: doc.n + 1000 });
      if (doc && s.op === "drop") await ctx.db.delete(doc._id);
    }
    if (s.op === "each") for (const doc of (await all()).slice(s.at % 3)) await ctx.db.patch(doc._id, { n: doc.n + 1 });
    if (s.op === "edit" || s.op === "together" || s.op === "byId") {
      const docs = await all();
      const id = docs[s.at % (docs.length || 1)]?._id;
      if (!id) continue;
      const see = async () => {
        const doc = await ctx.db.get(id);
        seen.push(doc && [doc.text, doc.n]);
        if (doc) doc.n = -1; // it's this caller's own
      };
      await see();
      if (s.op === "edit") {
        await ctx.db.patch(id, { n: s.at });
        await see();
        await ctx.db.replace(id, { text: `t${s.at % 7}`, n: s.at + 1 });
      }
      if (s.op === "together") await Promise.all([ctx.db.get(id), ctx.db.patch(id, { n: s.at + 2 }), ctx.db.get(id)]);
      await see();
    }
  }
  return seen;
}

const modules = {
  notes: {
    add: mutation({ args: { text: v.string(), n: v.number() }, handler: (ctx, args) => ctx.db.insert("notes", args) }),
    addMany: mutation({ args: { count: v.number() }, handler: async (ctx, { count }) => { for (let n = 0; n < count; n++) await ctx.db.insert("notes", { text: "many", n }); } }),
    list: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").order("asc").collect()).map((d) => [d.text, d.n]) }),
    // Too long for the index: only Postgres itself can say so.
    addHuge: mutation({
      args: { forgive: v.boolean() },
      handler: async (ctx, { forgive }) => {
        const text = Array.from({ length: 1500 }, () => crypto.randomUUID()).join("");
        if (!forgive) return void (await ctx.db.insert("notes", { text, n: 0 }));
        try {
          await ctx.runMutation("notes:addHuge" as any, { forgive: false });
        } catch (err) {
          await ctx.db.insert("notes", { text: "instead", n: 0 });
          return (err as Error).message;
        }
      },
    }),
  },
  byId: {
    /** Changes some of `ids`, and compares each with what a query finds, which always asks the database. */
    compare: mutation({
      args: { ids: v.array(v.id("notes")), steps: v.array(v.number()), depth: v.number() },
      handler: async (ctx, { ids, steps, depth }) => {
        for (const s of steps) {
          const id = ids[s % ids.length]!;
          if (s % 7 === 1) await ctx.db.patch(id, { n: s }).catch(() => {});
          if (s % 7 === 2) await ctx.db.replace(id, { text: "replaced", n: s }).catch(() => {});
          if (s % 7 === 3 && s % 5 === 0) await ctx.db.delete(id).catch(() => {});
          // A query that finds few keeps them: `got` below may be from here, and `found` never is.
          const few = () => ctx.db.query("notes").withIndex("by_text", (q) => q.eq("text", s % 2 ? "x" : "replaced")).order(s % 3 ? "asc" : "desc").take(1 + (s % 4));
          if (s % 11 < 4) for (const d of await few()) d.n = -1;
          if (s % 11 === 4) await Promise.all([few(), ctx.db.patch(id, { n: s + 1 }).catch(() => {}), few()]);
          if (s % 11 === 5) for (const d of await few()) await ctx.db.patch(d._id, { n: d.n + 1 });
          if (s % 7 >= 4 && depth) await ctx.runMutation("byId:compare" as any, { ids, steps: steps.map((n) => n + 1), depth: depth - 1 }).catch((err: Error) => { if (err.message !== "undone") throw err; });
          const found = (await ctx.db.query("notes").order("asc").collect()).find((d) => d._id === id) ?? null;
          const got = await ctx.db.get(id);
          if (JSON.stringify(got) !== JSON.stringify(found)) throw new Error(`different: ${JSON.stringify([got, found])}`);
          if (got) got.n = -1;
        }
        if (steps[0]! % 3 === 0) throw new Error("undone");
      },
    }),
    /** Sees a change of a nested mutation, which is then undone. */
    undone: mutation({
      args: { id: v.id("notes"), depth: v.number() },
      handler: async (ctx, { id, depth }): Promise<unknown> => {
        const seen: unknown[] = [];
        const see = async () => seen.push((await ctx.db.get(id))?.n);
        await see();
        if (depth) {
          await ctx.runMutation("byId:undone" as any, { id, depth: depth - 1 }).catch((err: Error) => seen.push(JSON.parse(err.message)));
          await see();
          return seen;
        }
        await ctx.db.patch(id, { n: 100 });
        await see();
        throw new Error(JSON.stringify(seen));
      },
    }),
    mine: mutation({
      args: { id: v.id("notes"), who: v.string() },
      handler: async (ctx, { id, who }) => {
        if (who !== "owner") throw new Error("not yours");
        return (await ctx.db.get(id))?.n ?? "nothing";
      },
    }),
    byText: mutation({
      args: { text: v.string(), change: v.boolean() },
      handler: async (ctx, { text, change }) => {
        const doc = (await ctx.db.query("notes").withIndex("by_text", (q) => q.eq("text", text)).unique())!;
        if (change) await ctx.db.patch(doc._id, { n: doc.n + 1 });
      },
    }),
    each: mutation({ args: {}, handler: async (ctx) => { for (const d of await ctx.db.query("notes").collect()) await ctx.db.patch(d._id, { n: d.n + 1 }); } }),
    read: mutation({ args: { id: v.id("notes") }, handler: (ctx, { id }) => ctx.db.get(id) }),
    bump: mutation({
      args: { id: v.id("notes") },
      handler: async (ctx, { id }) => {
        const doc = (await ctx.db.get(id))!;
        await ctx.db.patch(id, { n: doc.n + 1 });
      },
    }),
    nested: mutation({ args: { id: v.id("notes") }, handler: (ctx, { id }) => ctx.runMutation("byId:bump" as any, { id }) }),
    deeper: mutation({
      args: { id: v.id("notes") },
      handler: async (ctx, { id }) => {
        for (let i = 0; i < 3; i++) await ctx.runMutation("byId:nested" as any, { id });
      },
    }),
  },
  counters: {
    increment: mutation({
      args: {},
      handler: async (ctx) => {
        const doc = await ctx.db.query("counters").first();
        if (doc) await ctx.db.patch(doc._id, { value: doc.value + 1 });
        else await ctx.db.insert("counters", { value: 1 });
      },
    }),
    get: query({ args: {}, handler: async (ctx) => (await ctx.db.query("counters").first())?.value ?? 0 }),
  },
  left: {
    look: query({
      args: { id: v.id("notes") },
      handler: async (ctx, { id }) => {
        const seen: string[] = [];
        for (let i = 0; i < 4; i++) seen.push(await ctx.db.get(id).then(() => "found", () => "refused"));
        return seen;
      },
    }),
    behind: mutation({
      args: { id: v.id("notes") },
      handler: async (ctx, { id }) => {
        const trace: unknown[] = [];
        void ctx.runQuery("left:look" as any, { id }).then((seen) => trace.push(seen), (err: Error) => trace.push(err.message));
        return trace;
      },
    }),
    working: mutation({
      args: {},
      handler: async (ctx) => {
        const add = (text: string) => ctx.db.insert("notes", { text, n: 0 });
        await add("own1");
        void (async () => {
          await add("left1");
          await ctx.db.query("notes").first();
          await add("left2");
          await add("left3");
        })().catch(() => {});
        await ctx.db.query("notes").first();
        await add("own2");
      },
    }),
  },
  jobs: {
    plan: mutation({
      args: { fn: v.string(), from: v.number(), count: v.number(), ids: v.optional(v.array(v.id("notes"))), at: v.optional(v.number()) },
      handler: async (ctx, { fn, from, count, ids, at }) => {
        for (let n = 0; n < count; n++) await ctx.scheduler.runAt(at ?? 0, fn as any, ids ? { n: from + n, id: ids[n % ids.length] } : { n: from + n });
      },
    }),
    add: internalMutation({ args: { n: v.number() }, handler: async (ctx, { n }) => void (await ctx.db.insert("notes", { text: "job", n })) }),
    bump: internalMutation({
      args: { n: v.number(), id: v.id("notes") },
      handler: async (ctx, { n, id }) => {
        await ctx.db.patch(id, { n: (await ctx.db.get(id))!.n + 1 });
        await ctx.db.insert("notes", { text: "job", n });
      },
    }),
  },
  made: { up: mutation({ args: { steps: v.array(step) }, handler: (ctx, { steps }) => perform(ctx, steps as Step[], []) }) },
};

/** Counts the messages of these kinds in what one side of a connection sends, wherever the network cuts it into pieces. */
function counter(kinds: string) {
  let rest = Buffer.alloc(0);
  return (bytes: Buffer) => {
    rest = Buffer.concat([rest, bytes]);
    let n = 0;
    let at = 0;
    while (rest.length >= at + 5 && rest.length > at + rest.readUInt32BE(at + 1)) {
      if (kinds.includes(String.fromCharCode(rest[at]!))) n++;
      at += 1 + rest.readUInt32BE(at + 1);
    }
    rest = rest.subarray(at);
    return n;
  };
}

/**
 * Between a driver and the database: counts the times the driver had every answer before it sent more, and can cut connections.
 * Answers may come one by one, with more sent after each of them: that's still one trip, as nobody waited for the last of them.
 */
async function between(url: string) {
  const target = new URL(url);
  const state = { trips: 0, cutAt: null as string | null, cuts: 0, /** Cut before that gets to the database, not after. */ early: false, /** Nothing the database answers from then on arrives. */ mute: false };
  const open = new Set<() => void>();
  const server = net.createServer((client) => {
    const db = net.connect({ host: target.hostname, port: Number(target.port || 5432) });
    let answered = true;
    let ready = false; // signed in: what a client says before that has another form
    let asked = 0;
    const asks = counter("SQ"); // Sync and Query, each answered with a ReadyForQuery
    const answers = counter("Z");
    const end = () => (open.delete(end), client.destroy(), db.destroy());
    open.add(end);
    for (const socket of [client, db]) socket.on("error", end).on("close", end);
    let cut = false;
    client.on("data", (bytes: Buffer) => {
      if (answered) state.trips++;
      answered = false;
      if (ready) asked += asks(bytes);
      if (state.early && state.cutAt && bytes.includes(state.cutAt)) {
        state.cutAt = null;
        state.cuts++;
        return end();
      }
      db.write(bytes);
      // Prepared statements go by a name later on, so this looks for what is written with it.
      if (state.cutAt && bytes.includes(state.cutAt)) {
        cut = true;
        if (state.mute) setTimeout(() => (state.cutAt = null, state.cuts++, end()), 100);
      }
    });
    db.on("data", (bytes: Buffer) => {
      if (cut && state.mute) return;
      // Saved, says the database.
      if (cut && bytes.includes("COMMIT\0")) {
        state.cutAt = null;
        state.cuts++;
        return end();
      }
      const n = answers(bytes);
      if (ready) asked -= n;
      ready ||= n > 0;
      answered = asked === 0;
      client.write(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String((server.address() as net.AddressInfo).port);
  return { url: through.toString(), state, cutOne: () => [...open][Math.floor(Math.random() * open.size)]?.(), close: () => server.close() };
}

describe.skipIf(!URL_)("postgres: writes share transactions", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  const start = async (make: () => Driver) => {
    const opened = await openRuntime(make, { schema, modules, actionWorkers: 0, queryWorkers: 0 });
    cleanup.push(() => opened.driver.close(), () => opened.runtime.stop());
    return opened;
  };
  /** One more server on the same database, which isn't emptied first. */
  const another = async (first: Runtime, make: () => Driver) => {
    const driver = make();
    const runtime = new (first.constructor as typeof Runtime)({ driver, schema, modules, log: { info() {}, warn() {}, error() {} }, actionWorkers: 0, queryWorkers: 0 });
    await runtime.init();
    cleanup.push(() => driver.close(), () => runtime.stop());
    return runtime;
  };
  const list = async (runtime: Runtime) => (await runtime.runQuery("notes:list", {})).value as [string, number][];

  test("a write takes one trip to the database, and many at once hardly more", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    process.env.ONEBASE_DB_POOL = "2"; // so that both connections have their statements prepared soon
    const { runtime } = await start(() => createDriver(proxy.url)).finally(() => delete process.env.ONEBASE_DB_POOL);
    const add = (n: number) => runtime.runMutation("notes:add", { text: "trip", n });
    const trips = async (fn: () => Promise<unknown>) => {
      const before = proxy.state.trips;
      await fn();
      return proxy.state.trips - before;
    };
    for (let i = 0; i < 20; i++) await add(-1);
    for (let i = 0; i < 4; i++) await Promise.all(Array.from({ length: 8 }, () => add(-1)));
    const one = [];
    for (let i = 0; i < 5; i++) one.push(await trips(() => add(i)));
    expect(Math.min(...one)).toBe(1);
    expect(Math.max(...one)).toBeLessThanOrEqual(2);
    // The first goes alone, then 64 and 35 of them. One after another they took 500.
    expect(await trips(() => Promise.all(Array.from({ length: 100 }, (_, i) => add(i))))).toBeLessThanOrEqual(25);
    expect(await trips(() => runtime.runMutation("notes:addMany", { count: 100 }))).toBeLessThanOrEqual(8);
  });

  test("a document is loaded once, and a nested mutation costs no trip of its own", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    process.env.ONEBASE_DB_POOL = "2";
    const { runtime } = await start(() => createDriver(proxy.url)).finally(() => delete process.env.ONEBASE_DB_POOL);
    const id = await runtime.runMutation("notes:add", { text: "one", n: 0 });
    const fewest = async (name: string) => {
      const trips = [];
      for (let i = 0; i < 12; i++) {
        const before = proxy.state.trips;
        await runtime.runMutation(name, { id });
        trips.push(proxy.state.trips - before);
      }
      return Math.min(...trips);
    };
    const read = await fewest("byId:read");
    expect(await fewest("byId:bump")).toBe(read); // it was one more
    expect(await fewest("byId:nested")).toBe(read); // and three more
    expect(await fewest("byId:deeper")).toBeLessThanOrEqual(read + 2); // a load after each change; it was 17 more
    expect((await list(runtime))[0]).toEqual(["one", 12 + 12 + 36]);
  });

  for (const off of [false, true]) {
    test(`a document that a query found is ${off ? "loaded once more with $ONEBASE_READ_AHEAD=off" : "changed without loading it again"}`, async () => {
      const proxy = await between(URL_!);
      cleanup.push(proxy.close);
      process.env.ONEBASE_DB_POOL = "2";
      if (off) process.env.ONEBASE_READ_AHEAD = "off";
      const { runtime } = await start(() => createDriver(proxy.url)).finally(() => (delete process.env.ONEBASE_DB_POOL, delete process.env.ONEBASE_READ_AHEAD));
      await runtime.runMutation("notes:add", { text: "only", n: 0 });
      const fewest = async (change: boolean) => {
        const trips = [];
        for (let i = 0; i < 12; i++) {
          const before = proxy.state.trips;
          await runtime.runMutation("byId:byText", { text: "only", change });
          trips.push(proxy.state.trips - before);
        }
        return Math.min(...trips);
      };
      expect((await fewest(true)) - (await fewest(false))).toBe(off ? 1 : 0);
      expect(await list(runtime)).toEqual([["only", 12]]);
    });

    test(`documents named in the arguments, and those a loop goes through, are ${off ? "loaded one by one with $ONEBASE_READ_AHEAD=off" : "loaded together"}`, async () => {
      const proxy = await between(URL_!);
      cleanup.push(proxy.close);
      process.env.ONEBASE_DB_POOL = "2";
      if (off) process.env.ONEBASE_READ_AHEAD = "off";
      const { runtime } = await start(() => createDriver(proxy.url)).finally(() => (delete process.env.ONEBASE_DB_POOL, delete process.env.ONEBASE_READ_AHEAD));
      const ids = (await Promise.all(Array.from({ length: 100 }, (_, n) => runtime.runMutation("notes:add", { text: "one", n })))) as string[];
      const fewest = async (fn: () => Promise<unknown>) => {
        const trips = [];
        for (let i = 0; i < 6; i++) {
          const before = proxy.state.trips;
          await fn();
          trips.push(proxy.state.trips - before);
        }
        return Math.min(...trips);
      };
      const bumps = await fewest(() => Promise.all(ids.slice(0, 40).map((id) => runtime.runMutation("byId:bump", { id }))));
      const each = await fewest(() => runtime.runMutation("byId:each", {}));
      if (off) {
        expect(bumps).toBeGreaterThanOrEqual(40);
        expect(each).toBeGreaterThanOrEqual(100);
      } else {
        expect(bumps).toBeLessThanOrEqual(20);
        expect(each).toBeLessThanOrEqual(25);
      }
      expect((await list(runtime)).map(([, n]) => n)).toEqual(Array.from({ length: 100 }, (_, n) => n + (n < 40 ? 6 : 0) + 6));
    }, 20_000);
  }

  test("a session and its user are read in one trip, and signing in takes few", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    process.env.ONEBASE_DB_POOL = "2";
    const opened = await openRuntime(() => createDriver(proxy.url), { schema: defineSchema({ ...authTables }), modules: {}, auth: { methods: [password()] }, actionWorkers: 0, queryWorkers: 0 }).finally(() => delete process.env.ONEBASE_DB_POOL);
    cleanup.push(() => opened.driver.close(), () => opened.runtime.stop());
    const auth = opened.runtime.auth!;
    await opened.runtime.withWriter(async (tx) => { for (const t of ["_auth_accounts", "_auth_sessions", "_auth_attempts"]) await tx.run(`DELETE FROM ${t}`); });
    const flow = (flow: string): Promise<{ token: string }> =>
      (auth as any).signIn({ provider: "password", params: { flow, email: "trips@example.com", password: "correct horse" } }, null, "here");
    const { token } = await flow("signUp");
    const fewest = async (fn: () => Promise<unknown>, times: number) => {
      const trips = [];
      for (let i = 0; i < times; i++) {
        const before = proxy.state.trips;
        await fn();
        trips.push(proxy.state.trips - before);
      }
      return Math.min(...trips);
    };
    const one = await fewest(() => opened.runtime.withReader((tx) => tx.get("SELECT id FROM documents WHERE id = ?", ["none"])), 12);
    expect(await fewest(() => auth.identifySession(token), 12)).toBe(one); // it was one more
    expect(await fewest(() => flow("signIn"), 16)).toBeLessThanOrEqual(5); // it was 13
  }, 30_000);

  test("what a mutation gets by an id in its arguments is what a query finds, whatever the ones before it did", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const other = await another(runtime, () => createDriver(URL_!));
    let seed = 99;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const ids: string[] = [];
    const results = new Map<string, number>();
    for (let round = 0; round < 25; round++) {
      while (ids.length < 12) ids.push((await runtime.runMutation("notes:add", { text: "x", n: 0 })) as string);
      await Promise.all(
        Array.from({ length: 24 }, async (_, i) => {
          const args = { ids: Array.from({ length: 3 }, () => ids[random(ids.length)]!), steps: Array.from({ length: 1 + random(4) }, () => random(1000)), depth: 2 };
          const said = await (i % 6 ? runtime : other).runMutation("byId:compare", args).then(() => "saved", (err: Error) => err.message);
          results.set(said, (results.get(said) ?? 0) + 1);
        }),
      );
      ids.splice(0, 2);
    }
    expect([...results.keys()].sort()).toEqual(["saved", "undone"]);
  }, 60_000);

  test("a document is as it was once the nested mutation that changed it is undone", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const id = await runtime.runMutation("notes:add", { text: "x", n: 1 });
    // The first loads it when it's asked for, the others before they run.
    for (let i = 0; i < 3; i++) expect(await runtime.runMutation("byId:undone", { id, depth: 1 })).toEqual([1, [1, 100], 1]);
    const together = await Promise.all(Array.from({ length: 10 }, (_, i) => runtime.runMutation(i % 2 ? "byId:undone" : "byId:bump", i % 2 ? { id, depth: 2 } : { id })));
    expect(together.filter((_, i) => i % 2)).toEqual(Array.from({ length: 5 }, (_, i) => [i + 2, i + 2]));
  });

  test("one that refuses its caller does so as before, and an id that names nothing finds nothing", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const id = (await runtime.runMutation("notes:add", { text: "mine", n: 7 })) as string;
    const counter = await runtime.runMutation("counters:increment", {}).then(() => id.slice(0, 16) + "0000");
    for (let i = 0; i < 6; i++) expect(await runtime.runMutation("byId:mine", { id, who: "owner" })).toBe(7);
    const results = await Promise.allSettled([
      ...Array.from({ length: 5 }, () => runtime.runMutation("byId:mine", { id, who: "somebody" })),
      runtime.runMutation("byId:mine", { id: "00000000000000000000", who: "owner" }),
      runtime.runMutation("byId:mine", { id: counter, who: "owner" }),
      runtime.runMutation("byId:mine", { id, who: "owner" }),
    ]);
    expect(results.slice(0, 5).map((r) => (r as PromiseRejectedResult).reason.message)).toEqual(Array(5).fill("not yours"));
    expect((results[7] as PromiseFulfilledResult<unknown>).value).toBe(7);
    for (const r of results.slice(5, 7)) expect(r.status === "rejected" ? r.reason.message : r.value).toMatch(/nothing|id/i);
  });

  test("they run in the order they were asked for", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    await Promise.all(Array.from({ length: 150 }, (_, n) => runtime.runMutation("notes:add", { text: "in order", n })));
    expect((await list(runtime)).map(([, n]) => n)).toEqual(Array.from({ length: 150 }, (_, n) => n));
  });

  test("made-up mutations at once give what they give on SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onebase-pg-writes-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const { runtime: pg } = await start(() => createDriver(URL_!));
    const { runtime: lite } = await start(() => new SqliteDriver(join(dir, "db.sqlite")));
    let seed = 20261230;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const steps = (depth: number): Step[] =>
      Array.from({ length: 1 + random(4) }, () => {
        const ops = ["add", "add", "add", "bump", "drop", "read", "fail", "edit", "edit", "together", "byId", "each", ...(depth ? ["nested", "swallow", "swallow"] : [])] as Step["op"][];
        const op = ops[random(ops.length)]!;
        return { op, at: random(1000), ...(op === "nested" || op === "swallow" ? { steps: steps(depth - 1) } : {}) };
      });
    for (let round = 0; round < 12; round++) {
      const calls = Array.from({ length: 1 + random(40) }, () => steps(2));
      const run = (runtime: Runtime) =>
        Promise.all(calls.map((steps) => runtime.runMutation("made:up", { steps }).then((value) => ({ value }), (err: Error) => ({ error: err.message }))));
      const [onPg, onLite] = await Promise.all([run(pg), run(lite)]);
      expect(onPg).toEqual(onLite);
      expect(await list(pg)).toEqual(await list(lite));
    }
  }, 60_000);

  test("a change that the database refuses fails its own mutation, where it was made", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const add = (n: number) => runtime.runMutation("notes:add", { text: "kept", n });
    const results = await Promise.allSettled([add(0), add(1), runtime.runMutation("notes:addHuge", { forgive: false }), add(2), runtime.runMutation("notes:addHuge", { forgive: true }), add(3)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect((results[2] as PromiseRejectedResult).reason.message).toMatch(/index row/);
    expect((results[4] as PromiseFulfilledResult<unknown>).value).toMatch(/index row/);
    expect(await list(runtime)).toEqual([["kept", 0], ["kept", 1], ["kept", 2], ["instead", 0], ["kept", 3]]);
  });

  test("each write runs as the call it belongs to", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const whose = new AsyncLocalStorage<number>();
    const { driver } = await start(() => createDriver(URL_!));
    const seen = await Promise.all(Array.from({ length: 20 }, (_, i) => whose.run(i, () => driver.write(async (tx) => (await tx.get("SELECT 1"), whose.getStore())))));
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  test("what a mutation didn't wait for still gets into its answer, if it only had to be refused", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const id = await runtime.runMutation("notes:add", { text: "left", n: 0 });
    for (let i = 0; i < 10; i++) {
      const trace = await runtime.runMutation("left:behind", { id });
      expect(trace).toEqual([["found", "refused", "refused", "refused"]]);
    }
  });

  test("whoever is told that a write was saved finds all of it, whatever the others in its transaction did", async () => {
    const { driver } = await start(() => createDriver(URL_!));
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const put = (tx: Exec, tbl: string, n: number, text = "x") =>
      tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [crypto.randomUUID(), tbl, n, JSON.stringify({ text })]);
    const count = async (tbl: string) => (await driver.read((tx) => tx.get("SELECT count(*)::int AS n FROM documents WHERE tbl = ?", [tbl])))!.n as number;
    for (let round = 0; round < 60; round++) {
      const writes = Array.from({ length: 2 + random(12) }, (_, i) => ({ tbl: `r${round}w${i}`, rows: random(4), refused: !random(5), reads: !random(3), throws: !random(3), leaves: !random(3) }));
      const results = await Promise.allSettled(
        writes.map((w) =>
          driver.write(async (tx) => {
            if (w.reads) await tx.get("SELECT 1");
            for (let n = 0; n < w.rows; n++) await put(tx, w.tbl, n);
            // The database doesn't take this character, and nobody waits to hear that.
            if (w.refused) await put(tx, w.tbl, 100, "\u0000");
            // Goes on after the write is over, when the next one has the connection.
            if (w.leaves) void (async () => { for (let n = 0; n < 20; n++) { await tx.get("SELECT 1"); await put(tx, `${w.tbl}left`, n); } })().catch(() => {});
            if (w.throws) throw new Error("changed its mind");
          }),
        ),
      );
      for (const [i, w] of writes.entries()) {
        const saved = results[i]!.status === "fulfilled";
        expect(saved).toBe(!w.refused && !w.throws);
        expect(await count(w.tbl)).toBe(saved ? w.rows : 0);
        if (!saved) expect(await count(`${w.tbl}left`)).toBe(0);
      }
    }
  }, 60_000);

  test("a statement whose failure a handler ignores still saves nothing, and says so", async () => {
    const { driver } = await start(() => createDriver(URL_!));
    let tries = 0;
    const write = driver.write(async (tx) => {
      tries++;
      await tx.run(`INSERT INTO _meta ("key", value) VALUES ('ignored', 'x')`);
      await tx.get("SELECT 1 / (length(?) - 1)", ["x"]).catch(() => {});
    });
    await expect(write).rejects.toThrow("Nothing was saved");
    expect(tries).toBe(2);
    expect(await driver.read((tx) => tx.get(`SELECT value FROM _meta WHERE "key" = 'ignored'`))).toBeNull();
  });

  for (const early of [false, true]) {
    test(`a connection that is lost while saving: ${early ? "what wasn't saved runs again" : "what was saved is answered so, and doesn't run again"}`, async () => {
      const proxy = await between(URL_!);
      cleanup.push(proxy.close);
      const { driver } = await start(() => createDriver(proxy.url));
      const { runtime: direct } = await start(() => createDriver(URL_!));
      proxy.state.early = early;
      let tries = 0;
      const write = (n: number) =>
        driver.write(async (tx: Exec) => {
          await tx.get("SELECT 1");
          if (n === 2 && !tries++) proxy.state.cutAt = "the last one";
          await tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [crypto.randomUUID(), "notes", n, JSON.stringify({ text: n === 2 ? "the last one" : "beside", n })]);
          return n;
        });
      expect(await Promise.all([write(0), write(1), write(2)])).toEqual([0, 1, 2]);
      expect(proxy.state.cuts).toBe(1);
      expect(tries).toBe(early ? 2 : 1);
      expect((await list(direct)).map(([, n]) => n)).toEqual([0, 1, 2]);
    });
  }

  test("servers whose connections are lost at any moment lose nothing and do nothing twice", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const { runtime: direct } = await start(() => createDriver(URL_!));
    const servers = [await another(direct, () => createDriver(proxy.url)), await another(direct, () => createDriver(proxy.url))];
    await direct.runMutation("counters:increment", {});
    let counted = 1;
    let unsure = 0;
    const until = performance.now() + 3000;
    const cutting = (async () => {
      while (performance.now() < until) {
        await Bun.sleep(Math.random() * 60);
        proxy.cutOne();
      }
    })();
    const answers = await Promise.all(
      Array.from({ length: 24 }, async (_, who) => {
        const mine: { n: number; saved: boolean }[] = [];
        for (let i = 0; performance.now() < until; i++) {
          const server = servers[who % 2]!;
          if (i % 4 === 3) await server.runMutation("counters:increment", {}).then(() => counted++, () => unsure++);
          else {
            const n = who * 100_000 + i;
            mine.push({ n, saved: await server.runMutation("notes:add", { text: "soak", n }).then(() => true, () => false) });
          }
        }
        return mine;
      }),
    );
    await cutting;
    const times = new Map<number, number>();
    for (const [, n] of await list(direct)) times.set(n, (times.get(n) ?? 0) + 1);
    for (const { n, saved } of answers.flat()) {
      if (saved) expect(times.get(n)).toBe(1);
      else expect(times.get(n) ?? 0).toBeLessThanOrEqual(1);
    }
    const value = (await direct.runQuery("counters:get", {})).value as number;
    expect(value).toBeGreaterThanOrEqual(counted);
    expect(value).toBeLessThanOrEqual(counted + unsure);
  }, 30_000);

  const states = async (runtime: Runtime) =>
    Object.fromEntries((await runtime.withReader((tx) => tx.all("SELECT state, COUNT(*) AS n FROM _scheduled GROUP BY state"))).map((r) => [r.state, Number(r.n)]));
  const settled = async (runtime: Runtime, end = Date.now() + 20_000) => {
    for (;;) {
      const now = await states(runtime);
      if (!now.pending && !now.running) return now;
      if (Date.now() > end) throw new Error(`Still waiting for jobs: ${JSON.stringify(now)}`);
      await Bun.sleep(10);
    }
  };

  /** The jobs that wait, as if this server had claimed them. */
  const claimed = (runtime: Runtime) =>
    runtime.withWriter(async (tx) => {
      const jobs = await tx.all("SELECT id, fn, args FROM _scheduled WHERE state = 'pending'");
      await tx.run("UPDATE _scheduled SET state = 'running' WHERE state = 'pending'");
      return jobs;
    });

  test("jobs that run together take a few trips together", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    process.env.ONEBASE_DB_POOL = "2";
    const { runtime } = await start(() => createDriver(proxy.url)).finally(() => delete process.env.ONEBASE_DB_POOL);
    const scheduler = (runtime as any).scheduler;
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await runtime.runMutation("notes:add", { text: "one", n: 0 })) as string);
    scheduler.lookForNext = () => {}; // only the jobs that are run here
    const trips = async (fn: string, from: number, count: number) => {
      const at = Date.now() + 1e9;
      await runtime.runMutation("jobs:plan", { fn, from, count, at, ...(fn === "jobs:bump" ? { ids } : {}) });
      const jobs = await claimed(runtime);
      const before = proxy.state.trips;
      await Promise.all(jobs.map((job) => scheduler.runJob(job)));
      expect((await states(runtime)).running).toBeUndefined();
      return proxy.state.trips - before;
    };
    for (let i = 0; i < 6; i++) for (const fn of ["jobs:add", "jobs:bump"]) await trips(fn, -1, 20);
    // The first goes alone, then 19 of them. When each one waited to be marked, they took 25 and more.
    expect(await trips("jobs:add", 100, 20)).toBeLessThanOrEqual(12);
    expect(await trips("jobs:bump", 200, 20)).toBeLessThanOrEqual(14);
    expect((await list(runtime)).filter(([text, n]) => text === "job" && n >= 100)).toHaveLength(40);
    expect((await list(runtime)).filter(([text]) => text === "one").map(([, n]) => n)).toEqual(ids.map(() => 7));
  });

  test("a job isn't saved before the name of its transaction is known, by which to ask whether it was", async () => {
    // Everything a job sends may go together with COMMIT. If the connection is lost then, a job would be marked failed that has run.
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const { runtime: direct } = await start(() => createDriver(URL_!));
    (direct as any).scheduler.drain();
    process.env.ONEBASE_DB_POOL = "2";
    const runtime = await another(direct, () => createDriver(proxy.url)).finally(() => delete process.env.ONEBASE_DB_POOL);
    const scheduler = (runtime as any).scheduler;
    scheduler.lookForNext = () => {};
    let planned = 0;
    const plan = async () => {
      await direct.runMutation("jobs:plan", { fn: "jobs:add", from: planned++, count: 1, at: Date.now() + 1e9 });
      return (await claimed(direct))[0]!;
    };
    for (let round = 0; round < 6; round++) {
      // Only what a connection has prepared goes together, and each round ends with a new connection.
      for (let i = 0; i < 12; i++) await scheduler.runJob(await plan());
      Object.assign(proxy.state, { early: round % 2 === 0, mute: round % 2 === 1 });
      const job = await plan();
      proxy.state.cutAt = job.id; // it's in the statement that marks the job
      await scheduler.runJob(job);
      expect(proxy.state.cuts).toBe(round + 1);
      expect(await states(direct)).toEqual({ done: planned });
      expect((await list(direct)).map(([, n]) => n)).toEqual(Array.from({ length: planned }, (_, n) => n));
    }
  }, 30_000);

  test("jobs that another server took meanwhile are undone, and the ones they share a transaction with aren't", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    const scheduler = (runtime as any).scheduler;
    scheduler.lookForNext = () => {};
    await runtime.runMutation("jobs:plan", { fn: "jobs:add", from: 0, count: 30, at: Date.now() + 1e9 });
    const jobs = (await claimed(runtime)).sort((a, b) => JSON.parse(a.args).n - JSON.parse(b.args).n);
    for (const [n, state] of [[4, "done"], [5, "pending"], [17, "canceled"], [29, "failed"]] as const) await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = ? WHERE id = ?", [state, jobs[n]!.id]));
    await Promise.all([...jobs.map((job) => scheduler.runJob(job)), runtime.runMutation("notes:add", { text: "with them", n: 100 })]);
    expect((await list(runtime)).map(([, n]) => n).sort((a, b) => a - b)).toEqual([...Array.from({ length: 30 }, (_, n) => n).filter((n) => ![4, 5, 17, 29].includes(n)), 100]);
    expect(await states(runtime)).toEqual({ done: 27, pending: 1, canceled: 1, failed: 1 });
  });

  test("jobs of servers whose connections are lost run once, and one that's given up hasn't run", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const { runtime: direct } = await start(() => createDriver(URL_!));
    (direct as any).scheduler.drain();
    const id = (await direct.runMutation("notes:add", { text: "one", n: 0 })) as string;
    const { heartbeatMs, jobLeaseMs } = Scheduler;
    [Scheduler.heartbeatMs, Scheduler.jobLeaseMs] = [100, 1500];
    cleanup.push(() => ([Scheduler.heartbeatMs, Scheduler.jobLeaseMs] = [heartbeatMs, jobLeaseMs]));
    for (let i = 0; i < 2; i++) await (await another(direct, () => createDriver(proxy.url))).startScheduler();
    const until = performance.now() + 3000;
    let planned = 0;
    while (performance.now() < until) {
      await direct.runMutation("jobs:plan", { fn: "jobs:add", from: planned, count: 5 });
      await direct.runMutation("jobs:plan", { fn: "jobs:bump", from: planned + 5, count: 5, ids: [id] });
      planned += 10;
      await Bun.sleep(Math.random() * 60);
      proxy.cutOne();
    }
    await settled(direct);
    const jobs = await direct.withReader((tx) => tx.all("SELECT fn, args, state FROM _scheduled"));
    expect(jobs).toHaveLength(planned);
    const notes = await list(direct);
    const ran = notes.filter(([text]) => text === "job").map(([, n]) => n).sort((a, b) => a - b);
    const done = jobs.filter((j) => j.state === "done");
    expect(ran).toEqual(done.map((j) => JSON.parse(j.args).n).sort((a, b) => a - b));
    expect(notes.find(([text]) => text === "one")![1]).toBe(done.filter((j) => j.fn === "jobs:bump").length);
  }, 40_000);

  test("a quick write doesn't wait for a slow one that was asked for after it", async () => {
    const { driver } = await start(() => createDriver(URL_!));
    const put = (tx: Exec, n: number) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [crypto.randomUUID(), "slow", n, "{}"]);
    const answered: string[] = [];
    let tries = 0;
    let steps = 0;
    const quick = Array.from({ length: 5 }, (_, n) => driver.write((tx) => put(tx, n)).then(() => answered.push(`quick, at step ${steps}`)));
    const slow = driver
      .write(async (tx) => {
        tries++;
        await put(tx, 100);
        for (steps = 0; steps < 20; steps++) await tx.get("SELECT pg_sleep(0.03), ?::text", ["x"]);
      })
      .then(() => answered.push("slow"));
    await Promise.all([...quick, slow]);
    // It began next to them, and again on its own once they were saved.
    expect(answered.slice(0, 5).every((a) => a.startsWith("quick"))).toBe(true);
    expect(answered[5]).toBe("slow");
    expect(answered[0]).not.toBe("quick, at step 20");
    expect(tries).toBe(2);
    expect((await driver.read((tx) => tx.get("SELECT count(*)::int AS n FROM documents WHERE tbl = ?", ["slow"])))!.n).toBe(6);
  });

  test("a call that a mutation doesn't wait for gets as far as the mutation's own writes give it time", async () => {
    const { runtime } = await start(() => createDriver(URL_!));
    await runtime.runMutation("left:working", {});
    expect((await list(runtime)).map(([text]) => text).filter((text) => text !== "left3").sort()).toEqual(["left1", "left2", "own1", "own2"]);
  });

  /** Which transaction each of these writes was in. */
  const transactions = (driver: Driver) => Promise.all(Array.from({ length: 12 }, () => driver.write(async (tx) => (await tx.get("SELECT txid_current()::text AS id"))!.id as string)));

  test("nothing is shared while an older server is running, which knows nothing of turns", async () => {
    const { runtime, driver } = await start(() => createDriver(URL_!));
    const other = await another(runtime, () => createDriver(URL_!));
    await other.runMutation("notes:add", { text: "a newer one", n: 0 });
    await Bun.sleep(100);
    expect(new Set(await transactions(driver)).size).toBeLessThan(4);
    const sql = new Bun.SQL(URL_!, { max: 1 });
    cleanup.push(() => sql.close());
    await sql`SELECT pg_notify('onebase_commits', '{"o":"older","t":[]}')`;
    await Bun.sleep(100);
    expect(new Set(await transactions(driver)).size).toBe(12);
  });

  test("$ONEBASE_SHARED_WRITES=off gives each write a transaction of its own", async () => {
    process.env.ONEBASE_SHARED_WRITES = "off";
    try {
      const { runtime, driver } = await start(() => createDriver(URL_!));
      expect(new Set(await transactions(driver)).size).toBe(12);
      await Promise.all(Array.from({ length: 10 }, () => runtime.runMutation("counters:increment", {})));
      expect((await runtime.runQuery("counters:get", {})).value).toBe(10);
    } finally {
      delete process.env.ONEBASE_SHARED_WRITES;
    }
  });

  for (const writers of [undefined, "8"]) {
    test(`a counter that several servers change at once loses nothing, and no write fails${writers ? ` (${writers} writers each)` : ""}`, async () => {
      if (writers) process.env.ONEBASE_WRITE_CONCURRENCY = writers;
      try {
        const { runtime: first } = await start(() => createDriver(URL_!));
        const servers = [first, await another(first, () => createDriver(URL_!)), await another(first, () => createDriver(URL_!))];
        await first.runMutation("counters:increment", {});
        await Promise.all(servers.map((s) => Promise.all(Array.from({ length: 12 }, async () => { for (let i = 0; i < 5; i++) await s.runMutation("counters:increment", {}); }))));
        expect((await first.runQuery("counters:get", {})).value).toBe(1 + 3 * 12 * 5);
      } finally {
        delete process.env.ONEBASE_WRITE_CONCURRENCY;
      }
    }, 60_000);
  }

  test("servers whose transactions change the same few documents don't stop each other", async () => {
    const { driver: first } = await start(() => createDriver(URL_!));
    const second = createDriver(URL_!);
    cleanup.push(() => second.close());
    const insert = (tx: Exec, id: string, tbl: string) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [id, tbl, 1, JSON.stringify({ n: 0 })]);
    const hot = Array.from({ length: 5 }, () => crypto.randomUUID());
    await first.write(async (tx) => { for (const id of hot) await insert(tx, id, "hot"); });
    const deadlocks = async () => (await first.read((tx) => tx.get("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()")))!.n as number;
    const before = await deadlocks();
    const servers = [first, second];
    let changes = 0;
    await Promise.all(
      Array.from({ length: 60 }, async (_, who) => {
        for (let i = 0; i < 25; i++) {
          const id = hot[(who * 7 + i) % hot.length]!;
          await servers[who % 2]!.write(async (tx) => {
            await insert(tx, crypto.randomUUID(), "cold");
            if (i % 3) return;
            // As a mutation does: it reads the document, and doesn't wait for the change.
            const { n } = (await tx.get("SELECT (doc->>'n')::int AS n FROM documents WHERE id = ?", [id]))!;
            await tx.run("UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", [JSON.stringify({ n: (n as number) + 1 }), id]);
          });
          if (i % 3 === 0) changes++;
        }
      }),
    );
    const { n } = (await first.read((tx) => tx.get("SELECT sum((doc->>'n')::int)::int AS n FROM documents WHERE tbl = 'hot'")))!;
    expect(n).toBe(changes);
    // Each would have stopped both for a second. The database writes this down with a delay.
    await Bun.sleep(1200);
    expect(await deadlocks()).toBe(before);
  }, 60_000);

  test("a write waits for a long one elsewhere for as long as it takes, and doesn't fail", async () => {
    const { driver: first } = await start(() => createDriver(URL_!));
    const second = createDriver(URL_!);
    cleanup.push(() => second.close());
    const id = crypto.randomUUID();
    await first.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [id, "hot", 1, JSON.stringify({ n: 0 })]));
    const add = (driver: Driver, ms: number) =>
      driver.write(async (tx) => {
        const { n } = (await tx.get("SELECT (doc->>'n')::int AS n FROM documents WHERE id = ?", [id]))!;
        await tx.run("UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", [JSON.stringify({ n: (n as number) + 1 }), id]);
        if (ms) await tx.get(`SELECT pg_sleep(${ms / 1000}), ?::text`, ["x"]);
      });
    const long = add(first, 1500);
    await Bun.sleep(200);
    await Promise.all([long, ...Array.from({ length: 30 }, () => add(second, 0))]);
    expect((await first.read((tx) => tx.get("SELECT (doc->>'n')::int AS n FROM documents WHERE id = ?", [id])))!.n).toBe(31);
  }, 30_000);

  /**
   * A write that another server beats to the same document each time, unless it has its turn. Before that, someone's long transaction
   * made it ask for a turn in vain, so there are none for a while. `stays`: that one goes on to the end.
   */
  const losing = async (stays: boolean) => {
    const { driver } = await start(() => createDriver(URL_!));
    const [long, other] = [new Bun.SQL(URL_!, { max: 1 }), new Bun.SQL(URL_!, { max: 1 })];
    cleanup.push(() => other.close(), () => long.close({ timeout: 0 }));
    const id = crypto.randomUUID();
    await driver.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", [id, "hot", 1, JSON.stringify({ n: 0 })]));
    const open = await long.reserve();
    await open`BEGIN`;
    await open`LOCK TABLE _meta IN ROW SHARE MODE`;
    const beats: Promise<unknown>[] = [];
    const beat = () =>
      other.begin(async (tx) => {
        await tx`LOCK TABLE _meta IN ROW SHARE MODE`; // as every server does
        await tx`UPDATE documents SET doc = jsonb_build_object('n', (doc->>'n')::int + 1) WHERE id = ${id}`;
      });
    let runs = 0;
    const from = performance.now();
    const failed = await driver
      .write(async (tx) => {
        if (++runs === 2 && !stays) await open`COMMIT`;
        const { n } = (await tx.get("SELECT (doc->>'n')::int AS n FROM documents WHERE id = ?", [id]))!;
        beats.push(beat());
        await Promise.race([beats.at(-1), Bun.sleep(150)]); // it waits, if this write has its turn
        await tx.run("UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", [JSON.stringify({ n: (n as number) + 1 }), id]);
      })
      .then(() => null, (err) => err);
    const ms = performance.now() - from;
    if (stays) await open`COMMIT`;
    open.release();
    await Promise.all(beats);
    const { n } = (await driver.read((tx) => tx.get("SELECT (doc->>'n')::int AS n FROM documents WHERE id = ?", [id])))!;
    return { failed, runs, ms, n, beats: beats.length };
  };

  test("a write that keeps losing gets its turn, also while there are none because one took too long", async () => {
    const { failed, runs, n, beats } = await losing(false);
    expect(failed).toBeNull();
    expect(runs).toBeGreaterThan(4);
    expect(n).toBe(beats + 1);
  }, 30_000);

  test("but it asks for one only now and then, as the others wait meanwhile", async () => {
    const { failed, runs, ms } = await losing(true);
    expect(failed.errno).toMatch(/^(40001|55P03)$/);
    // It's tried 20 times. When it asks in vain it doesn't run, and that takes 250 ms, with three times as long until the next.
    expect(20 - runs).toBeGreaterThan(1);
    expect(20 - runs).toBeLessThanOrEqual(1 + ms / 1000);
  }, 30_000);

  test("other servers hear of what was saved, and only of that", async () => {
    const { driver } = await start(() => createDriver(URL_!));
    const other = createDriver(URL_!);
    cleanup.push(() => other.close());
    const heard: string[] = [];
    await other.subscribe!((m) => heard.push(m));
    await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        driver.write(async (tx) => {
          await driver.publish!(tx, `test-${i}`);
          if (i % 3 === 0) throw new Error("undone");
        }),
      ),
    );
    const expected = Array.from({ length: 30 }, (_, i) => i).filter((i) => i % 3).map((i) => `test-${i}`);
    for (let i = 0; i < 40 && heard.length < expected.length; i++) await Bun.sleep(25);
    expect(heard.filter((m) => m.startsWith("test-"))).toEqual(expected);
  });
});

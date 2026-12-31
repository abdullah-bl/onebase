// What a query is likely to ask is asked for before it runs (QueriesAhead in read-ahead.ts). The part with a database runs when TEST_POSTGRES_URL is set.

import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { createDriver, type Driver, type Exec, type Row } from "../src/engine/driver";
import { LOAD_DOCUMENT } from "../src/engine/loaded-documents";
import { QueriesAhead } from "../src/engine/read-ahead";
import type { Runtime } from "../src/engine/runtime";
import { newId } from "../src/ids";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;

describe("what is asked early", () => {
  /** Answers every statement with a row that says what it was asked. */
  const start = (rows: (sql: string, params: unknown[]) => Promise<Row[]> | Row[] = (sql, params) => [{ sql, params }]) => {
    const early: unknown[][] = [];
    const own: unknown[][] = [];
    const tx: Exec = {
      all: async (sql, params = []) => (own.push([sql, ...params]), rows(sql, params)),
      get: async (sql, params = []) => (own.push([sql, ...params]), (await rows(sql, params))[0] ?? null),
      run: async () => ({ changes: 0 }),
      early: async (sql, params) => (early.push([sql, ...params]), rows(sql, params)),
    };
    const ahead = new QueriesAhead();
    /** A run that asks these, one after the other. Returns what was asked early, and what it was told. */
    const run = async (args: unknown, user: string | undefined, asks: unknown[][], before?: Set<string>) => {
      early.length = own.length = 0;
      const reads = ahead.start(tx, "f", args, user, before);
      const told = [];
      for (const [sql, ...params] of asks) told.push(await (reads?.exec ?? tx).all(sql as string, params));
      reads?.done();
      return { early: [...early], own: [...own], told };
    };
    return { ahead, tx, run };
  };

  test("is what the runs before asked, with the arguments and the user of this one", async () => {
    const { run } = start();
    const asks = (channel: string, user: string) => [["member", `"${channel}"`, `"${user}"`], ["messages", `"${channel}"`, 20], ["channels"]];
    expect((await run({ in: { channel: "a" } }, "ann", asks("a", "ann"))).early).toEqual([]);
    expect((await run({ in: { channel: "b" } }, "ann", asks("b", "ann"))).early).toEqual([]);
    const third = await run({ in: { channel: "c" } }, "ben", asks("c", "ben"));
    expect(third.early).toEqual(asks("c", "ben"));
    expect(third.own).toEqual([]);
    expect(third.told).toEqual(asks("c", "ben").map(([sql, ...params]) => [{ sql, params }]));
    // An answer is for one that asks exactly this, and only once.
    const other = await run({ in: { channel: "d" } }, "ben", [["member", '"d"', '"ann"'], ["messages", '"d"', 21], ["channels"], ["channels"]]);
    expect(other.own).toEqual([["member", '"d"', '"ann"'], ["messages", '"d"', 21], ["channels"]]);
    expect(other.told[0]).toEqual([{ sql: "member", params: ['"d"', '"ann"'] }]);
  });

  test("holds nothing that only one user has asked with", async () => {
    const { run } = start();
    const asks = (mail: string) => [["person", `"${mail}"`], ["role", '"admin"'], ["rooms", 5]];
    for (let i = 0; i < 5; i++) expect(JSON.stringify((await run({ i }, "ann", asks("ann@example.com"))).early)).not.toMatch(/ann@|admin/);
    await run({}, "ben", asks("ben@example.com"));
    const { early } = await run({}, "cleo", asks("cleo@example.com"));
    expect(early).toEqual([["role", '"admin"'], ["rooms", 5]]); // two users asked for that
    // Ids that aren't in the call came from an answer.
    const id = newId("notes");
    for (const user of ["ann", "ben", "cleo"]) expect(JSON.stringify((await run({ x: 1 }, user, [["by", `"${id}"`], [LOAD_DOCUMENT, id], ["rooms", 5]])).early)).not.toContain(id);
  });

  test("is left out after three runs that didn't ask it, and for longer if it's a lot", async () => {
    let many = false;
    const { run } = start((sql) => (sql === "list" && many ? Array.from({ length: 1000 }, () => ({})) : [{}]));
    const all = [["one"], ["two"], ["list"]];
    const early = async (asks: unknown[][]) => (await run({}, undefined, asks)).early.flat();
    await early(all);
    await early(all);
    expect(await early(all)).toEqual(["one", "two", "list"]);
    const without = [["one"], ["two"]];
    expect([await early(without), await early(without), await early(without), await early(without)].map((e) => e.length)).toEqual([3, 3, 3, 2]);
    await early(all);
    await early(all);
    expect(await early(all)).toEqual(["one", "two", "list"]);
    for (let i = 0; i < 16; i++) await early(all);
    many = true;
    await early(all);
    many = false;
    let runs = 1;
    while ((await early(all)).length < 3) runs++;
    expect(runs).toBeGreaterThan(20);
    expect(runs).toBeLessThan(200);
  });

  test("is never taken for something else that reads the same as JSON", async () => {
    const { run } = start((_, params) => [{ is: String(params[0]) }]);
    for (const n of [1, 2, 3]) await run({ n }, undefined, [["by", n], ["by", null], ["rooms", 5]]);
    for (const n of [NaN, Infinity]) {
      const { told } = await run({ n }, undefined, [["by", null], ["by", n], ["rooms", 5]]);
      expect(told.slice(0, 2)).toEqual([[{ is: "null" }], [{ is: String(n) }]]);
    }
    const { told } = await run({ n: 7 }, undefined, [["by", 7n], ["by", new Uint8Array([7])], ["by", "7"], ["by", 7]]);
    expect(told).toEqual([[{ is: "7" }], [{ is: "7" }], [{ is: "7" }], [{ is: "7" }]]);
  });

  test("is no long list: one is asked for again, whole, and only if it's wanted", async () => {
    let count = 5;
    const sent: string[] = [];
    const { run } = start((sql) => (sent.push(sql), Array.from({ length: Math.min(count, Number(/LIMIT (\d+)$/.exec(sql)?.[1] ?? 1)) }, (_, i) => ({ i }))));
    const list = (limit: number) => run({}, undefined, [["one"], [`SELECT id, ct, doc FROM list LIMIT ${limit}`]]);
    await list(5000);
    await list(4999);
    const { early, own, told } = await list(4000); // the limit is what is left of a call's reads, so it's another one each time
    expect([early, own, told[1]!.length]).toEqual([[["one"], ["SELECT id, ct, doc FROM list LIMIT 201"]], [], 5]);
    for (count of [200, 201, 5000]) {
      for (let i = 0; i < 25; i++) await list(4000);
      sent.length = 0;
      expect((await list(4000)).told[1]!.length).toBe(Math.min(count, 4000));
      if (count > 200) expect(sent).not.toContain("SELECT id, ct, doc FROM list LIMIT 201"); // no longer early
    }
  });

  test("isn't thought about for functions that ask one thing, and never grows", async () => {
    const { ahead, tx, run } = start();
    for (let i = 0; i < 4; i++) await run({ i }, undefined, [["one", i]]);
    expect(ahead.worth("f")).toBe(false);
    for (let i = 0; i < 200; i++) {
      const reads = ahead.start(tx, "g", { i }, `user${i}`);
      for (let j = 0; j < 100; j++) await reads!.exec.all(`${i} ${j}`, [j]);
      reads!.done();
    }
    expect((ahead as any).functions.get("g").statements.size).toBeLessThanOrEqual(16);
    for (let i = 0; i < 3000; i++) if (ahead.worth(`h${i}`)) ahead.start(tx, `h${i}`, {}, undefined)?.done();
    expect((ahead as any).functions.size).toBeLessThanOrEqual(1000);
  });
});

/** Between a driver and the database: counts the times the driver had every answer before it sent more, and can cut connections. */
async function between(url: string) {
  const target = new URL(url);
  const open = new Set<() => void>();
  const state = { trips: 0, cutOne: () => [...open][Math.floor(Math.random() * open.size)]?.() };
  const server = net.createServer((client) => {
    const db = net.connect({ host: target.hostname, port: Number(target.port || 5432) });
    const end = () => (open.delete(end), client.destroy(), db.destroy());
    open.add(end);
    for (const socket of [client, db]) socket.on("error", end).on("close", end);
    let answered = true;
    client.on("data", (bytes) => {
      if (answered) state.trips++;
      answered = false;
      db.write(bytes);
    });
    // Late, so that everything that's sent together gets here first.
    db.on("data", (bytes) => void setTimeout(() => ((answered = true), client.write(bytes)), 5));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String((server.address() as net.AddressInfo).port);
  return { url: through.toString(), state, close: () => server.close() };
}

const schema = defineSchema({
  users: defineTable({ name: v.string() }),
  members: defineTable({ room: v.string(), user: v.string(), n: v.number() }).index("by_room_user", ["room", "user"]),
  notes: defineTable({ room: v.string(), by: v.id("users"), n: v.number() }).index("by_room", ["room"]).index("by_user", ["by"]),
});

const who = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject as string;
const modules = {
  rooms: {
    seed: mutation({
      args: {},
      handler: async (ctx) => {
        const users = [];
        for (let i = 0; i < 6; i++) users.push(await ctx.db.insert("users", { name: `user ${i}` }));
        for (let room = 0; room < 5; room++) {
          for (let i = 0; i < 6; i++) if ((room + i) % 3) await ctx.db.insert("members", { room: `room${room}`, user: users[i]!, n: i });
          for (let n = 0; n < room * 6; n++) await ctx.db.insert("notes", { room: `room${room}`, by: users[(n * 7) % 5]!, n });
        }
        return users;
      },
    }),
    /** Members only. Each note tells who may see it, so a test can see if anything leaks. */
    page: query({
      args: { room: v.string(), most: v.number() },
      handler: async (ctx, { room, most }) => {
        const me = await who(ctx);
        const member = await ctx.db.query("members").withIndex("by_room_user", (q) => q.eq("room", room).eq("user", me)).unique();
        if (!member) throw new Error("members only");
        const notes = await ctx.db.query("notes").withIndex("by_room", (q) => q.eq("room", room)).order("desc").take(most);
        return { me, member, notes: await Promise.all(notes.map(async (n) => ({ ...n, by: (await ctx.db.get(n.by))?.name }))) };
      },
    }),
    /** Their own, and only that. */
    mine: query({
      args: { id: v.id("notes"), other: v.optional(v.id("users")) },
      handler: async (ctx, { id, other }) => {
        const me = await who(ctx);
        const note = await ctx.db.get(id);
        const own = await ctx.db.query("notes").withIndex("by_user", (q) => q.eq("by", me as any)).take(3);
        if (other) own.push(...(await ctx.db.query("notes").withIndex("by_user", (q) => q.eq("by", other)).take(2)));
        return { note: note?.by === me ? note : "not yours", own };
      },
    }),
    all: query({ args: { least: v.number() }, handler: async (ctx, { least }) => (await ctx.db.query("notes").collect()).filter((n) => n.n >= least).length + (await ctx.db.query("users").collect()).length }),
    change: mutation({
      args: { seed: v.number(), users: v.array(v.id("users")) },
      handler: async (ctx, { seed, users }) => {
        const notes = await ctx.db.query("notes").collect();
        const note = notes[seed % notes.length];
        if (seed % 4 === 0 && note) await ctx.db.delete(note._id);
        else if (seed % 4 === 1 && note) await ctx.db.patch(note._id, { room: `room${seed % 5}`, by: users[seed % 6]! });
        else await ctx.db.insert("notes", { room: `room${seed % 5}`, by: users[seed % 6]!, n: seed });
        const member = await ctx.db.query("members").withIndex("by_room_user", (q) => q.eq("room", `room${seed % 5}`).eq("user", users[seed % 6]!)).unique();
        if (seed % 3 === 0) member ? await ctx.db.delete(member._id) : await ctx.db.insert("members", { room: `room${seed % 5}`, user: users[seed % 6]!, n: seed });
      },
    }),
  },
};

describe.skipIf(!URL_)("postgres: queries that ask early", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    delete process.env.ONEBASE_DB_POOL;
    delete process.env.ONEBASE_READ_AHEAD;
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  const options = { schema, modules, actionWorkers: 0, queryWorkers: 0, log: { info() {}, warn() {}, error() {} } };
  const start = async (make: () => Driver, more: object = {}) => {
    const opened = await openRuntime(make, { ...options, ...more });
    cleanup.push(() => opened.driver.close(), () => opened.runtime.stop());
    return opened.runtime;
  };
  /** One more server on the same database, which asks for everything when it needs it. */
  const plain = async (first: Runtime) => {
    process.env.ONEBASE_READ_AHEAD = "off";
    const driver = createDriver(URL_!);
    delete process.env.ONEBASE_READ_AHEAD;
    const runtime = new (first.constructor as typeof Runtime)({ driver, ...options });
    await runtime.init();
    cleanup.push(() => driver.close(), () => runtime.stop());
    return runtime;
  };
  const as = (subject: string) => ({ identity: { subject, issuer: "test", tokenIdentifier: `test|${subject}` } });
  const outcome = (p: Promise<{ value: unknown }>) => p.then((r) => ({ value: r.value }), (err: Error) => ({ error: err.message }));

  test("take one trip for what doesn't depend on an answer, and a live query's next run one for all", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    process.env.ONEBASE_DB_POOL = "2";
    let users: string[] = [];
    /** The fewest trips that some runs of a page of notes take, one after the other, and those of the same live query. */
    const trips = async (runtime: Runtime) => {
      const page = (i: number, before?: any) => runtime.runQuery("rooms:page", { room: ["room1", "room4"][i % 2]!, most: 20 }, { ...as(users[1]!), before });
      const fewest = async (fn: (i: number) => Promise<unknown>) => {
        const all = [];
        for (let i = 0; i < 14; i++) {
          await Bun.sleep(20); // COMMIT's answer
          const before = proxy.state.trips;
          await fn(i);
          all.push(proxy.state.trips - before);
        }
        return Math.min(...all);
      };
      const { readSet } = await page(1);
      return [await fewest(page), await fewest(() => page(1, readSet))];
    };
    const runtime = await start(() => createDriver(proxy.url));
    users = (await runtime.runMutation("rooms:seed", {})) as string[];
    // Is the user a member, then the notes, then who wrote them.
    expect(await trips(runtime)).toEqual([2, 1]);
    process.env.ONEBASE_READ_AHEAD = "off";
    const driver = createDriver(proxy.url);
    const off = new (runtime.constructor as typeof Runtime)({ driver, ...options });
    await off.init();
    cleanup.push(() => driver.close(), () => off.stop());
    expect(await trips(off)).toEqual([3, 3]);
  });

  test("give every user what they'd get without, whatever was asked by the others, and refuse whom they'd refuse", async () => {
    const runtime = await start(() => createDriver(URL_!));
    const users = (await runtime.runMutation("rooms:seed", {})) as string[];
    const fresh = await plain(runtime);
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const last = new Map<string, any>();
    let refused = 0;
    let early = 0;
    for (let round = 0; round < 40; round++) {
      const ids = (await fresh.withReader((tx) => tx.all("SELECT id FROM documents WHERE tbl = 'notes' ORDER BY id"))).map((r) => r.id as string);
      await Promise.all(
        Array.from({ length: 24 }, async () => {
          const me = users[random(6)]!;
          const [name, args] = [
            ["rooms:page", { room: `room${random(6)}`, most: [3, 20][random(2)]! }],
            ["rooms:page", { room: `room${random(6)}`, most: 20 }],
            ["rooms:mine", { id: ids[random(ids.length)]!, ...(random(2) ? { other: users[random(6)]! } : {}) }],
            ["rooms:all", { least: random(5) }],
          ][random(4)] as [string, any];
          const key = JSON.stringify([name, args, me]);
          const reads = { ids: new Set<string>(), ranges: [] };
          const expectedReads = { ids: new Set<string>(), ranges: [] };
          const [got, expected] = await Promise.all([
            outcome(runtime.runQuery(name, args, { ...as(me), readSet: reads, before: last.get(key) })),
            outcome(fresh.runQuery(name, args, { ...as(me), readSet: expectedReads })),
          ]);
          expect(got).toEqual(expected);
          expect(reads).toEqual(expectedReads);
          last.set(key, reads);
          if ("error" in got) refused += got.error === "members only" ? 1 : 1000;
        }),
      );
      const { functions } = (runtime as any).queriesAhead;
      early = [...functions.values()].reduce((n: number, f: any) => n + [...f.statements.values()].filter((s: any) => s.known && s.misses < 3).length, 0);
      await Promise.all([runtime, fresh].map((r) => r.runMutation("rooms:change", { seed: random(10_000), users })));
    }
    expect(early).toBeGreaterThan(3); // it did ask early
    expect(refused).toBeGreaterThan(50);
    expect(refused).toBeLessThan(1000);
  }, 60_000);

  test("are answered as ever when something that was asked early fails, or takes too long", async () => {
    const runtime = await start(() => createDriver(URL_!), { timeLimits: { queryMs: 400 } });
    const users = (await runtime.runMutation("rooms:seed", {})) as string[];
    const page = (user = 1) => outcome(runtime.runQuery("rooms:page", { room: "room4", most: 20 }, as(users[user]!)));
    const { functions } = (runtime as any).queriesAhead;
    /** Lets the page ask this early as well, for nothing: after what it needs, or before. */
    const askToo = async (sql: string, first = false) => {
      functions.clear();
      for (let i = 0; i < 4; i++) await page();
      const { statements } = functions.get("rooms:page");
      const own = [...statements];
      expect(own.length).toBeGreaterThanOrEqual(2);
      const extra = ["made up", { sql, from: [{ same: "x" }], misses: 0, known: true, user: undefined }];
      statements.clear();
      for (const [key, s] of first ? [extra, ...own] : [...own, extra]) statements.set(key, s);
    };
    const expected = await page();
    expect(expected).toHaveProperty("value");
    for (const sql of ["SELECT 1 / (length(?) - 1) AS v", "SELECT CAST(? AS TEXT) AS v, pg_sleep(0.6)"]) {
      for (const first of [true, false]) {
        await askToo(sql, first);
        expect(await Promise.all([page(), page(), page()])).toEqual([expected, expected, expected]);
      }
    }
    // Who is refused hears it at once, not after what they won't see has been found.
    await askToo("SELECT CAST(? AS TEXT) AS v, pg_sleep(0.3)");
    const began = performance.now();
    expect(await page(2)).toEqual({ error: "members only" });
    expect(performance.now() - began).toBeLessThan(200);
  });

  test("fail only like others do when connections are lost, and never with a wrong answer", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const runtime = await start(() => createDriver(proxy.url));
    const users = (await runtime.runMutation("rooms:seed", {})) as string[];
    const fresh = await plain(runtime);
    const ask = (r: Runtime, room: number, user: number) => outcome(r.runQuery("rooms:page", { room: `room${room}`, most: 20 }, as(users[user]!)));
    const expected = await Promise.all(Array.from({ length: 30 }, (_, i) => ask(fresh, i % 5, i % 6)));
    const cutting = setInterval(proxy.state.cutOne, 20);
    let right = 0;
    for (let round = 0; round < 12; round++) {
      for (const [i, got] of (await Promise.all(expected.map((_, i) => ask(runtime, i % 5, i % 6)))).entries()) {
        if (JSON.stringify(got) === JSON.stringify(expected[i])) right++;
        else expect((got as { error?: string }).error).toMatch(/connection/i);
      }
    }
    clearInterval(cutting);
    expect(right).toBeGreaterThan(100);
    await Bun.sleep(50);
    expect(await ask(runtime, 4, 1)).toEqual(await ask(fresh, 4, 1));
  }, 30_000);
});

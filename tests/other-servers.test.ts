// What a server tells the others about a commit too large for one Postgres notice (8,000 bytes): each write
// without its long fields, so that only the live queries it may affect re-run there. A field that was left
// out may have had any value. Taken for a missing one, a screen would silently go stale, so on random reads
// and writes this is compared with the whole write, and what two servers show with asking again.

import { afterEach, describe, expect, test } from "bun:test";
import { defineComponents } from "../src/components";
import { aggregate } from "../src/components/aggregate";
import { shortWrite, writeAffects, type ReadRange, type Write } from "../src/engine/database";
import { postgresDialect } from "../src/engine/dialect";
import { PostgresDriver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { SubscriptionManager } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet, until } from "./helpers";

/** The same numbers every run (mulberry32), so a failure can be repeated. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p, pick: <T>(from: readonly T[]) => from[below(from.length)]! };
}
type Random = ReturnType<typeof random>;

const arabic = "مرحبا بالعالم ";
const chinese = "你好世界，";
const TEXTS = [
  "", "a", "hello world", "x".repeat(200), "x".repeat(201), `${"x".repeat(201)}y`, `hello ${"word ".repeat(300)}`, `hello ${"word ".repeat(300)}z`,
  arabic, arabic.repeat(60), chinese.repeat(100), `${chinese.repeat(100)}尾`, "👩‍👩‍👧🎉".repeat(40), `hello ${chinese.repeat(700)}`, "body ".repeat(2000),
];
const METAS = [null, 1, { a: 1 }, { a: 2 }, { a: "x".repeat(300) }, { a: 1, b: "x".repeat(300) }, { a: 2, b: arabic.repeat(40) }, Array.from({ length: 150 }, (_, i) => i)];
const ORGS = ["o1", "o2", "منظمة", `o${"g".repeat(250)}`, `o${"g".repeat(250)}2`];
const doc = (r: Random) => ({ org: r.pick(ORGS), text: r.pick(TEXTS), n: r.below(12), meta: r.pick(METAS), ...(r.chance(0.3) && { big: r.pick(TEXTS) }) });

const randomWrite = (r: Random, table = r.pick(["docs", "notes"])): Write => {
  const id = `d${r.below(20)}`;
  const whole = () => ({ _id: id, _creationTime: r.below(100), ...doc(r) }) as unknown as Write["after"];
  const before = r.chance(0.6) ? whole() : null;
  return { table, id, before, after: before && r.chance(0.3) ? null : whole() };
};

describe("a write without its long fields", () => {
  test("may affect every query that the whole one affects", () => {
    let affected = 0;
    let told = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed);
      const value = (path: string) => (path === "org" ? r.pick(ORGS) : path === "n" ? r.below(12) : path === "meta" ? r.pick(METAS) : path === "meta.a" ? r.pick([1, 2, null, "x".repeat(300)]) : r.pick(TEXTS));
      const path = () => r.pick(["org", "text", "n", "meta", "meta.a", "big"]);
      const range = (): ReadRange => {
        const on = path();
        const keys = [on, "_creationTime"];
        const edge = () => [value(on), r.below(100)];
        return {
          table: r.pick(["docs", "notes"]),
          eq: Array.from({ length: r.below(3) }, () => path()).map((p) => [p, value(p)]),
          ...(r.chance(0.3) && { bounds: [{ field: on, op: r.pick(["gt", "gte", "lt", "lte"] as const), value: value(on) }] }),
          ...(r.chance(0.3) && { window: { keys, order: r.pick(["asc", "desc"] as const), ...(r.chance(0.5) && { after: edge() }), ...(r.chance(0.5) && { until: edge() }) } }),
        };
      };
      const manager = new SubscriptionManager({ driver: { shared: true, dialect: postgresDialect }, stats: {}, onCommit() {} } as unknown as Runtime) as any;
      const entries = Array.from({ length: 150 }, () => ({ readSet: { ids: new Set(r.chance(0.2) ? [`d${r.below(20)}`] : []), ranges: Array.from({ length: 1 + r.below(2) }, range) }, keys: [] }));
      for (const e of entries) manager.index.add(e);
      for (let step = 0; step < 60; step++) {
        const write = JSON.parse(JSON.stringify(randomWrite(r))) as Write;
        const short = JSON.parse(JSON.stringify(shortWrite(write))) as Write;
        const offered = manager.index.candidates([short]);
        for (const e of entries) {
          const is = (w: Write) => e.readSet.ids.has(w.id) || e.readSet.ranges.some((x) => writeAffects(x, w, postgresDialect));
          if (is(short)) told++;
          if (!is(write)) continue;
          affected++;
          expect(is(short) && offered.has(e)).toBe(true);
        }
      }
    }
    expect(affected).toBeGreaterThan(10_000);
    // And not simply everything.
    expect(told).toBeLessThan(affected * 2);
  });

  test("is the write itself when nothing in it is long", () => {
    const write = { table: "docs", id: "d1", before: null, after: { _id: "d1", _creationTime: 1, text: "x".repeat(200) } } as Write;
    expect(shortWrite(write)).toBe(write);
  });
});

describe("what other servers are told", () => {
  const messages = (writes: Write[], { kind = "postgres", revoked = [] as string[], direct = [] as unknown[] } = {}): string[] =>
    (Runtime.prototype as any).broadcastMessages.call({ instanceId: "11111111-2222-3333-4444-555555555555", driver: { kind }, largeCommit: (Runtime.prototype as any).largeCommit }, { writes, revoked, scheduled: false, direct });

  test("fits a notice, has each write once, and names every table in what an older server reads", () => {
    const seen = { whole: 0, parts: 0, tables: 0 };
    for (let seed = 1; seed <= 400; seed++) {
      const r = random(seed);
      const writes = Array.from({ length: r.pick([1, 2, 10, 30, 60, 250]) }, () => randomWrite(r));
      const revoked = Array.from({ length: r.pick([0, 0, 90, 230]) }, (_, i) => `session${i}`.padEnd(20, "x"));
      const all = messages(writes, { revoked });
      for (const m of all) expect(Buffer.byteLength(m)).toBeLessThanOrEqual(7000);
      const [first, ...rest] = all.map((m) => JSON.parse(m));
      expect(all.flatMap((m) => JSON.parse(m).r ?? [])).toEqual(revoked);
      if (first.w) {
        seen.whole++;
        expect(first.w).toEqual(JSON.parse(JSON.stringify(writes)));
        continue;
      }
      expect(new Set(first.t)).toEqual(new Set(writes.map((w) => w.table)));
      // An older server takes `w` and `t` for commits: a further message must be none to it.
      for (const m of rest) expect([m.w, m.t]).toEqual([undefined, undefined]);
      const told = [first, ...rest].flatMap((m) => m.c ?? []);
      if (first.c) expect(told).toEqual(JSON.parse(JSON.stringify(writes.map(shortWrite))));
      else expect(told).toEqual([]);
      seen[first.c ? "parts" : "tables"]++;
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(20);
  });

  test("is what it was for a small commit, and on databases that are polled", () => {
    const small = [{ table: "docs", id: "d1", before: null, after: { _id: "d1", _creationTime: 1, text: "x".repeat(3000) } }] as Write[];
    expect(messages(small).map((m) => JSON.parse(m))).toEqual([{ o: expect.any(String), w: small }]);
    // A job that this server runs itself is announced like any other, should it not get to it.
    expect(messages(small, { direct: [{}] }).map((m) => JSON.parse(m))).toEqual([{ o: expect.any(String), w: small, s: true }]);
    const large = [{ table: "docs", id: "d1", before: null, after: { _id: "d1", _creationTime: 1, text: "x".repeat(9000) } }] as Write[];
    expect(messages(large, { kind: "mysql" }).map((m) => JSON.parse(m))).toEqual([{ o: expect.any(String), t: ["docs"] }]);
  });
});

const URL_ = process.env.TEST_POSTGRES_URL;
if (URL_) describe("postgres: two servers", () => {
  const table = () =>
    defineTable({ org: v.string(), text: v.string(), n: v.number(), meta: v.any(), big: v.optional(v.string()) })
      .index("by_org", ["org"])
      .index("by_text", ["text"])
      .index("by_org_text", ["org", "text"])
      .index("by_n", ["n"])
      .index("by_meta_a", ["meta.a"])
      .searchIndex("search", { searchField: "text", filterFields: ["org"] });
  const schema = defineSchema({ docs: table(), notes: table() });
  const components = defineComponents({
    byOrg: aggregate({ table: "docs", sortKey: (d: any) => d.n, namespace: (d: any) => d.org, sumValue: (d: any) => d.n, maxNodeSize: 4 }),
    byText: aggregate({ table: "docs", sortKey: (d: any) => d.text }),
  });
  const modules = {
    m: {
      get: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.get(id as any) }),
      list: query({
        args: v.any() as any,
        handler: async (ctx: any, a: any) => {
          let q = ctx.db.query(a.table);
          if (a.search) q = q.withSearchIndex("search", (x: any) => (a.org ? x.search("text", a.search).eq("org", a.org) : x.search("text", a.search)));
          else q = (a.index ? q.withIndex(a.index, (x: any) => a.conds.reduce((y: any, [op, field, value]: any) => y[op](field, value), x)) : q).order(a.order);
          if (a.filter) q = q.filter((x: any) => x[a.filter[0]](x.field(a.filter[1]), a.filter[2]));
          if (a.end === "take") return q.take(a.k);
          if (a.end === "page") return (await q.paginate({ numItems: a.k, cursor: null })).page;
          return a.end === "count" ? q.count() : q.collect();
        },
      }),
      totals: query({ args: v.any() as any, handler: (ctx: any, { mount, fn, args }: any) => ctx.components[mount][fn](args) }),
      mine: query({
        args: {},
        handler: async (ctx) => {
          const org = (await ctx.auth.getUserIdentity())?.subject;
          return org ? ctx.db.query("docs").withIndex("by_org", (q) => q.eq("org", org)).collect() : [];
        },
      }),
      write: mutation({
        args: { ops: v.array(v.any()) },
        handler: async (ctx: any, { ops }) => {
          const ids: string[] = [];
          for (const op of ops) {
            if (op.do === "insert") ids.push(await ctx.db.insert(op.table, op.doc));
            else if (op.do === "patch") await ctx.db.patch(op.id, op.doc);
            else if (op.do === "replace") await ctx.db.replace(op.id, op.doc);
            else await ctx.db.delete(op.id);
          }
          return ids;
        },
      }),
    },
  };
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  const servers = async () => {
    const opts = { schema, modules, components, log: quiet };
    const here = await openRuntime(() => new PostgresDriver(URL_), opts);
    cleanup.push(() => here.driver.close(), () => here.runtime.stop());
    const driver = new PostgresDriver(URL_);
    const there = new Runtime({ driver, ...opts });
    cleanup.push(() => driver.close(), () => there.stop());
    await there.init();
    const write = (...ops: any[]) => here.runtime.runMutation("m:write", { ops }) as Promise<any>;
    return { there, write, live: new SubscriptionManager(there) };
  };
  /** Ends the connections that hear of commits, as a restart of the database or a network fault does. */
  const cutListeners = async () => {
    const sql = new Bun.SQL(URL_, { max: 1 });
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'LISTEN%'`;
    await sql.close();
  };
  const plain = (org: string, text: string, n = 0) => ({ org, text, n, meta: null });

  test("a large document or twenty small ones re-run only the queries they may affect", async () => {
    const { live, write } = await servers();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push(...(await write({ do: "insert", table: "docs", doc: plain(`org${i}`, "body ".repeat(2000)) })));
    const shown = new Map<string, any>();
    const show = (key: string, name: string, args: any) => live.subscribe(name, args, null, (u) => shown.set(key, u.ok ? u.value : u));
    for (let i = 0; i < 40; i++) {
      show(`one${i}`, "m:get", { id: ids[i] });
      show(`list${i}`, "m:list", { table: "docs", index: "by_org", conds: [["eq", "org", `org${i}`]], order: "asc" });
    }
    await until(() => shown.size === 80);
    await Bun.sleep(200); // what the inserts still had to say
    const runs = async (change: Promise<unknown>, done: () => boolean) => {
      const before = live.counts.runs;
      await change;
      await until(done);
      await Bun.sleep(100);
      return live.counts.runs - before;
    };
    expect(await runs(write({ do: "patch", id: ids[7], doc: { n: 5 } }), () => shown.get("one7").n === 5 && shown.get("list7")[0].n === 5)).toBe(2);
    const twenty = Array.from({ length: 20 }, (_, i) => ({ do: "insert", table: "docs", doc: plain("org9", "x".repeat(300), i) }));
    // It may come in up to 8 messages, and each may start a run.
    const runs20 = await runs(write(...twenty), () => shown.get("list9").length === 21);
    expect(runs20).toBeGreaterThanOrEqual(1);
    expect(runs20).toBeLessThanOrEqual(8);
  }, 30_000);

  test("queries catch up with what was written while the connection that hears of it was lost", async () => {
    const { live, write } = await servers();
    let shown: any = null;
    live.subscribe("m:list", { table: "docs", order: "asc" }, null, (u) => (shown = u.ok ? u.value : u));
    await until(() => shown?.length === 0);
    await cutListeners();
    await write({ do: "insert", table: "docs", doc: plain("o1", "while nobody listens") });
    await until(() => shown.length === 1);
    await write({ do: "insert", table: "docs", doc: plain("o1", "after") });
    await until(() => shown.length === 2);
  }, 30_000);

  for (const seed of [1, 2]) test(`every kind of live query shows what asking again does, after random writes on the other server (${seed})`, async () => {
    const r = random(seed);
    const { live, there, write } = await servers();
    const ids: string[] = [];
    const op = (): any => {
      if (ids.length < 20 || r.chance(0.35)) return { do: "insert", table: r.pick(["docs", "docs", "notes"]), doc: doc(r) };
      const id = r.pick(ids);
      if (r.chance(0.2)) return { do: "replace", id, doc: doc(r) };
      if (r.chance(0.7)) return { do: "patch", id, doc: Object.fromEntries(Object.entries(doc(r)).filter(() => r.chance(0.4))) };
      ids.splice(ids.indexOf(id), 1);
      return { do: "delete", id };
    };
    const commit = async (count: number) => {
      const ops = Array.from({ length: count }, op);
      const gone = new Set(ops.filter((o) => o.do === "delete").map((o) => o.id));
      ids.push(...(await write(...ops.filter((o) => o.do === "delete" || !gone.has(o.id)))));
    };
    for (let i = 0; i < 6; i++) await commit(10);

    const compare = () => r.pick(["eq", "gt", "gte", "lt", "lte"]);
    const kinds: (() => [string, any, any?])[] = [
      () => ["m:get", { id: r.pick(ids) }],
      () => ["m:list", { index: "by_org", conds: [["eq", "org", r.pick(ORGS)]] }],
      () => ["m:list", { index: "by_text", conds: [[compare(), "text", r.pick(TEXTS)]] }],
      () => ["m:list", { index: "by_org_text", conds: [["eq", "org", r.pick(ORGS)], [compare(), "text", r.pick(TEXTS)]] }],
      () => ["m:list", { index: "by_n", conds: [[compare(), "n", r.below(12)]] }],
      () => ["m:list", { index: "by_meta_a", conds: [[compare(), "meta.a", r.pick([1, 2, "x".repeat(300)])]] }],
      () => ["m:list", { index: "by_text", conds: [] }],
      () => ["m:list", { filter: [r.pick(["eq", "neq"]), r.pick(["text", "big"]), r.pick(TEXTS)] }],
      () => ["m:list", { filter: ["eq", "meta.a", r.pick([1, 2])] }],
      () => ["m:list", { search: r.pick(["hello", "word", "body"]), ...(r.chance(0.6) && { org: r.pick(ORGS) }), end: "collect" }],
      () => ["m:totals", { mount: "byOrg", fn: r.pick(["count", "sum"]), args: { namespace: r.pick(ORGS), ...(r.chance(0.5) && { bounds: { lower: { key: r.below(12), inclusive: true } } }) } }],
      () => ["m:totals", { mount: "byText", fn: "indexOf", args: { key: r.pick(TEXTS) } }],
      () => ["m:totals", { mount: "byText", fn: "at", args: { index: r.below(5) } }],
      () => ["m:mine", {}, { subject: r.pick(ORGS), issuer: "test", tokenIdentifier: `test|${r.below(3)}` }],
    ];
    const shown = Array.from({ length: 112 }, (_, i) => {
      const [name, some, identity = null] = kinds[i % kinds.length]!();
      const args = name === "m:list" ? { table: r.pick(["docs", "docs", "notes"]), order: r.pick(["asc", "desc"]), end: r.pick(["collect", "take", "page", "count"]), k: 1 + r.below(6), ...some } : some;
      const q = { name, args, identity, value: undefined as unknown };
      live.subscribe(name, args, identity, (u) => (q.value = u.ok ? u.value : u));
      return q;
    });
    for (let step = 0; step < 25; step++) {
      if (step % 8 === 7) await cutListeners();
      await commit(r.pick([1, 1, 2, 5, 20, 40, 80]));
      let behind = shown;
      await until(async () => {
        const wrong: typeof shown = [];
        for (const q of behind) if (!Bun.deepEquals(q.value, (await there.runQuery(q.name, q.args, { identity: q.identity })).value)) wrong.push(q);
        behind = wrong;
        return !wrong.length;
      }).catch(() => {});
      expect(behind.map(({ name, args }) => [name, JSON.stringify(args).slice(0, 300)])).toEqual([]);
    }
  }, 60_000);
});

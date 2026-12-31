// .count(): the number .collect() would return, counted by the database. Whatever the query, it must be the same number, hear
// of the same writes and stop at the same limits, without loading a document.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadSet } from "../src/engine/database";
import { indexChoice, type Driver } from "../src/engine/driver";
import { Runtime, type RuntimeOptions } from "../src/engine/runtime";
import { SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime, quiet } from "./helpers";

const schema = defineSchema({
  notes: defineTable({ i: v.number(), c: v.optional(v.number()), a: v.optional(v.any()), b: v.optional(v.any()), text: v.string() })
    .index("by_a_b", ["a", "b"])
    .index("by_b", ["b"])
    .index("by_i", ["i"])
    .searchIndex("search_text", { searchField: "text", filterFields: ["b"] }),
});

/** What each test asks; functions can't take one as an argument, so it's set here. */
let body: (db: any) => Promise<any>;
const modules = {
  notes: {
    fill: mutation({
      args: { docs: v.array(v.any()) },
      handler: async (ctx, { docs }) => {
        for (const doc of docs) await ctx.db.insert("notes", { i: 0, text: "word", ...doc });
      },
    }),
    run: query({ handler: (ctx) => body(ctx.db) }),
    write: mutation({ handler: (ctx) => body(ctx.db) }),
    /** Live: how many there are with this `a`. */
    withA: query({ args: { a: v.number() }, handler: (ctx, { a }) => ctx.db.query("notes").withIndex("by_a_b", (q) => q.eq("a", a)).count() }),
    /** One more with this `a`, if there are fewer than `most`. */
    addUpTo: mutation({
      args: { a: v.number(), most: v.number() },
      handler: async (ctx, { a, most }) => {
        const n = await ctx.db.query("notes").withIndex("by_a_b", (q) => q.eq("a", a)).count();
        if (n < most) await ctx.db.insert("notes", { i: n, a, text: "word" });
      },
    }),
  },
};

let seed = 11;
const roll = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
const pick = <T>(from: T[]): T => from[roll(from.length)]!;
/** Many documents share a value, some have none, and some hold null. */
const VALUES = [undefined, undefined, null, 0, 1, 1, 1, 2.5, -3, "a", "b", "ä", "Z", true, false, [1], { x: 1 }];

/** A random query, as a function that builds it anew each time. */
function randomQuery(times: number[]) {
  const index = pick(["", "by_a_b", "by_a_b", "by_a_b", "by_b", "by_i", "by_creation_time"]);
  const range: [op: string, field: string, value: unknown][] = [];
  const bounds = (field: string, values: unknown[]) => {
    if (roll(2)) range.push([pick(["gt", "gte"]), field, pick(values)]);
    if (roll(2)) range.push([pick(["lt", "lte"]), field, pick(values)]);
  };
  if (index === "by_a_b" && roll(5)) {
    if (roll(5)) range.push(["eq", "a", pick(VALUES)]);
    bounds(range.length ? "b" : "a", VALUES.slice(3));
    if (range.length === 1 && range[0]![0] === "eq" && roll(2)) (range.push(["eq", "b", pick(VALUES)]), bounds("_creationTime", times));
  } else if (index === "by_b" && roll(5)) roll(2) ? range.push(["eq", "b", pick(VALUES)]) : bounds("b", VALUES.slice(3));
  else if (index === "by_i") bounds("i", [10, 150, 290]);
  else if (index === "by_creation_time") bounds("_creationTime", times);
  const condition = (): any => {
    const op = pick(["eq", "eq", "neq", "gt", "gte", "lt", "lte"]);
    if (!roll(6)) return ["add", op, roll(9)];
    if (!roll(8)) return [op, "_creationTime", pick(times)];
    return [op, pick(["a", "b", "c", "i"]), pick(op === "eq" || op === "neq" ? VALUES : VALUES.slice(3))];
  };
  const filters = Array.from({ length: pick([0, 0, 1, 1, 2]) }, () => pick([condition, condition, () => ["or", condition(), condition()], () => ["and", condition(), condition()], () => ["not", condition()]])());
  const order = pick(["", "asc", "desc"]);
  const expr = (q: any, [op, ...rest]: any): any =>
    op === "or" || op === "and" ? q[op](...rest.map((r: any) => expr(q, r))) : op === "not" ? q.not(expr(q, rest[0])) : op === "add" ? q[rest[0]](q.add(q.field("c"), 1), rest[1]) : q[op](q.field(rest[0]), rest[1]);
  const build = (db: any) => {
    let q = db.query("notes");
    if (index) q = q.withIndex(index, (r: any) => range.reduce((r, [op, field, value]) => r[op](field, value), r));
    if (order) q = q.order(order);
    for (const f of filters) q = q.filter((b: any) => expr(b, f));
    return q;
  };
  return { build, says: JSON.stringify({ index, range, order, filters }) };
}

for (const D of DRIVERS) {
  describe(`.count() on ${D.name}`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    let sent: { sql: string; params: unknown[]; rows: any[] }[];

    const open = async (opts: Partial<RuntimeOptions> = {}) => {
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, ...opts }));
      sent = [];
      const read = driver.read.bind(driver);
      driver.read = ((fn: any) =>
        read((tx) =>
          fn({
            ...tx,
            all: async (sql: string, params: unknown[] = [], choose: any) => {
              const rows = await tx.all(sql, params, choose);
              if (sql.includes("COUNT(")) sent.push({ sql, params, rows });
              return rows;
            },
          }),
        )) as typeof driver.read;
    };
    const close = async () => {
      runtime.stop();
      await driver.close();
    };
    const fill = async (n: number, doc: (i: number) => object) => {
      for (let from = 0; from < n; from += 500) await runtime.runMutation("notes:fill", { docs: Array.from({ length: Math.min(500, n - from) }, (_, i) => ({ i: from + i, ...doc(from + i) })) });
    };
    const mixed = () => fill(300, () => ({ a: pick(VALUES), b: pick(VALUES), ...(roll(4) ? { c: roll(9) } : {}), text: pick(["word one", "word", "two"]) }));
    const run = async (fn: typeof body) => ((body = fn), (await runtime.runQuery("notes:run", {})).value as any);
    const write = (fn: typeof body) => ((body = fn), runtime.runMutation("notes:write", {}) as Promise<any>);

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "onebase-count-"));
      await open();
    });
    afterEach(async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    });

    test("random queries: what .collect() finds, from the same reads", async () => {
      await mixed();
      const times = (await run((db) => db.query("notes").collect())).filter((_: any, i: number) => i % 60 === 7).map((d: any) => d._creationTime);
      const { fromMs } = indexChoice;
      let found = 0;
      try {
        for (let round = 0; round < (D.name === "sqlite" ? 1500 : 400); round++) {
          // On SQLite, half of them as if they had been slow: then the index to read is looked for.
          indexChoice.fromMs = round % 2 ? 0 : fromMs;
          const { build, says } = randomQuery(times);
          const reads = (): ReadSet => ({ ids: new Set(), ranges: [] });
          const [whole, counted] = [reads(), reads()];
          const [docs, n] = await driver.read(async (tx) => {
            const db = (readSet: ReadSet) => (runtime as any).newDb(tx, { readSet });
            return [await build(db(whole)).collect(), await build(db(counted)).count()];
          });
          expect(`${says} ${n}`).toBe(`${says} ${docs.length}`);
          // Which writes concern it. The order of the keys only matters for a part of the range, and this is all of it.
          for (const r of [...whole.ranges, ...counted.ranges]) r.window!.keys = [];
          expect(counted).toEqual(whole);
          if (n) found++;
        }
      } finally {
        indexChoice.fromMs = fromMs;
      }
      expect(found).toBeGreaterThan(D.name === "sqlite" ? 700 : 150);
    }, 120_000);

    test("a text search counts its results, 1,024 at most", async () => {
      await fill(1500, (i) => ({ b: i % 100 ? 1 : 2, text: i % 5 ? "word" : "other" }));
      const search = (db: any, text: string) => db.query("notes").withSearchIndex("search_text", (q: any) => q.search("text", text));
      expect(await run((db) => search(db, "word").count())).toBe(1024);
      expect(await run((db) => search(db, "other").count())).toBe(300);
      expect(await run((db) => search(db, "other").filter({ b: 2 }).count())).toBe(15);
      expect(await run((db) => search(db, "nothing").count())).toBe(0);
    }, 60_000);

    test("no document is loaded, and the index is read", async () => {
      await fill(400, (i) => ({ a: i % 4, b: i % 10 }));
      const asks: Record<string, [ask: (q: any) => any, n: number]> = {
        cl_notes__by_a_b: [(q) => q.withIndex("by_a_b", (r: any) => r.eq("a", 1).gte("b", 5)), 60],
        cl_notes__by_b: [(q) => q.filter({ b: 3 }), 40],
        documents: [(q) => q, 400],
      };
      for (const [index, [ask, n]] of Object.entries(asks)) {
        sent.length = 0;
        expect(await run((db) => ask(db.query("notes")).count())).toBe(n);
        expect(sent.map((s) => s.rows.length)).toEqual([1]);
        expect(Object.keys(sent[0]!.rows[0])).toEqual(["n"]);
        if (D.name !== "sqlite") continue;
        const plan = (await driver.read((tx) => driver.explain!(tx, sent[0]!.sql, sent[0]!.params))).join("\n");
        expect(plan).toContain(index);
        expect(plan).not.toContain("TEMP B-TREE");
      }
    });

    test("in a mutation it sees that mutation's own writes", async () => {
      await fill(5, () => ({ a: 1 }));
      const n = (db: any) => db.query("notes").withIndex("by_a_b", (q: any) => q.eq("a", 1)).count();
      const seen = await write(async (db) => {
        const seen = [await n(db)];
        const id = await db.insert("notes", { i: 9, a: 1, text: "new" });
        seen.push(await n(db));
        await db.patch(id, { a: 2 });
        seen.push(await n(db));
        for (const d of await db.query("notes").withIndex("by_a_b", (q: any) => q.eq("a", 1)).take(3)) await db.delete(d._id);
        seen.push(await n(db));
        return seen;
      });
      expect(seen).toEqual([5, 6, 5, 2]);
    });

    test("what it counts are reads: the limit is the same, and catching the error doesn't help", async () => {
      await fill(12, (i) => ({ b: i % 2 }));
      runtime.callLimits.documentsRead = 10;
      const some = (db: any, n: number) => db.query("notes").withIndex("by_i", (q: any) => q.lt("i", n));
      expect(await run((db) => some(db, 10).count())).toBe(10);
      expect(await run(async (db) => (await some(db, 6).count()) + (await some(db, 4).collect()).length)).toBe(10);
      const error = async (fn: typeof body) => run(fn).then(() => "none", (err) => err.message);
      const limit = await error((db) => db.query("notes").collect());
      expect(limit).toContain("read more than 10 documents");
      expect(await error((db) => db.query("notes").count())).toBe(limit);
      expect(await error(async (db) => (await some(db, 6).count()) + (await some(db, 6).count()))).toBe(limit);
      expect(await error(async (db) => { try { await db.query("notes").count(); } catch {} return "went on"; })).toBe(limit);
      // The database stops at one too many, however many there are.
      expect(Number(sent.at(-1)!.rows[0].n)).toBe(11);
      runtime.callLimits.documentsRead = 0;
      expect(await run((db) => db.query("notes").count())).toBe(12);
    });

    test("a live count hears of what changes it, and not of what's outside its range", async () => {
      await fill(6, (i) => ({ a: i % 2, b: i }));
      const subs = new SubscriptionManager(runtime);
      const runs = countRuns(runtime);
      let last: QueryUpdate | undefined;
      subs.subscribe("notes:withA", { a: 1 }, null, (u) => (last = u));
      const key = `notes:withA${JSON.stringify({ a: 1 })}`;
      const shows = async (n: number, ran: number) => {
        for (let i = 0; i < 200 && !(last?.ok && last.value === n); i++) await Bun.sleep(5);
        expect(last).toMatchObject({ ok: true, value: n });
        expect(runs[key]).toBe(ran);
      };
      await shows(3, 1);
      await write((db) => db.insert("notes", { i: 7, a: 2, text: "elsewhere" }));
      await shows(3, 1);
      const id = await write((db) => db.insert("notes", { i: 8, a: 1, text: "new" }));
      await shows(4, 2);
      await write((db) => db.patch(id, { a: 3 }));
      await shows(3, 3);
      await write((db) => db.patch(id, { a: 1 }));
      await shows(4, 4);
      await write((db) => db.delete(id));
      await shows(3, 5);
    });

    test("it's refused once its call is over, and works in authenticate()", async () => {
      await fill(3, () => ({ a: 1 }));
      let late: any;
      await run(async (db) => void (late = db.query("notes")));
      const error = (p: Promise<unknown>) => p.then(() => "none", (err) => err.message);
      expect(await error(late.count())).toBe(await error(late.collect()));
      expect(await error(late.count())).not.toBe("none");
      expect(await (runtime as any).authCtx.db.query("notes").withIndex("by_a_b", (q: any) => q.eq("a", 1)).count()).toBe(3);
    });

    test("in dev it warns about a filter without an index, as .collect() does", async () => {
      await close();
      const warnings: string[] = [];
      await open({ dev: true, log: { info() {}, warn: (...m: unknown[]) => void warnings.push(m.join(" ")), error() {} } });
      const told = async (filter: object) => {
        warnings.length = 0;
        await run((db) => db.query("notes").filter(filter).count());
        return warnings.filter((w) => w.includes("reads every document")).length;
      };
      expect([await told({ c: 1 }), await told({ b: 1 }), await told({ c: 2 })]).toEqual([1, 0, 0]);
    });

    test("mutations that go by a count don't get past each other", async () => {
      const all = [runtime];
      // Where others can write to the same database, from several servers.
      const others: Driver[] = [];
      try {
        if (driver.shared) {
          for (let i = 0; i < 2; i++) {
            const other = D.make(dir);
            others.push(other);
            const second = new Runtime({ driver: other, schema, modules, log: quiet });
            await second.init();
            all.push(second);
          }
        }
        for (let a = 0; a < 4; a++) {
          const done = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => all[i % all.length]!.runMutation("notes:addUpTo", { a, most: 5 })));
          // At most: one that had to give way too often may have failed.
          const n = await run((db) => db.query("notes").withIndex("by_a_b", (q: any) => q.eq("a", a)).count());
          expect(n).toBeLessThanOrEqual(5);
          if (done.every((d) => d.status === "fulfilled")) expect(n).toBe(5);
        }
      } finally {
        for (const r of all.slice(1)) r.stop();
        for (const d of others) await d.close();
      }
    }, 60_000);
  });
}

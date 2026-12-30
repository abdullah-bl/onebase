// `for await (const doc of ctx.db.query(...))`. In a query on SQLite it reads in steps, so that a loop that ends early leaves
// the rest unread. It must still see exactly what .collect() returns, and live queries must hear of every change to that.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver } from "../src/engine/driver";
import type { Runtime, RuntimeOptions } from "../src/engine/runtime";
import { SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime } from "./helpers";

/** Some way into the second step: the first is 256 documents, the second 8,192. */
const NOTES = 2600;

const schema = defineSchema({
  notes: defineTable({ i: v.number(), c: v.optional(v.number()), a: v.optional(v.any()), b: v.optional(v.any()), text: v.string() })
    .index("by_a_b", ["a", "b"])
    .index("by_b", ["b"])
    .index("by_i", ["i"])
    .index("by_text", ["text"])
    .searchIndex("search_text", { searchField: "text" }),
});

/** The query or loop each test asks about; functions can't take one as an argument, so it's set here. */
let body: (db: any, ctx: any) => Promise<any>;
const modules = {
  notes: {
    fill: mutation({
      args: { from: v.number(), docs: v.array(v.any()) },
      handler: async (ctx, { from, docs }) => {
        for (const [i, doc] of docs.entries()) await ctx.db.insert("notes", { i: from + i, c: from + i, text: "word", ...doc });
      },
    }),
    run: query({ handler: (ctx) => body(ctx.db, ctx) }),
    write: mutation({ handler: (ctx) => body(ctx.db, ctx) }),
    /** A mutation's loop in a query it calls. */
    inside: mutation({ handler: async (ctx) => (await ctx.db.insert("notes", { i: -1, text: "new" }), ctx.runQuery("notes:run" as any, {})) }),
    /** What a live query that stops early shows. */
    firstOf: query({
      args: { n: v.number(), index: v.string(), desc: v.boolean() },
      handler: async (ctx, { n, index, desc }) => {
        const seen: unknown[] = [];
        for await (const d of ctx.db.query("notes").withIndex(index as any).order(desc ? "desc" : "asc")) if (seen.push([d.i, d.a, d.b]) === n) break;
        return seen;
      },
    }),
  },
};

const looped = async (q: any, n = Infinity) => {
  const docs: any[] = [];
  for await (const doc of q) if (docs.push(doc) >= n) break;
  return docs;
};

let seed = 7;
const roll = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
const pick = <T>(from: T[]): T => from[roll(from.length)]!;
/** Many documents share a value, some have none, and some hold null. */
const VALUES = [undefined, undefined, null, 0, 1, 1, 1, 2.5, -3, "a", "b", "ä", "Z", true, false, [1], { x: 1 }];

for (const D of DRIVERS) {
  describe(`loops over a query on ${D.name}`, () => {
    const rounds = D.name === "sqlite" ? 60 : 12; // the others don't read in steps
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    let sent: { sql: string; params: unknown[]; rows: number }[];

    const open = async (opts: Partial<RuntimeOptions> = {}) => {
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, ...opts }));
      const read = driver.read.bind(driver);
      sent = [];
      driver.read = ((fn: any) =>
        read((tx) =>
          fn({
            ...tx,
            all: async (sql: string, params: unknown[] = []) => {
              const rows = await tx.all(sql, params);
              if (sql.includes("ORDER BY")) sent.push({ sql, params, rows: rows.length });
              return rows;
            },
          }),
        )) as typeof driver.read;
    };
    const fill = async (n: number, doc: (i: number) => object, first = 0) => {
      for (let from = first; from < first + n; from += 500) await runtime.runMutation("notes:fill", { from, docs: Array.from({ length: Math.min(500, first + n - from) }, (_, i) => doc(from + i)) });
    };
    const run = async (fn: typeof body) => ((body = fn), (await runtime.runQuery("notes:run", {})).value as any);
    const write = (fn: typeof body) => ((body = fn), runtime.runMutation("notes:write", {}) as Promise<any>);
    const rowsRead = () => sent.reduce((n, s) => n + s.rows, 0);

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "onebase-loops-"));
      await open();
    });

    afterEach(async () => {
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    test("a loop sees what .collect() returns, whatever the query", async () => {
      await fill(NOTES, () => ({ a: pick(VALUES), b: pick(VALUES), text: pick(["word one", "word", "two"]) }));
      for (let round = 0; round < rounds; round++) {
        const [index, desc, eq, bound, filter] = [pick(["", "by_a_b", "by_a_b", "by_b", "by_i"]), roll(2), pick(VALUES), pick(VALUES.slice(2)), roll(6)];
        const build = (db: any) => {
          let q = db.query("notes");
          if (index === "by_a_b" && round % 3) q = q.withIndex(index, (r: any) => (round % 3 === 1 ? r.eq("a", eq) : r.eq("a", eq).gte("b", bound)));
          else if (index === "by_i" && round % 2) q = q.withIndex(index, (r: any) => r.gt("i", 40).lte("i", NOTES - 40));
          else if (index) q = q.withIndex(index);
          if (desc) q = q.order("desc");
          if (filter === 1) q = q.filter((f: any) => f.gt(f.field("c"), 700));
          if (filter === 2) q = q.filter((f: any) => f.or(f.lt(f.field("c"), 400), f.gt(f.field("c"), 900)));
          if (filter === 3) q = q.filter({ b: 1 });
          return q;
        };
        const [whole, all, some] = await run(async (db) => [await build(db).collect(), await looped(build(db)), await looped(build(db), 300)]);
        expect(all).toEqual(whole);
        expect(some).toEqual(whole.slice(0, 300));
      }
      const search = (db: any) => db.query("notes").withSearchIndex("search_text", (q: any) => q.search("text", "word"));
      const [whole, all] = await run(async (db) => [await search(db).collect(), await looped(search(db))]);
      expect(whole.length).toBe(1024);
      expect(all).toEqual(whole);
    }, 60_000);

    test("a loop over as many documents as its steps hold", async () => {
      let have = 0;
      for (const n of [0, 1, 255, 256, 257, ...(D.name === "sqlite" ? [8447, 8448, 8449] : [])]) {
        await fill(n - have, () => ({}), have);
        have = n;
        for (const filtered of [false, true]) {
          const seen = await run(async (db) => (await looped(filtered ? db.query("notes").filter((q: any) => q.gte(q.field("c"), 0)) : db.query("notes"))).map((d) => d.i));
          expect(seen).toEqual(Array.from({ length: n }, (_, i) => i));
        }
      }
    }, 60_000);

    test("break, return and throw end it; the loop may change what it was given, and the query", async () => {
      await fill(700, () => ({ b: 1 }));
      const numbers = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
      expect(await run(async (db) => { for await (const d of db.query("notes")) if (d.i === 300) return d.i; })).toBe(300);
      expect(await run(async (db) => { try { for await (const d of db.query("notes")) if (d.i === 300) throw new Error(`at ${d.i}`); } catch (err: any) { return [err.message, (await db.query("notes").first()).i]; } })).toEqual(["at 300", 0]);
      const it = await run(async (db) => {
        const loop = db.query("notes")[Symbol.asyncIterator]();
        const some = await Promise.all([loop.next(), loop.next(), loop.next()]);
        return [some.map((r: any) => r.value.i), await loop.return("over"), await loop.next()];
      });
      expect(it).toEqual([[0, 1, 2], { done: true, value: "over" }, { done: true }]);
      const changing = await run(async (db) => {
        const seen: number[] = [];
        const q = db.query("notes").withIndex("by_b");
        for await (const d of q) {
          seen.push(d.i);
          delete d.b;
          d._id = d._creationTime = null;
          q.order("desc").filter({ i: 5 });
        }
        return seen;
      });
      expect(changing).toEqual(numbers(0, 700));
      const beside = await run(async (db) => {
        const [one, two] = [db.query("notes")[Symbol.asyncIterator](), db.query("notes").order("desc")[Symbol.asyncIterator]()];
        const seen: number[] = [];
        for (;;) {
          const [a, b] = await Promise.all([one.next(), two.next()]);
          if (a.done || b.done) return [a.done, b.done, seen];
          seen.push(a.value.i + b.value.i);
        }
      });
      expect(beside).toEqual([true, true, numbers(0, 700).fill(699)]);
    });

    test("a mutation's loop sees the documents as they were when it began", async () => {
      await fill(700, (i) => ({ b: i }));
      const seen = await write(async (db) => {
        const seen: unknown[] = [];
        for await (const d of db.query("notes").withIndex("by_b")) {
          seen.push([d.i, d.b, d.text]);
          if (d.i === 0) for (let i = 0; i < 5; i++) await db.insert("notes", { i: 1000 + i, b: 600.5, text: "new" });
          if (d.i === 10) await db.patch((await db.query("notes").withIndex("by_i", (q: any) => q.eq("i", 650)).unique())._id, { b: -1, text: "moved" });
          if (d.i === 20) await db.delete((await db.query("notes").withIndex("by_i", (q: any) => q.eq("i", 640)).unique())._id);
          if (d.i % 10 === 5) await db.patch(d._id, { b: d.b + 10_000 });
        }
        return seen;
      });
      expect(seen).toEqual(Array.from({ length: 700 }, (_, i) => [i, i, "word"]));
      // And one in a query that a mutation calls sees that mutation's writes.
      body = async (db) => (await looped(db.query("notes").order("desc"), 1))[0].i;
      expect(await runtime.runMutation("notes:inside", {})).toBe(-1);
    });

    test("the read limit counts what was read, and still ends a loop that reads too much", async () => {
      await fill(1200, () => ({}));
      runtime.callLimits.documentsRead = 1000;
      expect(await run(async (db) => (await looped(db.query("notes").filter((q: any) => q.lt(q.field("c"), 1000)))).length)).toBe(1000);
      await expect(run(async (db) => (await looped(db.query("notes"))).length)).rejects.toThrow("read more than 1,000 documents");
      const caught = run(async (db) => { try { await looped(db.query("notes")); } catch {} return "went on"; });
      await expect(caught).rejects.toThrow("read more than 1,000 documents");
      if (D.name === "sqlite") expect(await run(async (db) => (await looped(db.query("notes"), 100)).length)).toBe(100);
    });

    test("live queries that stop early hear of every change to what they show", async () => {
      await fill(600, () => ({ a: pick(VALUES), b: pick(VALUES) }));
      const subs = new SubscriptionManager(runtime);
      const watched = [];
      for (const index of ["by_a_b", "by_b", "by_creation_time"]) for (const desc of [false, true]) for (const n of [3, 256, 300]) watched.push({ n, index, desc });
      const shown = new Map<object, unknown>();
      for (const args of watched) subs.subscribe("notes:firstOf", args, null, (u: QueryUpdate) => shown.set(args, u.ok ? u.value : u));
      await Bun.sleep(100);
      for (let round = 0; round < rounds; round++) {
        await write(async (db) => {
          const docs = await db.query("notes").collect();
          const how = roll(3);
          if (how === 0) await db.insert("notes", { i: 1000 + round, a: pick(VALUES), b: pick(VALUES), text: "new" });
          else if (how === 1) await db.delete(pick<any>(docs)._id);
          else await db.patch(pick<any>(docs)._id, { a: pick(VALUES), b: pick(VALUES) });
        });
        for (const args of watched) expect(shown.get(args)).toEqual((await runtime.runQuery("notes:firstOf", args)).value);
      }
    }, 60_000);

    if (D.name === "sqlite") {
      test("a loop that ends early leaves the rest unread, and its live query alone", async () => {
        await fill(NOTES, (i) => ({ a: i % 2, b: i }));
        const loops: Record<string, (db: any) => any> = {
          newest: (db) => db.query("notes").order("desc"),
          index: (db) => db.query("notes").withIndex("by_b"),
          equal: (db) => db.query("notes").withIndex("by_a_b", (q: any) => q.eq("a", 1)).order("desc"),
          filter: (db) => db.query("notes").filter((q: any) => q.gt(q.field("c"), 100)),
          equalFilter: (db) => db.query("notes").withIndex("by_text", (q: any) => q.eq("text", "word")).order("desc").filter((q: any) => q.gt(q.field("c"), 100)),
        };
        for (const build of Object.values(loops)) {
          sent.length = 0;
          await run(async (db) => (await looped(build(db), 10)).length);
          expect(rowsRead()).toBe(256);
          sent.length = 0;
          const n = await run(async (db) => (await looped(build(db))).length);
          expect(rowsRead()).toBe(n); // none twice
          expect(sent.length).toBeLessThanOrEqual(3);
          for (const { sql, params } of sent) {
            const plan = await driver.read((tx) => driver.explain!(tx, sql, params));
            expect(plan.join("\n")).not.toContain("TEMP B-TREE");
            // After a filter it goes on where it was, instead of checking every document again.
            if (sql.includes("(ct, id)")) expect(plan.join("\n")).toMatch(/\(ct,id\)[<>]/);
          }
        }
        const subs = new SubscriptionManager(runtime);
        const runs = countRuns(runtime);
        const args = { n: 5, index: "by_b", desc: false };
        subs.subscribe("notes:firstOf", args, null, () => {});
        await Bun.sleep(20);
        const key = `notes:firstOf${JSON.stringify(args)}`;
        await write(async (db) => db.insert("notes", { i: 1, b: 2000, text: "past what it read" }));
        expect(runs[key]).toBe(1);
        await write(async (db) => db.insert("notes", { i: 1, b: 2, text: "among it" }));
        expect(runs[key]).toBe(2);
      });

      test("a filter that another index may answer, or in another order, is read at once", async () => {
        await fill(700, (i) => ({ b: i % 2 }));
        await run(async (db) => (await looped(db.query("notes").filter({ b: 1 }), 1)).length);
        await run(async (db) => (await looped(db.query("notes").withIndex("by_b").filter((q: any) => q.gt(q.field("c"), 99)), 1)).length);
        expect(sent.map((s) => s.rows)).toEqual([350, 600]);
      });

      test("in dev, a loop warns once about a filter without an index", async () => {
        runtime.stop();
        await driver.close();
        const warnings: string[] = [];
        await open({ dev: true, log: { info() {}, warn: (...m: unknown[]) => void warnings.push(m.join(" ")), error() {} } });
        await fill(700, () => ({}));
        await run(async (db) => (await looped(db.query("notes").filter((q: any) => q.neq(q.field("c"), -1)))).length);
        expect(warnings.filter((w) => w.includes("reads every document"))).toHaveLength(1);
      });
    }
  });
}

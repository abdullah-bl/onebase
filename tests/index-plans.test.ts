// The plans SQLite runs .withIndex() queries with: the declared index read in order, not the
// table's documents sorted on every call. Checked on the SQL a runtime sends, through SqliteDriver.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mysqlDialect, postgresDialect } from "../src/engine/dialect";
import { SqliteDriver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const NOTES = 4000;

const schema = defineSchema({
  notes: defineTable({ rank: v.optional(v.number()), owner: v.string(), tag: v.string() })
    .index("by_rank", ["rank"])
    .index("by_rank_time", ["rank", "_creationTime"] as any)
    .index("by_time", ["_creationTime"] as any)
    .index("by_owner_rank", ["owner", "rank"]),
  other: defineTable({ n: v.number() }),
});

/** One document in five has no rank. */
const rankOf = (i: number) => (i % 5 ? (i * 7919) % 100_003 : undefined);

/** The query each test asks about; functions can't take one as an argument, so it's set here. */
let build: (db: any) => Promise<any>;
const modules = {
  notes: {
    seed: mutation({
      handler: async (ctx) => {
        for (let i = 0; i < NOTES; i++) {
          const rank = rankOf(i);
          await ctx.db.insert("notes", { ...(rank === undefined ? {} : { rank }), owner: `u${i % 50}`, tag: `t${i % 3}` });
          if (i % 8 === 0) await ctx.db.insert("other", { n: i });
        }
      },
    }),
    insertAndRead: mutation({
      handler: async (ctx) => {
        await ctx.db.insert("notes", { rank: 1_000_000, owner: "u0", tag: "t0" });
        return (await ctx.db.query("notes").withIndex("by_rank").order("desc").first())?.rank;
      },
    }),
    run: query({ handler: async (ctx) => await build(ctx.db) }),
  },
};

const NAMED = "USING INDEX cl_notes__by_rank";
const page = { numItems: 10, cursor: null };

// Opened over existing data the planner has statistics; on a fresh database it has none.
for (const reopened of [false, true]) {
  describe(reopened ? "sqlite plans after reopening the database" : "sqlite plans on a fresh database", () => {
    const dir = mkdtempSync(join(tmpdir(), "onebase-plans-"));
    let driver: SqliteDriver;
    let runtime: Runtime;
    const sent: { sql: string; params: unknown[] }[] = [];

    const open = async () => {
      ({ driver, runtime } = (await openRuntime(() => new SqliteDriver(join(dir, "db.sqlite")), { schema, modules })) as any);
    };

    beforeAll(async () => {
      await open();
      await runtime.runMutation("notes:seed", {});
      if (reopened) {
        runtime.stop();
        await driver.close();
        await open();
      }
      const read = driver.read.bind(driver);
      driver.read = ((fn: any) =>
        read((tx) => fn({ ...tx, all: (sql: string, params: unknown[] = []) => (sql.includes("ORDER BY") && sent.push({ sql, params }), tx.all(sql, params)) }))) as typeof driver.read;
    });

    afterAll(async () => {
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    /** Runs a query and returns its value, the SQL that answered it, and that SQL's plan. */
    async function run(q: typeof build) {
      build = q;
      sent.length = 0;
      const { value } = (await runtime.runQuery("notes:run", {})) as { value: any };
      const { sql, params } = sent.at(-1)!;
      return { value, sql, tries: sent.length, plan: (await driver.explain({} as any, sql, params)).join(" | ") };
    }

    const ends: Record<string, (q: any) => Promise<any>> = {
      "first()": (q) => q.first(),
      "take()": (q) => q.take(10),
      "paginate()": (q) => q.paginate(page),
      "collect()": (q) => q.collect(),
    };
    const ranges: Record<string, ((q: any) => any) | undefined> = {
      "no range": undefined,
      gt: (q) => q.gt("rank", 50_000),
      lt: (q) => q.lt("rank", 50_000),
      "gte and lte": (q) => q.gte("rank", 100).lte("rank", 90_000),
    };
    for (const [end, finish] of Object.entries(ends)) {
      for (const [name, range] of Object.entries(ranges)) {
        test.each(["asc", "desc"] as const)(`${end}, ${name}, %s reads the index in order`, async (dir) => {
          const { plan } = await run((db) => finish(db.query("notes").withIndex("by_rank", range).order(dir)));
          expect(plan).toContain(NAMED);
          expect(plan).not.toContain("TEMP B-TREE");
        });
      }
    }

    test("the next page reads the index in order too, and pages come out sorted", async () => {
      const q = (db: any) => db.query("notes").withIndex("by_rank", (r: any) => r.gte("rank", 0));
      const first = await run((db) => q(db).paginate(page));
      const next = await run((db) => q(db).paginate({ numItems: 10, cursor: first.value.continueCursor }));
      expect(next.plan).toContain(NAMED);
      expect(next.plan).not.toContain("TEMP B-TREE");
      const expected = Array.from({ length: NOTES }, (_, i) => rankOf(i)).filter((r) => r !== undefined).sort((a, b) => a! - b!);
      expect([...first.value.page, ...next.value.page].map((d: any) => d.rank)).toEqual(expected.slice(0, 20));
    });

    /** Every way to page on from the middle of an index, and what narrows it. */
    const later: Record<string, (db: any) => any> = {
      "no range": (db) => db.query("notes").withIndex("by_rank"),
      "gte and lte": (db) => db.query("notes").withIndex("by_rank", (q: any) => q.gte("rank", 100).lte("rank", 90_000)),
      "two fields": (db) => db.query("notes").withIndex("by_owner_rank"),
      "q.eq()": (db) => db.query("notes").withIndex("by_owner_rank", (q: any) => q.eq("owner", "u3")),
      "q.eq() and gt": (db) => db.query("notes").withIndex("by_owner_rank", (q: any) => q.eq("owner", "u3").gt("rank", 100)),
      "a filter": (db) => db.query("notes").withIndex("by_rank").filter((f: any) => f.eq(f.field("tag"), "t1")),
    };
    for (const [name, q] of Object.entries(later)) {
      test.each(["asc", "desc"] as const)(`later pages start at their cursor: ${name}, %s`, async (dir) => {
        const all = (await run((db) => q(db).order(dir).collect())).value.map((d: any) => d._id);
        const size = Math.ceil(all.length / 6);
        const seen: string[] = [];
        for (let cursor: string | null = null, isDone = false; !isDone; ) {
          const from: string | null = cursor;
          const next = await run((db) => q(db).order(dir).paginate({ numItems: size, cursor: from }));
          const again = await run((db) => q(db).order(dir).paginate({ numItems: size, cursor: from, endCursor: next.value.continueCursor }));
          expect(again.value.page).toEqual(next.value.page);
          for (const { plan } of from ? [next, again] : [again]) {
            const reads = plan.split(" | ").filter((line) => line.includes(" documents "));
            expect(reads.length).toBeGreaterThan(0);
            // SCAN would read the index from its start; a SEARCH with no more than the q.eq(), its whole group.
            for (const line of reads) expect(line).toMatch(name.startsWith("q.eq()") ? /^SEARCH .*__by_owner_rank \(<expr>=\? AND / : /^SEARCH .*__by_(owner_)?rank \(/);
            expect(plan).not.toContain("TEMP B-TREE");
          }
          seen.push(...next.value.page.map((d: any) => d._id));
          ({ continueCursor: cursor, isDone } = next.value);
        }
        expect(seen).toEqual(all);
      });
    }

    test("a bound the cursor has passed isn't where a page starts", async () => {
      const q = (db: any) => db.query("notes").withIndex("by_rank", (r: any) => r.gt("rank", 0)).order("asc");
      const first = await run((db) => q(db).paginate({ numItems: 2000, cursor: null }));
      const { plan } = await run((db) => q(db).paginate({ numItems: 10, cursor: first.value.continueCursor }));
      expect(plan).toContain("(<expr>=? AND (ct,id)>(?,?))");
      expect(plan).toContain("(<expr>>?)");
      const { sql } = await run((db) => q(db).paginate({ numItems: 10, cursor: first.value.continueCursor }));
      expect(sql).toContain("+json_extract(doc, '$.rank') > ?");
      expect(sql).toEndWith("LIMIT 11");
    });

    test("an end cursor before the start gives an empty page", async () => {
      const q = (db: any) => db.query("notes").withIndex("by_rank");
      const a = (await run((db) => q(db).paginate({ numItems: 1500, cursor: null }))).value.continueCursor;
      const b = (await run((db) => q(db).paginate({ numItems: 50, cursor: a }))).value.continueCursor;
      expect((await run((db) => q(db).paginate({ numItems: 50, cursor: a, endCursor: b }))).value.page).toHaveLength(50);
      expect((await run((db) => q(db).paginate({ numItems: 50, cursor: b, endCursor: a }))).value.page).toEqual([]);
    });

    test("an index that names _creationTime itself is read in order", async () => {
      const { plan } = await run((db) => db.query("notes").withIndex("by_rank_time").take(10));
      expect(plan).toContain("USING INDEX cl_notes__by_rank_time");
      expect(plan).not.toContain("TEMP B-TREE FOR ORDER BY"); // at most the ids of documents created in the same instant
    });

    test("q.eq() and creation order leave the plan to SQLite", async () => {
      const eq = await run((db) => db.query("notes").withIndex("by_owner_rank", (q: any) => q.eq("owner", "u3").gt("rank", 5)).take(10));
      expect(eq.sql).not.toContain("INDEXED BY");
      expect(eq.plan).toContain("USING INDEX cl_notes__by_owner_rank (<expr>=?");
      expect(eq.plan).not.toContain("TEMP B-TREE");
      for (const index of ["by_creation_time", "by_time"]) {
        const time = await run((db) => db.query("notes").withIndex(index).take(10));
        expect(time.sql).not.toContain("INDEXED BY");
        expect(time.plan).not.toContain("TEMP B-TREE");
      }
    });

    test("a filter leaves the plan to SQLite only where another index or a table scan may do better", async () => {
      const q = (db: any) => db.query("notes").withIndex("by_rank");
      const tagged = (f: any) => f.eq(f.field("tag"), "t1");
      const page1 = await run((db) => q(db).filter(tagged).paginate(page));
      expect(page1.plan).toContain(NAMED);
      expect(page1.plan).not.toContain("TEMP B-TREE");
      expect((await run((db) => db.query("notes").withIndex("by_rank", (r: any) => r.gt("rank", 90_000)).filter(tagged).collect())).plan).toContain(NAMED);
      expect((await run((db) => q(db).filter(tagged).collect())).sql).not.toContain("INDEXED BY");
      const owned = await run((db) => q(db).filter((f: any) => f.eq(f.field("owner"), "u3")).take(10));
      expect(owned.plan).toContain("cl_notes__by_owner_rank");
      const { _id } = (await run((db) => q(db).first())).value;
      const byId = await run((db) => q(db).filter((f: any) => f.or(f.eq(f.field("_id"), _id), f.eq(f.field("_id"), "none"))).take(10));
      expect(byId.sql).not.toContain("INDEXED BY");
      expect(byId.value).toHaveLength(1);
    });

    // Last: it drops the index.
    test("a query still answers when its index is gone", async () => {
      const top = (db: any) => db.query("notes").withIndex("by_rank").order("desc").take(5);
      const before = await run(top);
      await driver.write((tx) => tx.run(driver.dialect.dropIndex("cl_notes__by_rank")));
      const after = await run(top);
      expect(after.tries).toBe(2);
      expect(after.sql).not.toContain("INDEXED BY");
      expect(after.value).toEqual(before.value);
      // In a mutation the failed attempt must not undo the writes around it.
      expect(await runtime.runMutation("notes:insertAndRead", {})).toBe(1_000_000);
    });
  });
}

test("only SQLite's SQL names an index", () => {
  expect(postgresDialect.indexedBy).toBeUndefined();
  expect(mysqlDialect.indexedBy).toBeUndefined();
});

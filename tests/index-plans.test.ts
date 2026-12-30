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

    test("q.eq() reads the named index in order, and creation order leaves the plan to SQLite", async () => {
      const eq = await run((db) => db.query("notes").withIndex("by_owner_rank", (q: any) => q.eq("owner", "u3").gt("rank", 5)).take(10));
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

// SQLite's statistics come from about 1,000 entries of each index. With a small table before a big one that's 501 documents per
// table, and with a queue whose jobs are all done 1,001 per status: by that, the whole table is less to read than one status.
describe("sqlite plans where many documents share a value", () => {
  const JOBS = 3000;
  const jobs = defineSchema({
    accounts: defineTable({ name: v.string() }),
    jobs: defineTable({ status: v.string(), worker: v.optional(v.string()), kind: v.string(), n: v.number() })
      .index("by_status", ["status"])
      .index("by_status_time", ["status", "_creationTime"] as any)
      .index("by_worker", ["worker"])
      .index("by_kind_status", ["kind", "status"]),
  });
  const dir = mkdtempSync(join(tmpdir(), "onebase-plans-"));
  const warnings: string[] = [];
  let driver: SqliteDriver;
  let runtime: Runtime;
  const sent: { sql: string; params: unknown[] }[] = [];

  beforeAll(async () => {
    const seed = mutation({
      handler: async (ctx) => {
        for (let i = 0; i < 20; i++) await ctx.db.insert("accounts", { name: `a${i}` });
        for (let i = 0; i < JOBS; i++) {
          await ctx.db.insert("jobs", { status: "done", ...(i % 1000 === 3 ? {} : { worker: `w${i % 2}` }), kind: `k${i % 2}`, n: i });
        }
      },
    });
    const fail = mutation({
      handler: async (ctx) => {
        for (const n of [7, 1507]) await ctx.db.patch((await ctx.db.query("jobs").filter({ n }).first())!._id, { status: "failed" });
      },
    });
    const log = { info() {}, warn: (m: string) => void warnings.push(m), error() {} };
    const run = query({ handler: async (ctx) => await build(ctx.db) });
    const change = mutation({ handler: async (ctx) => await build(ctx.db) });
    ({ driver, runtime } = (await openRuntime(() => new SqliteDriver(join(dir, "db.sqlite")), { schema: jobs, modules: { jobs: { seed, fail, run, change } }, log, dev: true } as any)) as any);
    await runtime.runMutation("jobs:seed", {});
    await driver.optimize();
    await runtime.runMutation("jobs:fail", {});
    for (const side of ["read", "write"] as const) {
      const through = (driver[side] as any).bind(driver);
      (driver as any)[side] = (fn: any, ...rest: any[]) =>
        through((tx: any) => fn({ ...tx, all: (sql: string, params: unknown[] = []) => (sql.includes("ORDER BY") && sent.push({ sql, params }), tx.all(sql, params)) }), ...rest);
    }
  });

  afterAll(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(q: typeof build, fn: "run" | "change" = "run") {
    build = q;
    sent.length = 0;
    const { value } = (await (fn === "run" ? runtime.runQuery("jobs:run", {}) : runtime.runMutation("jobs:change", {}))) as any;
    const { sql, params } = sent.at(-1)!;
    const explain = async (sql: string) => (await driver.explain({} as any, sql, params)).join(" | ");
    return { value: fn === "run" ? value : undefined, tries: sent.length, plan: await explain(sql), unnamed: await explain(sql.replace(/ INDEXED BY "\w+"/, "")) };
  }

  const failed = (q: any) => q.eq("status", "failed");
  const lookups: Record<string, [(db: any) => Promise<any>, number, string]> = {
    "withIndex, collect()": [(db) => db.query("jobs").withIndex("by_status", failed).collect(), 2, "by_status"],
    "withIndex, first() of none": [async (db) => [await db.query("jobs").withIndex("by_status", (q: any) => q.eq("status", "none")).first()].filter(Boolean), 0, "by_status"],
    "withIndex, a missing field": [(db) => db.query("jobs").withIndex("by_worker", (q: any) => q.eq("worker", undefined)).order("desc").take(10), 3, "by_worker"],
    "withIndex, and a filter no index can look up": [(db) => db.query("jobs").withIndex("by_status", failed).filter((f: any) => f.neq(f.field("worker"), "x")).collect(), 2, "by_status"],
    "withIndex, and a creation time": [(db) => db.query("jobs").withIndex("by_status", (q: any) => failed(q).gt("_creationTime", 0)).collect(), 2, "by_status"],
    "withIndex, the first field of two": [(db) => db.query("jobs").withIndex("by_kind_status", (q: any) => q.eq("kind", "none")).collect(), 0, "by_kind_status"],
    "filter": [(db) => db.query("jobs").filter((f: any) => f.eq(f.field("status"), "failed")).collect(), 2, "by_status"],
    "filter({ })": [(db) => db.query("jobs").filter({ status: "failed" }).order("desc").take(10), 2, "by_status"],
    "filter, a missing field": [(db) => db.query("jobs").filter((f: any) => f.eq(f.field("worker"), undefined)).collect(), 3, "by_worker"],
    "filter on both fields of an index": [(db) => db.query("jobs").filter({ kind: "k1", status: "failed" }).collect(), 2, "by_kind_status"],
    "withIndex, and a filter on the other field of a longer index": [(db) => db.query("jobs").withIndex("by_status", failed).filter({ kind: "k1" }).collect(), 2, "by_kind_status"],
  };
  for (const [name, [q, found, index]] of Object.entries(lookups)) {
    test.each(["run", "change"] as const)(`${name}: looks the documents up (%s)`, async (fn) => {
      const { value, tries, plan } = await run(q, fn);
      if (fn === "run") expect(value).toHaveLength(found);
      expect(tries).toBe(1);
      expect(plan).toMatch(new RegExp(`^SEARCH documents USING INDEX cl_jobs__${index}(_time)? \\(<expr>=\\?[^|]*$`)); // and nothing to sort
    });
  }

  test("left alone, SQLite would read the whole table for these", async () => {
    const { unnamed } = await run(lookups["withIndex, collect()"]![0]);
    expect(unnamed).toContain("documents_by_creation_time (tbl=?)");
  });

  test("the plan is left to SQLite where the conditions don't settle it", async () => {
    const left = async (q: typeof build) => {
      await run(q);
      expect(sent.at(-1)!.sql).not.toContain("INDEXED BY");
    };
    await left((db) => db.query("jobs").collect());
    await left((db) => db.query("jobs").filter({ n: 5 }).collect()); // no index
    await left((db) => db.query("jobs").filter({ kind: "k1" }).first()); // the index has them by status
    await left((db) => db.query("jobs").withIndex("by_status", failed).filter({ worker: "w1" }).collect()); // two indexes, each for one field
    await left((db) => db.query("jobs").filter((f: any) => f.or(f.eq(f.field("status"), "failed"), f.eq(f.field("worker"), "w9"))).collect());
    const { _id } = (await run((db) => db.query("jobs").first())).value;
    await left((db) => db.query("jobs").withIndex("by_status", (q: any) => q.eq("status", "done")).filter({ _id }).collect());
  });

  test("reads side by side end in the order they began, with an index named or not", async () => {
    const reads: ((q: any) => Promise<any>)[] = [
      (q) => q.collect(),
      (q) => q.withIndex("by_status", failed).collect(),
      (q) => q.filter({ status: "failed" }).first(),
      (q) => q.withIndex("by_status").take(1),
      (q) => q.withIndex("by_status", failed).filter({ worker: "w1" }).first(),
      (q) => q.first(),
    ];
    (runtime as any).dev = false; // in development, the first run of a filter also asks for its plan
    for (const order of [reads, [...reads].reverse()]) {
      const { value } = await run(async (db) => {
        const ended: number[] = [];
        await Promise.all(order.map((read, i) => read(db.query("jobs")).then(() => ended.push(i))));
        return ended;
      });
      expect(value).toEqual([0, 1, 2, 3, 4, 5]);
    }
    (runtime as any).dev = true;
  });

  test("only a filter that no index looks up is warned about", async () => {
    warnings.length = 0;
    await run((db) => db.query("jobs").withIndex("by_status", failed).filter({ n: 8 }).collect());
    await run((db) => db.query("jobs").filter({ status: "failed", n: 9 }).collect());
    expect(warnings).toEqual([]);
    await run((db) => db.query("jobs").filter({ n: 10 }).take(3));
    expect(warnings.join()).toContain('Query on "jobs" reads every document');
  });

  test("naming an index changes no answer, on random queries", async () => {
    let s = 7;
    const r = (n: number) => (s = (s * 48271) % 2147483647) % n;
    const values: Record<string, () => unknown> = { status: () => ["done", "failed", "none"][r(3)], worker: () => ["w0", "w1", undefined, null][r(4)], kind: () => ["k0", "k1"][r(2)], n: () => r(JOBS) };
    const indexes: [string, string[]][] = [["by_status", ["status"]], ["by_status_time", ["status"]], ["by_worker", ["worker"]], ["by_kind_status", ["kind", "status"]]];
    let named = 0;
    for (let i = 0; i < 300; i++) {
      const index = r(3) ? indexes[r(indexes.length)]! : null;
      const eqs = index ? index[1].slice(0, r(index[1].length + 1)).map((f) => [f, values[f]!()] as const) : [];
      const filters = Array.from({ length: r(3) }, () => { const f = Object.keys(values)[r(4)]!; return [["eq", "eq", "neq", "lt"][r(4)]!, f, values[f]!()] as const; });
      const [way, end] = [r(2) ? "asc" : "desc", r(3)] as const;
      build = async (db) => {
        let q = db.query("jobs");
        if (index) q = q.withIndex(index[0], (b: any) => eqs.reduce((b, [f, x]) => b.eq(f, x), b));
        q = q.order(way);
        for (const [op, f, x] of filters) q = q.filter((b: any) => b[op](b.field(f), x));
        if (end === 0) return q.collect();
        if (end === 1) return q.take(7);
        const page1 = await q.paginate({ numItems: 5, cursor: null });
        return [page1, page1.isDone ? null : await q.paginate({ numItems: 5, cursor: page1.continueCursor })];
      };
      sent.length = 0;
      const { value } = (await runtime.runQuery("jobs:run", {})) as any;
      if (sent.some((x) => x.sql.includes("INDEXED BY"))) named++;
      const dialect = driver.dialect as any;
      const { indexedBy } = dialect;
      dialect.indexedBy = undefined;
      try {
        expect(value).toEqual(((await runtime.runQuery("jobs:run", {})) as any).value);
      } finally {
        dialect.indexedBy = indexedBy;
      }
    }
    expect(named).toBeGreaterThan(100);
  });
});

test("only SQLite's SQL names an index", () => {
  expect(postgresDialect.indexedBy).toBeUndefined();
  expect(mysqlDialect.indexedBy).toBeUndefined();
});

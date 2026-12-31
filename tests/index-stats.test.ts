// Which index Postgres is told to leave alone, by what it knows about the values in each (src/engine/index-stats.ts).
// The second part runs when TEST_POSTGRES_URL is set.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PostgresDriver, type Exec } from "../src/engine/driver";
import { IndexStats } from "../src/engine/index-stats";
import { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet } from "./helpers";

describe("the numbers", () => {
  /** A row as Postgres gives it. */
  const row = (field: string, { vals = [], freqs = [], bounds = null, ...more }: Record<string, any>) => ({
    name: "cl_t__by_x", field, rows: 10_000, nulls: 0, n: vals.length,
    vals: JSON.stringify(vals.map((x: unknown) => JSON.stringify(x))), freqs: JSON.stringify(freqs), bounds: bounds && JSON.stringify(bounds.map((x: unknown) => JSON.stringify(x))), ...more,
  });
  const loaded = async (...rows: unknown[]) => {
    const stats = new IndexStats((fn) => fn({ all: async () => rows } as unknown as Exec));
    await stats.load();
    return (field: string, ...conds: [string, unknown][]) => stats.part("cl_t__by_x", field, conds.map(([op, value]) => ({ op, value }) as any));
  };

  test("a listed value has its own part, others share the rest", async () => {
    const part = await loaded(row("(doc -> 'status'::text)", { vals: ["done", "failed", 1, true], freqs: [0.9, 0.01, 0.02, 0.03], n: 14, nulls: 0.02 }));
    expect(part("status", ["eq", "done"])).toBe(0.9);
    expect(part("status", ["eq", 1])).toBe(0.02);
    expect(part("status", ["eq", true])).toBe(0.03);
    expect(part("status", ["eq", "1"])).toBeCloseTo(0.002);
  });

  test("a value that nothing seems to have still counts as one document", async () => {
    expect((await loaded(row("(doc -> 'status'::text)", { vals: ["done"], freqs: [1] })))("status", ["eq", "nope"])).toBe(1 / 10_000);
  });

  test("ranges of numbers, with one end or two", async () => {
    const part = await loaded(row("((doc -> 'at'::text) -> 'score'::text)", { vals: [50], freqs: [0.5], bounds: Array.from({ length: 101 }, (_, i) => i), n: -0.5 }));
    expect(part("at.score", ["gt", 89.5])).toBeCloseTo(0.5 * 0.105);
    expect(part("at.score", ["lte", 50])).toBeCloseTo(0.5 + 0.5 * 0.5);
    expect(part("at.score", ["gt", 50], ["lt", 52])).toBeCloseTo(0.01); // not the product of both
    expect(part("at.score", ["gte", 0], ["lt", 0.1])).toBeCloseTo(0.0005);
    expect(part("at.score", ["gt", 52], ["lt", 50])).toBe(1 / 10_000)
    expect(part("at.score", ["gt", 1000])).toBe(1 / 10_000);
  });

  test("not known: other fields and indexes, null, objects, ranges of strings or of several kinds", async () => {
    const part = await loaded(row("(doc -> 's'::text)", { bounds: ["a", "b"], n: -1 }), row("(doc -> 'm'::text)", { bounds: [1, 2, true], n: -1 }));
    expect(part("other", ["eq", 1])).toBeNull();
    for (const value of [null, undefined, [], {}]) expect(part("s", ["eq", value])).toBeNull();
    expect(part("s", ["gt", "a"])).toBeNull();
    expect(part("m", ["gt", 1])).toBeNull();
    expect(part("m", ["eq", 1])).not.toBeNull();
  });

  test("nobody waits for them, they're read once a minute at most, and forgotten when that fails", async () => {
    let reads = 0;
    let fails = false;
    const stats = new IndexStats(async (fn) => {
      reads++;
      if (fails) throw new Error("permission denied for view pg_stats");
      await fn({ all: async () => [row("(doc -> 'x'::text)", { vals: [1], freqs: [0.5] })] } as unknown as Exec);
    });
    const part = () => stats.part("cl_t__by_x", "x", [{ op: "eq", value: 1 }]);
    expect(part()).toBeNull();
    await Bun.sleep(1);
    for (let i = 0; i < 100; i++) expect(part()).toBe(0.5);
    expect(reads).toBe(1);
    fails = true;
    await stats.load();
    expect(part()).toBeNull();
  });
});

describe.skipIf(!process.env.TEST_POSTGRES_URL)("postgres: a filter on a field with an index of its own", () => {
  const url = process.env.TEST_POSTGRES_URL!;
  const DOCS = 40_000;
  const task = () => defineTable({ owner: v.string(), status: v.string(), score: v.number(), state: v.optional(v.string()), note: v.string() });
  const schema = defineSchema({
    tasks: task().index("by_owner", ["owner"]).index("by_status", ["status"]).index("by_score", ["score"]).index("by_state", ["state"]),
    // The same fields with other values.
    orders: task().index("by_owner", ["owner"]).index("by_status", ["status"]),
    few: task().index("by_owner", ["owner"]).index("by_status", ["status"]),
  });
  let build: (db: any) => Promise<any>;
  const modules = { t: { run: query({ handler: async (ctx) => (await build(ctx.db)).map((d: any) => d._id) }) } };
  type Server = { driver: PostgresDriver; runtime: Runtime; sent: [string, unknown[]][] };
  let on: Server;
  let off: Server;

  const watch = (driver: PostgresDriver, runtime: Runtime): Server => {
    const sent: Server["sent"] = [];
    const read = driver.read.bind(driver);
    driver.read = ((fn: any) => read((tx) => fn({ ...tx, all: (sql: string, params: unknown[]) => (/ FROM documents /.test(sql) && sent.push([sql, params]), tx.all(sql, params)) }))) as typeof driver.read;
    return { driver, runtime, sent };
  };
  const second = async () => {
    const driver = new PostgresDriver(url);
    const runtime = new Runtime({ driver, schema, modules, log: quiet, actionWorkers: 0 });
    await runtime.init();
    return watch(driver, runtime);
  };
  const run = async (server: Server, q: typeof build) => {
    build = q;
    server.sent.length = 0;
    return (await server.runtime.runQuery("t:run", {})).value as string[];
  };
  /** How many index entries and documents Postgres goes through for what was sent last. */
  const goesThrough = async (server: Server) => {
    const [sql, params] = server.sent.at(-1)!;
    const [plan] = await server.driver.read((tx) => tx.all(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params));
    const rows = (node: any): number =>
      (/Scan/.test(node["Node Type"]) ? node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) : 0) + (node.Plans ?? []).reduce((sum: number, n: any) => sum + rows(n), 0);
    const json = plan!["QUERY PLAN"] as any;
    return rows((typeof json === "string" ? JSON.parse(json) : json)[0].Plan);
  };
  const owned = (db: any, table = "tasks", owner = "u7") => db.query(table).withIndex("by_owner", (q: any) => q.eq("owner", owner));

  beforeAll(async () => {
    const { driver, runtime } = await openRuntime(() => new PostgresDriver(url), { schema, modules });
    await driver.write((tx) => tx.run("ALTER TABLE documents SET (autovacuum_enabled = off)")); // the tests say when ANALYZE runs
    await driver.write(async (tx) => {
      for (const [table, count, most] of [["tasks", DOCS, "done"], ["orders", DOCS / 4, "open"], ["few", 500, "done"]] as const) {
        await tx.run(
          `INSERT INTO documents (id, tbl, ct, doc) SELECT '${table}' || i, '${table}', i, jsonb_build_object('owner', 'u' || i * 7919 % 1000, 'status',
           CASE WHEN i % 100 = 0 THEN 'odd' ELSE '${most}' END, 'score', i::bigint * 104729 % ${count}, 'note', repeat('n', 200)) FROM generate_series(1, ${count}) i`,
        );
      }
    });
    on = watch(driver as PostgresDriver, runtime);
    process.env.ONEBASE_INDEX_STATS = "off";
    try {
      off = await second();
    } finally {
      delete process.env.ONEBASE_INDEX_STATS;
    }
  }, 60_000);
  afterAll(async () => {
    for (const { driver, runtime } of [on, off]) {
      await driver.write(async (tx) => {
        await tx.run("DELETE FROM documents");
        await tx.run("ALTER TABLE documents RESET (autovacuum_enabled)");
      });
      await runtime.stop();
      await driver.close();
    }
  });

  const same = async (q: typeof build) => {
    const [a, b] = [await run(on, q), await run(off, q)];
    expect(a).toEqual(b);
    return JSON.stringify(on.sent) === JSON.stringify(off.sent);
  };

  test("without numbers, and with $ONEBASE_INDEX_STATS=off, the SQL stays as it was", async () => {
    expect(off.driver.dialect.indexStats).toBeUndefined();
    await on.driver.dialect.indexStats!.load();
    expect(await same((db) => owned(db).filter({ status: "done" }).collect())).toBe(true);
  });

  test("the index asked for is read when it finds few documents and the filter's has many", async () => {
    await on.driver.optimize();
    for (const q of [
      (db: any) => owned(db).filter({ status: "done" }).collect(),
      (db: any) => owned(db).filter({ status: "done" }).order("desc").take(5),
      (db: any) => owned(db).filter((f: any) => f.and(f.eq(f.field("status"), "done"), f.gt(f.field("score"), 10))).collect(),
      (db: any) => owned(db).filter({ status: "done", state: "x" }).collect(), // nobody has a state: Postgres may take that one
      (db: any) => owned(db, "tasks", "nobody").filter({ status: "done" }).collect(),
      (db: any) => owned(db, "orders").filter({ status: "open" }).collect(),
      (db: any) => db.query("tasks").withIndex("by_score", (f: any) => f.gte("score", DOCS - 40)).filter({ status: "done" }).collect(),
    ]) {
      expect(await same(q)).toBe(false);
      expect(await goesThrough(on)).toBeLessThanOrEqual(2 * 40 + 1);
    }
  });

  test("the SQL stays as it was wherever that isn't clear", async () => {
    const after = (f: any) => f.gt(f.field("_creationTime"), 10);
    for (const q of [
      (db: any) => owned(db).collect(),
      (db: any) => owned(db).filter({ status: "nope" }).collect(), // that finds fewer
      (db: any) => owned(db).filter((f: any) => f.lt(f.field("score"), 100)).collect(), // or about as few
      (db: any) => owned(db).filter({ note: "x" }).collect(), // no index
      (db: any) => owned(db).filter({ status: undefined }).collect(),
      (db: any) => owned(db).filter((f: any) => f.or(f.eq(f.field("status"), "done"), f.eq(f.field("score"), 1))).collect(),
      (db: any) => owned(db).filter({ status: "done" }).filter(after).collect(),
      (db: any) => owned(db).filter((f: any) => f.gt(f.field("status"), "a")).collect(),
      (db: any) => owned(db, "few").filter({ status: "done" }).collect(), // a small table
      (db: any) => db.query("tasks").withIndex("by_status", (f: any) => f.eq("status", "done")).filter({ owner: "u7" }).collect(),
      (db: any) => db.query("tasks").withIndex("by_owner").filter({ status: "done" }).take(5),
      (db: any) => db.query("tasks").filter({ status: "done", owner: "u7" }).collect(),
    ]) expect([String(q), await same(q)]).toEqual([String(q), true]);
  });

  test("a range that finds a large part of the table isn't given another end", async () => {
    const above = (part: number) => (db: any) => db.query("tasks").withIndex("by_score", (f: any) => f.gte("score", DOCS * (1 - part))).collect();
    expect(await same(above(0.03))).toBe(true);
    expect(on.sent[0]![0]).toContain("DESC LIMIT 1)");
    expect(await same(above(0.3))).toBe(false);
    expect(on.sent[0]![0]).not.toContain("DESC LIMIT 1)");
  });

  test("numbers from before many changes don't count", async () => {
    const q = (db: any) => owned(db).filter({ status: "done" }).collect();
    expect(await same(q)).toBe(false);
    const db = new Bun.SQL(url, { max: 1 });
    try {
      await db.unsafe("UPDATE documents SET ct = ct WHERE tbl = 'tasks'");
      // Each connection reports what it changed when it has nothing to do, once a second at most.
      for (let i = 0; i < 50 && Number((await db.unsafe("SELECT pg_stat_get_mod_since_analyze('documents'::regclass) AS n"))[0].n) < DOCS; i++) await Bun.sleep(100);
      await on.driver.dialect.indexStats!.load();
      expect(await same(q)).toBe(true);
    } finally {
      await db.close();
    }
    await on.driver.optimize();
    expect(await same(q)).toBe(false);
  }, 30_000);
});

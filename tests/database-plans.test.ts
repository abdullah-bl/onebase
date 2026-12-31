// What Postgres and MySQL read to answer a query: a page of an index, not everything that matches. Checked by
// counting the rows they read for the SQL a runtime sends. (For SQLite's plans, see index-plans.test.ts.)

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver, Exec, Row } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { newId } from "../src/ids";
import { defineSchema, defineTable, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

const optional = v.optional(v.union(v.number(), v.string(), v.boolean(), v.null()));
const fields = { team: v.string(), deletedAt: optional, parent: optional, rank: v.number() };
/** One index per table: among several that start alike, Postgres may take another one while there are few documents. */
const schema = defineSchema({
  posts: defineTable(fields).index("by_team", ["team", "deletedAt"]),
  replies: defineTable(fields).index("by_team_parent", ["team", "deletedAt", "parent"]),
  ranked: defineTable(fields).index("by_team_rank", ["team", "deletedAt", "rank"]),
  scores: defineTable({ value: v.optional(v.any()), at: v.object({ x: v.optional(v.any()) }), text: v.string() }).index("by_value", ["value"]).index("by_x", ["at.x"]),
});
type Table = "posts" | "replies" | "ranked";

type Post = { _id: string; _creationTime: number; team: string; deletedAt?: unknown; parent?: unknown; rank: number };

/** The query each test asks about; functions can't take one as an argument, so it's set here. */
let build: (db: any) => Promise<any>;
const modules = { posts: { run: query({ handler: async (ctx) => await build(ctx.db) }) } };

const POSTS = 3000;
const VALUES = [undefined, undefined, undefined, null, null, 0, 7, "b", "B", "", "ä", true, false];
const T0 = 1_700_000_000_000;

for (const D of DRIVERS) describe(`${D.name}: reading an index in order`, () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-database-plans-"));
  let driver: Driver;
  let runtime: Runtime;
  const docs: Record<Table, Post[]> = { posts: [], replies: [], ranked: [] };
  /** Rows the database read for the SQL sent since this was last emptied. */
  const read: number[] = [];

  /** Runs SQL and counts the rows read for it (not on SQLite). */
  async function counted(tx: Exec, sql: string, params: unknown[]): Promise<Row[]> {
    if (driver.dialect.name === "postgres") {
      const [plan] = await tx.all(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const rows = (node: any): number =>
        (/Scan/.test(node["Node Type"]) && node["Node Type"] !== "Subquery Scan" ? node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) : 0) +
        (node.Plans ?? []).reduce((sum: number, n: any) => sum + rows(n), 0);
      const json = plan!["QUERY PLAN"];
      read.push(rows((typeof json === "string" ? JSON.parse(json) : (json as any))[0].Plan));
    }
    if (driver.dialect.name !== "mysql") return tx.all(sql, params);
    const reads = async () => {
      const rows = await tx.all("SHOW SESSION STATUS WHERE Variable_name IN ('Handler_read_next', 'Handler_read_prev', 'Handler_read_rnd_next')");
      return rows.reduce((sum, r) => sum + Number(r.Value), 0);
    };
    const before = await reads();
    const result = await tx.all(sql, params);
    const after = await reads();
    const own = (await reads()) - after; // what asking adds by itself
    read.push(after - before - own);
    return result;
  }

  beforeAll(async () => {
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
    const pick = (i: number, of: unknown[]) => of[(i * 7919) % of.length];
    for (const [table, posts] of Object.entries(docs)) for (let i = 0; i < POSTS; i++) {
      const deletedAt = pick(i, VALUES);
      const parent = pick(i * 31 + 5, VALUES);
      // The second half was all made at one time, as an import may do.
      posts.push({
        _id: newId(table), _creationTime: T0 + Math.min(i, POSTS / 2), team: i % 10 ? "red" : "blue", rank: (i * 104_729) % 1000,
        ...(deletedAt !== undefined && { deletedAt }), ...(parent !== undefined && { parent }),
      });
    }
    await driver.write(async (tx) => {
      const doc = driver.dialect.docPlaceholder;
      for (const [table, posts] of Object.entries(docs)) for (let i = 0; i < POSTS; i += 100) {
        const some = posts.slice(i, i + 100);
        await tx.run(
          `INSERT INTO documents (id, tbl, ct, doc) VALUES ${some.map(() => `(?, '${table}', ?, ${doc})`).join(", ")}`,
          some.flatMap(({ _id, _creationTime, ...fields }) => [_id, _creationTime, JSON.stringify(fields)]),
        );
      }
    });
    if (driver.dialect.name !== "sqlite") await driver.write((tx) => tx.all(driver.dialect.name === "mysql" ? "ANALYZE TABLE documents" : "ANALYZE documents"));
    const original = driver.read.bind(driver);
    driver.read = ((fn: any, ...rest: any[]) =>
      (original as any)((tx: Exec) => fn({ ...tx, all: (sql: string, params: unknown[]) => (/FROM documents .*ORDER BY|^SELECT COUNT/.test(sql) ? counted(tx, sql, params) : tx.all(sql, params)) }), ...rest)) as typeof driver.read;
  }, 60_000);

  afterAll(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = async (q: (db: any) => Promise<any>) => {
    build = q;
    read.length = 0;
    return (await runtime.runQuery("posts:run", {})).value as any;
  };
  const byCreation = (a: Post, b: Post) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1);
  const ids = (docs: Post[]) => docs.map((d) => d._id);

  /** Queries for null, with the documents they're for. */
  const nulls: Record<string, { table: Table; q: (db: any) => any; match: (p: Post) => boolean; order?: (a: Post, b: Post) => number }> = {
    "one field": {
      table: "posts",
      q: (db) => db.query("posts").withIndex("by_team", (q: any) => q.eq("team", "red").eq("deletedAt", undefined)),
      match: (p) => p.team === "red" && (p.deletedAt ?? null) === null,
    },
    "two fields": {
      table: "replies",
      q: (db) => db.query("replies").withIndex("by_team_parent", (q: any) => q.eq("team", "red").eq("deletedAt", undefined).eq("parent", null)),
      match: (p) => p.team === "red" && (p.deletedAt ?? null) === null && (p.parent ?? null) === null,
    },
    "a field after it": {
      table: "ranked",
      q: (db) => db.query("ranked").withIndex("by_team_rank", (q: any) => q.eq("team", "red").eq("deletedAt", null).gte("rank", 500)),
      match: (p) => p.team === "red" && (p.deletedAt ?? null) === null && p.rank >= 500,
      order: (a, b) => a.rank - b.rank || byCreation(a, b),
    },
    "the same field in a filter": {
      table: "posts",
      q: (db) =>
        db
          .query("posts")
          .withIndex("by_team", (q: any) => q.eq("team", "red").eq("deletedAt", undefined))
          .filter((f: any) => f.or(f.eq(f.field("deletedAt"), null), f.eq(f.field("rank"), 1))),
      match: (p) => p.team === "red" && (p.deletedAt ?? null) === null,
    },
  };

  for (const [name, { table, q, match, order }] of Object.entries(nulls)) {
    test.each(["asc", "desc"] as const)(`q.eq(field, null) finds missing fields and nulls, in one order: ${name}, %s`, async (dir) => {
      const expected = ids(docs[table].filter(match).sort(order ?? byCreation));
      if (dir === "desc") expected.reverse();
      expect(expected.length).toBeGreaterThan(200);
      expect(ids(await run((db) => q(db).order(dir).collect()))).toEqual(expected);
      expect((await run((db) => q(db).order(dir).first()))._id).toBe(expected[0]);

      const size = 45;
      expect(ids(await run((db) => q(db).order(dir).take(size)))).toEqual(expected.slice(0, size));
      const picks = name === "two fields" ? 4 : 2; // each may read a page, and that's all
      if (driver.dialect.name === "postgres") expect(read[0]).toBeLessThanOrEqual(picks * size);

      const seen: string[] = [];
      for (let cursor: string | null = null, isDone = false; !isDone; ) {
        const from: string | null = cursor;
        const next = await run((db) => q(db).order(dir).paginate({ numItems: size, cursor: from }));
        // Near the end it may take the few documents made after the cursor, whatever their fields.
        if (driver.dialect.name === "postgres" && seen.length < 3 * size) for (const n of read) expect(n).toBeLessThanOrEqual(2 * picks * (size + 1));
        const again = await run((db) => q(db).order(dir).paginate({ numItems: size, cursor: from, endCursor: next.continueCursor }));
        expect(again.page).toEqual(next.page);
        seen.push(...ids(next.page));
        ({ continueCursor: cursor, isDone } = next);
      }
      expect(seen).toEqual(expected);
    }, 30_000);
  }

  test.each(["asc", "desc"] as const)("pages in creation order start at their cursor, also among equal creation times: %s", async (dir) => {
    const expected = ids([...docs.posts].sort(byCreation));
    if (dir === "desc") expected.reverse();
    const size = 250;
    const seen: string[] = [];
    for (let cursor: string | null = null, isDone = false; !isDone; ) {
      const from: string | null = cursor;
      const next = await run((db) => db.query("posts").order(dir).paginate({ numItems: size, cursor: from }));
      const again = await run((db) => db.query("posts").order(dir).paginate({ numItems: size, cursor: from, endCursor: next.continueCursor }));
      if (driver.dialect.name === "mysql") expect(read[0]).toBeLessThanOrEqual(size + 5);
      expect(again.page).toEqual(next.page);
      seen.push(...ids(next.page));
      ({ continueCursor: cursor, isDone } = next);
    }
    expect(seen).toEqual(expected);
  }, 30_000);

  if (D.name === "postgres") describe("ranges with one end", () => {
    const OPS = ["gt", "gte", "lt", "lte"] as const;
    const ODD = [
      undefined, null, true, false, 0, -1, 2.5, 5e-324, 1.7976931348623157e308, -1.7976931348623157e308, 2 ** 53, 2 ** 53 + 2, 1e21,
      "", "a", "A", "é", "e\u0301", "\u{1F600}", "10", "9", "a".repeat(3000), [], [null], [1], [1, 2], ["a"], [[]], {}, { a: 1 }, { b: 1 }, { a: null, b: 2 },
    ];
    const inRange = (db: any, index: string, op: string, value: unknown, dir: string) =>
      db.query("scores").withIndex(index, (q: any) => q[op](index === "by_x" ? "at.x" : "value", value)).order(dir);
    const insert = (values: unknown[]) =>
      driver.write(async (tx) => {
        const docs = values.map((value) => JSON.stringify({ value, at: { x: value }, text: "n".repeat(200) }));
        await tx.run(
          `INSERT INTO documents (id, tbl, ct, doc) VALUES ${docs.map(() => `(?, 'scores', ?, ${driver.dialect.docPlaceholder})`).join(", ")}`,
          docs.flatMap((doc, i) => [newId("scores"), T0 + i, doc]),
        );
      });
    afterEach(() => driver.write((tx) => tx.run("DELETE FROM documents WHERE tbl = 'scores'")));

    test("read what they find, not the table", async () => {
      // Most of all documents, and in no order: else Postgres may take the index by itself.
      await driver.write((tx) =>
        tx.run(
          `INSERT INTO documents (id, tbl, ct, doc) SELECT i || '_many', 'scores', i, jsonb_build_object('value', x, 'at', jsonb_build_object('x', x), 'text', repeat('n', 200))
           FROM (SELECT i, i::bigint * 7919 % 40000 AS x FROM generate_series(1, 40000) i) AS made`,
        ),
      );
      await driver.write((tx) => tx.all("ANALYZE documents"));
      for (const index of ["by_value", "by_x"]) for (const dir of ["asc", "desc"]) {
        for (const [op, value, count] of [["gt", 39_980, 19], ["gte", 39_980, 20], ["lt", 20, 20], ["lte", 20, 21], ["gt", 39_999, 0], ["lt", 0, 0], ["gt", true, 0]] as const) {
          expect(await run((db) => inRange(db, index, op, value, dir).collect())).toHaveLength(count);
          expect(read[0]).toBeLessThanOrEqual(2 * count + 1); // in the index and in the table, and the last entry
          expect(await run((db) => inRange(db, index, op, value, dir).count())).toBe(count);
          expect(read[0]).toBeLessThanOrEqual(2 * count + 1);
        }
      }
    }, 30_000);

    test("find the same documents all at once and in pages, whatever the values", async () => {
      // Few at first, so that each value is once the largest or the smallest one there is.
      for (const values of [[], [undefined], ...ODD.slice(1).map((value) => [value, undefined]), ODD, [...ODD, ...ODD]]) {
        if (values.length) await insert(values);
        const few = values.length < ODD.length;
        for (const op of OPS) for (const value of few ? [values[0], 0, null] : ODD) for (const dir of ["asc", "desc"]) {
          const all = ids(await run((db) => inRange(db, "by_value", op, value, dir).collect()));
          expect(await run((db) => inRange(db, "by_value", op, value, dir).count())).toBe(all.length);
          // A page has no second end.
          expect(all).toEqual(ids((await run((db) => inRange(db, "by_value", op, value, dir).paginate({ numItems: 100, cursor: null }))).page));
          if (values.length && value === values[0] && value !== undefined && op.endsWith("e")) expect(all).not.toBeEmpty();
        }
        await driver.write((tx) => tx.run("DELETE FROM documents WHERE tbl = 'scores'"));
      }
    }, 60_000);
  });

  test("checking documents against a changed schema reads each of them once", async () => {
    const all: number[] = [];
    const sent: string[] = [];
    const tables = { posts: { validator: v.object({ team: v.string(), deletedAt: v.optional(v.any()), parent: v.optional(v.any()), rank: v.string() }) } };
    const found = { invalid: 0, examples: [] as string[] };
    await driver.write(async (tx) => {
      const rows = async (sql: string, params: unknown[]) => {
        sent.push(sql);
        read.length = 0;
        const result = await counted(tx, sql, params);
        all.push(...read);
        return result;
      };
      await (runtime as any).checkTable("posts", tables.posts, found, rows);
    });
    expect(found.invalid).toBe(POSTS);
    expect(sent).toHaveLength(POSTS / 500 + 1);
    // In a table this small MySQL rather sorts all of it for the first few batches.
    if (driver.dialect.name === "mysql") for (const n of all.slice(-2)) expect(n).toBeLessThanOrEqual(505);
  }, 30_000);
});

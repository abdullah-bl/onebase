// On SQLite, a search index's filter values have an index of their own where documents hold embeddings:
// a filtered search used to parse every matching document, embedding and all, to read one field.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mysqlDialect, postgresDialect, sqliteDialect } from "../src/engine/dialect";
import { SqliteDriver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const chunk = { text: v.optional(v.string()), space: v.optional(v.any()), meta: v.optional(v.any()), rank: v.optional(v.number()), vector: v.optional(v.array(v.number())) };
const filtered = { searchField: "text" as const, filterFields: ["space", "meta.kind"] as any[] };
const schema = defineSchema({
  chunks: defineTable(chunk)
    .index("by_rank", ["rank"])
    .searchIndex("by_text", filtered)
    .vectorIndex("by_vector", { vectorField: "vector", dimensions: 4, filterFields: ["space"] }),
  notes: defineTable(chunk).searchIndex("by_text", filtered),
});

type Eq = [string, unknown][];
let build: (db: any) => Promise<any> = async () => null;
const modules = {
  t: {
    run: query({ handler: async (ctx) => await build(ctx.db) }),
    write: mutation({ handler: async (ctx) => await build(ctx.db) }),
  },
};
const find = (db: any, text: string, eq: Eq, table = "chunks") =>
  db.query(table).withSearchIndex("by_text", (q: any) => eq.reduce((s, [field, value]) => s.eq(field, value), q.search("text", text)));

const INDEX = "sf_chunks__by_text";
const WORDS = ["apple", "apply", "banana", "bread", "cherry", "chair", "date", "door"];
const SPACES = ["a", "b", 1, 1.5, true, false, null, undefined, "", "it's \"é\" \\", { x: 1 }, ["a"]];
const pick = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
const randomDoc = () => ({
  text: Math.random() < 0.05 ? undefined : Array.from({ length: 1 + Math.floor(Math.random() * 4) }, () => pick(WORDS)).join(" "),
  space: pick(SPACES),
  meta: pick([undefined, null, { kind: "x" }, { kind: "y" }, { other: 1 }]),
  rank: Math.floor(Math.random() * 10),
  vector: Math.random() < 0.5 ? undefined : [Math.random(), Math.random(), 0.5, 1],
});

for (const D of DRIVERS) describe(`${D.name}: filtered search beside embeddings`, () => {
  let dir: string, driver: any, runtime: Runtime;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-search-filters-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (q: typeof build) => ((build = q), (await runtime.runQuery("t:run", {})).value as any);
  const write = (q: typeof build) => ((build = q), runtime.runMutation("t:write", {}) as Promise<any>);

  // The same documents in a table without a vector index are searched the way every search used to be.
  test("finds the same documents in the same order as reading the values from the documents", async () => {
    const pairs: [string, string][] = [];
    for (let round = 0; round < 6; round++) {
      await write(async (db) => {
        for (let i = 0; i < 50; i++) {
          const doc = randomDoc();
          pairs.push([await db.insert("chunks", doc), await db.insert("notes", doc)]);
        }
        for (let i = 0; i < 15; i++) {
          const [a, b] = pick(pairs);
          const change = pick([{ space: pick(SPACES) }, { meta: { kind: pick(["x", "y"]) } }, { text: pick(WORDS) }, { text: undefined }, { rank: 3 }]);
          await db.patch(a, change);
          await db.patch(b, change);
        }
        for (let i = 0; i < 5; i++) for (const id of pairs.splice(Math.floor(Math.random() * pairs.length), 1)[0]!) await db.delete(id);
      });
      const twin = new Map(pairs);
      for (let i = 0; i < 40; i++) {
        const text = [pick(WORDS), pick(["", pick(WORDS), "b", "zzz"])].join(" ");
        const eq: Eq = pick([[], [["space", pick(SPACES)]], [["meta.kind", pick(["x", "y", null, undefined])]], [["space", pick(SPACES)], ["meta.kind", "x"]]]);
        const n = pick([1, 5, 30, 1024]);
        const only = pick([undefined, { rank: 3 }]);
        const [fast, plain] = await read(async (db) => {
          const ends = async (table: string) => {
            const q = () => (only ? find(db, text, eq, table).filter(only) : find(db, text, eq, table));
            const ids: string[] = [];
            let cursor: string | null = null;
            for (let page = 0; page < 5; page++) {
              const got: any = await q().paginate({ numItems: 7, cursor });
              ids.push(...got.page.map((d: any) => d._id));
              if (got.isDone) break;
              cursor = got.continueCursor;
            }
            return { taken: (await q().take(n)).map((d: any) => d._id), paged: ids };
          };
          return [await ends("chunks"), await ends("notes")];
        });
        // Relevance on MySQL depends on the whole table, and the two tables are equal, so it agrees there too.
        expect({ text, eq, taken: fast.taken.map((id: string) => twin.get(id)), paged: fast.paged.map((id: string) => twin.get(id)) }).toEqual({ text, eq, ...plain });
      }
    }
  });
});

describe("sqlite: the index of filter values", () => {
  let dir: string, driver: SqliteDriver, runtime: Runtime;
  const sent: { sql: string; params: unknown[] }[] = [];
  const open = async (over: Partial<ConstructorParameters<typeof Runtime>[0]> = {}) => {
    driver = new SqliteDriver(join(dir, "db.sqlite"));
    const inner = driver.read.bind(driver);
    driver.read = ((fn: any) =>
      inner((tx) => fn({ ...tx, all: (sql: string, params: unknown[] = []) => (sql.includes("ORDER BY") && sent.push({ sql, params }), tx.all(sql, params)) }))) as typeof driver.read;
    runtime = new Runtime({ driver, schema, modules, log: quiet, ...over });
    return runtime.init();
  };
  const close = async () => {
    runtime.stop();
    await driver.close();
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-search-filters-"));
    await open();
    build = async (db) => {
      for (let i = 0; i < 300; i++) for (const table of ["chunks", "notes"]) await db.insert(table, { text: `word ${i % 7}`, space: `s${i % 3}`, meta: { kind: "x" }, rank: i, vector: [1, 2, 3, i] });
    };
    await runtime.runMutation("t:write", {});
  });
  afterEach(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function run(q: typeof build) {
    build = q;
    sent.length = 0;
    const { value } = await runtime.runQuery("t:run", {});
    const { sql, params } = sent.at(-1)!;
    return { value: value as any, tries: sent.length, sql, plan: (await driver.explain({} as any, sql, params)).join(" | ") };
  }
  const names = () => (driver.writer.query("SELECT name FROM sqlite_master WHERE name LIKE 'sf~_%' ESCAPE '~'").all() as { name: string }[]).map((r) => r.name);

  // The guard against parsing every match again: the value has to come from the index, whichever field is asked for.
  test.each([[[["space", "s1"]]], [[["meta.kind", "x"]]], [[["space", "s1"], ["meta.kind", "x"]]]] as [Eq][])("answers %j from it", async (eq) => {
    for (const reopened of [false, true]) {
      if (reopened) {
        await close();
        await open(); // now with the planner's statistics
      }
      const { value, tries, plan, sql } = await run((db) => find(db, "word", eq).take(5));
      expect(value).toHaveLength(5);
      expect(tries).toBe(1);
      expect(plan).toContain(`SEARCH documents USING INDEX ${INDEX} (id=?`);
      // What the statement reads of a matching document's text: nothing, until one of the best rows is returned.
      const program = driver.writer.query(`EXPLAIN ${sql.replace(/^SELECT id, ct, doc/, "SELECT id, ct")}`).all("word", ...eq.map(([, value]) => value as string)) as { opcode: string; p4: string }[];
      expect(program.filter((op) => op.opcode === "Function" && op.p4.startsWith("json_extract"))).toEqual([]);
    }
  });

  test("only searches with .eq() read it, and only tables with a vector index have one", async () => {
    expect(names()).toEqual([INDEX]);
    for (const q of [
      (db: any) => find(db, "word", []).take(5),
      (db: any) => find(db, "word", [["space", "s1"]], "notes").take(5),
      (db: any) => db.query("chunks").take(5),
      (db: any) => db.query("chunks").order("desc").filter({ space: "s1" }).take(5),
      (db: any) => db.query("chunks").filter({ space: "s1" }).collect(),
      (db: any) => db.query("chunks").filter((f: any) => f.and(f.gt(f.field("_id"), ""), f.eq(f.field("space"), "s1"))).take(5),
      (db: any) => db.query("chunks").withIndex("by_rank", (r: any) => r.gt("rank", 5)).filter({ space: "s1" }).take(5),
    ]) {
      expect((await run(q)).plan).not.toContain("sf_");
      await close();
      await open();
      expect((await run(q)).plan).not.toContain("sf_");
    }
  });

  test("a search still answers while the index is missing", async () => {
    const q = (db: any) => find(db, "word 3", [["space", "s1"]]).collect();
    const before = await run(q);
    driver.writer.run(`DROP INDEX ${INDEX}`);
    const after = await run(q);
    expect([before.tries, after.tries]).toEqual([1, 2]);
    expect(after.value).toEqual(before.value);
  });

  test("is added to an existing database, follows the schema, and goes with the search index", async () => {
    // What an older version leaves behind: it drops what it doesn't know (_indexes says so) and keeps the rest.
    driver.writer.run(`DROP INDEX ${INDEX}`);
    driver.writer.run(`DELETE FROM _indexes WHERE name = '${INDEX}'`);
    await close();
    expect(await open()).toEqual({ created: [INDEX], dropped: [] });
    expect((await run((db) => find(db, "word", [["space", "s1"]]).collect())).value).toHaveLength(100);
    await close();
    expect(await open()).toEqual({ created: [], dropped: [] });
    await close();

    const chunks = (filterFields: any[], vectors = true) => {
      const table = defineTable(chunk).index("by_rank", ["rank"]).searchIndex("by_text", { searchField: "text", filterFields });
      return defineSchema({ chunks: vectors ? table.vectorIndex("by_vector", { vectorField: "vector", dimensions: 4, filterFields: ["space"] }) : table, notes: schema.tables.notes } as any);
    };
    expect(await open({ schema: chunks(["space", "rank"]) })).toEqual({ created: [INDEX], dropped: [INDEX] });
    expect((await run((db) => find(db, "word", [["rank", 7]]).collect())).value).toHaveLength(1);
    await close();
    expect((await open({ schema: chunks(["space"], false) })).dropped.sort()).toEqual([INDEX, "vx_chunks__by_vector"]);
    expect(names()).toEqual([]);
  });

  test("other databases index documents themselves", () => {
    expect(sqliteDialect.searchFilters).toBeDefined();
    expect(postgresDialect.searchFilters).toBeUndefined();
    expect(mysqlDialect.searchFilters).toBeUndefined();
  });
});

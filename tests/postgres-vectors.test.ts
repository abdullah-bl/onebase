// ctx.vectorSearch() with a filter on Postgres (src/engine/postgres-vectors.ts). Needs TEST_POSTGRES_URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applySchema, wantedIndexes } from "../src/engine/database";
import { cosineDistance, sqliteDialect } from "../src/engine/dialect";
import type { Driver, Exec } from "../src/engine/driver";
import { vectorFilterIndexes } from "../src/engine/postgres-vectors";
import type { Runtime } from "../src/engine/runtime";
import { action, defineSchema, defineTable, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

const postgres = DRIVERS.find((d) => d.name === "postgres");
const D = 8;
const WIDE = 64;

const vectors = (dimensions = D, filterFields = ["owner", "meta.lang"]): any => ({ vectorField: "embedding", dimensions, filterFields });
const table = () => defineTable({ owner: v.optional(v.any()), meta: v.optional(v.any()), embedding: v.optional(v.any()) });
const schema = defineSchema({
  docs: table().vectorIndex("near", vectors()),
  // "owner" is found by the app's own index
  own: table().vectorIndex("near", vectors()).index("by_owner", ["owner", "meta"]),
  long: table().vectorIndex("near", vectors(2001, ["owner"])),
  wide: table().vectorIndex("near", vectors(WIDE, ["owner"])),
  ids: table().vectorIndex("near", vectors(D, ["_id", "_creationTime", "owner"])),
});

type Filter = { field: string; value?: unknown } | { or: Filter[] };
const build = (q: any, f: Filter): any => ("or" in f ? q.or(...f.or.map((x) => build(q, x))) : q.eq(f.field, f.value));
const modules = {
  m: {
    search: action({
      args: { table: v.string(), vector: v.any(), limit: v.number(), filter: v.any() },
      handler: (ctx: any, { table, vector, limit, filter }: any) => ctx.vectorSearch(table, "near", { vector, limit, filter: (q: any) => build(q, filter) }),
    }),
    add: mutation({ args: { table: v.string(), doc: v.any() }, handler: (ctx: any, { table, doc }: any) => ctx.db.insert(table, doc) }),
    remove: mutation({ args: { id: v.string() }, handler: (ctx: any, { id }: any) => ctx.db.delete(id) }),
  },
};

let seed = 11;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
/** Not one that compression makes short enough for an index. */
const LONG = Array.from({ length: 2000 }, () => random().toString(36).slice(2)).join("");
const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
/** Points around +x, or on the other side. */
const vector = (side = 1, n = D) => Array.from({ length: n }, (_, i) => Math.round((i === 0 ? side : random() - 0.5) * 1e4) / 1e4);

type Doc = { id: string; owner?: unknown; meta?: any; embedding?: unknown };
const VALUES: unknown[] = ["a", "", "1", 1, 1.5, -2, 0, true, false, null, [], [1, "a"], { k: 1 }, LONG, ...Array.from({ length: 20 }, (_, i) => `o${i}`)];
const near = (owner: string, count: number, side: number) => Array.from({ length: count }, () => ({ owner, embedding: vector(side) }));
const docs: Doc[] = [
  ...near("huge", 19_000, 1),
  ...Array.from({ length: 2000 }, () => ({
    ...(random() < 0.9 ? { owner: pick(VALUES) } : {}),
    ...(random() < 0.7 ? { meta: random() < 0.9 ? { lang: pick(["en", "de", null, 3]) } : "text" } : {}),
    ...(random() < 0.95 ? { embedding: vector(random() < 0.5 ? 1 : -1) } : random() < 0.5 ? { embedding: "none" } : random() < 0.5 ? { embedding: [1, 2] } : {}),
  })),
  ...near("far", 1200, -1),
  ...near("few", 15, -1),
].map((doc, i) => ({ id: `d${i}`, ...doc }));

const matches = (doc: Doc, f: Filter): boolean =>
  "or" in f ? f.or.some((x) => matches(doc, x)) : Bun.deepEquals((f.field === "owner" ? doc.owner : doc.meta?.lang) ?? null, f.value ?? null, true);
const nearest = (query: number[], limit: number, filter: Filter) =>
  docs
    .filter((doc) => Array.isArray(doc.embedding) && doc.embedding.length === D && matches(doc, filter))
    .map((doc) => ({ _id: doc.id, _score: 1 - cosineDistance(doc.embedding as number[], query) }))
    .sort((a, b) => b._score - a._score)
    .slice(0, limit);

describe.skipIf(!postgres)("postgres: vector searches with a filter", () => {
  let driver: Driver;
  let runtime: Runtime;
  let sent: { sql: string; params: unknown[] }[] = [];

  const write = (sql: string, params: unknown[] = []) => driver.write((tx) => tx.run(sql, params));
  /** Workers that build an index together need more shared memory than Postgres has in a container. */
  const alone = <T>(fn: (tx: Exec) => Promise<T>) => driver.write(async (tx) => (await tx.run("SET LOCAL max_parallel_maintenance_workers = 0"), fn(tx)));
  const fill = async (name: string, rows: Doc[]) => {
    for (let i = 0; i < rows.length; i += 5000) {
      await write(
        "INSERT INTO documents (id, tbl, ct, doc) SELECT x->>'id', ?::text, 1, x - 'id' FROM jsonb_array_elements(?::text::jsonb) x",
        [name, JSON.stringify(rows.slice(i, i + 5000))],
      );
    }
  };
  const search = (filter: Filter, limit = 10, query = vector(), name = "docs") =>
    runtime.runAction("m:search", { table: name, vector: query, limit, filter }) as Promise<{ _id: string; _score: number }[]>;
  /** The statements of one search. */
  const statements = async (fn: () => Promise<unknown>) => {
    sent = [];
    await fn();
    return [...sent];
  };
  const byIndex = (list: typeof sent) => list.some(({ sql }) => sql.includes("AS near ORDER BY"));
  const oneByOne = (list: typeof sent) => list.some(({ sql }) => sql.includes("AS compared"));

  beforeAll(async () => {
    ({ driver, runtime } = await openRuntime(postgres!.make as () => Driver, { schema, modules }));
    const read = driver.read.bind(driver);
    driver.read = ((fn: (tx: Exec) => Promise<unknown>) =>
      read((tx) => {
        const noted = (name: "all" | "get") => (sql: string, params: unknown[] = []) => (sent.push({ sql, params }), tx[name](sql, params));
        return fn({ ...tx, all: noted("all"), get: noted("get") } as Exec);
      })) as typeof driver.read;
    // Much faster than adding to it document by document.
    const [index] = await read((tx) => tx.all("SELECT def FROM _indexes WHERE name = 'vx_docs__near'"));
    await write(`DROP INDEX "vx_docs__near"`);
    await fill("docs", docs);
    await fill("own", docs.slice(18_000).map((doc) => ({ ...doc, id: `own${doc.id}`, ...(doc.owner === LONG ? { owner: "short" } : {}) })));
    await alone((tx) => tx.run((index!.def as string).split(";\n")[1]!));
    await fill("ids", near("some", 30, 1).map((doc, i) => ({ id: `i${i}`, ...doc })));
  }, 60_000);

  afterAll(async () => {
    runtime?.stop();
    await driver?.close();
  });

  test("goes through the vector index for many, one by one for few, and reads nothing for none", async () => {
    const many = await statements(() => search({ field: "owner", value: "huge" }));
    expect([byIndex(many), oneByOne(many)]).toEqual([true, false]);
    const few = await statements(() => search({ field: "owner", value: "few" }));
    expect([byIndex(few), oneByOne(few)]).toEqual([false, true]);
    const none = await statements(() => search({ field: "owner", value: "nobody" }));
    expect([byIndex(none), oneByOne(none)]).toEqual([false, false]);
    // One huge owner and a small one: as many as the huge one alone.
    const mix = await statements(() => search({ or: [{ field: "owner", value: "huge" }, { field: "owner", value: "few" }] }));
    expect([byIndex(mix), oneByOne(mix)]).toEqual([true, false]);
  });

  test("compares one by one after all when the vector index comes back short", async () => {
    // 1,200 is many, but all of them are farther from the query than 19,000 others.
    const query = vector();
    let found: { _id: string }[] = [];
    const list = await statements(async () => (found = await search({ field: "owner", value: "far" }, 50, query)));
    expect([byIndex(list), oneByOne(list)]).toEqual([true, true]);
    expect(found.map((hit) => hit._id)).toEqual(nearest(query, 50, { field: "owner", value: "far" }).map((hit) => hit._id));
  });

  test("doesn't start with the vector index where that would pass too many", async () => {
    // 1,200 of 22,000: for 200 results it would pass about 7,000, more than comparing 1,200 takes.
    const filter = { field: "owner", value: "far" };
    const list = await statements(async () => expect(await search(filter, 200)).toHaveLength(200));
    expect([byIndex(list), oneByOne(list)]).toEqual([false, true]);
    // Not knowing how many vectors there are, it tries, and is right all the same.
    const known = (await driver.read((tx) => tx.get("SELECT reltuples AS n FROM pg_class WHERE relname = 'vx_docs__near'")))!.n;
    for (const wrong of [-1, 0, 5]) {
      await write("UPDATE pg_class SET reltuples = ? WHERE relname = 'vx_docs__near'", [wrong]);
      const query = vector();
      expect((await search(filter, 200, query)).map((hit) => hit._id)).toEqual(nearest(query, 200, filter).map((hit) => hit._id));
    }
    await write("UPDATE pg_class SET reltuples = ? WHERE relname = 'vx_docs__near'", [known]);
  });

  describe("a scan of several rounds doesn't come in order", () => {
    // Of the 1,000 nearest that a round finds, about 90 are of this owner, and 200 are needed.
    // Around topics, as embeddings are: a round misses some of the nearest, and a later one finds them.
    const topics = Array.from({ length: 100 }, () => vector(random() - 0.5, WIDE));
    const across = () => pick(topics).map((x) => Math.round((x + (random() - 0.5) * 0.7) * 1e4) / 1e4);
    /** What a search sent, and what it found. */
    const searched = async (query: number[]) => {
      let hits: { _id: string; _score: number }[] = [];
      const list = await statements(async () => (hits = await search({ field: "owner", value: "among" }, 100, query, "wide")));
      expect([byIndex(list), oneByOne(list)]).toEqual([true, false]);
      const { sql, params } = list.at(-1)!;
      /** The same again, or another statement with the same settings. */
      const again = (change: (sql: string) => string) =>
        driver.read(async (tx) => {
          for (const before of list.slice(0, -1)) await tx.get(before.sql, before.params);
          return tx.all(change(sql), params);
        });
      return { hits, again };
    };

    beforeAll(async () => {
      const rows = Array.from({ length: 13_200 }, (_, i) => ({ id: `w${i}`, owner: i % 11 ? "rest" : "among", embedding: across() }));
      const [index] = await driver.read((tx) => tx.all("SELECT def FROM _indexes WHERE name = 'vx_wide__near'"));
      await write(`DROP INDEX "vx_wide__near"`);
      await fill("wide", rows);
      await alone((tx) => tx.run((index!.def as string).split(";\n")[1]!));
    }, 60_000);

    test("the results do, and they're the nearest it found", async () => {
      let mixed = 0;
      for (let i = 0; i < 30; i++) {
        const { hits, again } = await searched(across());
        const near = (await again((sql) => sql.match(/FROM \((SELECT .* LIMIT 200)\) AS near ORDER BY /)![1]!)) as { id: string; distance: number }[];
        expect(near).toHaveLength(200);
        mixed += near.filter((row, at) => at && near[at - 1]!.distance > row.distance).length;
        const sorted = [...near].sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1));
        expect(hits).toEqual(sorted.slice(0, 100).map((row) => ({ _id: row.id, _score: 1 - row.distance })));
      }
      expect(mixed).toBeGreaterThan(0); // or this tests nothing
    });

    test("Postgres sorts them, and doesn't take the scan's word for it", async () => {
      const { again } = await searched(across());
      const plan = (await again((sql) => `EXPLAIN ${sql}`)).map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toMatch(/^ *(->  )?Sort /m);
      expect(plan).not.toContain("Presorted Key");
    });
  });

  test("never reads the whole table, with statistics or without", async () => {
    const filters: Filter[] = [
      { field: "owner", value: "huge" },
      { field: "owner", value: "few" },
      { field: "owner", value: null },
      { field: "meta.lang", value: "en" },
      { or: Array.from({ length: 60 }, (_, i) => ({ field: "owner", value: `o${i}` })) },
      { or: [{ field: "owner", value: "o1" }, { field: "meta.lang", value: "xx" }] },
    ];
    for (const analyzed of [false, true]) {
      // Without: as if the tables were new, or grew a lot since. Postgres then expects a single document in them.
      if (analyzed) await write("ANALYZE documents");
      else await write("DELETE FROM pg_statistic WHERE starelid = 'documents'::regclass");
      if (!analyzed) await write("UPDATE pg_class SET reltuples = 10, relpages = 1 WHERE oid = 'documents'::regclass");
      for (const name of ["docs", "own"]) {
        for (const filter of filters) {
          const list = await statements(() => search(filter, 10, vector(), name));
          await driver.read(async (tx) => {
            for (const { sql, params } of list) {
              if (!sql.includes("FROM documents")) {
                await tx.get(sql, params);
                continue;
              }
              const plan = (await tx.all(`EXPLAIN ${sql}`, params)).map((row) => row["QUERY PLAN"] as string).join("\n");
              const why = `${name} ${JSON.stringify(filter).slice(0, 80)} analyzed ${analyzed}\n${plan}`;
              expect(plan, why).not.toContain("Seq Scan");
              expect(plan, why).not.toContain("documents_by_creation_time");
              expect(plan, why).toMatch(sql.includes("AS near ORDER BY") ? new RegExp(`vx_${name}__near`) : name === "own" ? /cl_own__by_owner|vf_own__near/ : /vf_docs__near/);
              expect(plan, why).not.toContain("Presorted Key"); // nothing it takes to be in order already
              // Counting reads no documents, only their index.
              if (sql.includes("count(*)")) expect(plan, why).not.toContain("Filter: ");
            }
          });
        }
      }
    }
  }, 30_000);

  test("finds as many as there are, however few and far away", async () => {
    await write("ANALYZE documents"); // so that Postgres by itself would use the vector index
    // It passes 20,000 nearer documents first. Before, it stopped there, and all or most of these were missing.
    for (const limit of [5, 10, 15, 100]) {
      const query = vector();
      expect(await search({ field: "owner", value: "few" }, limit, query)).toHaveLength(Math.min(15, limit));
    }
    expect(await search({ field: "owner", value: "nobody" })).toEqual([]);
  });

  test("exactly the nearest, whatever the values: 300 random filters", async () => {
    const leaf = (): Filter => {
      if (random() < 0.7) return { field: "owner", value: pick([...VALUES, "few", "nobody"]) };
      return random() < 0.8 ? { field: "meta.lang", value: pick(["en", "de", null, 3, "xx"]) } : { field: pick(["owner", "meta.lang"]) };
    };
    const tree = (depth = 0): Filter => (random() < 0.65 || depth > 1 ? leaf() : { or: Array.from({ length: Math.floor(random() * 4) }, () => tree(depth + 1)) });
    let compared = 0;
    for (let i = 0; i < 300; i++) {
      const [filter, limit, query] = [tree(), pick([1, 10, 50, 256]), vector(pick([1, -1]))];
      let found: { _id: string; _score: number }[] = [];
      const list = await statements(async () => (found = await search(filter, limit, query)));
      const expected = nearest(query, limit, filter);
      const why = `${JSON.stringify(filter).slice(0, 200)} limit ${limit}`;
      expect(found.length, why).toBe(expected.length);
      if (byIndex(list) && !oneByOne(list)) continue; // the vector index is approximate
      compared++;
      found.forEach((hit, n) => expect(hit._score, why).toBeCloseTo(expected[n]!._score, 5));
      if (new Set(expected.map((hit) => hit._score.toFixed(6))).size === expected.length) expect(found.map((hit) => hit._id), why).toEqual(expected.map((hit) => hit._id));
    }
    expect(compared).toBeGreaterThan(150);
  }, 60_000);

  test("the vector index finds nearly all of the nearest", async () => {
    for (const limit of [10, 100, 256]) {
      let right = 0;
      for (let i = 0; i < 10; i++) {
        const query = vector();
        const expected = new Set(nearest(query, limit, { field: "owner", value: "huge" }).map((hit) => hit._id));
        const found = await search({ field: "owner", value: "huge" }, limit, query);
        expect(found).toHaveLength(limit);
        expect(found.map((hit) => hit._score)).toEqual(found.map((hit) => hit._score).sort((a, b) => b - a));
        right += found.filter((hit) => expected.has(hit._id)).length;
      }
      expect(right / (limit * 10), `limit ${limit}`).toBeGreaterThan(0.9);
    }
  }, 30_000);

  test("works with pgvector before 0.8, which can't continue a scan", async () => {
    const [was] = await driver.read((tx) => tx.all("SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'"));
    // Without the settings of 0.8, this one stops after a single round too.
    await write("UPDATE pg_extension SET extversion = '0.7.4' WHERE extname = 'vector'");
    try {
      const list = await statements(async () => {
        for (const owner of ["huge", "far", "few"]) expect(await search({ field: "owner", value: owner }, 15), owner).toHaveLength(15);
      });
      await driver.read(async (tx) => {
        const settings = () => tx.get("SELECT '[1]'::vector IS NULL AS loaded, current_setting('hnsw.iterative_scan', true) AS scan, current_setting('hnsw.max_scan_tuples', true) AS most");
        await settings(); // loads pgvector, which brings the settings
        const before = await settings();
        for (const { sql, params } of list.slice(0, 2)) await tx.get(sql, params);
        expect(await settings()).toEqual(before!);
      });
    } finally {
      await write("UPDATE pg_extension SET extversion = ? WHERE extname = 'vector'", [was!.version]);
    }
  });

  test("the settings end with the search", async () => {
    await Promise.all(Array.from({ length: 30 }, () => search({ field: "owner", value: "huge" })));
    const now = await Promise.all(
      Array.from({ length: 30 }, () => driver.read((tx) => tx.get("SELECT current_setting('enable_sort') || current_setting('enable_seqscan') || current_setting('jit') AS all"))),
    );
    expect(new Set(now.map((row) => row!.all))).toEqual(new Set(["ononon"]));
  });

  test("over 2,000 dimensions, without a vector index, reads only what matches", async () => {
    await fill("long", Array.from({ length: 30 }, (_, i) => ({ id: `long${i}`, owner: i % 3 ? "a" : "b", embedding: vector(1, 2001) })));
    const list = await statements(async () => expect(await search({ field: "owner", value: "b" }, 20, vector(1, 2001), "long")).toHaveLength(10));
    expect([byIndex(list), oneByOne(list)]).toEqual([false, true]);
  });

  test("values longer than an index can hold are written and found", async () => {
    const id = await runtime.runMutation("m:add", { table: "docs", doc: { owner: `${LONG}!`, embedding: vector() } });
    expect((await search({ field: "owner", value: `${LONG}!` })).map((hit) => hit._id)).toEqual([id as string]);
    await runtime.runMutation("m:remove", { id });
    expect(await search({ field: "owner", value: `${LONG}!` })).toEqual([]);
  });

  test("searches while documents come and go find every one that stays", async () => {
    const stay = await Promise.all(Array.from({ length: 12 }, () => runtime.runMutation("m:add", { table: "docs", doc: { owner: "busy", embedding: vector(-1) } })));
    let writing = true;
    const writes = (async () => {
      for (let i = 0; i < 60; i++) await runtime.runMutation("m:remove", { id: await runtime.runMutation("m:add", { table: "docs", doc: { owner: "busy", embedding: vector() } }) });
      writing = false;
    })();
    while (writing) {
      const found = new Set((await search({ field: "owner", value: "busy" }, 100)).map((hit) => hit._id));
      expect(stay.filter((id) => !found.has(id as string))).toEqual([]);
    }
    await writes;
    for (const id of stay) await runtime.runMutation("m:remove", { id });
  }, 30_000);

  test("right without its indexes, which an older version drops", async () => {
    await write('DROP INDEX "vf_docs__near.owner"');
    for (const [owner, count] of [["few", 15], ["huge", 20], ["nobody", 0]] as const) {
      // Without counting, which would read every document once more.
      const list = await statements(async () => expect(await search({ field: "owner", value: owner }, 20), owner).toHaveLength(count));
      expect(list.filter(({ sql }) => sql.includes("FROM documents"))).toHaveLength(1);
    }
    await write("DELETE FROM _indexes WHERE name = 'vf_docs__near.owner'");
    expect((await driver.write((tx) => applySchema(tx, driver.dialect, schema))).created).toEqual(["vf_docs__near.owner"]);
  });

  test("filters by _id and _creationTime, which get no index of their own", async () => {
    const found = async (filter: Filter) => (await search(filter, 50, vector(), "ids")).map((hit) => hit._id).sort();
    expect(await found({ field: "_id", value: "i7" })).toEqual(["i7"]);
    expect(await found({ or: [{ field: "_id", value: "i7" }, { field: "_id", value: "i8" }, { field: "owner", value: "nobody" }] })).toEqual(["i7", "i8"]);
    expect(await found({ field: "_creationTime", value: 1 })).toHaveLength(30);
    expect(await found({ field: "owner", value: "some" })).toHaveLength(30);
    expect(await found({ field: "_id", value: null })).toEqual([]);
  });

  test("one index for each filter field that the app has none for; they follow the schema", async () => {
    const names = (def: any, index = vectors()) => vectorFilterIndexes("t", def, { name: "near", ...index }).map((i) => i.name);
    expect(names(table())).toEqual(["vf_t__near.owner", "vf_t__near.meta.lang"]);
    expect(names(table().index("a", ["owner", "meta"]).index("b", ["meta", "owner"]))).toEqual(["vf_t__near.meta.lang"]);
    expect(names(table(), vectors(D, ["owner", "owner"]))).toEqual(["vf_t__near.owner"]);

    const change = (t: any) => alone((tx) => applySchema(tx, driver.dialect, defineSchema({ ...schema.tables, own: t })));
    const own = () => table().vectorIndex("near", vectors());
    // The app drops its own index: the filter needs one now.
    expect(await change(own())).toEqual({ created: ["vf_own__near.owner"], dropped: ["cl_own__by_owner"] });
    expect(await change(table().vectorIndex("near", vectors(D, ["owner"])))).toEqual({ created: [], dropped: ["vf_own__near.meta.lang"] });
    const both = await change(table()); // the database lists them in any order
    expect({ ...both, dropped: both.dropped.sort() }).toEqual({ created: [], dropped: ["vf_own__near.owner", "vx_own__near"] });
    expect((await change(schema.tables.own)).created.sort()).toEqual(["cl_own__by_owner", "vf_own__near.meta.lang", "vx_own__near"]);
  }, 30_000);
});

test("other databases get no such indexes", () => {
  expect([...wantedIndexes(sqliteDialect, schema).keys()].filter((name) => name.startsWith("vf_"))).toEqual([]);
});

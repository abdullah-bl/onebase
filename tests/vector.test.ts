import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vectorDistanceCos, vector32 } from "../src/engine/dialect";
import { defaultVectorMemory, openSqliteReader, SqliteDriver, type Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { scanVectors } from "../src/engine/vector-scan";
import { VectorTable } from "../src/engine/vectors";
import { action, defineSchema, defineTable, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const fields = { name: v.string(), kind: v.optional(v.string()), embedding: v.optional(v.array(v.number())) };
const plain = defineSchema({ foods: defineTable(fields) });
const schema = defineSchema({
  foods: defineTable(fields).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 3, filterFields: ["kind"] }),
});

const modules = {
  foods: {
    add: mutation({ args: fields, handler: (ctx, args) => ctx.db.insert("foods", args as any) }),
    setEmbedding: mutation({
      args: { id: v.string(), embedding: v.optional(v.array(v.number())) },
      handler: (ctx, { id, embedding }) => ctx.db.patch(id as any, { embedding }),
    }),
    remove: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.delete(id as any) }),
    similar: action({
      args: { vector: v.array(v.number()), limit: v.optional(v.number()), kinds: v.optional(v.array(v.string())) },
      handler: (ctx, { vector, limit, kinds }) =>
        ctx.vectorSearch("foods", "by_embedding", {
          vector,
          limit,
          filter: kinds ? (q) => (kinds.length === 1 ? q.eq("kind", kinds[0]) : q.or(...kinds.map((k) => q.eq("kind", k)))) : undefined,
        }),
    }),
    raw: action({
      args: { index: v.string(), query: v.any() },
      handler: (ctx, { index, query }) => (ctx as any).vectorSearch("foods", index, query),
    }),
  },
};

describe("vector functions for bun:sqlite", () => {
  test("store float32 vectors and measure cosine distance like libSQL", () => {
    const a = vector32("[1, 0, 0]");
    expect(a.byteLength).toBe(12);
    expect(vectorDistanceCos(a, vector32("[2, 0, 0]"))).toBeCloseTo(0);
    expect(vectorDistanceCos(a, vector32("[0, 3, 0]"))).toBeCloseTo(1);
    expect(vectorDistanceCos(a, vector32("[-1, 0, 0]"))).toBeCloseTo(2);
    expect(vectorDistanceCos(a, vector32("[0, 0, 0]"))).toBe(1);
    expect(vectorDistanceCos(a, vector32("[1, 0]"))).toBeNull();
    expect(() => vector32('["a", 1]')).toThrow();
  });
});

for (const D of DRIVERS) describe(`${D.name}: vector indexes`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-vector-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (name: string, embedding?: number[], kind = "fruit") =>
    runtime.runMutation("foods:add", { name, kind, ...(embedding ? { embedding } : {}) }) as Promise<string>;
  const similar = (args: { vector: number[]; limit?: number; kinds?: string[] }) =>
    runtime.runAction("foods:similar", args) as Promise<{ _id: string; _score: number }[]>;

  test("returns the nearest documents by cosine similarity, most similar first", async () => {
    const apple = await add("apple", [1, 0, 0]);
    const pear = await add("pear", [0.9, 0.1, 0]);
    const kale = await add("kale", [0, 1, 0]);
    const tar = await add("tar", [-1, 0, 0]);
    await add("unknown"); // no embedding: not indexed

    const results = await similar({ vector: [1, 0, 0] });
    expect(results.map((r) => r._id)).toEqual([apple, pear, kale, tar]);
    expect(results[0]!._score).toBeCloseTo(1, 5);
    expect(results[1]!._score).toBeCloseTo(0.9 / Math.sqrt(0.82), 5);
    expect(results[2]!._score).toBeCloseTo(0, 5);
    expect(results[3]!._score).toBeCloseTo(-1, 5);
    // Scale doesn't matter, only direction.
    expect((await similar({ vector: [5, 0, 0], limit: 1 })).map((r) => r._id)).toEqual([apple]);
  });

  test("limit defaults to 10", async () => {
    for (let i = 0; i < 12; i++) await add(`f${i}`, [1, i, 0]);
    expect(await similar({ vector: [1, 0, 0] })).toHaveLength(10);
    expect(await similar({ vector: [1, 0, 0], limit: 12 })).toHaveLength(12);
  });

  test("filters on filterFields with eq and or", async () => {
    const apple = await add("apple", [1, 0, 0], "fruit");
    const kale = await add("kale", [1, 0.2, 0], "vegetable");
    const ham = await add("ham", [1, 0.4, 0], "meat");

    expect((await similar({ vector: [1, 0, 0], kinds: ["vegetable"] })).map((r) => r._id)).toEqual([kale]);
    expect((await similar({ vector: [1, 0, 0], kinds: ["meat", "fruit"] })).map((r) => r._id)).toEqual([apple, ham]);
    expect(await similar({ vector: [1, 0, 0], kinds: ["fish"] })).toEqual([]);
  });

  test("follows inserts, edits and deletes", async () => {
    const a = await add("a", [1, 0, 0]);
    const b = await add("b", [0, 1, 0]);
    expect((await similar({ vector: [0, 1, 0], limit: 1 }))[0]!._id).toBe(b);

    await runtime.runMutation("foods:setEmbedding", { id: a, embedding: [0, 1, 0.01] });
    await runtime.runMutation("foods:setEmbedding", { id: b, embedding: [1, 0, 0] });
    expect((await similar({ vector: [0, 1, 0], limit: 1 }))[0]!._id).toBe(a);

    await runtime.runMutation("foods:setEmbedding", { id: a }); // removed from the index
    expect((await similar({ vector: [0, 1, 0] })).map((r) => r._id)).toEqual([b]);

    await runtime.runMutation("foods:remove", { id: b });
    expect(await similar({ vector: [0, 1, 0] })).toEqual([]);
  });

  test("rejects vectors of the wrong size when they're written", async () => {
    await expect(add("bad", [1, 2])).rejects.toThrow('"foods".embedding must be an array of 3 numbers for vector index "by_embedding", got an array of 2');
    expect(await similar({ vector: [1, 0, 0] })).toEqual([]);
  });

  test("explains mistakes", async () => {
    await add("apple", [1, 0, 0]);
    const raw = (index: string, query: unknown) => runtime.runAction("foods:raw", { index, query });
    await expect(raw("nope", { vector: [1, 0, 0] })).rejects.toThrow('Vector index "nope" doesn\'t exist on "foods". Available: by_embedding.');
    await expect(raw("by_embedding", { vector: [1, 0] })).rejects.toThrow("needs a vector of 3 numbers, got an array of 2");
    await expect(raw("by_embedding", { vector: [0, 0, 0] })).rejects.toThrow("all zeros");
    await expect(raw("by_embedding", { vector: [1, 0, 0], limit: 257 })).rejects.toThrow("limit must be a whole number from 1 to 256");
    await expect(runtime.runAction("foods:similar", { vector: [1, 0, 0] }).then(() => null)).resolves.toBeNull();
  });

  test("filters only on filterFields", async () => {
    const { Runtime } = await import("../src/engine/runtime");
    const bad = {
      foods: {
        byName: action({
          args: {},
          handler: (ctx) => ctx.vectorSearch("foods", "by_embedding", { vector: [1, 0, 0], filter: (q) => (q as any).eq("name", "apple") }),
        }),
      },
    };
    runtime.stop();
    runtime = new Runtime({ driver, schema, modules: bad, log: runtime.log });
    await runtime.init();
    await expect(runtime.runAction("foods:byName", {})).rejects.toThrow('"name" isn\'t a filter field of vector index "by_embedding" on "foods" (filterFields: kind)');
  });

  test("an index added later covers existing documents; removing it drops it", async () => {
    runtime.stop();
    await driver.close();
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema: plain, modules }));
    const old = await add("written before the index existed", [0, 0, 1]);
    await add("wrong size, left out", [0, 1]);
    runtime.stop();
    await driver.close();

    driver = D.make(dir);
    const { Runtime } = await import("../src/engine/runtime");
    runtime = new Runtime({ driver, schema, modules, log: runtime.log });
    const indexes = ["vx_foods__by_embedding", ...(D.name === "postgres" ? ["vf_foods__by_embedding.kind"] : [])];
    expect((await runtime.init()).created).toEqual(indexes);
    expect((await similar({ vector: [0, 0, 1] })).map((r) => r._id)).toEqual([old]);
    runtime.stop();

    runtime = new Runtime({ driver, schema: plain, modules, log: runtime.log });
    expect((await runtime.init()).dropped).toEqual(indexes);
  });
});

describe("vectorIndex() in schema.ts", () => {
  test("checks its config", () => {
    const t = () => defineTable(fields);
    expect(() => t().vectorIndex("x", { vectorField: "embedding", dimensions: 1 })).toThrow("dimensions must be a whole number from 2 to 4096");
    expect(() => t().vectorIndex("x", { vectorField: "embedding", dimensions: 4097 })).toThrow("from 2 to 4096");
    expect(() => t().vectorIndex("bad-name", { vectorField: "embedding", dimensions: 3 })).toThrow("Invalid vector index name");
    expect(() => (t() as any).vectorIndex("x", { dimensions: 3 })).toThrow("needs a vectorField");
    expect(() =>
      defineSchema({ foods: t().index("same", ["name"]).vectorIndex("same", { vectorField: "embedding", dimensions: 3 }) }),
    ).toThrow('two indexes named "same"');
  });
});

describe("sqlite: vector indexes in memory", () => {
  const DIMENSIONS = 5; // not a multiple of 4: rows are padded for SIMD
  const itemFields = { kind: v.optional(v.any()), other: v.optional(v.string()), meta: v.optional(v.any()), embedding: v.optional(v.array(v.number())) };
  const items = (filterFields: any[] = ["kind", "meta.tag"], dimensions = DIMENSIONS) =>
    defineSchema({ items: defineTable(itemFields).vectorIndex("by_embedding", { vectorField: "embedding", dimensions, filterFields }) });

  const itemModules = {
    items: {
      add: mutation({ args: itemFields, handler: (ctx, args) => ctx.db.insert("items", args as any) }),
      addMany: mutation({
        args: { docs: v.array(v.any()) },
        handler: async (ctx, { docs }) => {
          for (const doc of docs) await ctx.db.insert("items", doc);
        },
      }),
      addThenFail: mutation({
        args: itemFields,
        handler: async (ctx, args) => {
          await ctx.db.insert("items", args as any);
          throw new Error("no");
        },
      }),
      /** Keeps its own write when the mutation it calls fails. */
      addAfterFailure: mutation({
        args: itemFields,
        handler: async (ctx, args) => {
          await (ctx as any).runMutation("items:addThenFail", { ...args, other: "rolled back" }).catch(() => {});
          return ctx.db.insert("items", args as any);
        },
      }),
      setEmbedding: mutation({ args: { id: v.string(), embedding: v.array(v.number()) }, handler: (ctx, { id, embedding }) => ctx.db.patch(id as any, { embedding }) }),
      setKind: mutation({ args: { id: v.string(), kind: v.any() }, handler: (ctx, { id, kind }) => ctx.db.patch(id as any, { kind }) }),
      removeOne: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.delete(id as any) }),
      removeAll: mutation({
        args: { keep: v.number() },
        handler: async (ctx, { keep }) => {
          const docs = await ctx.db.query("items").collect();
          for (const doc of docs.slice(keep)) await ctx.db.delete(doc._id);
        },
      }),
      similar: action({
        args: { vector: v.array(v.number()), limit: v.optional(v.number()), field: v.optional(v.string()), values: v.optional(v.array(v.any())) },
        handler: (ctx, { vector, limit, field, values }) =>
          (ctx as any).vectorSearch("items", "by_embedding", {
            vector,
            limit,
            filter: values ? (q: any) => (values.length === 1 ? q.eq(field, values[0]) : q.or(...values.map((x: unknown) => q.eq(field, x)))) : undefined,
          }),
      }),
    },
  };

  let dir: string;
  const open: { driver: Driver; runtime: Runtime }[] = [];
  const memoryEnv = process.env.ONEBASE_VECTOR_MEMORY_MB;
  const workersEnv = process.env.ONEBASE_VECTOR_WORKERS;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "onebase-vector-"));
  });

  afterEach(async () => {
    if (memoryEnv === undefined) delete process.env.ONEBASE_VECTOR_MEMORY_MB;
    else process.env.ONEBASE_VECTOR_MEMORY_MB = memoryEnv;
    if (workersEnv === undefined) delete process.env.ONEBASE_VECTOR_WORKERS;
    else process.env.ONEBASE_VECTOR_WORKERS = workersEnv;
    await nextTurn();
    for (const { driver, runtime } of open.splice(0)) {
      runtime.stop();
      await driver.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Two drivers on one thread: a commit waiting for the next turn would block the other's writes, and this thread with them. */
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

  /** A runtime on the test's database; `memoryMb` sets ONEBASE_VECTOR_MEMORY_MB for its driver. */
  async function start(memoryMb?: string, schema = items()) {
    if (memoryMb === undefined) delete process.env.ONEBASE_VECTOR_MEMORY_MB;
    else process.env.ONEBASE_VECTOR_MEMORY_MB = memoryMb;
    const opened = await openRuntime(() => new SqliteDriver(join(dir, "db.sqlite")), { schema, modules: itemModules });
    open.push(opened);
    return { runtime: opened.runtime, driver: opened.driver as SqliteDriver };
  }

  /** Repeatable pseudo-random numbers from -0.5 to 0.5. */
  function randoms(seed: number) {
    let a = seed | 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
    };
  }
  const randomVector = (next: () => number, n = DIMENSIONS) => Array.from({ length: n }, next);
  const similar = (runtime: Runtime, args: { vector: number[]; limit?: number; field?: string; values?: unknown[] }) =>
    runtime.runAction("items:similar", args) as Promise<{ _id: string; _score: number }[]>;
  const ids = (results: { _id: string }[]) => results.map((r) => r._id);
  const axis = (i: number) => Array.from({ length: DIMENSIONS }, (_, j) => (j === i ? 1 : 0));
  /** A runtime whose vector searches all go to `count` workers, however small the index. */
  async function startWithWorkers(count = 2) {
    process.env.ONEBASE_VECTOR_WORKERS = String(count);
    const started = await start();
    driver(started).minWorkerFloats = 0;
    return started;
  }
  const driver = (started: { driver: SqliteDriver }) => started.driver.vectors!;
  const workersOf = (started: { driver: SqliteDriver }) => (driver(started) as any).workers;
  const cosine = (a: number[], b: number[]) => {
    let dot = 0;
    let x = 0;
    let y = 0;
    a.forEach((n, i) => {
      dot += n * b[i]!;
      x += n * n;
      y += b[i]! * b[i]!;
    });
    return dot / Math.sqrt(x * y);
  };

  for (const workers of [0, 2]) test(`ranks and filters exactly like SQL (${workers} workers)`, async () => {
    process.env.ONEBASE_VECTOR_WORKERS = String(workers);
    const started = await start();
    const { runtime, driver } = started;
    driver.vectors!.minWorkerFloats = 0;
    const next = randoms(7);
    const kinds = ["a", "b", 1, 2.5, true, false, null, undefined, ["x", 1], { y: 1 }, "1", '["x",1]'];
    const docs: Record<string, unknown>[] = [];
    for (let i = 0; i < 400; i++) {
      const kind = kinds[i % kinds.length];
      const tag = ["red", "blue", undefined][i % 3];
      docs.push({
        ...(kind === undefined ? {} : { kind }),
        ...(tag ? { meta: { tag } } : {}),
        // Same vectors (ties are ordered by id), an all-zero one, and a few without any.
        ...(i % 37 === 0 ? {} : { embedding: i % 50 === 1 ? [1, 2, 3, 4, 5] : i === 2 ? [0, 0, 0, 0, 0] : randomVector(next) }),
      });
    }
    await runtime.runMutation("items:addMany", { docs });

    const memoryMb = process.env.ONEBASE_VECTOR_MEMORY_MB;
    const { runtime: sql, driver: sqlDriver } = await start("0");
    process.env.ONEBASE_VECTOR_MEMORY_MB = memoryMb;
    expect(sqlDriver.vectors).toBeNull();
    expect(driver.vectors).not.toBeNull();

    const queries: { vector: number[]; limit?: number; field?: string; values?: unknown[] }[] = [
      { vector: [1, 2, 3, 4, 5], limit: 20 },
      { vector: randomVector(next), limit: 256 },
      { vector: randomVector(next), limit: 1 },
      { vector: randomVector(next) },
    ];
    for (const value of [...kinds.filter((k) => k !== undefined), 0, "c", [], {}]) queries.push({ vector: randomVector(next), limit: 40, field: "kind", values: [value] });
    queries.push({ vector: randomVector(next), limit: 40, field: "kind", values: ["a", 1, null] });
    queries.push({ vector: randomVector(next), limit: 40, field: "meta.tag", values: ["red"] });
    queries.push({ vector: randomVector(next), limit: 40, field: "meta.tag", values: [null] });

    for (const query of queries) {
      const memory = await similar(runtime, query);
      const expected = await similar(sql, query);
      expect(ids(memory)).toEqual(ids(expected));
      memory.forEach((r, i) => expect(r._score).toBeCloseTo(expected[i]!._score, 5));
    }
    expect(driver.vectors!.usedBytes).toBeGreaterThan(0);
    expect(workersOf(started) !== null).toBe(workers > 0);

    // More rows than the memory the workers first attached to.
    await nextTurn();
    await runtime.runMutation("items:addMany", { docs: Array.from({ length: 1000 }, () => ({ kind: "late", embedding: randomVector(next) })) });
    for (const query of [{ vector: [1, 2, 3, 4, 5], limit: 256 }, { vector: randomVector(next), limit: 100, field: "kind", values: ["late"] }]) {
      expect(ids(await similar(runtime, query))).toEqual(ids(await similar(sql, query)));
    }
  });

  test("small indexes don't start workers", async () => {
    process.env.ONEBASE_VECTOR_WORKERS = "2";
    const started = await start();
    await started.runtime.runMutation("items:add", { embedding: axis(0) });
    expect(await similar(started.runtime, { vector: axis(0) })).toHaveLength(1);
    expect(workersOf(started)).toBeNull();
  });

  test("no workers when asked for none", async () => {
    const started = await startWithWorkers(0);
    await started.runtime.runMutation("items:add", { embedding: axis(0) });
    expect(await similar(started.runtime, { vector: axis(0) })).toHaveLength(1);
    expect(workersOf(started)).toBeNull();
  });

  test("searches running while documents come and go never mix up documents", async () => {
    const started = await startWithWorkers(4);
    const { runtime } = started;
    const next = randoms(21);
    const vectors = new Map<string, number[]>();
    const add = async () => {
      const embedding = randomVector(next);
      const id = (await runtime.runMutation("items:add", { embedding })) as string;
      vectors.set(id, embedding);
      return { id, embedding };
    };
    for (let i = 0; i < 100; i++) await add();

    const seen: { vector: number[]; hits: { _id: string; _score: number }[] }[] = [];
    const search = async () => {
      const vector = randomVector(next);
      seen.push({ vector, hits: await similar(runtime, { vector, limit: 20 }) });
    };
    // Each sees its own write as soon as it's answered, and its delete too; deletes free slots for others to reuse.
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        for (let round = 0; round < 15; round++) {
          const { id, embedding } = await add();
          const [hits] = await Promise.all([similar(runtime, { vector: embedding, limit: 1 }), search(), search(), search()]);
          expect(hits[0]!._id).toBe(id);
          await runtime.runMutation("items:removeOne", { id });
          expect(ids(await similar(runtime, { vector: embedding, limit: 1 }))).not.toContain(id);
          await search();
        }
      }),
    );

    expect(seen.length).toBe(12 * 15 * 4);
    for (const { vector, hits } of seen) {
      expect(hits).toHaveLength(20);
      for (const hit of hits) expect(hit._score).toBeCloseTo(cosine(vector, vectors.get(hit._id)!), 4);
      for (let i = 1; i < hits.length; i++) expect(hits[i - 1]!._score).toBeGreaterThanOrEqual(hits[i]!._score);
    }
  });

  test("a search sees one version, and slots are reused only once nothing can see them", () => {
    const index = { name: "x", vectorField: "e", dimensions: 3, filterFields: [] };
    const table = new VectorTable(index, { left: 1 << 20 });
    const blob = (...x: number[]) => new Uint8Array(Float32Array.from(x).buffer);
    table.put("a", blob(1, 0, 0), []);
    table.publish();

    const reading = table.enter();
    table.put("a", blob(0, 1, 0), []); // moved away from the query
    table.put("b", blob(1, 0, 0), []);
    const scores = (version: number) => table.search(version, [1, 0, 0], 10, null).map((h) => [h._id, Math.round(h._score)]);
    expect(scores(reading)).toEqual([["a", 1]]); // nothing written since is visible yet
    expect(scores(table.current)).toEqual([["a", 1]]);
    table.publish();
    expect(scores(table.current)).toEqual([["b", 1], ["a", 0]]);
    expect(scores(reading)).toEqual([["a", 1]]); // still there for the search that started before

    // While that search runs, each change takes a new slot.
    const rows = () => (table as any).ids.length;
    for (let i = 0; i < 5; i++) {
      table.put("c", blob(0, 0, 1), []);
      table.publish();
    }
    const used = rows();
    expect(used).toBe(8);
    expect(scores(reading)).toEqual([["a", 1]]);

    // Once it's done they're free again.
    table.leave(reading);
    for (let i = 0; i < 20; i++) {
      table.put("c", blob(0, 0, 1), []);
      table.publish();
    }
    expect(rows()).toBe(used);
    expect(table.size).toBe(3);
    expect(table.search(table.current, [0, 0, 1], 10, null).map((h) => h._id)[0]).toBe("c");
  });

  test("searches carry on, correctly, if the workers die", async () => {
    const started = await startWithWorkers(2);
    const { runtime } = started;
    const next = randoms(31);
    await runtime.runMutation("items:addMany", { docs: Array.from({ length: 200 }, () => ({ embedding: randomVector(next) })) });
    const vector = randomVector(next);
    const expected = await similar(runtime, { vector, limit: 5 });
    expect(workersOf(started)).not.toBeNull();

    const errors: string[] = [];
    const original = console.error;
    console.error = (message: string) => void errors.push(message);
    try {
      const running = Array.from({ length: 8 }, () => similar(runtime, { vector, limit: 5 }));
      await Bun.sleep(0);
      for (const thread of workersOf(started).threads) thread.worker.terminate();
      for (const hits of await Promise.all(running)) expect(ids(hits)).toEqual(ids(expected));
      await Bun.sleep(20);
      expect(ids(await similar(runtime, { vector, limit: 5 }))).toEqual(ids(expected));
      expect(workersOf(started)).toBeNull();
    } finally {
      console.error = original;
    }
    expect(errors.join()).toContain("vector search workers stopped");
  });

  test("workers stop with the last idle index, and start again", async () => {
    const started = await startWithWorkers(2);
    await started.runtime.runMutation("items:add", { embedding: axis(0) });
    expect(await similar(started.runtime, { vector: axis(0) })).toHaveLength(1);
    expect(workersOf(started)).not.toBeNull();
    driver(started).evictIdle(Date.now() + 60 * 60 * 1000);
    expect(workersOf(started)).toBeNull();
    expect(await similar(started.runtime, { vector: axis(0) })).toHaveLength(1);
    expect(workersOf(started)).not.toBeNull();
  });

  test("closing waits for running searches", async () => {
    const started = await startWithWorkers(2);
    const { runtime, driver: db } = started;
    const next = randoms(41);
    await runtime.runMutation("items:addMany", { docs: Array.from({ length: 500 }, () => ({ embedding: randomVector(next) })) });
    await similar(runtime, { vector: axis(0) });
    const running = Array.from({ length: 16 }, () => similar(runtime, { vector: randomVector(next), limit: 3 }));
    await Bun.sleep(0);
    const { driver: same, runtime: rt } = open.pop()!;
    expect(same).toBe(db);
    rt.stop();
    await db.close();
    for (const hits of await Promise.all(running)) expect(hits).toHaveLength(3);
  });

  test("workers don't keep the process alive", async () => {
    const script = join(dir, "exits.ts");
    await Bun.write(
      script,
      `import { SqliteDriver } from ${JSON.stringify(join(import.meta.dir, "../src/engine/driver"))};
       const db = new SqliteDriver(${JSON.stringify(join(dir, "exit.sqlite"))});
       db.vectors.minWorkerFloats = 0;
       await db.write((tx) => tx.run('CREATE TABLE "ix" (doc_id TEXT PRIMARY KEY, vec BLOB NOT NULL) WITHOUT ROWID'));
       await db.write((tx) => tx.run('INSERT INTO "ix" VALUES (?, vector32(?))', ["a", "[1, 0, 0]"]));
       const index = { name: "x", vectorField: "e", dimensions: 3, filterFields: [] };
       const ranked = await db.read((tx) => db.dialect.rankVectors(tx, "ix", index, [1, 0, 0], 1, null));
       console.log((await ranked.results)[0]._id, db.vectors.workers !== null);`,
    );
    const child = Bun.spawn([process.execPath, script], { env: { ...process.env, ONEBASE_VECTOR_WORKERS: "2" }, stdout: "pipe", stderr: "inherit" });
    const code = await Promise.race([child.exited, Bun.sleep(4000).then(() => "still running")]);
    if (code === "still running") child.kill();
    expect(code).toBe(0);
    expect((await new Response(child.stdout).text()).trim()).toBe("a true");
  });

  test("scores the same without WebAssembly SIMD", () => {
    const next = randoms(11);
    const index = { name: "x", vectorField: "e", dimensions: 7, filterFields: ["kind"] };
    const simd = new VectorTable(index, { left: 1 << 24 }, true);
    const plainJs = new VectorTable(index, { left: 1 << 24 }, false);
    for (let i = 0; i < 300; i++) {
      const vec = new Uint8Array(Float32Array.from(i % 10 === 0 ? [1, 2, 3, 4, 5, 6, 7] : randomVector(next, 7)).buffer);
      for (const table of [simd, plainJs]) table.put(`id${String(i).padStart(3, "0")}`, vec, [i % 3]);
    }
    for (const table of [simd, plainJs]) {
      table.remove("id005");
      table.publish();
    }
    for (const filter of [null, { op: "eq" as const, field: "kind", value: 1 }]) {
      const query = randomVector(next, 7);
      const a = simd.search(simd.current, query, 50, filter);
      expect(a).toHaveLength(50);
      expect(ids(a)).not.toContain("id005");
      expect(ids(plainJs.search(plainJs.current, query, 50, filter))).toEqual(ids(a));
    }
  });

  test("never shows what was rolled back, even in a commit shared with other writes", async () => {
    const { runtime } = await start();
    const kept = (await runtime.runMutation("items:add", { other: "first", embedding: axis(0) })) as string;
    expect(ids(await similar(runtime, { vector: axis(0) }))).toEqual([kept]); // now in memory

    await expect(runtime.runMutation("items:addThenFail", { other: "failed", embedding: axis(0) })).rejects.toThrow("no");
    expect(ids(await similar(runtime, { vector: axis(0) }))).toEqual([kept]);

    const inner = (await runtime.runMutation("items:addAfterFailure", { other: "kept", embedding: axis(1) })) as string;
    expect(ids(await similar(runtime, { vector: axis(1), limit: 1 }))).toEqual([inner]);
    expect(await similar(runtime, { vector: axis(1) })).toHaveLength(2);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => runtime.runMutation(i % 2 ? "items:addThenFail" : "items:add", { other: "group", embedding: axis(2) })),
    );
    const added = results.flatMap((r) => (r.status === "fulfilled" ? [r.value as string] : []));
    expect(added).toHaveLength(10);
    const found = ids(await similar(runtime, { vector: axis(2), limit: 256 }));
    expect(found).toHaveLength(12);
    for (const id of [kept, inner, ...added]) expect(found).toContain(id);
  });

  test("follows changes to filter fields when the vector stays the same", async () => {
    const { runtime } = await start();
    const id = (await runtime.runMutation("items:add", { kind: "old", embedding: axis(0) })) as string;
    expect(ids(await similar(runtime, { vector: axis(0), field: "kind", values: ["old"] }))).toEqual([id]);
    await runtime.runMutation("items:setKind", { id, kind: "new" });
    expect(await similar(runtime, { vector: axis(0), field: "kind", values: ["old"] })).toEqual([]);
    expect(ids(await similar(runtime, { vector: axis(0), field: "kind", values: ["new"] }))).toEqual([id]);
  });

  test("catches up however far behind it fell, and keeps the log short", async () => {
    const { runtime, driver } = await start();
    await runtime.runMutation("items:add", { embedding: axis(0) });
    await similar(runtime, { vector: axis(0) });

    const next = randoms(3);
    for (let batch = 0; batch < 3; batch++) {
      await runtime.runMutation("items:addMany", { docs: Array.from({ length: 1500 }, () => ({ embedding: randomVector(next) })) });
    }
    const target = (await runtime.runMutation("items:add", { embedding: [1, 1, 1, 1, 1] })) as string;
    const rows = driver.writer.query("SELECT COUNT(*) AS n FROM _vector_log").get() as { n: number };
    expect(rows.n).toBe(4502); // as many as were written: far from the most it keeps

    const found = await similar(runtime, { vector: [1, 1, 1, 1, 1], limit: 256 });
    expect(found[0]!._id).toBe(target);
    expect(found).toHaveLength(256);
    await runtime.runMutation("items:removeAll", { keep: 1 });
    expect(await similar(runtime, { vector: axis(0), limit: 256 })).toHaveLength(1);
  });

  test("rebuilds when the index changes", async () => {
    const { runtime, driver } = await start();
    const id = (await runtime.runMutation("items:add", { kind: "k", other: "o", embedding: axis(0) })) as string;
    await similar(runtime, { vector: axis(0) });

    // The same side table, but a filter field the copy in memory doesn't hold.
    runtime.stop();
    const refiltered = new Runtime({ driver, schema: items(["other"]), modules: itemModules, log: quiet });
    await refiltered.init();
    expect(ids(await similar(refiltered, { vector: axis(0), field: "other", values: ["o"] }))).toEqual([id]);
    expect(await similar(refiltered, { vector: axis(0), field: "other", values: ["k"] })).toEqual([]);

    // Another size: the side table is rebuilt without this document.
    refiltered.stop();
    const resized = new Runtime({ driver, schema: items(["other"], 3), modules: itemModules, log: quiet });
    await resized.init();
    expect(await similar(resized, { vector: [1, 0, 0] })).toEqual([]);
    const added = (await resized.runMutation("items:add", { embedding: [1, 0, 0] })) as string;
    expect(ids(await similar(resized, { vector: [1, 0, 0] }))).toEqual([added]);
    resized.stop();
    open[0]!.runtime = resized;
  });

  test("leaves an index to SQL once it outgrows the memory budget", async () => {
    const { runtime, driver } = await start("0.001"); // about 1 KB: 21 rows of 12 floats
    const next = randoms(5);
    const docs = () => Array.from({ length: 20 }, () => ({ embedding: randomVector(next) }));
    await runtime.runMutation("items:addMany", { docs: docs() });
    expect(await similar(runtime, { vector: axis(0), limit: 256 })).toHaveLength(20);
    expect(driver.vectors!.usedBytes).toBeGreaterThan(0);

    // Past the budget while following writes, and on the next load.
    await runtime.runMutation("items:addMany", { docs: docs() });
    expect(await similar(runtime, { vector: axis(0), limit: 256 })).toHaveLength(40);
    expect(driver.vectors!.usedBytes).toBe(0);
    await runtime.runMutation("items:addMany", { docs: docs() });
    expect(await similar(runtime, { vector: axis(0), limit: 256 })).toHaveLength(60);
    expect(driver.vectors!.usedBytes).toBe(0);
  });

  test("gives memory back when idle, and when most of it is free", async () => {
    const { runtime, driver } = await start();
    const next = randoms(9);
    await runtime.runMutation("items:addMany", { docs: Array.from({ length: 1000 }, () => ({ embedding: randomVector(next) })) });
    await similar(runtime, { vector: axis(0) });
    const full = driver.vectors!.usedBytes;
    expect(full).toBeGreaterThan(0);

    driver.vectors!.evictIdle(); // used just now
    expect(driver.vectors!.usedBytes).toBe(full);
    driver.vectors!.evictIdle(Date.now() + 60 * 60 * 1000);
    expect(driver.vectors!.usedBytes).toBe(0);
    expect(await similar(runtime, { vector: axis(0) })).toHaveLength(10);
    expect(driver.vectors!.usedBytes).toBe(full);

    await runtime.runMutation("items:removeAll", { keep: 10 });
    expect(await similar(runtime, { vector: axis(0), limit: 256 })).toHaveLength(10);
    expect(driver.vectors!.usedBytes).toBeLessThan(full / 4);
    await driver.maintain();
  });

  test("picks up where it left off after a restart", async () => {
    const first = await start();
    const id = (await first.runtime.runMutation("items:add", { embedding: axis(0) })) as string;
    await similar(first.runtime, { vector: axis(0) });
    const { driver, runtime } = open.pop()!;
    runtime.stop();
    await driver.close();

    const second = await start();
    expect(ids(await similar(second.runtime, { vector: axis(0) }))).toEqual([id]);
    const added = (await second.runtime.runMutation("items:add", { embedding: axis(1) })) as string;
    expect(ids(await similar(second.runtime, { vector: axis(1), limit: 1 }))).toEqual([added]);
  });

  // ---------- Loading beside other reads ----------

  type Apart = NonNullable<SqliteDriver["vectors"]>["apart"];
  /** Lets `each` see (and hold up, or fail) every statement of what's read apart. */
  function watchApart(db: SqliteDriver, each: (sql: string) => unknown) {
    const apart = db.vectors!.apart!;
    db.vectors!.apart = ((fn) =>
      apart((tx) =>
        fn({
          all: async (sql, params) => (await each(sql), tx.all(sql, params)),
          get: async (sql, params) => (await each(sql), tx.get(sql, params)),
          run: async (sql, params) => (await each(sql), tx.run(sql, params)),
        }),
      )) as Apart;
  }
  const isPage = (sql: string) => sql.includes("ORDER BY v.doc_id LIMIT");
  /** Holds up loading at its `at`th page until open() is called. */
  function gate(db: SqliteDriver, at = 2) {
    let open!: () => void;
    let arrived!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const seen = { pages: 0, open, reached };
    watchApart(db, (sql) => {
      if (!isPage(sql) || ++seen.pages !== at) return;
      arrived();
      return opened;
    });
    return seen;
  }
  const addRandom = async (runtime: Runtime, count: number, next: () => number, extra: Record<string, unknown> = {}) => {
    for (let left = count; left > 0; left -= 500) {
      await runtime.runMutation("items:addMany", { docs: Array.from({ length: Math.min(left, 500) }, () => ({ ...extra, embedding: randomVector(next) })) });
    }
  };
  const target = [1, 1, 1, 1, 1];

  test("while an index loads, other reads carry on, searches share the one load, and what's written meanwhile is found", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 1000, randoms(51));
    const gone = (await runtime.runMutation("items:add", { embedding: target })) as string;
    const moved = (await runtime.runMutation("items:add", { kind: "before", embedding: target })) as string;
    const load = gate(driver);

    const searches = [similar(runtime, { vector: target, limit: 5 }), similar(runtime, { vector: target, limit: 5 })];
    await load.reached;
    // The read queue is free: this would never finish otherwise.
    expect(await driver.read((tx) => tx.get("SELECT COUNT(*) AS n FROM documents WHERE tbl = 'items'"))).toEqual({ n: 1002 });
    await runtime.runMutation("items:removeOne", { id: gone });
    await runtime.runMutation("items:setKind", { id: moved, kind: "after" });
    const late = (await runtime.runMutation("items:add", { embedding: target })) as string;
    searches.push(similar(runtime, { vector: target, limit: 5 }));
    const filtered = similar(runtime, { vector: target, field: "kind", values: ["after"] });
    const old = similar(runtime, { vector: target, field: "kind", values: ["before"] });
    load.open();

    for (const hits of await Promise.all(searches)) {
      expect(ids(hits).slice(0, 2)).toEqual([moved, late].sort());
      expect(ids(hits)).not.toContain(gone);
    }
    expect(ids(await filtered)).toEqual([moved]);
    expect(await old).toEqual([]);
    expect(load.pages).toBe(Math.floor(1002 / 256) + 1); // one load for all of them
  });

  test("falling far behind means catching up, not loading everything again", async () => {
    const { runtime, driver } = await start();
    const next = randoms(52);
    await addRandom(runtime, 5000, next);
    await similar(runtime, { vector: target });
    let pages = 0;
    watchApart(driver, (sql) => void (isPage(sql) && pages++));

    await addRandom(runtime, 2000, next);
    const added = (await runtime.runMutation("items:add", { embedding: target })) as string;
    expect(ids(await similar(runtime, { vector: target, limit: 1 }))).toEqual([added]);
    expect(pages).toBe(0);
    // As much again as it holds: quicker to load.
    await addRandom(runtime, 5000, next);
    await runtime.runMutation("items:removeOne", { id: added });
    expect(ids(await similar(runtime, { vector: target, limit: 256 }))).not.toContain(added);
    expect(pages).toBeGreaterThan(0);
  });

  test("the log of changes stays bounded, and an index further behind than it reaches is loaded again", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 300, randoms(53));
    await similar(runtime, { vector: target });
    const last = (await runtime.runMutation("items:add", { embedding: target })) as string;
    // As another index's writes would.
    for (let i = 0; i < 53; i++) {
      await driver.write(async (tx) => {
        for (let j = 0; j < 1000; j++) await driver.vectors!.log(tx, "x", [{ name: "another" }]);
      });
    }
    const { n } = driver.writer.query("SELECT COUNT(*) AS n FROM _vector_log").get() as { n: number };
    expect(n).toBeGreaterThanOrEqual(50_000);
    expect(n).toBeLessThanOrEqual(51_024);
    expect(ids(await similar(runtime, { vector: target, limit: 1 }))).toEqual([last]);
  });

  test("a load that fails fails the searches waiting for it, and the next one starts over", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 1000, randoms(54));
    let failing = true;
    let pages = 0;
    watchApart(driver, (sql) => {
      if (failing && isPage(sql) && ++pages === 3) throw new Error("disk I/O error");
    });
    const results = await Promise.allSettled([similar(runtime, { vector: target }), similar(runtime, { vector: target })]);
    expect(results.map((r) => r.status === "rejected" && String(r.reason))).toEqual(Array(2).fill(expect.stringContaining("disk I/O error")));
    expect(driver.vectors!.usedBytes).toBe(0);
    failing = false;
    expect(await similar(runtime, { vector: target })).toHaveLength(10);
  });

  test("an index that turns out too big while loading is left to SQL", async () => {
    const { runtime, driver } = await start("0.02"); // about 400 rows
    await addRandom(runtime, 1000, randoms(55));
    const added = (await runtime.runMutation("items:add", { embedding: target })) as string;
    let pages = 0;
    watchApart(driver, (sql) => void (isPage(sql) && pages++));
    const both = await Promise.all([similar(runtime, { vector: target, limit: 256 }), similar(runtime, { vector: target, limit: 256 })]);
    for (const hits of both) {
      expect(hits).toHaveLength(256);
      expect(hits[0]!._id).toBe(added);
    }
    expect(driver.vectors!.usedBytes).toBe(0);
    const tried = pages;
    expect(tried).toBeGreaterThan(0);
    await similar(runtime, { vector: target });
    expect(pages).toBe(tried); // not tried again for every search
  });

  test("closing while an index loads doesn't wait for all of it", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 3000, randoms(56));
    const load = gate(driver);
    const search = similar(runtime, { vector: target }).then(() => "answered", () => "refused");
    await load.reached;
    open.pop();
    runtime.stop();
    const closed = driver.close();
    load.open();
    await closed;
    expect(await search).toBe("refused");
    expect(load.pages).toBeLessThan(6); // of 12
    expect(driver.vectors!.usedBytes).toBe(0);
  });

  test("a deploy that changes the index while it loads", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 1000, randoms(57), { other: "o" });
    const id = (await runtime.runMutation("items:add", { other: "mine", embedding: target })) as string;

    // Other filter fields: the same side table.
    const first = gate(driver);
    const old = similar(runtime, { vector: target, limit: 1 });
    await first.reached;
    runtime.stop();
    const refiltered = new Runtime({ driver, schema: items(["other"]), modules: itemModules, log: quiet });
    await refiltered.init();
    const filtered = similar(refiltered, { vector: target, field: "other", values: ["mine"] });
    first.open();
    expect(ids(await filtered)).toEqual([id]);
    expect(ids(await old)).toEqual([id]);

    // Another size: the side table is made again, without any of these documents.
    driver.vectors!.evictIdle(Date.now() + 60 * 60 * 1000);
    const second = gate(driver);
    const before = similar(refiltered, { vector: target, limit: 1 }).then(() => "settled", () => "settled");
    await second.reached;
    refiltered.stop();
    const resized = new Runtime({ driver, schema: items(["other"], 3), modules: itemModules, log: quiet });
    await resized.init();
    const empty = similar(resized, { vector: [1, 0, 0] });
    second.open();
    expect(await empty).toEqual([]);
    expect(await before).toBe("settled");
    const added = (await resized.runMutation("items:add", { embedding: [1, 0, 0] })) as string;
    expect(ids(await similar(resized, { vector: [1, 0, 0] }))).toEqual([added]);
    resized.stop();
    open[0]!.runtime = resized;
  });

  test("a loaded index isn't used if the side table is made again before a search gets to it", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 1000, randoms(61));
    const load = gate(driver);
    const search = similar(runtime, { vector: target });
    await load.reached;
    let release!: () => void;
    const queue = driver.read(() => new Promise<void>((resolve) => (release = resolve))); // the search's next turn has to wait
    load.open();
    const filling = [...(driver.vectors as any).filling.values()];
    await filling[0].done;
    expect(filling[0].state).toBe("ready");
    driver.writer.run("BEGIN; DROP TABLE vx_items__by_embedding; CREATE TABLE vx_items__by_embedding (doc_id TEXT PRIMARY KEY, vec BLOB NOT NULL) WITHOUT ROWID; COMMIT");
    release();
    await queue;
    expect(await search).toEqual([]);
  });

  test("a search never waits forever for an index that keeps being given up", async () => {
    const { runtime, driver } = await start();
    await addRandom(runtime, 1000, randoms(58));
    let started = 0;
    watchApart(driver, (sql) => {
      if (!isPage(sql)) return;
      // Any change of the schema makes it start over.
      if (++started < 100) driver.writer.run(`CREATE TABLE extra_${started} (x)`);
    });
    expect(await similar(runtime, { vector: target })).toHaveLength(10);
    expect(started).toBeLessThan(100);
  });

  test("in-memory databases have nothing to load apart", async () => {
    const opened = await openRuntime(() => new SqliteDriver(":memory:"), { schema: items(), modules: itemModules });
    open.push(opened);
    expect((opened.driver as SqliteDriver).vectors!.apart).toBeNull();
    await addRandom(opened.runtime, 1000, randoms(59));
    const added = (await opened.runtime.runMutation("items:add", { embedding: target })) as string;
    expect(ids(await similar(opened.runtime, { vector: target, limit: 1 }))).toEqual([added]);
  });

  test("searches are right whatever happens around a load", async () => {
    process.env.ONEBASE_VECTOR_WORKERS = "2";
    const { runtime, driver } = await start();
    driver.vectors!.minWorkerFloats = 0;
    const next = randoms(Number(process.env.VECTOR_FUZZ_SEED ?? 60));
    const upTo = (n: number) => Math.floor((next() + 0.5) * n);
    let pages = 0;
    watchApart(driver, async (sql) => {
      if (isPage(sql)) pages++;
      for (let turns = upTo(4); turns > 0; turns--) await nextTurn(); // so that more happens meanwhile
    });
    await addRandom(runtime, 1500, next);

    // Everything each document of kind "p" has been, and from when until when: times are ticks of a counter.
    type Version = { score: number; from: number; to: number };
    let now = 0;
    const query = randomVector(next);
    const history = new Map<string, Version[]>();
    /** A write is seen by searches asked for once it's answered, and may be from when it's sent. */
    const write = async (id: string | null, embedding: number[] | null, run: () => Promise<unknown>) => {
      const sent = now++;
      const made = (await run()) as string;
      const done = now++;
      const versions = history.get(id ?? made) ?? [];
      const last = versions[versions.length - 1];
      if (last && last.to === Infinity) last.to = done; // no search asked for later may show it
      if (embedding) versions.push({ score: cosine(query, embedding), from: sent, to: Infinity });
      history.set(id ?? made, versions);
      (versions as any).settled = done; // from here on, its last version must be shown
    };
    const busy = new Set<string>();
    const wrong: string[] = [];
    let searched = 0;
    const search = async () => {
      const asked = now++;
      const must = [...history].filter(([, versions]) => versions[versions.length - 1]?.to === Infinity && (versions as any).settled < asked).map(([id]) => id);
      const hits = await similar(runtime, { vector: query, limit: 256, field: "kind", values: ["p"] });
      const end = now++;
      searched++;
      await nextTurn(); // writes that this search saw have been answered by now, and are in the history
      const found = new Map(hits.map((h) => [h._id, h._score]));
      for (const id of must) {
        const { settled } = history.get(id) as any;
        if (settled < asked && !busy.has(id) && !found.has(id)) wrong.push(`missed ${id}`);
      }
      for (const [id, score] of found) {
        const versions = history.get(id);
        if (!versions || busy.has(id)) continue; // its last write isn't answered yet
        if (!versions.some((v) => Math.abs(v.score - score) < 1e-4 && v.from < end && v.to > asked)) wrong.push(`${id} as it wasn't then`);
      }
    };

    const pick = () => [...history.keys()].filter((id) => !busy.has(id) && history.get(id)!.at(-1)?.to === Infinity)[upTo(40)];
    const alone = async (id: string, run: () => Promise<void>) => {
      busy.add(id);
      await run();
      busy.delete(id);
    };
    const step = async () => {
      const dice = upTo(100);
      const id = pick();
      const embedding = randomVector(next);
      if (dice < 40) await search();
      else if (dice < 60 || !id) {
        if (history.size < 200) await write(null, embedding, () => runtime.runMutation("items:add", { kind: "p", embedding }));
      } else if (dice < 72) await alone(id, () => write(id, embedding, () => runtime.runMutation("items:setEmbedding", { id, embedding })));
      else if (dice < 80) await alone(id, () => write(id, null, () => runtime.runMutation("items:setKind", { id, kind: "q" })));
      else if (dice < 88) await alone(id, () => write(id, null, () => runtime.runMutation("items:removeOne", { id })));
      else if (dice < 93) await addRandom(runtime, 100 + upTo(500), next); // falls behind
      else if (dice < 98) await driver.read(async () => driver.vectors!.evictIdle(Date.now() + 60 * 60 * 1000)); // loads again
      else driver.writer.inTransaction || driver.writer.run(`CREATE TABLE IF NOT EXISTS extra_${now} (x)`); // as a deploy would
    };
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let i = 0; i < 60; i++) await step();
    }));
    await search();
    expect(wrong).toEqual([]);
    expect(searched).toBeGreaterThan(100);
    expect(pages).toBeGreaterThan(20);

    // And the whole index is what SQL says it is.
    const { runtime: sql } = await start("0");
    for (let i = 0; i < 5; i++) {
      const vector = randomVector(next);
      expect(ids(await similar(runtime, { vector, limit: 256 }))).toEqual(ids(await similar(sql, { vector, limit: 256 })));
    }
  }, 60_000);

  /** A runtime whose indexes don't fit in memory, so that all but small ones are searched in the file. */
  const startInFile = (schema = items()) => {
    delete process.env.ONEBASE_VECTOR_WORKERS;
    return start("0", schema);
  };
  /** One that runs every search in SQL, on this thread. */
  const startSql = async (schema = items()) => {
    process.env.ONEBASE_VECTOR_WORKERS = "0";
    const started = await start("0", schema);
    expect(started.driver.scanner).toBeNull();
    return started;
  };
  /** The SQL a driver's queued reads run on this thread. */
  const watchReads = (driver: SqliteDriver) => {
    const seen: string[] = [];
    const read = driver.read.bind(driver);
    driver.read = ((fn: any) =>
      read((tx) => fn({ all: (sql: string, p: any) => (seen.push(sql), tx.all(sql, p)), get: (sql: string, p: any) => (seen.push(sql), tx.get(sql, p)), run: tx.run }))) as any;
    return seen;
  };

  for (const indexed of [false, true]) test(`an index that isn't in memory gives exactly SQL's answers${indexed ? ", with an index on the filter field" : ""}`, async () => {
    const schema = defineSchema({
      items: indexed
        ? defineTable(itemFields).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: DIMENSIONS, filterFields: ["kind", "meta.tag"] }).index("by_kind", ["kind"])
        : defineTable(itemFields).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: DIMENSIONS, filterFields: ["kind", "meta.tag"] }),
    });
    const { runtime, driver } = await startInFile(schema);
    const next = randoms(71);
    const kinds = ["a", "b", 1, 2.5, true, false, null, undefined, ["x", 1], { y: 1 }, "1", '["x",1]'];
    const docs = Array.from({ length: 900 }, (_, i) => ({
      ...(kinds[i % kinds.length] === undefined ? {} : { kind: kinds[i % kinds.length] }),
      ...(i % 3 ? { meta: { tag: ["red", "blue"][i % 2] } } : {}),
      // Equal distances, and vectors that point the same way, are ordered by id; one is all zeros.
      ...(i % 37 === 0 ? {} : { embedding: i % 10 === 1 ? [1, 2, 3, 4, 5] : i % 50 === 2 ? [2, 4, 6, 8, 10] : i === 3 ? [0, 0, 0, 0, 0] : randomVector(next) }),
    }));
    await runtime.runMutation("items:addMany", { docs });
    await nextTurn();
    const { runtime: sql } = await startSql(schema);
    const runs = spyOn(driver.scanner!, "run");
    const queries: { vector: number[]; limit?: number; field?: string; values?: unknown[] }[] = [
      { vector: [1, 2, 3, 4, 5], limit: 20 },
      { vector: [-1, -2, -3, -4, -5], limit: 256 },
      { vector: randomVector(next), limit: 1 },
      { vector: randomVector(next) },
      { vector: randomVector(next), limit: 40, field: "kind", values: ["a", 1, null] },
      { vector: randomVector(next), limit: 40, field: "meta.tag", values: ["red"] },
      { vector: randomVector(next), limit: 256, field: "meta.tag", values: [null] },
    ];
    for (const value of [...kinds.filter((k) => k !== undefined), 0, "c", [], {}]) {
      queries.push({ vector: randomVector(next), limit: 40, field: "kind", values: [value] }, { vector: [1, 2, 3, 4, 5], limit: 5, field: "kind", values: [value] });
    }
    // Scores too, to the last bit.
    for (const query of queries) expect(await similar(runtime, query)).toEqual(await similar(sql, query));
    expect(runs).toHaveBeenCalledTimes(queries.length);
  });

  test("searching an index that isn't in memory leaves the server's thread alone", async () => {
    const { runtime, driver } = await startInFile();
    await addRandom(runtime, 1000, randoms(72));
    const seen = watchReads(driver);
    expect(await similar(runtime, { vector: axis(0), limit: 5, field: "kind", values: ["a"] })).toBeArray();
    // This thread only looks whether the index is worth a worker: it never compares or fetches vectors.
    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) expect(sql).not.toMatch(/vector_distance_cos|SELECT .*vec|json_extract/);
  });

  test("a small index is searched right here", async () => {
    const { runtime, driver } = await startInFile();
    await addRandom(runtime, 200, randoms(79));
    expect(await similar(runtime, { vector: axis(0) })).toHaveLength(10);
    expect(driver.scanner!.started).toBe(false);
  });

  test("a filter most documents match looks at few of them", async () => {
    const { runtime, driver } = await startInFile();
    const next = randoms(73);
    await runtime.runMutation("items:addMany", { docs: Array.from({ length: 1000 }, (_, i) => ({ kind: i % 2 ? "a" : "b", embedding: randomVector(next) })) });
    const name = (driver.writer.query("SELECT name FROM sqlite_master WHERE name LIKE 'vx%'").get() as { name: string }).name;
    const db = openSqliteReader(join(dir, "db.sqlite"));
    let looked = 0;
    const watched = {
      prepare: (sql: string) => db.prepare(sql),
      query: (sql: string) => {
        const statement = db.query(sql);
        return { iterate: (...p: any[]) => statement.iterate(...p), get: (...p: any[]) => (looked++, statement.get(...p)) };
      },
    } as any;
    const filter = { from: `"${name}" JOIN documents ON documents.id = "${name}".doc_id`, where: "tbl = 'items' AND json_extract(doc, '$.kind') = ?", params: ["a"] };
    const found = scanVectors(watched, { name, vector: axis(0), limit: 10, filter }, () => false)!;
    expect(found.hits).toHaveLength(10);
    expect(found.read).toBe(1000);
    expect(looked).toBeLessThan(100);
    expect(scanVectors(watched, { name, vector: axis(0), limit: 10, filter }, () => true)).toBeNull(); // told to stop
    expect(scanVectors(watched, { name, vector: [1, 2, 3], limit: 10, filter: null }, () => false)).toBeNull(); // made again with other dimensions
    db.close();
  });

  test("searches of an index that isn't in memory see every write before them, and the log doesn't pile up", async () => {
    const { runtime, driver } = await startInFile();
    const next = randoms(74);
    await addRandom(runtime, 2000, next);
    let on = true;
    const writing = (async () => {
      for (let round = 0; on; round++) {
        // Adding forever would make each search slower the slower the machine is.
        if (round < 100) await addRandom(runtime, 20, next);
        else await runtime.runMutation("items:removeOne", { id: (await runtime.runMutation("items:add", { kind: "other", embedding: randomVector(next) })) as string });
        await nextTurn();
      }
    })();
    // Always more searches waiting than running, some filtered, each looking for what was just written.
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        for (let n = 0; n < 10; n++) {
          const embedding = randomVector(next);
          const id = (await runtime.runMutation("items:add", { kind: "mine", embedding })) as string;
          const [hit] = await similar(runtime, { vector: embedding, limit: 1, ...(i % 2 ? { field: "kind", values: ["mine"] } : {}) });
          expect(hit!._id).toBe(id);
          await runtime.runMutation("items:removeOne", { id });
          expect(ids(await similar(runtime, { vector: embedding, limit: 1 }))).not.toContain(id);
        }
      }),
    );
    on = false;
    await writing;
    // Once nothing reads, a checkpoint gets everything: no search left its snapshot open.
    await nextTurn();
    const { log, checkpointed } = driver.writer.query("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number };
    expect(checkpointed).toBe(log);
  }, 30_000);

  test("an index goes to the file when it outgrows its memory, and back once it's small enough", async () => {
    const { runtime, driver } = await start("0.03"); // about 650 rows of 12 floats
    const next = randoms(75);
    const search = () => similar(runtime, { vector: axis(0), limit: 256 });
    await addRandom(runtime, 500, next);
    await search();
    expect(driver.vectors!.usedBytes).toBeGreaterThan(0);

    await addRandom(runtime, 600, next);
    expect(await search()).toHaveLength(256);
    expect(driver.vectors!.usedBytes).toBe(0);
    const scans = spyOn(driver.scanner!, "run");
    expect(await search()).toHaveLength(256);
    expect(scans).toHaveBeenCalledTimes(1);

    await runtime.runMutation("items:removeAll", { keep: 300 });
    const inFile = await search(); // notices how small it is now
    expect(scans).toHaveBeenCalledTimes(2);
    const inMemory = await search();
    expect(scans).toHaveBeenCalledTimes(2);
    expect(ids(inMemory)).toEqual(ids(inFile));
    expect(driver.vectors!.usedBytes).toBeGreaterThan(0);
  });

  test("a deploy that changes or removes the index while it's searched in the file", async () => {
    const { runtime, driver } = await startInFile();
    const next = randoms(76);
    await addRandom(runtime, 1000, next);
    const run = driver.scanner!.run.bind(driver.scanner!);
    let change: (() => void) | null = () => driver.writer.run(`DROP TABLE "${name}"`);
    const name = (driver.writer.query("SELECT name FROM sqlite_master WHERE name LIKE 'vx%'").get() as { name: string }).name;
    driver.scanner!.run = (scan) => {
      change?.(); // after the search was planned, before the worker starts reading
      change = null;
      return run(scan);
    };
    await expect(similar(runtime, { vector: axis(0) })).rejects.toThrow(/no such table/);

    driver.writer.run(`CREATE TABLE "${name}" (doc_id TEXT PRIMARY KEY, vec BLOB NOT NULL) WITHOUT ROWID`);
    const fill = (dimensions: number) => () => {
      driver.writer.run(`DELETE FROM "${name}"`);
      const insert = driver.writer.query(`INSERT INTO "${name}" SELECT id, vector32(?) FROM documents WHERE tbl = 'items' AND id = ?`);
      const all = driver.writer.query("SELECT id FROM documents WHERE tbl = 'items'").all() as { id: string }[];
      driver.writer.transaction(() => all.forEach(({ id }) => insert.run(JSON.stringify(randomVector(next, dimensions)), id)))();
    };
    fill(3)();
    change = fill(DIMENSIONS);
    expect(await similar(runtime, { vector: axis(0) })).toHaveLength(10);
  });

  test("without its worker, an index that isn't in memory is searched in SQL", async () => {
    const { runtime, driver } = await startInFile();
    const next = randoms(77);
    await addRandom(runtime, 1000, next);
    const vector = randomVector(next);
    const expected = await similar(runtime, { vector });
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: string) => void errors.push(message);
    try {
      const running = Array.from({ length: 4 }, () => similar(runtime, { vector }));
      await nextTurn();
      (driver.scanner as any).worker.terminate();
      for (const hits of await Promise.all(running)) expect(hits).toEqual(expected);
      await Bun.sleep(20);
      expect(driver.scanner!.usable).toBe(false);
      expect(await similar(runtime, { vector })).toEqual(expected);
    } finally {
      console.error = original;
    }
    expect(errors.join()).toContain("the vector search worker stopped");
  });

  test("closing gives up searches in the file, and leaves nothing open", async () => {
    const { runtime, driver } = await startInFile();
    await addRandom(runtime, 5000, randoms(78));
    await similar(runtime, { vector: axis(0) });
    const running = Array.from({ length: 5 }, () => similar(runtime, { vector: axis(1), field: "kind", values: ["nothing"] }).catch(() => null));
    await Bun.sleep(1);
    open.pop();
    runtime.stop();
    await driver.close();
    await Promise.all(running);
    expect(driver.scanner!.started).toBe(false);
    expect(existsSync(join(dir, "db.sqlite-wal"))).toBe(false); // the last connection to close removes it
  });

  test("by default indexes leave memory for the rest of a small server", async () => {
    const { driver } = await start();
    expect(driver.vectors!.maxBytes).toBe(defaultVectorMemory() * 2 ** 20);
    expect([16_384, 2240, 1024, 512, 200].map((mb) => defaultVectorMemory(mb * 2 ** 20))).toEqual([2048, 2048, 832, 320, 50]);
  });
});

// A deploy that adds a search or vector index to a table with documents fills it before its transaction, a few
// documents at a time, while the old code goes on reading and writing. The finished index has to be the one that
// would have been built in one go, whatever was written meanwhile, and nothing may be left of one that wasn't finished.

import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { bundleProject } from "../src/deploy";
import { vector32 } from "../src/engine/dialect";
import { SqliteDriver } from "../src/engine/driver";
import { batchSql, type IndexBuild } from "../src/engine/index-build";
import type { Runtime } from "../src/engine/runtime";
import { importBundle } from "../src/project";
import { openRuntime, quiet } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-index-build-"));
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TITLE = `.searchIndex("by_title", { searchField: "title" })`;
const BODY = `.searchIndex("by_body", { searchField: "meta.body" })`;
const OLD_VECTOR = `.vectorIndex("by_vec", { vectorField: "old", dimensions: 3 })`;
const VECTOR = (dimensions: number) => `.vectorIndex("by_vec", { vectorField: "vec", dimensions: ${dimensions} })`;

let projects = 0;
/** A deployment whose notes have these indexes (and whose `n` is this). */
async function bundle(indexes: string, n = "v.optional(v.any())"): Promise<string> {
  const dir = join(root, `project${projects++}`, "onebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server";
     import { v } from "onebase/values";
     export default defineSchema({
       notes: defineTable({ title: v.optional(v.any()), meta: v.optional(v.any()), vec: v.optional(v.any()), old: v.optional(v.any()), n: ${n} })${indexes},
       other: defineTable({ title: v.string() }).searchIndex("by_title", { searchField: "title" }),
     });`,
  );
  writeFileSync(
    join(dir, "notes.ts"),
    `import { action, mutation, query } from "onebase/server";
     import { v } from "onebase/values";
     const any = { args: v.any() };
     /** Several writes in one mutation. With \`fail\`, none of them stays. */
     export const write = mutation({ args: { ops: v.array(v.any()), fail: v.optional(v.boolean()) }, handler: async (ctx: any, { ops, fail }) => {
       const ids = [];
       for (const [op, id, doc] of ops) {
         if (op === "insert") ids.push(await ctx.db.insert("notes", doc));
         else if (op === "delete") await ctx.db.delete(id);
         else await ctx.db[op](id, doc);
       }
       if (fail) throw new Error("undone");
       return ids;
     } });
     export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).length });
     export const search = query({ args: { index: v.string(), field: v.string(), q: v.string() }, handler: async (ctx: any, { index, field, q }) =>
       (await ctx.db.query("notes").withSearchIndex(index, (s: any) => s.search(field, q)).take(1000)).map((n: any) => n._id) });
     export const nearest = action({ args: { vector: v.array(v.number()) }, handler: (ctx: any, { vector }) => ctx.vectorSearch("notes", "by_vec", { vector, limit: 256 }) });`,
  );
  return (await bundleProject(dir)).code;
}

let databases = 0;
async function open(path?: string) {
  const dir = path ?? join(root, `db${databases++}`);
  mkdirSync(dir, { recursive: true });
  const { driver, runtime } = await openRuntime(() => new SqliteDriver(`${dir}/db.sqlite`), {
    schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, queryWorkers: 0,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    runtime.stop();
    await driver.close();
  };
  cleanup.push(close);
  return { dir, runtime, driver: driver as SqliteDriver, close };
}

/** A small generator, so a failure can be repeated from its seed. */
function random(seed: number) {
  let s = seed;
  const pick = (n: number) => (s = (s * 48271) % 2147483647) % n;
  const words = "red green blue deploy index café naïve über 漢字 search a the vector build wait".split(" ");
  const text = () => Array.from({ length: pick(12) }, () => words[pick(words.length)]).join(" ");
  const vector = (d: number) => Array.from({ length: d }, () => pick(2000) / 1000 - 1 + 0.0001);
  return { pick, text, vector };
}

/** A document: each field may be missing, of another type, or of another size. */
function note({ pick, text, vector }: ReturnType<typeof random>) {
  const doc: Record<string, unknown> = {};
  if (pick(5)) doc.title = pick(8) ? text() : pick(9);
  if (pick(5)) doc.meta = pick(8) ? { body: pick(8) ? text() : null } : text();
  if (pick(3) === 0) doc.old = vector(3);
  if (pick(3)) doc.vec = [vector(4), vector(4), vector(4), vector(3), "none"][pick(5)];
  return doc;
}

const insert = (runtime: Runtime, docs: Record<string, unknown>[]) =>
  runtime.runMutation("notes:write", { ops: docs.map((d) => ["insert", null, d]) }, { settle: "none" }) as Promise<string[]>;

/** Every index of the file, compared with one built now, from the documents, by the statements that are recorded for it. */
function expectSoundIndexes(path: string, expected: string[]) {
  const db = new Database(path);
  try {
    db.function("vector32", { deterministic: true }, vector32);
    const indexes = db.query("SELECT name, def FROM _indexes ORDER BY name").all() as { name: string; def: string }[];
    expect(indexes.map((i) => i.name)).toEqual([...expected, "sx_other__by_title"].sort());
    expect(leftovers(db)).toEqual([]);
    for (const { name, def } of indexes) {
      const search = name.startsWith("sx_");
      for (const sql of def.replaceAll(`"${name}"`, `"fresh_${name}"`).split(";\n")) db.run(sql);
      const rows = (table: string) => db.query(search ? `SELECT s.doc_id, x.text FROM "${table}" x LEFT JOIN _search_ids s ON s.rid = x.rowid ORDER BY s.doc_id` : `SELECT doc_id, hex(vec) AS vec FROM "${table}" ORDER BY doc_id`).all();
      expect(rows(name)).toEqual(rows(`fresh_${name}`));
      if (!search) continue;
      db.run(`INSERT INTO "${name}" ("${name}") VALUES ('integrity-check')`);
      // The ranks depend on how many documents and words there are, also of those that no search returns.
      for (const q of ["red", "cafe", "deploy OR index", "漢字", "uber wait"]) {
        const found = (table: string) => db.query(`SELECT rowid, rank FROM "${table}" WHERE "${table}" MATCH ? ORDER BY rank, rowid`).all(q);
        expect(found(name)).toEqual(found(`fresh_${name}`));
      }
    }
    // Two documents never share a row id, and none in use belongs to a document that's gone.
    expect(db.query("SELECT COUNT(*) AS n FROM _search_ids s JOIN \"sx_other__by_title\" x ON x.rowid = s.rid LEFT JOIN documents d ON d.id = s.doc_id WHERE d.id IS NULL").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
}

const leftovers = (db: Database) => db.query("SELECT name FROM sqlite_master WHERE name LIKE 'building%'").all();

/**
 * Deploys `code`, and calls `between` after every batch (with how many there were), before the next one.
 * Also reports what each write transaction of the deploy did.
 */
async function deployWatched(runtime: Runtime, driver: SqliteDriver, code: string, between: (batch: number) => unknown = () => {}) {
  const transactions: string[][] = [];
  const write = driver.write;
  let batches = 0;
  driver.write = (async (fn: any, onCommitted?: any) => {
    const statements: string[] = [];
    const result = await write.call(driver, (tx) => fn({ ...tx, run: (sql: string, params?: unknown[]) => (statements.push(sql), tx.run(sql, params)) }), onCommitted);
    const batch = statements.some((s) => s.startsWith(`INSERT INTO "building_`) && s.includes("SELECT"));
    if (batch || statements.some((s) => s.includes("_indexes"))) transactions.push(statements);
    if (batch) await between(++batches);
    return result;
  }) as SqliteDriver["write"];
  try {
    return { result: await runtime.deploy({ code }), transactions, batches };
  } finally {
    driver.write = write;
  }
}

describe("an index a deploy adds to a table with documents", () => {
  for (const seed of [1, 2, 3, 4]) {
    test(`is the same as one built in one go, whatever is written meanwhile (seed ${seed})`, async () => {
      const r = random(seed);
      const { runtime, driver, dir, close } = await open();
      // Of the old code's indexes, one stays, and one is of another field from now on, under the same name.
      const [before, after] = seed % 2 ? [TITLE + OLD_VECTOR, TITLE + BODY + VECTOR(4)] : ["", BODY + VECTOR(4)];
      await runtime.deploy({ code: await bundle(before) });
      let ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push(...(await insert(runtime, Array.from({ length: 700 }, () => note(r)))));
      let undone = 0;
      const { result, batches } = await deployWatched(runtime, driver, await bundle(after), async (batch) => {
        for (let i = 0; i < 12; i++) {
          const ops: unknown[] = [];
          const gone = new Set<string>();
          for (let n = 1 + r.pick(4); n > 0; n--) {
            // Mostly near where the build is: documents that just had their turn, and those that come next.
            const at = r.pick(3) ? r.pick(ids.length) : Math.min(ids.length - 1, batch * 30 + r.pick(60));
            const id = ids[at]!;
            const op = ["insert", "patch", "patch", "replace", "delete"][r.pick(5)]!;
            if (gone.has(id)) continue;
            if (op === "delete") gone.add(id);
            ops.push([op, op === "insert" ? null : id, op === "delete" ? null : note(r)]);
          }
          const fail = r.pick(6) === 0;
          const writing = runtime.runMutation("notes:write", { ops, ...(fail ? { fail } : {}) }, { settle: "none" }) as Promise<string[]>;
          if (fail) await expect(writing).rejects.toThrow("undone"), undone++;
          else {
            const made = await writing;
            ids = [...ids.filter((id) => !gone.has(id)), ...made];
          }
        }
      });
      expect(batches).toBeGreaterThanOrEqual(5);
      expect(undone).toBeGreaterThan(0);
      expect(result.indexes.created).toEqual(["sx_notes__by_body", "vx_notes__by_vec"]);
      // And from here on the new code keeps it in step.
      const more = await insert(runtime, Array.from({ length: 20 }, () => ({ ...note(r), vec: r.vector(4) })));
      await runtime.runMutation("notes:write", { ops: [["delete", more[0], null], ["patch", more[1], { meta: { body: "red deploy" } }]] });
      expect((await runtime.runQuery("notes:count", {})).value).toBe(ids.length + 19);
      expect((await runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "red deploy" })).value).toContain(more[1]!);
      const nearest = (await runtime.runAction("notes:nearest", { vector: [1, 0, 0, 0] })) as { _id: string }[];
      expect(nearest.length).toBeGreaterThan(50);
      expect(nearest.map((n) => n._id)).not.toContain(more[0]!);
      await close();
      expectSoundIndexes(`${dir}/db.sqlite`, ["sx_notes__by_body", "vx_notes__by_vec", ...(before ? ["sx_notes__by_title"] : [])]);
    }, 60_000);
  }

  test("is read from the documents a batch at a time, never in the deploy's own transaction", async () => {
    const { runtime, driver } = await open();
    await runtime.deploy({ code: await bundle("") });
    await insert(runtime, Array.from({ length: 3000 }, (_, i) => ({ meta: { body: `note ${i}` }, vec: [i, 1, 1] })));
    let answered = 0;
    const { transactions, batches } = await deployWatched(runtime, driver, await bundle(BODY + VECTOR(3)), async () => {
      // The old code answers, and doesn't know the index yet.
      await expect(runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "note" })).rejects.toThrow("doesn't exist");
      expect((await runtime.runQuery("notes:count", {})).value).toBe(3000);
      answered++;
    });
    expect(batches).toBeGreaterThanOrEqual(6); // at most 1,000 documents each, and two indexes
    expect(answered).toBe(batches);
    const last = transactions.at(-1)!;
    expect(last.filter((s) => s.includes("ALTER TABLE"))).toHaveLength(2);
    expect(last.filter((s) => s.includes("FROM documents"))).toEqual([]);
  }, 60_000);

  test("is left to the transaction for a small table", async () => {
    const { runtime, driver } = await open();
    await runtime.deploy({ code: await bundle("") });
    await insert(runtime, Array.from({ length: 200 }, (_, i) => ({ meta: { body: `note ${i}` } })));
    const { batches, transactions } = await deployWatched(runtime, driver, await bundle(BODY));
    expect(batches).toBe(0);
    expect(transactions).toHaveLength(1);
    expect((await runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "note" })).value).toHaveLength(200);
  }, 60_000);

  test("isn't built again by a restart", async () => {
    const { runtime, dir, close } = await open();
    await runtime.deploy({ code: await bundle("") });
    await insert(runtime, Array.from({ length: 500 }, (_, i) => ({ meta: { body: `note ${i}` } })));
    await runtime.deploy({ code: await bundle(BODY) });
    await close();
    const driver = new SqliteDriver(`${dir}/db.sqlite`);
    const again = await openRuntime(() => driver, { schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, queryWorkers: 0 });
    cleanup.push(() => driver.close(), () => again.runtime.stop());
    expect(await again.runtime.init()).toEqual({ created: [], dropped: [] });
    expect((await again.runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "note" })).value).toHaveLength(500);
  }, 60_000);

  test("and the batches find their documents through the index by creation time", async () => {
    const { runtime, driver } = await open();
    await runtime.deploy({ code: await bundle("") });
    await insert(runtime, Array.from({ length: 500 }, (_, i) => ({ meta: { body: `note ${i}` }, vec: [i, 1, 1] })));
    let plans: string[][] = [];
    await deployWatched(runtime, driver, await bundle(BODY + VECTOR(3)), () => {
      const builds = (runtime as any).indexBuilds.current as IndexBuild[];
      plans = builds.flatMap(batchSql).map((sql) => {
        const plan = driver.writer.prepare(`EXPLAIN QUERY PLAN ${sql}`);
        try {
          return (plan.all(0, "", 9e15, "") as { detail: string }[]).map((r) => r.detail);
        } finally {
          plan.finalize();
        }
      });
    });
    expect(plans).toHaveLength(3);
    for (const plan of plans) {
      expect(plan[0]).toMatch(/^SEARCH \w+ USING INDEX documents_by_creation_time \(tbl=\? AND \(ct,id\)>\(\?,\?\) AND \(ct,id\)<\(\?,\?\)\)/);
      expect(plan.filter((line) => line.startsWith("SCAN") && !line.includes("VIRTUAL TABLE INDEX"))).toEqual([]);
    }
  }, 60_000);
});

describe("a deploy that doesn't get to the end", () => {
  const seeded = async (indexes = TITLE) => {
    const app = await open();
    await app.runtime.deploy({ code: await bundle(indexes) });
    const ids = await insert(app.runtime, Array.from({ length: 1500 }, (_, i) => ({ title: `title ${i}`, meta: { body: `note ${i}` }, vec: [i, 1, 1], n: 1 })));
    return { ...app, ids };
  };

  test("leaves nothing behind when a document written meanwhile doesn't fit", async () => {
    const { runtime, driver, dir, ids, close } = await seeded();
    const code = await bundle(TITLE + BODY + VECTOR(3), "v.number()");
    const failing = deployWatched(runtime, driver, code, (batch) => batch === 3 && runtime.runMutation("notes:write", { ops: [["patch", ids[0], { n: "text" }]] }));
    await expect(failing).rejects.toThrow("doesn't match 1 existing document");
    expect(leftovers(driver.writer)).toEqual([]);
    // The old code goes on as before, with its own index.
    await runtime.runMutation("notes:write", { ops: [["patch", ids[0], { n: 2, title: "unique" }], ["delete", ids[1], null]] });
    expect((await runtime.runQuery("notes:search", { index: "by_title", field: "title", q: "unique" })).value).toEqual([ids[0]!]);
    // And the next try starts over.
    await runtime.deploy({ code });
    await close();
    expectSoundIndexes(`${dir}/db.sqlite`, ["sx_notes__by_title", "sx_notes__by_body", "vx_notes__by_vec"]);
  }, 60_000);

  test("notices a document that stopped fitting among many written meanwhile", async () => {
    const { runtime, driver, ids } = await seeded();
    const failing = deployWatched(runtime, driver, await bundle(BODY, "v.number()"), (batch) =>
      batch === 2 && runtime.runMutation("notes:write", { ops: ids.slice(0, 900).map((id, i) => ["patch", id, { n: i === 450 ? "text" : 3 }]) }),
    );
    await expect(failing).rejects.toThrow("doesn't match 1 existing document");
    expect(leftovers(driver.writer)).toEqual([]);
  }, 60_000);

  test("leaves nothing behind when a batch fails, and writes go on", async () => {
    const { runtime, driver, dir, ids, close } = await seeded("");
    const failing = deployWatched(runtime, driver, await bundle(BODY), (batch) => {
      if (batch === 2) throw new Error("disk trouble");
      return runtime.runMutation("notes:write", { ops: [["delete", ids[batch], null]] });
    });
    await expect(failing).rejects.toThrow("disk trouble");
    expect(leftovers(driver.writer)).toEqual([]);
    await runtime.runMutation("notes:write", { ops: [["patch", ids[5], { meta: { body: "changed" } }]] });
    await runtime.deploy({ code: await bundle(BODY) });
    expect((await runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "changed" })).value).toEqual([ids[5]!]);
    await close();
    expectSoundIndexes(`${dir}/db.sqlite`, ["sx_notes__by_body"]);
  }, 60_000);

  test("starts over after the server was killed in the middle", async () => {
    const { runtime, driver, dir, ids } = await seeded();
    const copies: string[] = [];
    // Between two transactions, the files on disk are what a killed process would leave.
    await deployWatched(runtime, driver, await bundle(TITLE + BODY + VECTOR(3)), async (batch) => {
      await runtime.runMutation("notes:write", { ops: [["patch", ids[batch], { meta: { body: `changed ${batch}` } }], ["delete", ids[batch + 100], null]] });
      const copy = `${dir}-killed${batch}`;
      mkdirSync(copy);
      for (const file of ["db.sqlite", "db.sqlite-wal"]) if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(copy, file));
      copies.push(copy);
    });
    expect(copies.length).toBeGreaterThanOrEqual(4);
    for (const [i, copy] of [copies[0]!, copies[copies.length >> 1]!, copies.at(-1)!].entries()) {
      const before = new Database(join(copy, "db.sqlite"));
      expect(leftovers(before).length).toBeGreaterThan(0);
      before.close();
      const app = await open(copy);
      expect(leftovers(app.driver.writer)).toEqual([]);
      // The old code runs. What it writes now was in none of the batches.
      await expect(app.runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "changed" })).rejects.toThrow("doesn't exist");
      await app.runtime.runMutation("notes:write", { ops: [["patch", ids[1], { meta: { body: "after the restart" } }], ["delete", ids[700 + i], null]] });
      await app.runtime.deploy({ code: await bundle(TITLE + BODY + VECTOR(3)) });
      expect((await app.runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "restart" })).value).toEqual([ids[1]!]);
      await app.close();
      expectSoundIndexes(join(copy, "db.sqlite"), ["sx_notes__by_title", "sx_notes__by_body", "vx_notes__by_vec"]);
    }
  }, 60_000);

  test("is given up when the server is told to stop", async () => {
    const { runtime, driver } = await seeded();
    const stopped = deployWatched(runtime, driver, await bundle(BODY), (batch) => batch === 2 && void runtime.drain(0));
    await expect(stopped).rejects.toThrow("shutting down");
    expect(leftovers(driver.writer)).toEqual([]);
  }, 60_000);
});

test("two deploys at once: the second waits, and builds only what the first didn't", async () => {
  const { runtime, driver, dir, close } = await open();
  await runtime.deploy({ code: await bundle("") });
  await insert(runtime, Array.from({ length: 1500 }, (_, i) => ({ title: `title ${i}`, meta: { body: `note ${i}` } })));
  const [one, two] = [await bundle(BODY), await bundle(TITLE + BODY)];
  let second: ReturnType<Runtime["deploy"]> | undefined;
  await deployWatched(runtime, driver, one, () => void (second ??= runtime.deploy({ code: two })));
  expect((await second!).indexes).toEqual({ created: ["sx_notes__by_title"], dropped: [] });
  await close();
  expectSoundIndexes(`${dir}/db.sqlite`, ["sx_notes__by_title", "sx_notes__by_body"]);
}, 60_000);

test("a rollback builds the indexes of the code it goes back to", async () => {
  const { runtime, driver, dir, close } = await open();
  await runtime.deploy({ code: await bundle(BODY) });
  await runtime.deploy({ code: await bundle("") });
  await insert(runtime, Array.from({ length: 1500 }, (_, i) => ({ meta: { body: `note ${i}` } })));
  const write = driver.write;
  let built = 0;
  driver.write = ((fn: any, onCommitted?: any) => write.call(driver, (tx) => fn({ ...tx, run: (sql: string, params?: unknown[]) => (sql.startsWith(`INSERT INTO "building_`) && built++, tx.run(sql, params)) }), onCommitted)) as SqliteDriver["write"];
  await runtime.rollback();
  driver.write = write;
  expect(built).toBeGreaterThan(1);
  await close();
  expectSoundIndexes(`${dir}/db.sqlite`, ["sx_notes__by_body"]);
}, 60_000);

test("over HTTP: queries and writes are answered while the deploy waits for its index", async () => {
  const dataDir = join(root, "http");
  const app = await startApp({ schema: null, modules: {}, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, adminKey: "test-key-test-key-test-key" } as any);
  Object.assign(app.runtime, { log: quiet });
  cleanup.push(() => app.close());
  await app.runtime.deploy({ code: await bundle("") });
  await insert(app.runtime, Array.from({ length: 2000 }, (_, i) => ({ meta: { body: `note ${i}` } })));
  const url = `http://127.0.0.1:${app.server.port}`;
  const call = async (kind: string, path: string, args: unknown) =>
    ((await (await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, args }) })).json()) as { status: string }).status;
  const during: string[] = [];
  const { batches } = await deployWatched(app.runtime, app.driver as SqliteDriver, await bundle(BODY), async () => {
    during.push(await call("query", "notes:count", {}), await call("mutation", "notes:write", { ops: [["insert", null, { meta: { body: "note" } }]] }));
  });
  expect(during).toEqual(Array(batches * 2).fill("success"));
  expect((await app.runtime.runQuery("notes:search", { index: "by_body", field: "meta.body", q: "note" })).value).toHaveLength(1000);
  expect((await app.runtime.runQuery("notes:count", {})).value).toBe(2000 + batches);
}, 60_000);

// A deploy that changes the schema on Postgres: documents are checked and indexes built before its
// transaction, so nobody's writes wait for that. Runs when TEST_POSTGRES_URL is set.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleProject } from "../src/deploy";
import { PostgresDriver, type Exec } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { importBundle } from "../src/project";
import { defineSchema, defineTable } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet } from "./helpers";

const url = process.env.TEST_POSTGRES_URL;
const root = mkdtempSync(join(tmpdir(), "onebase-postgres-deploy-"));
const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let projects = 0;
async function bundle(note: string, indexes = ""): Promise<string> {
  const dir = join(root, `project${projects++}`, "onebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server";\nimport { v } from "onebase/values";\nexport default defineSchema({ items: defineTable({ note: ${note}, n: v.number() })${indexes} });`,
  );
  writeFileSync(
    join(dir, "items.ts"),
    `import { mutation, query } from "onebase/server";\nimport { v } from "onebase/values";
     export const add = mutation({ args: { note: v.any() }, handler: (ctx, { note }) => ctx.db.insert("items", { note, n: 1 }) });
     export const code = query({ args: {}, handler: () => ${JSON.stringify(note + indexes)} });`,
  );
  return (await bundleProject(dir)).code;
}

const INDEX = '.index("by_n", ["n"])';
const SEARCH = '.searchIndex("search_note", { searchField: "note" })';

describe.skipIf(!url)("postgres: a deploy that changes the schema", () => {
  /** A server with 1,500 documents and code that accepts any note. */
  async function start() {
    const opts = { schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0 };
    const { driver, runtime } = await openRuntime(() => new PostgresDriver(url!), opts);
    cleanup.push(() => driver.close(), () => runtime.stop());
    await driver.write((tx) => tx.run(`INSERT INTO documents (id, tbl, ct, doc) SELECT 'i' || i, 'items', i, jsonb_build_object('note', 'word' || i, 'n', i) FROM generate_series(1, 1500) i`));
    await runtime.deploy({ code: await bundle("v.any()") });
    return { driver: driver as PostgresDriver, runtime };
  }
  async function second() {
    const driver = new PostgresDriver(url!);
    const runtime = new Runtime({ driver, schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, log: quiet });
    await runtime.init();
    cleanup.push(() => driver.close(), () => runtime.stop());
    return { driver, runtime };
  }
  /** Somebody else's connection to the database. */
  async function connection() {
    const sql = new Bun.SQL(url!, { max: 1 });
    const conn = await sql.reserve();
    const close = () => sql.close({ timeout: 0 });
    cleanup.push(close);
    return { run: (query: string, params: unknown[] = []) => conn.unsafe(query, params), close };
  }
  const all = (driver: PostgresDriver, sql: string, params: unknown[] = []) => driver.read((tx) => tx.all(sql, params));
  /** Every index on the documents besides onebase's own two, and whether it can be used. */
  const indexes = async (driver: PostgresDriver) =>
    Object.fromEntries(
      (
        await all(
          driver,
          `SELECT c.relname, i.indisvalid AND i.indisready AS ok FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE i.indrelid = 'documents'::regclass AND c.relname NOT IN ('documents_pkey', 'documents_by_creation_time') ORDER BY 1`,
        )
      ).map((r) => [r.relname, r.ok]),
    );
  const codeOf = async (runtime: Runtime) => (await runtime.runQuery("items:code", {})).value;
  /** Records the statements of every write transaction, and of the connections outside of them. */
  function record(driver: PostgresDriver) {
    const inside: string[] = [];
    const outside: string[] = [];
    const tap = <T extends Exec>(tx: T, into: string[]): T => {
      const note = (fn: Exec["all"]) => (sql: string, params?: unknown[]) => (into.push(sql), fn(sql, params));
      return { ...tx, all: note(tx.all), get: note(tx.get as any) as any, run: note(tx.run as any) as any };
    };
    const { write, connect } = driver;
    driver.write = (fn) => write.call(driver, (tx) => fn(tap(tx, inside))) as any;
    (driver as any).connect = async () => tap(await connect!(), outside);
    return { inside, outside };
  }

  test("neither reads every document nor creates an index in its transaction", async () => {
    const { driver, runtime } = await start();
    const { inside, outside } = record(driver);
    const result = await runtime.deploy({ code: await bundle("v.string()", INDEX + SEARCH) });
    expect(result.indexes.created.sort()).toEqual(["cl_items__by_n", "sx_items__search_note"]);
    expect(inside.filter((sql) => /CREATE INDEX|SELECT id, ct, doc FROM documents/.test(sql))).toEqual([]);
    expect(inside.filter((sql) => sql.startsWith("ALTER INDEX")).length).toBe(2);
    expect(outside.filter((sql) => sql.startsWith("CREATE INDEX CONCURRENTLY")).length).toBe(2);
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true, sx_items__search_note: true });
    // The same definitions as a transaction would have made, so nothing is built again at the next start.
    outside.length = 0;
    await second();
    await runtime.deploy({ code: await bundle("v.string()", INDEX + SEARCH) });
    expect(outside).toEqual([]);
  });

  test("replaces an index and drops one that's no longer declared", async () => {
    const { driver, runtime } = await start();
    await runtime.deploy({ code: await bundle("v.any()", INDEX + SEARCH) });
    const def = async () => (await all(driver, "SELECT pg_get_indexdef('cl_items__by_n'::regclass) AS def"))[0]!.def;
    const before = await def();
    const { indexes: changed } = await runtime.deploy({ code: await bundle("v.any()", INDEX.replace('["n"]', '["note"]')) });
    expect(changed).toEqual({ created: ["cl_items__by_n"], dropped: ["cl_items__by_n", "sx_items__search_note"] });
    expect(await def()).toBe(before.replace("'n'", "'note'"));
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true });
  });

  test("a dry run checks the documents and leaves no index", async () => {
    const { driver, runtime } = await start();
    const { inside, outside } = record(driver);
    const dry = (note: unknown) => {
      const schema = defineSchema({ items: defineTable({ note, n: v.number() } as any).index("by_n", ["n"]) });
      return runtime.deploy({ code: "never run", dryRun: true, schema: JSON.stringify(schema), functions: 2 });
    };
    expect((await dry(v.string())).dryRun).toBe(true);
    await expect(dry(v.number())).rejects.toThrow("schema.ts doesn't match 1500 existing documents");
    expect([...inside, ...outside]).toEqual([]);
    expect(await indexes(driver)).toEqual({});
  });

  test("leaves a small database to the transaction", async () => {
    const { driver, runtime } = await start();
    await driver.write((tx) => tx.run("DELETE FROM documents WHERE ct > 100"));
    const { inside, outside } = record(driver);
    await runtime.deploy({ code: await bundle("v.any()", INDEX) });
    expect(inside.some((sql) => sql.startsWith("CREATE INDEX"))).toBe(true);
    expect(outside.some((sql) => sql.startsWith("CREATE INDEX"))).toBe(false);
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true });
  });

  test("leaves it to the transaction on a Postgres that can't do it safely", async () => {
    const { driver, runtime } = await start();
    (runtime as any).indexes.canBuild = async () => false; // before 14.4
    const { inside, outside } = record(driver);
    await runtime.deploy({ code: await bundle("v.string()", INDEX) });
    expect(inside.some((sql) => sql.startsWith("CREATE INDEX"))).toBe(true);
    expect(outside.some((sql) => /^(CREATE|DROP) INDEX/.test(sql))).toBe(false);
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true });
  });

  test("works with a driver that has no connections of its own", async () => {
    const { driver } = await start();
    const own = Object.assign(new PostgresDriver(url!), { connect: undefined });
    const other = new Runtime({ driver: own, schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, log: quiet });
    cleanup.push(() => own.close(), () => other.stop());
    await other.init();
    await other.deploy({ code: await bundle("v.string()", INDEX) });
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true });
  });

  describe("is refused, and changes nothing, when a document that doesn't fit is written", () => {
    async function refused(during: (b: Runtime, driver: PostgresDriver) => Promise<unknown>, when: "check" | "build", indexesToo = INDEX) {
      const { driver, runtime } = await start();
      const b = await second();
      let done = false;
      const once = async () => {
        if (!done) await during(b.runtime, b.driver);
        done = true;
      };
      if (when === "check") {
        // Right after the last documents were read.
        const checkTable = (runtime as any).checkTable;
        (runtime as any).checkTable = async (...args: unknown[]) => {
          await checkTable.apply(runtime, args);
          await once();
        };
      } else {
        const changes = (runtime as any).indexes;
        const prepare = changes.prepare;
        changes.prepare = async (...args: unknown[]) => {
          const prepared = await prepare.apply(changes, args);
          await once();
          return prepared;
        };
      }
      const code = await codeOf(runtime);
      await expect(runtime.deploy({ code: await bundle("v.string()", indexesToo) })).rejects.toThrow("schema.ts doesn't match 1 existing document");
      expect(done).toBe(true);
      expect(await indexes(driver)).toEqual({});
      for (const r of [runtime, b.runtime]) {
        expect(await codeOf(r)).toBe(code);
        await r.runMutation("items:add", { note: 7 });
      }
    }

    test("by another instance during the check", () => refused((b) => b.runMutation("items:add", { note: 5 }), "check"));
    test("while indexes are built", () => refused((b) => b.runMutation("items:add", { note: 5 }), "build"));
    test("among many others", () =>
      refused(
        (_, driver) => driver.write((tx) => tx.run("UPDATE documents SET doc = doc || jsonb_build_object('note', CASE WHEN id = 'i900' THEN '5'::jsonb ELSE '\"x\"'::jsonb END)")),
        "check",
      ));
    test("as a change of an old document", () => refused((_, driver) => driver.write((tx) => tx.run(`UPDATE documents SET doc = '{"note": 5, "n": 1}' WHERE id = 'i3'`)), "check", ""));
  });

  test("checks everything again when very much was written", async () => {
    const { driver, runtime } = await start();
    const writtenSince = driver.writtenSince.bind(driver);
    driver.writtenSince = async (tx, moment) => [...(await writtenSince(tx, moment, 1)), ...Array.from({ length: 100_001 }, (_, i) => `x${i}`)];
    const checkTable = (runtime as any).checkTable;
    let checks = 0;
    (runtime as any).checkTable = (...args: unknown[]) => (checks++, checkTable.apply(runtime, args));
    await runtime.deploy({ code: await bundle("v.string()") });
    expect(checks).toBe(2);
  });

  test("a deploy that fails after its indexes were built leaves none", async () => {
    const { driver, runtime } = await start();
    const { write } = driver;
    driver.write = () => Promise.reject(new Error("no write"));
    await expect(runtime.deploy({ code: await bundle("v.any()", INDEX + SEARCH) })).rejects.toThrow("no write");
    driver.write = write;
    expect(await indexes(driver)).toEqual({});
    await runtime.deploy({ code: await bundle("v.any()", INDEX + SEARCH) });
    expect(Object.keys(await indexes(driver)).length).toBe(2);
  });

  test("an index that can't be built fails the deploy and is gone", async () => {
    const { driver, runtime } = await start();
    // Too long for a row of an index.
    await driver.write((tx) => tx.run("UPDATE documents SET doc = jsonb_build_object('n', 1, 'note', (SELECT string_agg(md5(i::text), '') FROM generate_series(1, 2000) i)) WHERE id = 'i7'"));
    await expect(runtime.deploy({ code: await bundle("v.any()", '.index("by_note", ["note"])') })).rejects.toThrow("index row");
    expect(await indexes(driver)).toEqual({});
    await runtime.runMutation("items:add", { note: 7 });
  });

  test("builds them in its transaction when an old transaction is in the way", async () => {
    const { driver, runtime } = await start();
    (runtime as any).indexes.buildWaits = "200ms";
    const warnings: string[] = [];
    (runtime as any).log = { ...quiet, warn: (m: string) => warnings.push(m) };
    const old = await connection();
    await old.run("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await old.run("SELECT 1 FROM _meta"); // as a backup that hasn't got to the documents yet
    await runtime.deploy({ code: await bundle("v.any()", INDEX + SEARCH) });
    expect(warnings.some((m) => m.includes("has been open for too long"))).toBe(true);
    await old.close();
    expect(await indexes(driver)).toEqual({ cl_items__by_n: true, sx_items__search_note: true });
  });

  test("a start drops what a killed instance left, once nobody is building", async () => {
    const { driver } = await start();
    const other = await connection();
    await other.run(`CREATE INDEX "onebase_building_1" ON documents(ct)`);
    await other.run(`CREATE INDEX "onebase_building_2" ON documents(ct)`);
    await other.run("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'onebase_building_2'::regclass").catch(() => {}); // as a build that was cut off (only a superuser may)
    await second();
    const until = Date.now() + 4000;
    while (Object.keys(await indexes(driver)).length && Date.now() < until) await Bun.sleep(20);
    expect(await indexes(driver)).toEqual({});

    // The lock says that an instance is still at work.
    await other.run(`CREATE INDEX "onebase_building_3" ON documents(ct)`);
    await other.run("BEGIN");
    await other.run("SELECT pg_advisory_xact_lock(7302462)");
    await second();
    await Bun.sleep(300);
    expect(Object.keys(await indexes(driver))).toEqual(["onebase_building_3"]);
    await other.close();
    await second();
    while (Object.keys(await indexes(driver)).length && Date.now() < until + 4000) await Bun.sleep(20);
    expect(await indexes(driver)).toEqual({});
  });

  test("an instance can start while another one builds an index, and nobody's writes wait", async () => {
    const { driver } = await start();
    const other = await connection();
    await other.run("BEGIN");
    await other.run("LOCK TABLE documents IN SHARE UPDATE EXCLUSIVE MODE"); // what a build holds from beginning to end
    const b = await Promise.race([second(), Bun.sleep(4000)]);
    expect(b).toBeDefined();
    await b!.runtime.runMutation("items:add", { note: "x" });
    await other.close();
  });

  test("two at once on two instances both succeed, and the last one is live on both", async () => {
    const { driver, runtime } = await start();
    const b = await second();
    for (let round = 0; round < 3; round++) {
      const codes = [await bundle("v.string()", INDEX + SEARCH), await bundle("v.string()", `.index("by_n", ["note"])`)];
      await Promise.all([runtime.deploy({ code: codes[0]! }), b.runtime.deploy({ code: codes[1]! })]);
      const [active] = await all(driver, `SELECT value FROM _meta WHERE "key" = 'deployment'`);
      const until = Date.now() + 4000;
      while ((runtime.deployment?.id !== b.runtime.deployment?.id || !active!.value.includes(runtime.deployment!.id)) && Date.now() < until) await Bun.sleep(20);
      expect(await codeOf(runtime)).toBe(await codeOf(b.runtime));
      expect(await indexes(driver)).toEqual(((await codeOf(runtime)) as string).includes("search") ? { cl_items__by_n: true, sx_items__search_note: true } : { cl_items__by_n: true });
      const recorded = await all(driver, "SELECT name FROM _indexes ORDER BY name");
      expect(recorded.map((r) => r.name)).toEqual(Object.keys(await indexes(driver)));
    }
  });

  test("several instances can start at once with a new schema", async () => {
    const { driver } = await start();
    const warnings: string[] = [];
    await driver.write(async (tx) => void (await tx.run("DELETE FROM _deployments"), await tx.run(`DELETE FROM _meta WHERE "key" = 'deployment'`)));
    for (let round = 0; round < 3; round++) {
      const schema = defineSchema({ items: defineTable({ note: v.any(), n: v.number() }).index("by_n", round % 2 ? ["n"] : ["note"]).searchIndex("search_note", { searchField: round % 2 ? "note" : "n" }) });
      const started = Array.from({ length: 4 }, () => new Runtime({ driver: new PostgresDriver(url!), schema, modules: {}, actionWorkers: 0, log: { ...quiet, warn: (m) => warnings.push(m) } }));
      const results = await Promise.allSettled(started.map((r) => r.init()));
      for (const r of started) {
        r.stop();
        await r.driver.close();
      }
      expect(results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))).toEqual(["ok", "ok", "ok", "ok"]);
      expect(await indexes(driver)).toEqual({ cl_items__by_n: true, sx_items__search_note: true });
    }
    expect(warnings).toEqual([]); // those that wait for the lock are never in the way of the one that has it
  });

  describe("writtenSince()", () => {
    test("names what was written since, also by a transaction that was open, and after a VACUUM FREEZE", async () => {
      const { driver } = await start();
      // Nothing, unless something else on this server has been writing since start().
      while ((await driver.read(async (tx) => driver.writtenSince(tx, await driver.moment(), 1))).length) await Bun.sleep(20);
      const other = await connection();
      await other.run("BEGIN");
      await other.run("UPDATE documents SET doc = doc WHERE id = 'i1'");
      await driver.write((tx) => tx.run("UPDATE documents SET doc = doc WHERE id = 'i5'")); // a later one that has ended
      const moment = await driver.moment();
      await other.run("UPDATE documents SET doc = doc WHERE id = 'i2'");
      await other.run("COMMIT");
      await driver.write((tx) => tx.run("UPDATE documents SET doc = doc WHERE id = 'i3'"));
      await other.run("BEGIN");
      await other.run("SAVEPOINT s");
      await other.run("UPDATE documents SET doc = doc WHERE id = 'i4'");
      await other.run("RELEASE SAVEPOINT s");
      await other.run("COMMIT");
      const written = () => driver.read((tx) => driver.writtenSince(tx, moment, 100));
      expect((await written()).sort()).toEqual(["i1", "i2", "i3", "i4", "i5"]);
      await other.run("VACUUM (FREEZE) documents");
      expect((await written()).sort()).toEqual(["i1", "i2", "i3", "i4", "i5"]);
      expect((await driver.read((tx) => driver.writtenSince(tx, moment, 2))).length).toBe(2);
      await other.close();
    });

    test("misses nothing that was written at random, on two connections", async () => {
      const { driver } = await start();
      const conns = [await connection(), await connection()];
      for (let round = 0; round < 15; round++) {
        const state = async () => new Map((await all(driver, "SELECT id, doc::text AS doc FROM documents")).map((r) => [r.id, r.doc]));
        let moment = "";
        let before = new Map<string, string>();
        await Promise.all([
          ...conns.map(async (conn, k) => {
            for (let i = 0; i < 12; i++) {
              const own = Math.random() < 0.5;
              if (own) await conn.run("BEGIN");
              for (let j = 0; j < 3; j++) {
                // Each connection has its own documents, so they never wait for each other.
                const id = `i${1 + k + 2 * Math.floor(Math.random() * 700)}`;
                if (Math.random() < 0.3) await conn.run("INSERT INTO documents VALUES ($1, 'items', 1, '{}')", [`r${round}_${k}_${i}_${j}`]);
                else await conn.run("UPDATE documents SET doc = jsonb_build_object('n', $1::int) WHERE id = $2", [Math.floor(Math.random() * 1e9), id]);
              }
              if (own) await conn.run(Math.random() < 0.8 ? "COMMIT" : "ROLLBACK");
            }
          }),
          (async () => {
            await Bun.sleep(Math.random() * 10);
            moment = await driver.moment();
            before = await state(); // after the moment, as the check is
          })(),
        ]);
        const after = await state();
        const written = new Set(await driver.read((tx) => driver.writtenSince(tx, moment, 10_000)));
        expect([...after].filter(([id, doc]) => before.get(id) !== doc && !written.has(id))).toEqual([]);
      }
      for (const conn of conns) await conn.close();
    });
  });
});

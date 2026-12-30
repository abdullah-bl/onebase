// A deploy that changes the schema on Postgres: documents are checked before its transaction, so
// nobody's writes wait for that. Runs when TEST_POSTGRES_URL is set.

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
async function bundle(note: string): Promise<string> {
  const dir = join(root, `project${projects++}`, "onebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server";\nimport { v } from "onebase/values";\nexport default defineSchema({ items: defineTable({ note: ${note}, n: v.number() }) });`,
  );
  writeFileSync(
    join(dir, "items.ts"),
    `import { mutation, query } from "onebase/server";\nimport { v } from "onebase/values";
     export const add = mutation({ args: { note: v.any() }, handler: (ctx, { note }) => ctx.db.insert("items", { note, n: 1 }) });
     export const code = query({ args: {}, handler: () => ${JSON.stringify(note)} });`,
  );
  return (await bundleProject(dir)).code;
}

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
  const codeOf = async (runtime: Runtime) => (await runtime.runQuery("items:code", {})).value;

  test("doesn't read every document in its transaction", async () => {
    const { driver, runtime } = await start();
    const inside: string[] = [];
    const { write } = driver;
    driver.write = (fn) =>
      write.call(driver, (tx) => {
        const note = (run: Exec["all"]) => (sql: string, params?: unknown[]) => (inside.push(sql), run(sql, params));
        return fn({ all: note(tx.all), get: note(tx.get as any) as any, run: note(tx.run as any) as any });
      }) as any;
    await runtime.deploy({ code: await bundle("v.string()") });
    expect(inside.filter((sql) => sql.startsWith("SELECT id FROM documents WHERE age(xmin)")).length).toBe(1);
    expect(inside.filter((sql) => /SELECT id, ct, doc FROM documents/.test(sql))).toEqual([]);
  });

  test("a dry run checks the documents too", async () => {
    const { runtime } = await start();
    const dry = (note: unknown) => {
      const schema = defineSchema({ items: defineTable({ note, n: v.number() } as any) });
      return runtime.deploy({ code: "never run", dryRun: true, schema: JSON.stringify(schema), functions: 2 });
    };
    expect((await dry(v.string())).dryRun).toBe(true);
    await expect(dry(v.number())).rejects.toThrow("schema.ts doesn't match 1500 existing documents");
  });

  describe("is refused, and changes nothing, when a document that doesn't fit is written", () => {
    async function refused(during: (b: Runtime, driver: PostgresDriver) => Promise<unknown>) {
      const { runtime } = await start();
      const b = await second();
      let done = false;
      const once = async () => {
        if (!done) await during(b.runtime, b.driver);
        done = true;
      };
      // Right after the last documents were read.
      const checkTable = (runtime as any).checkTable;
      (runtime as any).checkTable = async (...args: unknown[]) => {
        await checkTable.apply(runtime, args);
        await once();
      };
      const code = await codeOf(runtime);
      await expect(runtime.deploy({ code: await bundle("v.string()") })).rejects.toThrow("schema.ts doesn't match 1 existing document");
      expect(done).toBe(true);
      for (const r of [runtime, b.runtime]) {
        expect(await codeOf(r)).toBe(code);
        await r.runMutation("items:add", { note: 7 });
      }
    }

    test("by another instance during the check", () => refused((b) => b.runMutation("items:add", { note: 5 })));
    test("among many others", () =>
      refused((_, driver) =>
        driver.write((tx) => tx.run("UPDATE documents SET doc = doc || jsonb_build_object('note', CASE WHEN id = 'i900' THEN '5'::jsonb ELSE '\"x\"'::jsonb END)")),
      ));
    test("as a change of an old document", () => refused((_, driver) => driver.write((tx) => tx.run(`UPDATE documents SET doc = '{"note": 5, "n": 1}' WHERE id = 'i3'`))));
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

// The dashboard's sorted and filtered pages of a large table are read on a query worker, so the app
// isn't held up: the same pages the main thread would give, one scan at a time.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentsPage, type DocumentsArgs } from "../src/engine/admin-documents";
import { SqliteDriver } from "../src/engine/driver";
import type { Runtime, RuntimeOptions } from "../src/engine/runtime";
import { newId } from "../src/ids";
import { loadProjectCode } from "../src/project";
import { openRuntime } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-dashboard-scans-"));
const ROWS = 20_500;
const opened: { runtime: Runtime; driver: SqliteDriver }[] = [];

async function start(name: string, opts: Partial<RuntimeOptions> = {}) {
  const project = join(root, name, "onebase");
  mkdirSync(join(project, "_generated"), { recursive: true });
  writeFileSync(join(project, "_generated", "api.ts"), `import { anyApi } from "onebase/server"; export const api: any = anyApi; export const internal: any = anyApi;`);
  writeFileSync(
    join(project, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server"; import { v } from "onebase/values";
     const rows = () => defineTable({ n: v.number(), who: v.string(), tag: v.optional(v.union(v.string(), v.null(), v.number())) }).index("by_who", ["who"]);
     export default defineSchema({ big: rows(), small: rows() });`,
  );
  writeFileSync(
    join(project, "big.ts"),
    `import { query } from "onebase/server"; export const count = query({ args: {}, handler: async (ctx) => (await ctx.db.query("small").collect()).length });`,
  );
  const started = (await openRuntime(() => new SqliteDriver(join(root, name, "db.sqlite")), { ...(await loadProjectCode(project)), queryWorkers: 2, ...opts })) as { runtime: Runtime; driver: SqliteDriver };
  opened.push(started);
  await started.runtime.withWriter(async (tx) => {
    for (const [table, rows] of [["big", ROWS], ["small", 300]] as const) {
      for (let i = 0; i < rows; i++) {
        const tag = i % 4 ? (i % 7 ? { tag: `t${i % 11}` } : { tag: null }) : i % 8 ? {} : { tag: i };
        await tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?)", [newId(table), table, 1000 + Math.floor(i / 3), JSON.stringify({ n: (i * 7919) % 5000, who: `u${i % 50}`, ...tag })]);
      }
    }
  });
  return started.runtime;
}
const onMain = (runtime: Runtime, args: DocumentsArgs) => runtime.adminRead((db) => documentsPage(db, args)).then((page) => JSON.parse(JSON.stringify(page)));
const scans = (runtime: Runtime) => runtime.queryPool!.runs;

let runtime: Runtime;
beforeAll(async () => {
  runtime = await start("main");
});
afterAll(async () => {
  for (const { runtime, driver } of opened) {
    runtime.stop();
    await driver.close();
  }
  rmSync(root, { recursive: true, force: true });
});

test("only pages that may read a whole large table start a worker", async () => {
  for (const args of [{ table: "big" }, { table: "big", sort: "_creationTime", order: "asc" }, { table: "big", search: "u7" }, { table: "small", sort: "n" }, { table: "small", filter: { who: "u1" } }, { table: "nowhere", sort: "n" }]) {
    expect(await runtime.adminDocuments(args)).toEqual(await onMain(runtime, args));
  }
  expect(runtime.queryPool!.size).toBe(0);
  await runtime.adminDocuments({ table: "big", sort: "n" });
  await runtime.adminDocuments({ table: "big", filter: { who: "nobody" } });
  expect(scans(runtime)).toBe(2);
});

test("a worker gives the pages the main thread gives, cursors included", async () => {
  let seed = 42;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const pick = <T>(list: T[]) => list[random(list.length)]!;
  const before = scans(runtime);
  let asked = 0;
  for (let i = 0; i < 40; i++) {
    const args: DocumentsArgs = {
      table: "big",
      sort: pick(["n", "who", "tag", "missing", "_creationTime"]),
      order: pick(["asc", "desc"]),
      numItems: pick([1, 7, 50, 900]),
      ...pick<Partial<DocumentsArgs>>([{}, { filter: { who: `u${random(60)}` } }, { filter: { tag: null } }, { filter: { n: random(5000), who: "u3" } }]),
      ...pick<Partial<DocumentsArgs>>([{}, {}, { search: "T3" }, { search: "u1", searchField: "who" }]),
    };
    for (let cursor: string | null = null, pages = 0; pages < 3; pages++) {
      const page: any = await runtime.adminDocuments({ ...args, cursor });
      if (args.filter || args.sort !== "_creationTime") asked++;
      expect(page).toEqual(await onMain(runtime, { ...args, cursor }));
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
  }
  expect(scans(runtime) - before).toBe(asked);
});

test("errors are the main thread's", async () => {
  const message = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
  for (const args of [{ table: "big", sort: "no such field!" }, { table: "big", filter: ["x"] as any }, { table: "big", sort: "n", cursor: "nonsense" }, { table: "big", filter: { "a'b": 1 } }]) {
    expect(await message(runtime.adminDocuments(args))).toBe(await message(onMain(runtime, args)));
  }
});

test("a page sees every write made before it was asked for", async () => {
  for (let i = 0; i < 10; i++) {
    const running = runtime.adminDocuments({ table: "big", sort: "n", order: "desc" });
    const id = await runtime.adminWrite((db) => db.insert("big", { n: 10_000 + i, who: "me" }));
    const page: any = await runtime.adminDocuments({ table: "big", sort: "n", order: "desc" });
    expect(page.page[0]._id).toBe(id);
    await running;
  }
});

test("many dashboards: one scan at a time, and equal ones that wait are one", async () => {
  const pool = runtime.queryPool!;
  const run = pool.run.bind(pool);
  let now = 0;
  let most = 0;
  let count = 0;
  pool.run = async (call, limit) => {
    count++;
    most = Math.max(most, ++now);
    return run(call, limit).finally(() => now--);
  };
  try {
    const pages = await Promise.all(Array.from({ length: 30 }, (_, i) => runtime.adminDocuments({ table: "big", sort: i % 3 ? "n" : "who" })));
    expect(most).toBe(1);
    expect(count).toBeLessThanOrEqual(3);
    expect(pages[4]).toEqual(pages[1]);
    expect(pages[3]).toEqual(pages[0]);
    expect(pages[1]).not.toEqual(pages[0]);
  } finally {
    pool.run = run;
  }
});

test("live queries go to the other worker while one reads a page", async () => {
  const pool = runtime.queryPool!;
  const query = () => pool.run({ name: "big:count", args: {}, identity: null }, 0);
  await Promise.all([query(), query()]); // both workers run
  const scan = pool.run({ name: "page", args: { table: "big", sort: "n" }, identity: null, documents: true }, 0);
  const queries = Array.from({ length: 8 }, query);
  const threads = (pool as any).threads as { queue: { call: { documents?: true } }[] }[];
  const busy = threads.find((t) => t.queue.some((j) => j.call.documents))!;
  expect(threads.length).toBe(2);
  expect(busy.queue.length).toBe(1);
  expect((await scan).ok).toBe(true);
  for (const outcome of await Promise.all(queries)) expect(outcome).toMatchObject({ ok: true, json: "300" });
});

test("without a worker, or when it stops, the main thread reads the page", async () => {
  const alone = await start("alone", { queryWorkers: 0 });
  const args = { table: "big", sort: "n" };
  expect(alone.queryPool).toBeNull();
  expect(await alone.adminDocuments(args)).toEqual(await onMain(alone, args));

  const stopping = await start("stopping");
  const pages = [stopping.adminDocuments(args), stopping.adminDocuments({ ...args, sort: "who" })];
  await Bun.sleep(1);
  stopping.queryPool!.stop("the code was replaced");
  expect(await pages[0]).toEqual(await onMain(stopping, args));
  expect(await pages[1]).toEqual(await onMain(stopping, { ...args, sort: "who" }));
});

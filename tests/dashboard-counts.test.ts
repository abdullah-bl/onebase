// The dashboard's counts read a whole index each. In a SQLite file of some size they run on threads of
// their own, so that nobody waits for them: with the same results, and once however many ask.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { Counts } from "../src/engine/count";
import { SqliteDriver } from "../src/engine/driver";

const KEY = "test-admin-key-0123456789";
const DOCUMENTS = "SELECT tbl, COUNT(*) AS n FROM documents GROUP BY tbl";
const root = mkdtempSync(join(tmpdir(), "onebase-dashboard-counts-"));
const apps: Awaited<ReturnType<typeof startApp>>[] = [];
let keyBefore: string | undefined;

async function start(name: string, megabytes: number) {
  const app = await startApp({ schema: null, modules: {}, dataDir: join(root, name), port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
  apps.push(app);
  const driver = app.runtime.driver as SqliteDriver;
  await driver.write(async (tx) => {
    const add = (id: string, tbl: string, doc: string) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, 1, ?)", [id, tbl, doc]);
    for (let i = 0; i < megabytes; i++) await add(`big${i}`, "big", JSON.stringify({ text: "x".repeat(2 ** 20) }));
    for (let i = 0; i < 300; i++) await add(`small${i}`, "small", "{}");
    for (let i = 0; i < 40; i++) await tx.run("INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES (?, 'a:b', '{}', ?, ?)", [`j${i}`, Date.now() + 1e9 + i, i % 4 ? "done" : "failed"]);
    for (let i = 0; i < 5; i++) await tx.run("INSERT INTO _storage (id, size, ct, sha256) VALUES (?, 10, ?, 'x')", [`f${i}`, i]);
  });
  // What the server's own thread runs from here on.
  const own: string[] = [];
  const read = driver.read.bind(driver);
  driver.read = (fn) => read((tx) => fn({ ...tx, all: (sql, params) => (own.push(sql), tx.all(sql, params)), get: (sql, params) => (own.push(sql), tx.get(sql, params)) }));
  const headers = { Authorization: `Bearer ${KEY}` };
  const admin = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${app.server.port}/_admin/api/${path}`, path === "metrics" ? { headers } : { method: "POST", headers, body: "{}" });
    if (path === "metrics") return res.text();
    return ((await res.json()) as any).value;
  };
  return { driver, own, admin, megabytes };
}

let large: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  keyBefore = process.env.ONEBASE_ADMIN_KEY;
  process.env.ONEBASE_ADMIN_KEY = KEY;
  large = await start("large", 20);
});
afterAll(async () => {
  for (const app of apps) await app.close();
  if (keyBefore === undefined) delete process.env.ONEBASE_ADMIN_KEY;
  else process.env.ONEBASE_ADMIN_KEY = keyBefore;
  rmSync(root, { recursive: true, force: true });
});

async function expectCounts({ admin, megabytes }: typeof large) {
  const overview = await admin("overview");
  expect(overview.tables.map((t: any) => [t.name, t.count])).toEqual([["big", megabytes], ["small", 300]]);
  expect(overview.jobs).toEqual({ done: 30, failed: 10 });
  expect(overview.files).toMatchObject({ count: 5, bytes: 50 });
  expect((await admin("scheduler")).jobs).toEqual({ done: 30, failed: 10 });
  expect((await admin("tables")).find((t: any) => t.name === "small").count).toBe(300);
  expect(await admin("metrics")).toContain('onebase_scheduled_jobs{state="failed"} 10');
}
/** Counts over a whole table: not the one of overdue jobs, which an index narrows down. */
const wholeTable = (sql: string) => /COUNT\(\*\)/.test(sql) && !/WHERE/.test(sql);

test("no count of a whole table runs on the server's thread, and they are right", async () => {
  large.own.length = 0;
  await expectCounts(large);
  expect(large.own.length).toBeGreaterThan(0); // the rest does
  expect(large.own.filter(wholeTable)).toEqual([]);
});

test("a small database starts no threads", async () => {
  const small = await start("small", 1);
  await expectCounts(small);
  expect(small.driver.counts!.runs).toBe(0);
  expect(small.own.filter(wholeTable).length).toBeGreaterThan(0);
});

test("a database in memory is counted by the one connection that has it", async () => {
  const driver = new SqliteDriver(":memory:");
  expect(await driver.countAside(DOCUMENTS)).toBeNull();
  await driver.close();
});

test("however many ask at once, a count runs at most twice", async () => {
  const counts = large.driver.counts!;
  const before = counts.runs;
  const pages = await Promise.all(Array.from({ length: 60 }, (_, i) => large.admin(i % 2 ? "metrics" : "tables")));
  expect(new Set(pages.filter((_, i) => i % 2 === 0).map((p) => JSON.stringify(p))).size).toBe(1);
  // Those that come in one go share a run; the ones after it has started share the next, and so on.
  expect(counts.runs - before).toBeLessThan(20);
  const again = counts.runs;
  await Promise.all(Array.from({ length: 50 }, () => counts.run(DOCUMENTS)));
  expect(counts.runs - again).toBe(1);
  const first = counts.run(DOCUMENTS);
  await Bun.sleep(0); // it has started
  await Promise.all([first, ...Array.from({ length: 50 }, () => counts.run(DOCUMENTS))]);
  expect(counts.runs - again).toBe(3);
});

test("a count asked for after a commit has it, also while another runs", async () => {
  const { driver } = large;
  for (let i = 0; i < 20; i++) {
    const running = driver.countAside(DOCUMENTS);
    await Bun.sleep(i % 4);
    await driver.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'more', 1, '{}')", [`more${i}`]));
    const rows = await driver.countAside(DOCUMENTS);
    expect(rows!.find((r) => r.tbl === "more")!.n).toBe(i + 1);
    await running;
  }
  await driver.write((tx) => tx.run("DELETE FROM documents WHERE tbl = 'more'"));
});

test("a write in progress doesn't hold a count up, nor the other way round", async () => {
  const rows = await large.driver.write(async (tx) => {
    await tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES ('open', 'open', 1, '{}')");
    return large.driver.counts!.run(DOCUMENTS); // sees only what's committed
  });
  expect(rows!.some((r) => r.tbl === "open")).toBe(false);
  await large.driver.write((tx) => tx.run("DELETE FROM documents WHERE id = 'open'"));
});

test("a count that fails says why, and the next one runs", async () => {
  const damaged = join(root, "damaged.sqlite");
  await Bun.write(damaged, "this is not a database, whatever its name says. ".repeat(100));
  const counts = new Counts(damaged);
  await expect(counts.run(DOCUMENTS)).rejects.toThrow("not a database");
  await expect(counts.run(DOCUMENTS)).rejects.toThrow("not a database");
  expect(counts.runs).toBe(2);
  await expect(new Counts(join(root, "gone.sqlite")).run(DOCUMENTS)).rejects.toThrow("unable to open");
  await expect(large.driver.countAside("SELECT nope FROM documents")).rejects.toThrow("nope");
  expect((await large.driver.countAside(DOCUMENTS))!.length).toBeGreaterThan(0);
});

test("closing ends the counts in progress and those that wait", async () => {
  const counts = new Counts(large.driver.path);
  // Long enough to be in the middle of it.
  const slow = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000) SELECT COUNT(*) AS n FROM n";
  const asked = [counts.run(slow)];
  await Bun.sleep(100);
  asked.push(counts.run(slow));
  const from = performance.now();
  counts.close();
  for (const r of await Promise.allSettled(asked)) expect(r).toMatchObject({ status: "rejected", reason: { message: "The server is stopping." } });
  expect(performance.now() - from).toBeLessThan(500);
  expect(counts.runs).toBe(1);
  await expect(counts.run(slow)).rejects.toThrow("stopping");
});

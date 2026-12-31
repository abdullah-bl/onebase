// The write-ahead log is moved into the database by a thread of its own, so that no commit makes
// the server wait for the disk; it stays bounded, and nothing that was saved is lost.

import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SqliteDriver } from "../src/engine/driver";
import { newId } from "../src/ids";

const root = mkdtempSync(join(tmpdir(), "onebase-checkpoint-"));
const drivers: SqliteDriver[] = [];
const RealWorker = globalThis.Worker;
afterEach(async () => {
  globalThis.Worker = RealWorker;
  delete process.env.ONEBASE_DISK_RESERVE_MB;
  delete process.env.ONEBASE_SYNCHRONOUS;
  for (const driver of drivers.splice(0)) await driver.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const newPath = () => join(root, String(made++), "db.sqlite");
function open(path = newPath()) {
  const driver = new SqliteDriver(path);
  drivers.push(driver);
  return driver;
}

/** What the driver knows but doesn't say. */
const inside = (driver: SqliteDriver) => driver as unknown as { checkpointer: { pass(): Promise<void> } | null | undefined; checkpointing: boolean; log(): { pages: number; waiting: number } };
const autocheckpoint = (driver: SqliteDriver) => Object.values(driver.writer.query("PRAGMA wal_autocheckpoint").get() as object)[0];
const logBytes = (driver: SqliteDriver) => statSync(`${driver.path}-wal`).size;

/** Saves one document of about `pages` pages. */
const add = (driver: SqliteDriver, pages = 10) =>
  driver.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'items', 0, ?)", [newId("items"), JSON.stringify("x".repeat(pages * 4096))]));
async function addPages(driver: SqliteDriver, pages: number, each = 10) {
  for (let i = 0; i < pages; i += each) await add(driver, each);
}
/** Until the thread has nothing to do. */
async function idle(driver: SqliteDriver) {
  while (inside(driver).checkpointing) await Bun.sleep(1);
}

/** Notes what every thread made from now on is asked. */
function noteOrders(): unknown[] {
  const orders: unknown[] = [];
  globalThis.Worker = class extends RealWorker {
    override postMessage(message: any, ...rest: any[]) {
      orders.push(message);
      (super.postMessage as any)(message, ...rest);
    }
  } as typeof Worker;
  return orders;
}

test("no commit on the server's thread checkpoints: the thread does, with the same synchronous mode", async () => {
  for (const mode of ["NORMAL", "FULL", "OFF"]) {
    process.env.ONEBASE_SYNCHRONOUS = mode;
    const orders = noteOrders();
    const driver = open();
    await add(driver);
    expect(inside(driver).checkpointer).toBeUndefined(); // not for a few writes
    await addPages(driver, 600);
    expect(autocheckpoint(driver)).toBe(0);
    const ran: string[] = [];
    const run = driver.writer.run.bind(driver.writer);
    driver.writer.run = ((sql: string, ...rest: any[]) => (ran.push(sql), run(sql, ...rest))) as typeof driver.writer.run;
    await addPages(driver, 6000);
    await idle(driver);
    expect(ran.filter((sql) => /checkpoint/i.test(sql))).toEqual([]);
    expect(orders[0]).toEqual({ path: driver.path, synchronous: mode, file: mode === "OFF" ? null : expect.any(Number) });
    expect(orders.filter((order) => order === "pass").length).toBeGreaterThan(1);
    expect(inside(driver).log().waiting).toBeLessThan(1000);
  }
});

test("the log starts over while writes and reads go on without a pause", async () => {
  const driver = open();
  let writing = true;
  const reads = Array.from({ length: 5 }, async () => {
    while (writing) await driver.read(async (tx) => (await tx.all("SELECT id FROM documents LIMIT 20"), Bun.sleep(1)));
  });
  let most = 0;
  let restarts = 0;
  let before = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = 0; i < 1000; i++) {
        await add(driver);
        let pages: number;
        try {
          ({ pages } = inside(driver).log());
        } catch {
          continue; // another writer's transaction is open: the driver asks after its own
        }
        if (pages < before) restarts++;
        before = pages;
        most = Math.max(most, pages);
      }
    }),
  );
  writing = false;
  await Promise.all(reads);
  // 40,000 pages were written. How long the log gets before it can start over depends on the disk: 7,000 to 17,000 pages were seen.
  expect(restarts).toBeGreaterThan(1);
  expect(most).toBeLessThan(25_000);
});

test("writes that come faster than the disk can take them wait, so the log stays bounded", async () => {
  const driver = open();
  await addPages(driver, 1000);
  await idle(driver);
  const { worker } = inside(driver).checkpointer as any;
  const post = worker.postMessage.bind(worker);
  worker.postMessage = (order: unknown) => void setTimeout(() => post(order), 100);
  let most = 0;
  for (let i = 0; i < 2000; i++) {
    await add(driver);
    most = Math.max(most, inside(driver).log().pages);
  }
  worker.postMessage = post;
  expect(most).toBeLessThan(12_000);
}, 60_000);

test("a long read keeps the log from starting over, but holds up no write, and the log starts over after it", async () => {
  const orders = noteOrders();
  const driver = open();
  await addPages(driver, 500);
  const reader = new Database(driver.path, { readonly: true });
  reader.run("BEGIN");
  const { n } = reader.query("SELECT count(*) AS n FROM documents").get() as { n: number };
  orders.length = 0;
  await addPages(driver, 10_000);
  expect(inside(driver).log().pages).toBeGreaterThan(10_000);
  // Not one for every commit that finds the log too long, and at most one that writes wait for.
  expect(orders.length).toBeLessThan(25);
  expect(orders.filter((order) => order === "restart").length).toBeLessThan(2);
  expect(reader.query("SELECT count(*) AS n FROM documents").get()).toEqual({ n });
  reader.run("COMMIT");
  reader.close();
  await addPages(driver, 3000);
  await idle(driver);
  await add(driver);
  expect(inside(driver).log().pages).toBeLessThan(3000);
  expect(driver.writer.query("SELECT count(*) AS n FROM documents").get()).toEqual({ n: 1351 });
});

test("without a thread, or when it stops, commits checkpoint as SQLite does by default", async () => {
  const program = (text: string) => class extends RealWorker { constructor() { super(URL.createObjectURL(new Blob([text], { type: "text/javascript" }))); } };
  const broken: [string, new (url: string) => unknown][] = [
    ["no threads left", class { constructor() { throw new Error("no threads left"); } }],
    ["not a program", program("throw new Error('not a program')")],
    ["can't open the database", program("self.onmessage = () => self.postMessage('unable to open database file')")],
    ["stops in the middle of a pass", program("self.onmessage = ({ data }) => (data === 'pass' ? process.exit(0) : self.postMessage(null))")],
  ];
  for (const [name, Broken] of broken) {
    globalThis.Worker = Broken as typeof Worker;
    const driver = open();
    for (let i = 0; i < 1000 && inside(driver).checkpointer !== null; i++) await add(driver);
    expect([name, inside(driver).checkpointer]).toEqual([name, null]);
    expect(autocheckpoint(driver)).toBe(1000);
    await addPages(driver, 4000);
    expect(inside(driver).log().waiting).toBeLessThan(1000);
    expect(inside(driver).log().pages).toBeLessThan(2500);
    await driver.maintain();
    expect(logBytes(driver)).toBe(0);
  }
});

test("writes that wait for the thread go on when it stops", async () => {
  const driver = open();
  await addPages(driver, 1000);
  await idle(driver);
  const thread = inside(driver).checkpointer as any;
  let stopped = 0;
  const post = thread.worker.postMessage.bind(thread.worker);
  thread.worker.postMessage = (order: unknown) => {
    if (order !== "restart") return post(order);
    stopped++;
    thread.worker.terminate();
  };
  await addPages(driver, 5000);
  expect(stopped).toBe(1);
  expect(inside(driver).checkpointer).toBeNull();
  expect(inside(driver).log().waiting).toBeLessThan(1000);
});

test("on a disk that's short of room the log is kept small, as without a thread", async () => {
  const driver = open();
  await addPages(driver, 1000);
  await idle(driver);
  expect(autocheckpoint(driver)).toBe(0);
  process.env.ONEBASE_DISK_RESERVE_MB = String(2 ** 40);
  const { id } = driver.writer.query("SELECT id FROM documents LIMIT 1").get() as { id: string };
  const change = (i: number) => driver.write((tx) => tx.run("UPDATE documents SET doc = ? WHERE id = ?", [JSON.stringify(String(i).repeat(100)), id]));
  await change(1);
  expect(autocheckpoint(driver)).toBe(1000);
  let passes = 0;
  const thread = inside(driver).checkpointer!;
  const pass = thread.pass.bind(thread);
  thread.pass = () => (passes++, pass());
  for (let i = 0; i < 3000; i++) await change(i);
  expect(passes).toBe(0);
  expect(inside(driver).log().pages).toBeLessThan(2500);
  delete process.env.ONEBASE_DISK_RESERVE_MB;
  await change(1);
  expect(autocheckpoint(driver)).toBe(0);
});

test("closing waits for the thread and leaves no log behind, also in the middle of a pass", async () => {
  for (const pages of [20, 1200, 5000]) {
    const driver = open();
    const writes = Array.from({ length: pages / 10 }, () => add(driver));
    await Promise.all(writes);
    drivers.pop();
    await driver.close();
    expect(existsSync(`${driver.path}-wal`)).toBe(false);
    const db = new Database(driver.path);
    expect(db.query("SELECT count(*) AS n FROM documents").get()).toEqual({ n: pages / 10 });
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    db.close();
  }
});

test("after kill -9 every write that was answered is there, and the log it left isn't moved by the first commit", async () => {
  const program = `
    const { SqliteDriver } = await import(${JSON.stringify(join(import.meta.dir, "../src/engine/driver"))});
    const driver = new SqliteDriver(process.argv[1]);
    const from = Number(process.argv[2]);
    const body = "x".repeat(20_000);
    let next = from;
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (;;) {
        const n = next++;
        await driver.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'items', ?, ?)", ["items:" + n, n, JSON.stringify(body)]));
        process.stdout.write(n + "\\n");
      }
    }));`;
  const path = newPath();
  open(path); // makes the folder and the tables
  await drivers.pop()!.close();
  let from = 0;
  for (let round = 0; round < 4; round++) {
    const child = Bun.spawn([process.execPath, "-e", program, path, String(from)], { stdout: "pipe", stderr: "inherit" });
    setTimeout(() => child.kill("SIGKILL"), 400 + Math.random() * 600);
    const answered = (await new Response(child.stdout).text()).split("\n").slice(0, -1).map(Number);
    expect(answered.length).toBeGreaterThan(0);
    const db = new Database(path);
    db.run("PRAGMA wal_autocheckpoint = 0");
    const there = new Set(db.query("SELECT ct FROM documents").values().map(([n]) => n as number));
    expect(answered.filter((n) => !there.has(n))).toEqual([]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    from = Math.max(...there) + 1;
    db.close();
  }

  // One with a lot left in its log: its files, copied while it's open.
  const running = open();
  running.writer.run("PRAGMA wal_autocheckpoint = 0");
  for (let i = 0; i < 100; i++) running.writer.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'items', 0, ?)", [newId("items"), JSON.stringify("x".repeat(80_000))]);
  const killed = newPath();
  mkdirSync(dirname(killed));
  for (const end of ["", "-wal"]) copyFileSync(running.path + end, killed + end);
  const restarted = open(killed);
  expect(autocheckpoint(restarted)).toBe(0);
  expect(inside(restarted).log().waiting).toBeGreaterThan(2000);
  await add(restarted);
  await idle(restarted);
  expect(inside(restarted).log().waiting).toBeLessThan(1000);
  expect(restarted.writer.query("SELECT count(*) AS n FROM documents").get()).toEqual({ n: 101 });
}, 60_000);

// A backup copies and checks the database on a thread of its own, so the server goes on answering;
// the copy is consistent while writes go on, and is never left behind.

import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupNow, removeAbandonedCopies, restore, startBackups } from "../src/backup";
import { SqliteDriver } from "../src/engine/driver";
import { memoryStatFile } from "../src/engine/memory";
import { emptyLog, keepCounting, LogBudget } from "../src/engine/snapshot";
import { newId } from "../src/ids";
import { fakeS3 } from "./fake-s3";

const root = mkdtempSync(join(tmpdir(), "onebase-backup-thread-"));
const s3 = fakeS3();
const drivers: SqliteDriver[] = [];
const RealWorker = globalThis.Worker;
const sleep = Bun.sleep;
afterEach(async () => {
  globalThis.Worker = RealWorker;
  Bun.sleep = sleep;
  for (const driver of drivers.splice(0)) await driver.close();
});
afterAll(() => {
  s3.stop();
  rmSync(root, { recursive: true, force: true });
});

let made = 0;
/** A driver on a new database with `rows` documents. */
function open(rows = 100) {
  const dir = join(root, String(made++));
  const driver = new SqliteDriver(join(dir, "db.sqlite"));
  drivers.push(driver);
  driver.writer.run("CREATE INDEX by_n ON documents (tbl, json_extract(doc, '$.n'))");
  driver.writer.run("CREATE TABLE counter (n INTEGER)");
  driver.writer.run("INSERT INTO counter VALUES (0)");
  const insert = driver.writer.prepare("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'items', ?, ?)");
  driver.writer.transaction(() => {
    for (let i = 0; i < rows; i++) insert.run(newId("items"), i, JSON.stringify({ n: i, body: crypto.randomUUID().repeat(20) }));
  })();
  insert.finalize();
  return { dir, driver };
}

function logger() {
  const lines: string[] = [];
  const add = (level: string) => (line: string) => void lines.push(`${level}: ${line}`);
  return { lines, info: add("info"), warn: add("warn"), error: add("error") };
}

/** Everything in a database: its schema and every table's rows. */
function dump(db: Database) {
  const schema = db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string }[];
  const rows = schema.filter((s) => s.type === "table").map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).values().map((r) => JSON.stringify(r)).sort()]);
  return { schema, rows };
}

const pragma = (db: Database, name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as object)[0];
const copies = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(".onebase-snapshot-"));

test("the server's own connections neither copy nor check, and the copy holds the same as the database", async () => {
  const { dir, driver } = open(2000);
  const ran: string[] = [];
  for (const db of [driver.reader, driver.writer]) {
    const run = db.run.bind(db);
    db.run = ((sql: string, ...rest: any[]) => (ran.push(sql), run(sql, ...rest))) as typeof db.run;
  }
  const log = logger();
  const to = join(dir, "copy.sqlite");
  await driver.snapshot(to, { log });
  expect(ran.filter((sql) => /vacuum|check\b/i.test(sql))).toEqual([]);
  expect(log.lines).toEqual([]);
  const copy = new Database(to, { readonly: true });
  expect(dump(copy)).toEqual(dump(driver.writer));
  copy.close();
});

test("a copy made while writes go on is the database at one moment", async () => {
  const { dir, driver } = open(20_000);
  let written = 0;
  let copying = true;
  // Each write adds a document and counts it, in one transaction.
  const write = () =>
    driver.write(async (tx) => {
      await tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'added', ?, ?)", [newId("added"), written, JSON.stringify({ n: written })]);
      await tx.run("UPDATE counter SET n = n + 1");
    });
  for (; written < 10; written++) await write();
  const writing = (async () => {
    for (; copying; written++) await write();
  })();
  const to = join(dir, "copy.sqlite");
  await driver.snapshot(to);
  copying = false;
  await writing;
  expect(written).toBeGreaterThan(11); // they weren't held up until the copy was done

  const copy = new Database(to, { readonly: true });
  const { n } = copy.query("SELECT n FROM counter").get() as { n: number };
  const added = copy.query("SELECT ct FROM documents WHERE tbl = 'added' ORDER BY ct").values().map(([ct]) => ct as number);
  copy.close();
  expect(n).toBeGreaterThanOrEqual(10);
  expect(n).toBeLessThanOrEqual(written);
  expect(added).toEqual(Array.from({ length: n }, (_, i) => i));
});

test("while the database is copied its log is left to the thread, which empties it", async () => {
  const { dir, driver } = open(20_000);
  const body = "x".repeat(50_000);
  const write = () => driver.write((tx) => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'big', 0, ?)", [newId("big"), JSON.stringify({ body })]));
  let copying = true;
  const copied = driver.snapshot(join(dir, "copy.sqlite")).finally(() => (copying = false));
  expect(pragma(driver.writer, "wal_autocheckpoint")).toBe(0);
  while (copying) await write();
  await copied;
  // From here on the server's own thread looks after it again (see checkpoint.test.ts).
  await write();
  while ((driver as any).checkpointing) await sleep(1);
  const left = driver.writer.query("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number };
  expect(left.checkpointed).toBe(left.log);

  // Also when the copy fails.
  await expect(driver.snapshot(join(dir, "no such folder", "copy.sqlite"))).rejects.toThrow();
  expect((driver as any).copying).toBe(0);
});

test("the log is emptied but for the last bit, and not waited for when a read holds it", () => {
  const { driver } = open();
  driver.writer.run("PRAGMA wal_autocheckpoint = 0");
  const other = new Database(driver.path, { readwrite: true, create: false });
  const fill = () => driver.writer.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'big', 0, ?)", [newId("big"), JSON.stringify("x".repeat(8_000_000))]);
  const left = () => driver.writer.query("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number };
  fill();
  driver.reader.run("BEGIN");
  driver.reader.query("SELECT count(*) FROM documents").get();
  fill();
  emptyLog(other); // up to where the read began
  const held = left();
  expect(held.checkpointed).toBeGreaterThan(1900);
  expect(held.log - held.checkpointed).toBeGreaterThan(1900);
  driver.reader.run("COMMIT");
  emptyLog(other);
  other.close();
  expect(left().checkpointed).toBe(left().log);
});

test("only a log that grows a lot, and fast, holds writes back", () => {
  const MB = 2 ** 20;
  // Big from before, then cut by the first write and filled again: nothing to wait for.
  const old = new LogBudget(4000 * MB, 0);
  expect(old.wait(4000 * MB, 20)).toBe(0);
  expect(old.wait(4001 * MB, 40)).toBe(0);
  expect(old.wait(64 * MB, 60)).toBe(0);
  expect(old.wait(200 * MB, 80)).toBe(0);

  // Flat out, 2 MB every 20 ms: free up to 256 MB, then waits that keep it to 16 MB a second.
  const fast = new LogBudget(0, 0);
  let size = 0;
  let now = 0;
  for (; size < 256 * MB; ) expect(fast.wait((size += 2 * MB), (now += 20))).toBe(0);
  const from = now;
  for (let i = 0; i < 1000; i++) now += 20 + fast.wait((size += 2 * MB), now);
  expect((size - 256 * MB) / (now - from)).toBeLessThan(17_000);
  expect((size - 256 * MB) / (now - from)).toBeGreaterThan(12_000);

  // Slowly, for as long as it likes.
  const slow = new LogBudget(0, 0);
  for (let i = 1; i <= 100_000; i++) expect(slow.wait(i * 200_000, i * 20)).toBe(0);

  // One huge write: short waits, with turns for others in between, until it's paid off.
  const huge = new LogBudget(0, 0);
  expect(huge.wait(656 * MB, 20)).toBe(250);
  expect(huge.wait(656 * MB, 520)).toBe(250);
  expect(huge.wait(656 * MB, 40_000)).toBe(0);
});

/** Notes how long Bun.sleep is asked for, and does `instead` (by default nothing); afterEach puts it back. */
function noteSleeps(instead: () => Promise<void> = () => sleep(0)): number[] {
  const waits: number[] = [];
  Bun.sleep = ((ms: number) => (waits.push(ms), instead())) as typeof Bun.sleep;
  return waits;
}

test("a log that was big before the backup holds nothing back", async () => {
  const { dir, driver } = open();
  const small = () => driver.write((tx) => tx.run("UPDATE counter SET n = n + 1"));
  await small();
  // The size is made up: writing that much takes some machines long.
  let looks = 0;
  expect((driver as any).logBytes()).toBe(statSync(`${driver.path}-wal`).size);
  (driver as any).logBytes = () => (looks++, 4000 * 2 ** 20);
  const waits = noteSleeps();
  const stop = (driver as any).paceLog() as () => void;
  try {
    while (looks < 4) await sleep(1);
    await small();
    await driver.snapshot(join(dir, "copy.sqlite"));
    expect(waits).toEqual([]);
  } finally {
    stop();
  }
});

test("writes held back go on in turns, and at once when the last backup has its copy", async () => {
  const { driver } = open();
  const small = () => driver.write((tx) => tx.run("UPDATE counter SET n = n + 1"));
  let size = 0;
  (driver as any).logBytes = () => size;
  let endless = false;
  const waits = noteSleeps(() => (endless ? new Promise(() => {}) : sleep(0)));
  const stop = (driver as any).paceLog() as () => void;
  try {
    size = 40_000 * 2 ** 20;
    while (waits.length < 3) await sleep(1);
    await small();
    expect(Math.max(...waits)).toBeLessThanOrEqual(250);
    // A pause that wouldn't end by itself.
    endless = true;
    const before = waits.length;
    while (waits.length === before) await sleep(1);
    const held = small();
    stop();
    await held;
  } finally {
    stop();
  }
});

test("a driver closed in the middle of a copy closes at once, and the copy is finished", async () => {
  const { dir, driver } = open(20_000);
  const rows = dump(driver.writer);
  const waits = noteSleeps(() => new Promise(() => {})); // writes held back for good
  let size = 0;
  (driver as any).logBytes = () => size;
  const to = join(dir, "copy.sqlite");
  const start = globalThis.Worker;
  // The thread gets its order only once the driver is closed: a copy that takes long.
  let begin!: () => void;
  const closed = new Promise<void>((resolve) => (begin = resolve));
  globalThis.Worker = class extends start {
    override postMessage(message: any) {
      void closed.then(() => super.postMessage(message));
    }
  } as typeof Worker;
  const copied = driver.snapshot(to);
  size = 40_000 * 2 ** 20;
  while (!waits.length) await sleep(1);
  drivers.splice(drivers.indexOf(driver), 1);
  await driver.close();
  begin();
  await copied;
  const copy = new Database(to, { readonly: true });
  expect(dump(copy)).toEqual(rows);
  copy.close();
});

test("backups at the same time share the watch on the log, and the last one ends it", async () => {
  const { dir, driver } = open(5000);
  let watches = 0;
  let ended = 0;
  const paceLog = (driver as any).paceLog.bind(driver);
  (driver as any).paceLog = () => {
    watches++;
    const stop = paceLog();
    return () => (ended++, expect((driver as any).copying).toBe(0), stop());
  };
  await Promise.all([1, 2, 3].map((n) => driver.snapshot(join(dir, `copy${n}.sqlite`))));
  expect([watches, ended]).toEqual([1, 1]);
  expect(pragma(driver.writer, "wal_autocheckpoint")).toBe(1000);
});

test("another thread reads memory.stat over and over, only until the copy is made", async () => {
  const ended: Promise<unknown>[] = [];
  globalThis.Worker = class extends RealWorker {
    constructor(url: string) {
      super(url);
      ended.push(new Promise((resolve) => this.addEventListener("close", resolve)));
    }
  } as typeof Worker;

  // Opening a pipe to write waits until somebody opens it to read.
  const pipe = join(root, "memory.stat");
  expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
  const stop = keepCounting(pipe);
  for (let i = 0; i < 3; i++) await (await openFile(pipe, "w")).close();
  stop();
  // Lets go of a read that was still waiting for a writer.
  const release = setInterval(() => closeSync(openSync(pipe, constants.O_RDWR)), 5);
  await ended[0];
  clearInterval(release);
  expect(ended).toHaveLength(1);

  const { dir, driver } = open();
  await driver.snapshot(join(dir, "copy.sqlite"));
  expect(ended).toHaveLength(memoryStatFile() ? 3 : 2);
  await Promise.all(ended);

  keepCounting(null)(); // no cgroup: nothing to read, no thread
  expect(ended).toHaveLength(memoryStatFile() ? 3 : 2);
});

test("without a thread the backup is made on the main one, and says so", async () => {
  const failures: [string, new (url: string) => unknown][] = [
    ["no threads left", class { constructor() { throw new Error("no threads left"); } }],
    ["not a module", class extends RealWorker { constructor() { super(URL.createObjectURL(new Blob(["throw new Error('not a module')"], { type: "text/javascript" }))); } }],
  ];
  for (const [reason, Broken] of failures) {
    const { dir, driver } = open();
    globalThis.Worker = Broken as typeof Worker;
    const log = logger();
    const url = s3.url(`fallback-${dir.length}-${made}`);
    await backupNow(driver, url, 2, undefined, 0, { log });
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toStartWith("warn: Copying the database on the main thread");
    expect(log.lines[0]).toContain(reason);
    globalThis.Worker = RealWorker;
    await restore(url, join(dir, "restored.sqlite"), join(dir, "files"));
    const back = new Database(join(dir, "restored.sqlite"), { readonly: true });
    expect(dump(back)).toEqual(dump(driver.writer));
    back.close();
    expect(copies(dir)).toEqual([]);
  }
});

test("a thread that stops halfway, or a database that can't be copied, is a failed backup and not an upload", async () => {
  const { dir, driver } = open();
  globalThis.Worker = class extends RealWorker {
    constructor() {
      super(URL.createObjectURL(new Blob(["self.onmessage = () => process.exit(0); self.postMessage({ ready: true })"], { type: "text/javascript" })));
    }
  } as typeof Worker;
  const url = s3.url("stopped");
  await expect(backupNow(driver, url, 2)).rejects.toThrow("The snapshot's thread stopped");
  globalThis.Worker = RealWorker;

  // Blanks two pages in the middle of the file.
  const { dir: dir2, driver: damaged } = open(3000);
  damaged.writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const path = damaged.path;
  await damaged.close();
  drivers.splice(drivers.indexOf(damaged), 1);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const middle = (bytes.length >> 13) * 4096;
  bytes.fill(0, middle, middle + 8192);
  writeFileSync(path, bytes);
  const reopened = new SqliteDriver(path);
  drivers.push(reopened);
  await expect(backupNow(reopened, url, 2)).rejects.toThrow(/malformed|integrity check/);

  expect([...s3.objects.keys()].filter((key) => key.startsWith("stopped/"))).toEqual([]);
  expect([...copies(dir), ...copies(dir2)]).toEqual([]);
});

test("stopping the server in the middle of a backup ends it at once and leaves no copy", async () => {
  const { dir, driver } = open(20_000);
  // A bucket that takes the upload and never answers.
  let uploading!: () => void;
  const reached = new Promise<void>((resolve) => (uploading = resolve));
  const stuck = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (uploading(), new Promise<Response>(() => {})) });
  const url = `s3://bucket/x?endpoint=http://127.0.0.1:${stuck.port}&accessKeyId=a&secretAccessKey=b&region=us-east-1`;
  try {
    for (const moment of ["copy", "upload"]) {
      const log = logger();
      const backups = startBackups(driver, { url, everyMs: 3600_000, keep: 2 }, log);
      const run = backups.run();
      if (moment === "copy") while (!copies(dir).length) await Bun.sleep(1);
      else await reached;
      backups.stop();
      await backups.cancel();
      await run;
      expect(copies(dir)).toEqual([]);
      expect(log.lines).toEqual(["warn: The server stopped in the middle of a backup. The next one starts a few seconds after it does."]);
      await backups.cancel(); // nothing running: nothing to do
    }
  } finally {
    stuck.stop(true);
  }
});

test("copies a killed process left are deleted, and nothing else is", async () => {
  const { dir, driver } = open();
  const abandoned = `.onebase-snapshot-${newId()}.sqlite`;
  const inUse = `.onebase-snapshot-${newId()}.sqlite`;
  const others = [".onebase-snapshot-mine.sqlite", `.onebase-snapshot-${newId()}.sqlite.bak`, `onebase-snapshot-${newId()}.sqlite`, `x.onebase-snapshot-${newId()}.sqlite`];
  const folder = `.onebase-snapshot-${newId()}.sqlite`;
  const lone = `.onebase-snapshot-${newId()}.sqlite-journal`;
  for (const name of [abandoned, `${abandoned}-journal`, inUse, `${inUse}-journal`, lone, ...others]) writeFileSync(join(dir, name), "x");
  mkdirSync(join(dir, folder));
  const old = new Date(Date.now() - 90_000);
  // Only the copy is marked as in use, not its journal: deleting that would fail the backup.
  for (const name of [abandoned, `${abandoned}-journal`, `${inUse}-journal`, lone, folder, ...others]) utimesSync(join(dir, name), old, old);
  const before = readdirSync(dir);

  await removeAbandonedCopies(dir);
  expect(readdirSync(dir).sort()).toEqual(before.filter((name) => !name.startsWith(abandoned) && name !== lone).sort());

  // Every backup does it first.
  utimesSync(join(dir, inUse), old, old);
  await backupNow(driver, s3.url("sweep"), 2);
  expect(readdirSync(dir)).not.toContain(inUse);
  expect(readdirSync(dir)).toContain(".onebase-snapshot-mine.sqlite");
});

// Database drivers. The engine only talks to this interface, so the same functions run on
// a local SQLite file, Postgres, MySQL, or Turso/libSQL.

import { Database } from "bun:sqlite";
import { AsyncResource } from "node:async_hooks";
import { mkdirSync, statSync } from "node:fs";
import os from "node:os";
import { dirname } from "node:path";
import { CheckpointThread } from "./checkpoint";
import { Counts } from "./count";
import { describeFullDisk, diskRoom, StorageFullError } from "./disk";
import { MYSQL_ADDED_INDEXES, mysqlDialect, newId, postgresDialect, sqliteDialect, vector32, vectorDistanceCos, type Dialect } from "./dialect";
import { alreadyFinished, unguardedFetch, unguardedNow } from "./guard";
import { IndexStats } from "./index-stats";
import { memoryGauge } from "./memory";
import { comesEarly, LOAD_DOCUMENT, LOAD_DOCUMENT_TEXT, LOAD_SMALL_DOCUMENT, LoadedDocuments } from "./loaded-documents";
import type { Logger } from "./runtime";
import { copyDatabase, findDamage, LogBudget, snapshotOnThread } from "./snapshot";
import { VectorScanner, type VectorScan } from "./vector-scan";
import { AT_ONCE, VectorCache, withVectorCache } from "./vectors";

export type Row = Record<string, any>;

/** What a slow statement has taken, and the index SQLite's planner reads for it, if it's just one. */
type Slow = { ms: number; index: string | null };

/**
 * Finds the rows of a statement that has been slow by running others, in one go. Null: run that one again. `usual` if it
 * read what that one would have, and no more.
 */
export type Choose = (query: (sql: string, params: unknown[]) => Row[], slow: Slow) => { rows: Row[]; usual?: boolean } | null;

/** A connection inside a transaction. All SQL uses `?` placeholders. */
export interface Exec {
  /** `choose` may answer for a statement that has been slow, where others take no round trip (SQLite). Other databases ignore it. */
  all(sql: string, params?: unknown[], choose?: Choose): Promise<Row[]>;
  get(sql: string, params?: unknown[]): Promise<Row | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** all(), for what may turn out not to be needed: a read ends without waiting for it, or minding that it failed (Postgres only). */
  early?(sql: string, params: unknown[]): Promise<Row[]>;
}

/** A connection of its own, outside any transaction (PostgresDriver.connect). */
export type Connection = Exec & { close(): Promise<void> };

/** The documents a write will probably load. It's told which ones it did (`loaded`), unless they're too large for that, and after each time it ran. */
export type Ahead = { ids: string[]; loaded(id: string): void; done(): void };

export interface Driver {
  readonly dialect: Dialect;
  readonly kind: "sqlite" | "postgres" | "mysql" | "libsql";
  /** Shown at startup (no credentials). */
  readonly description: string;
  /** True when other processes can share this database, so commits must be broadcast. */
  readonly shared: boolean;
  /**
   * True when `write` runs transactions one at a time in call order, each seeing the ones before
   * it, so callers may queue the next write before the last one commits.
   */
  readonly pipelined?: boolean;
  /** True when it's worth running a due job without claiming it first: see Scheduler.reserve. */
  readonly directJobs?: boolean;
  init(): Promise<void>;
  /** Runs `fn` on a consistent read-only snapshot. */
  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T>;
  /**
   * Runs `fn` in a serializable read-write transaction. It may be retried on conflicts.
   * `committed` (pipelined drivers only) is called once it has committed, before the next write
   * starts; if it throws, so does the write, which stays committed.
   */
  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void, ahead?: Ahead): Promise<T>;
  /** It makes use of `ahead`. */
  readonly readsAhead?: boolean;
  /** Sends a message to other instances once the transaction commits. */
  publish?(tx: Exec, message: string): Promise<void>;
  /** Receives messages published by any instance (including this one). `onMissed`: some may have been lost. */
  subscribe?(onMessage: (message: string) => void, onMissed?: () => void): Promise<void>;
  /** Query plan lines, used for missing-index warnings (SQLite only). */
  explain?(tx: Exec, sql: string, params: unknown[]): Promise<string[]>;
  /** Refreshes the planner's statistics (SQLite only); called after indexes are created. */
  optimize?(): Promise<void>;
  /** Runs a count that reads a whole table where it holds nobody up, or gives null: then read() does (SQLite only). */
  countAside?(sql: string): Promise<Row[] | null>;
  /** Remembers this moment, for writtenSince() (Postgres only). */
  moment?(): Promise<string>;
  /** Ids of the documents that any instance wrote since then, `limit` at most, with maybe some from just before. */
  writtenSince?(tx: Exec, moment: string, limit: number): Promise<string[]>;
  /** Why new data can't be stored right now, or null when it can (SQLite only). */
  storageFull?(): string | null;
  close(): Promise<void>;
}

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
  /** As Semaphore's: here nothing ever runs at the same time. */
  runAlone<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(fn);
  }
}

/** Runs at most `limit` tasks at once; the rest wait in order. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Runs `fn` with nothing else running: after what was asked for before it, and before the rest. */
  async runAlone<T>(fn: () => Promise<T>): Promise<T> {
    // Every slot, asked for at once: they come in order, so two of these can't each hold half.
    await Promise.all(Array.from({ length: this.limit }, () => this.acquire()));
    try {
      return await fn();
    } finally {
      for (let i = 0; i < this.limit; i++) this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release() {
    // Hand the slot straight to the next waiter, so a new caller can't take it first.
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

const choiceSetting = process.env.ONEBASE_INDEX_CHOICE_MS?.trim() || "1";
/** From how many milliseconds on a statement is slow, not counting 5 µs for each row it finds. 0: all are. */
export const indexChoice = { fromMs: /^(off|false|no)$/i.test(choiceSetting) ? Infinity : Number(choiceSetting) >= 0 ? Number(choiceSetting) : 1 };

/**
 * The slow statements of each connection, and whether they were so more than once: the first time may be for a cold cache.
 * Without STAT4, SQLite's plan for one doesn't depend on its parameters.
 */
const slowOnes = new WeakMap<Database, Map<string, Slow & { again: boolean }>>();
const MAX_SLOW = 1000;

/**
 * Exec.all() of a SQLite connection. A statement runs as it is until it has been slow twice. From then on `choose` goes
 * first, and may spend a part of the time it took on looking for a shorter way.
 */
export function allNow(db: Database, sql: string, params: unknown[], choose?: Choose): Row[] {
  const query = (sql: string, params: unknown[]) => db.query(sql).all(...(params as any[])) as Row[];
  const { fromMs } = indexChoice;
  if (!choose || fromMs === Infinity) return query(sql, params);
  let slow = slowOnes.get(db);
  if (!slow) slowOnes.set(db, (slow = new Map()));
  let known = slow.get(sql);
  if (!known && fromMs === 0) slow.set(sql, (known = { ms: Infinity, index: plannedIndex(db, sql, params), again: true }));
  const chosen = known?.again && choose(query, known);
  if (chosen) {
    if (chosen.usual) fade(slow, sql, known!, fromMs);
    return chosen.rows;
  }
  const started = unguardedNow();
  const found = query(sql, params);
  const took = unguardedNow() - started - found.length * 0.005;
  if (known) {
    if (took >= fromMs && !known.again) Object.assign(known, { index: plannedIndex(db, sql, params), again: true });
    fade(slow, sql, known, fromMs, took);
  } else if (took >= fromMs) {
    if (slow.size >= MAX_SLOW) slow.clear();
    slow.set(sql, { ms: took, index: null, again: false });
  }
  return found;
}

/** One that was slow for other values, or by chance, is forgotten little by little. */
function fade(slow: Map<string, Slow>, sql: string, known: Slow, fromMs: number, took = 0) {
  known.ms = Math.max(took, known.ms * 0.98);
  if (known.ms < fromMs) slow.delete(sql);
}

function plannedIndex(db: Database, sql: string, params: unknown[]): string | null {
  // Finalized: Bun leaves it open after all(), and dropping an index fails while it is.
  using explain = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const plan = explain.all(...(params as any[])) as { detail: string }[];
  const read = plan.flatMap(({ detail }) => /^(?:SEARCH|SCAN) documents(?: USING (?:COVERING )?INDEX (\S+))?/.exec(detail)?.slice(1) ?? []);
  return read.length === 1 ? (read[0] ?? null) : null;
}

/**
 * Runs `fn` with a `tx` that refuses every statement once `fn` is done. A call nobody awaited can
 * come that late, and would run outside of any transaction, or in somebody else's.
 */
export async function whileOpen<T>(tx: Exec, fn: (tx: Exec) => Promise<T>): Promise<T> {
  let open = true;
  try {
    return await fn({
      all: (sql, params, choose) => (open ? tx.all(sql, params, choose) : Promise.reject(alreadyFinished())),
      get: (sql, params) => (open ? tx.get(sql, params) : Promise.reject(alreadyFinished())),
      run: (sql, params) => (open ? tx.run(sql, params) : Promise.reject(alreadyFinished())),
      early: tx.early && ((sql, params) => (open ? tx.early!(sql, params) : Promise.reject(alreadyFinished()))),
    });
  } finally {
    open = false;
  }
}

/**
 * Runs `fn` in a savepoint: its writes are undone if it throws. Works on every driver. Savepoints
 * are a stack, so two of them must never overlap (see turns.ts). `lost` is called if the writes
 * couldn't be undone, because the database has ended the transaction: it mustn't commit then.
 */
export async function savepoint<T>(tx: Exec, fn: () => Promise<T>, lost: (err: unknown) => void): Promise<T> {
  const name = `sp_${newId()}`;
  await tx.run(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await tx.run(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    try {
      await tx.run(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.run(`RELEASE SAVEPOINT ${name}`);
    } catch {
      lost(err);
    }
    throw err;
  }
}

async function retrying<T>(fn: () => Promise<T>, isConflict: (err: unknown) => boolean, attempts = 8): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts - 1 || !isConflict(err)) throw err;
      await Bun.sleep(Math.random() * 10 * 2 ** i);
    }
  }
}

// ---------- SQLite (bun:sqlite) ----------

/**
 * Local SQLite file in WAL mode. A separate reader connection gives queries a committed
 * snapshot while a mutation's transaction is still open.
 */
const OPTIMIZE_INTERVAL_MS = 60 * 60 * 1000;
/** Also optimize after this many write transactions: a database that starts empty grows fast. */
const OPTIMIZE_EVERY_WRITES = 1000;
/** How often free pages go back to the filesystem and the WAL is trimmed. */
const MAINTAIN_INTERVAL_MS = 5 * 60 * 1000;
/** Freed in slices this big, with writes going in between; at most the second per run. */
const VACUUM_STEP_BYTES = 1 << 20;
const VACUUM_MAX_BYTES = 256 << 20;
/** The WAL file is cut back to this size after a checkpoint, instead of keeping its peak size. */
const WAL_SIZE_LIMIT = 64 << 20;
/** With less room than this left on the disk, the database's growth is measured out (see limitGrowth). */
const GROWTH_CHECK_BYTES = 2 ** 30;
/** Growth left below which a write may well not fit. */
const NEARLY_FULL_BYTES = 16 * 2 ** 20;
/** SQLite's own limit on the number of pages, for a database that may grow freely. */
const MAX_PAGES = 4294967294;
/** After a write didn't fit, the storage counts as full for this long, even if a smaller one still would. */
const FULL_FOR_MS = 60_000;
/** Pages waiting in the log at which they're moved into the database: SQLite's default. */
const CHECKPOINT_PAGES = 1000;
/**
 * Pages in the log after which it's made to start over. Writes wait for that, since there would
 * always be one more page in it: for two trips to the disk, however long the log is. (At 16,000
 * the slowest 1% of writes were a third faster still, for a file four times as big.)
 */
const LOG_RESTART_PAGES = 4000;
/** How often a backup looks at the log's size while it copies the database (see LogBudget). */
const COPY_LOG_CHECK_MS = 20;
/** A group commit closes after this many writes or this long, even while more are waiting. */
const GROUP_MAX_WRITES = 512;
const GROUP_MAX_MS = 20;
/** How much memory vector indexes may use, unless ONEBASE_VECTOR_MEMORY_MB says otherwise (0: none, they're searched in the file). */
const VECTOR_MEMORY_MB = 2048;
/** On a small server they leave this much for everything else: a server that runs out of memory is killed. */
const OTHER_MEMORY_MB = 192;

/** How much memory the server may use, in bytes: the machine's, or less where a limit is set on it. */
export function memoryLimit(gauge = memoryGauge()): number {
  return Math.min(os.totalmem(), gauge?.()?.limit ?? Infinity);
}

/** The default, in MB: `limit` is the machine's memory in bytes, or less where a limit is set on the server. */
export function defaultVectorMemory(limit = memoryLimit()): number {
  const mb = limit / 2 ** 20;
  return Math.min(VECTOR_MEMORY_MB, Math.max(mb - OTHER_MEMORY_MB, mb / 4));
}

/** A number from the environment, or null when it isn't set to one. */
export function envNumber(name: string): number | null {
  const value = process.env[name];
  return value && Number(value) >= 0 ? Number(value) : null;
}

/**
 * How much of a SQLite file each connection reads through memory-mapping, unless
 * ONEBASE_SQLITE_MMAP_MB says otherwise (0: off). SQLite's own page cache is about 8 MB per
 * connection, and a read connection drops all of it whenever the writer commits, so a database
 * larger than that was re-read from the OS on every scan. Mapped pages stay in the OS cache across
 * commits and aren't copied. A disk I/O error under a mapping ends the process (SIGBUS) rather than
 * failing the call, so set 0 for a database on a network filesystem.
 */
const SQLITE_MMAP_MB = 256;
/**
 * With up to this much memory each connection maps less, an eighth of it. The OS can take mapped
 * pages back at any time, but they count as the process's own, and JavaScriptCore goes by that to
 * decide how hard to collect garbage: with 512 MB, two connections mapping 256 MB each made that
 * stop the server for three times as long. From 900 MB on it made no difference, and reading a
 * whole big table is a little slower with less mapped.
 */
const SMALL_MEMORY_MB = 768;

/** The default, in bytes: `limit` is the machine's memory, or less where a limit is set on the server. */
export function defaultMmapSize(limit = memoryLimit()): number {
  return limit > SMALL_MEMORY_MB * 2 ** 20 ? SQLITE_MMAP_MB * 2 ** 20 : Math.floor(limit / 8);
}

const mmapSize = (byDefault = defaultMmapSize()) => {
  const mb = envNumber("ONEBASE_SQLITE_MMAP_MB");
  return mb === null ? byDefault : Math.floor(mb * 2 ** 20);
};

/** Turns on memory-mapped reads for one connection (see SQLITE_MMAP_MB). */
function useMmap(db: Database) {
  db.run(`PRAGMA mmap_size = ${mmapSize()}`);
}

/** The vector functions libSQL has built in, so vector indexes use the same SQL on both. */
function addVectorFunctions(db: Database) {
  if (typeof db.function !== "function") {
    throw new Error(`onebase needs Bun 1.4.4 or newer for SQLite (this is Bun ${Bun.version}). Run \`bun upgrade\`.`);
  }
  db.function("vector32", { deterministic: true }, vector32);
  db.function("vector_distance_cos", { deterministic: true }, vectorDistanceCos);
}

/** A read-only connection to a SQLite file the server has open in WAL mode (also used by query workers). */
export function openSqliteReader(path: string): Database {
  const reader = new Database(path, { readonly: true, strict: true });
  reader.run("PRAGMA busy_timeout = 5000");
  useMmap(reader);
  addVectorFunctions(reader);
  return reader;
}

/** Whether this SQLite can say what's in its log without moving it. Before 3.51 that request made a whole checkpoint. */
function canReadLog(db: Database): boolean {
  const { version } = db.query("SELECT sqlite_version() AS version").get() as { version: string };
  return Bun.semver.order(version, "3.51.0") >= 0;
}

/** In a smaller file than this a count takes about a millisecond, so it isn't worth a thread. */
const COUNT_ASIDE_BYTES = 16 << 20;

export type SqliteSpace = { pages: number; free: number; pageSize: number; autoVacuum: "none" | "full" | "incremental" };

/** How big a SQLite file is, in pages, and how many of them are free. */
export function sqliteSpace(db: Database): SqliteSpace {
  const pragma = (name: string) => Number(Object.values(db.query(`PRAGMA ${name}`).get() as Row)[0]);
  return {
    pages: pragma("page_count"),
    free: pragma("freelist_count"),
    pageSize: pragma("page_size"),
    autoVacuum: (["none", "full", "incremental"] as const)[pragma("auto_vacuum")] ?? "none",
  };
}

/** Free pages are kept for reuse until they're this much of the file, and at least this big. */
const VACUUM_MIN_FREE_RATIO = 0.25;
const VACUUM_MIN_FREE_BYTES = 64 << 20;

/** Is enough of the file free space that it's worth giving back to the filesystem? */
export function worthVacuuming(space: SqliteSpace): boolean {
  return space.free * space.pageSize >= VACUUM_MIN_FREE_BYTES && space.free >= space.pages * VACUUM_MIN_FREE_RATIO;
}

export class SqliteDriver implements Driver {
  readonly dialect: Dialect;
  readonly vectors: VectorCache | null;
  /** Searches the vector indexes that aren't in memory. Null without workers, and for a database that's in memory itself: only this connection can read it. */
  readonly scanner: VectorScanner | null;
  readonly kind = "sqlite";
  readonly shared = false;
  readonly pipelined = true;
  readonly writer: Database;
  /** The SQLite synchronous mode the writer runs with (ONEBASE_SYNCHRONOUS). */
  readonly synchronous: string;
  reader: Database;
  /** Told when the planner's statistics changed, for connections elsewhere (the query workers'). */
  onStatistics: (() => void) | null = null;
  private readonly reads = new SerialQueue();
  private readonly writes = new SerialQueue();
  /** Writes queued but not started: while there are any, the open group keeps going. */
  private waitingWrites = 0;
  /** Writes done in the open transaction, answered when it commits. */
  private group: { resolve: () => void; reject: (err: unknown) => void }[] = [];
  private groupStarted = 0;
  /** Set while the open group is waiting out a turn of the event loop before committing. */
  private groupTurn: ReturnType<typeof setImmediate> | null = null;
  private optimizeTimer: ReturnType<typeof setInterval> | null = null;
  private maintainTimer: ReturnType<typeof setInterval> | null = null;
  private writeCount = 0;
  /** Set while the disk is so short of room that the file's growth is limited. */
  private growthLimited = false;
  /** Set when the file may only grow a little more. */
  private nearlyFull = false;
  /** When a write last failed for lack of room. */
  private lastFull = -Infinity;
  /** Null for a database in memory: only this connection can read it. */
  readonly counts: Counts | null;
  /** Backups reading the database now: meanwhile their threads look after the log (see snapshot.ts). */
  private copying = 0;
  /** Ends the watch on the log that those backups share. */
  private stopPacing: (() => void) | null = null;
  /**
   * The thread that checkpoints the log (see checkpoint.ts). Undefined until there's been enough in
   * the log for one, null where there can't be: then commits do it on this thread, as SQLite does.
   */
  private checkpointer: CheckpointThread | null | undefined;
  /** Set from when the thread is asked for a pass until it has made it. */
  private checkpointing = false;
  /** Pages in the log at the last pass, 0 once it has started over. */
  private logAtPass = 0;
  /** How many the log may grow by during a pass before writes wait for its end. */
  private logMayGrow = Infinity;
  private closed = false;

  constructor(readonly path: string) {
    const vectorMb = envNumber("ONEBASE_VECTOR_MEMORY_MB") ?? defaultVectorMemory();
    const vectorWorkers = envNumber("ONEBASE_VECTOR_WORKERS") ?? undefined;
    this.vectors = vectorMb > 0 ? new VectorCache(vectorMb * 2 ** 20, vectorWorkers) : null;
    this.scanner = path === ":memory:" || vectorWorkers === 0 ? null : new VectorScanner(path, mmapSize(), () => this.checkpoint());
    this.counts = path === ":memory:" ? null : new Counts(path);
    this.dialect = {
      ...(this.vectors ? withVectorCache(this.vectors) : sqliteDialect),
      scanVectors: (tx, scan) => this.scanVectors(tx, scan),
    };
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.writer = new Database(path, { create: true, strict: true });
    // First: the statements below fail at once if another process holds the database, as a server that is just stopping does.
    this.writer.run("PRAGMA busy_timeout = 5000");
    // What a killed server left in the log can be a lot: not for the first commit below to move.
    this.writer.run("PRAGMA wal_autocheckpoint = 0");
    // Only takes effect before the first table exists; `onebase vacuum` turns it on for older files.
    this.writer.run("PRAGMA auto_vacuum = INCREMENTAL");
    this.writer.run("PRAGMA journal_mode = WAL");
    this.writer.run(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT}`);
    // NORMAL skips fsync per commit (safe against app crashes, not power loss);
    // ONEBASE_SYNCHRONOUS=FULL/EXTRA buys power-loss durability at write speed.
    this.synchronous = ["OFF", "NORMAL", "FULL", "EXTRA"].includes(process.env.ONEBASE_SYNCHRONOUS ?? "")
      ? process.env.ONEBASE_SYNCHRONOUS!
      : "NORMAL";
    this.writer.run(`PRAGMA synchronous = ${this.synchronous}`);
    if (path !== ":memory:") useMmap(this.writer);
    addVectorFunctions(this.writer);
    for (const sql of this.dialect.ddl) this.writer.run(sql);
    // Without statistics SQLite can't tell a selective index from a useless one, and a range
    // query on an expression index falls back to scanning the table and sorting it. Analyze what
    // was never analyzed now, and keep the statistics fresh as the data grows.
    this.writer.run("PRAGMA analysis_limit = 1000");
    this.writer.run("PRAGMA optimize = 0x10002");
    if (path === ":memory:" || !canReadLog(this.writer)) this.checkpointer = null;
    if (this.checkpointer !== null && this.log().waiting >= CHECKPOINT_PAGES) this.startCheckpointer();
    else this.setAutocheckpoint();
    if (path !== ":memory:") {
      this.optimizeTimer = setInterval(() => void this.optimize().catch(() => {}), OPTIMIZE_INTERVAL_MS);
      this.optimizeTimer.unref?.();
      this.maintainTimer = setInterval(() => void this.maintain().catch(() => {}), MAINTAIN_INTERVAL_MS);
      this.maintainTimer.unref?.();
    }
    if (path === ":memory:") {
      this.reader = this.writer;
    } else {
      this.reader = this.openReader();
      if (this.vectors) this.vectors.apart = (fn) => this.readApart(fn);
    }
  }

  /** Pages in the log, and how many of them aren't in the database yet. Not during a transaction. */
  private log(): { pages: number; waiting: number } {
    const { log, checkpointed } = this.writer.query("PRAGMA wal_checkpoint(NOOP)").get() as { log: number; checkpointed: number };
    return { pages: log, waiting: log - checkpointed };
  }

  private startCheckpointer() {
    const lost = () => {
      this.checkpointer = null;
      this.setAutocheckpoint();
    };
    try {
      this.checkpointer = new CheckpointThread(this.path, this.synchronous, lost);
      this.setAutocheckpoint();
    } catch {
      lost();
    }
  }

  /** Whether commits checkpoint the log themselves: only while no thread does. */
  private setAutocheckpoint() {
    if (this.closed) return;
    const elsewhere = this.copying > 0 || (this.checkpointer && !this.growthLimited);
    this.writer.run(`PRAGMA wal_autocheckpoint = ${elsewhere ? 0 : CHECKPOINT_PAGES}`);
  }

  /** After a commit: has enough been added to the log for the thread to move it? */
  private checkLog() {
    // On a disk that's short of room the log is kept small, by every commit that makes it bigger.
    if (this.checkpointer === null || this.copying || this.growthLimited) return;
    let pages: number, waiting: number;
    try {
      ({ pages, waiting } = this.log());
    } catch {
      return; // in the middle of a write, or closed; whatever it is, the next commit looks again
    }
    if (!this.checkpointer) {
      if (pages >= CHECKPOINT_PAGES / 2) this.startCheckpointer();
      return;
    }
    if (pages < this.logAtPass) this.logAtPass = 0;
    if (this.checkpointing) {
      // Written faster than the disk can move it, the log would grow from pass to pass.
      if (pages - this.logAtPass < this.logMayGrow) return;
      this.logMayGrow = Infinity; // once for each pass
      const { done } = this.checkpointer;
      void this.writes.run(async () => {
        this.commitGroup(); // what's already written isn't kept waiting for its answer
        await done;
      });
      return;
    }
    // Where a long read keeps pages from being moved, asking again after every commit wouldn't help.
    if (waiting < CHECKPOINT_PAGES || pages - this.logAtPass < CHECKPOINT_PAGES) return;
    this.checkpointing = true;
    this.logMayGrow = Math.max(2 * CHECKPOINT_PAGES, waiting);
    void this.moveLog(this.checkpointer, pages >= LOG_RESTART_PAGES, this.logAtPass)
      .catch(() => {})
      .finally(() => {
        this.checkpointing = false;
        this.checkLog(); // for what was added meanwhile, if no commit follows
      });
    this.logAtPass = pages;
  }

  private async moveLog(thread: CheckpointThread, restart: boolean, logAtPassBefore: number) {
    await thread.pass();
    if (!restart) return;
    // Now with writes waiting, but only for the little that was added in the meantime.
    await this.writes.run(async () => {
      if (this.closed || this.copying) return;
      this.commitGroup();
      const { pages, waiting } = this.log();
      // Not even what was there at the pass before is moved: a long read needs it, and writes don't wait for that.
      if (pages - waiting >= logAtPassBefore) await thread.restart();
    });
  }

  /** Reads on a connection of its own, so that other reads don't wait for it. */
  private async readApart<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    const own = this.openReader();
    try {
      own.run("BEGIN");
      const result = await whileOpen(this.exec(own), fn);
      own.run("COMMIT");
      return result;
    } finally {
      own.close();
    }
  }

  /** A search of a vector index that isn't in memory, on a worker. Null for one so small that it's quicker right here. */
  private async scanVectors(tx: Exec, scan: VectorScan) {
    if (!this.scanner?.usable || !(await tx.get(`SELECT 1 FROM "${scan.name}" LIMIT 1 OFFSET ${AT_ONCE}`))) return null;
    const results = this.scanner.run(scan).then((found) => {
      if (found?.read != null) this.vectors?.counted(scan.name, found.read);
      return found && found.hits;
    });
    return { results };
  }

  /** Moves what it can of the log into the file, so that the next write starts the log over unless someone still reads from it. */
  private async checkpoint() {
    await this.writes.run(async () => {
      this.commitGroup();
      if (this.copying) return; // a backup's thread looks after the log (see snapshot.ts)
      if (this.checkpointer) await this.checkpointer.pass();
      else this.writer.run("PRAGMA wal_checkpoint(PASSIVE)");
    });
  }

  private openReader(): Database {
    return openSqliteReader(this.path);
  }

  get description() {
    return `${this.path} (synchronous=${this.synchronous})`;
  }

  /**
   * Refreshes the planner's statistics. Queued with the writes, since they only change when
   * nothing is mid-transaction. A connection keeps the statistics it loaded along with the
   * schema, so when they changed the reader is reopened (between reads) to plan with them.
   */
  async optimize(): Promise<void> {
    const changed = await this.writes.run(async () => {
      this.commitGroup();
      const before = this.statistics();
      this.writer.run("PRAGMA optimize");
      return this.statistics() !== before;
    });
    if (!changed || this.reader === this.writer) return;
    await this.reads.run(async () => {
      this.reader.close();
      this.reader = this.openReader();
    });
    this.onStatistics?.();
  }

  /** Page counts behind `onebase doctor`'s free-space warning and the vacuum below. */
  space(): SqliteSpace {
    return sqliteSpace(this.writer);
  }

  /**
   * Gives free pages left by deleted documents back to the filesystem, a slice at a time once
   * they're a good part of the file, and cuts the WAL back to nothing. Queued with the writes.
   */
  async maintain(): Promise<void> {
    if (this.reader === this.writer) return;
    await this.reads.run(async () => this.vectors?.evictIdle());
    for (let freed = 0; freed < VACUUM_MAX_BYTES; freed += VACUUM_STEP_BYTES) {
      const took = await this.writes.run(async () => {
        this.commitGroup();
        const space = this.space();
        // Once started, it frees them all rather than hovering at the threshold.
        if (space.autoVacuum !== "incremental" || !space.free || (freed === 0 && !worthVacuuming(space))) return null;
        const started = performance.now();
        this.writer.run(`PRAGMA incremental_vacuum(${Math.floor(VACUUM_STEP_BYTES / space.pageSize)})`);
        return performance.now() - started;
      });
      if (took === null) break;
      await Bun.sleep(took); // writes get at least half the time
    }
    await this.writes.run(async () => {
      this.commitGroup();
      await this.checkpointer?.pass(); // leaves the one below nothing to wait for the disk for
      // A read in progress still uses the WAL, and waiting for it here would stall this thread
      // (and so the read itself). Another process's reader makes the checkpoint stop short instead.
      if (!this.reader.inTransaction && !this.copying) {
        this.writer.run("PRAGMA busy_timeout = 0");
        try {
          this.writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally {
          this.writer.run("PRAGMA busy_timeout = 5000");
        }
      }
    });
  }

  /**
   * Rewrites the whole file without free pages (`onebase vacuum`), turning on incremental vacuum
   * and moving documents to a rowid table for a database created before onebase did those. Writes
   * wait until it's done.
   */
  async vacuum(): Promise<void> {
    await this.writes.run(async () => {
      this.commitGroup();
      await this.checkpointer?.pass(); // and isn't in the way of the one below
      this.rebuildDocuments();
      this.writer.run("PRAGMA auto_vacuum = INCREMENTAL");
      this.writer.run("VACUUM");
      this.writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    });
  }

  /** Whether documents is still the WITHOUT ROWID table older versions made. */
  get oldDocumentsLayout(): boolean {
    const row = this.writer.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'").get() as { sql: string } | null;
    return /WITHOUT\s+ROWID/i.test(row?.sql ?? "");
  }

  /** Moves documents to a rowid table, in creation order, keeping its indexes. All or nothing. */
  private rebuildDocuments() {
    if (!this.oldDocumentsLayout) return;
    this.writer.transaction(() => {
      const indexes = this.writer.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'documents' AND sql IS NOT NULL").all() as { sql: string }[];
      this.writer.run("CREATE TABLE _documents_rebuild (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, ct REAL NOT NULL, doc TEXT NOT NULL)");
      this.writer.run("INSERT INTO _documents_rebuild (id, tbl, ct, doc) SELECT id, tbl, ct, doc FROM documents ORDER BY tbl, ct, id");
      this.writer.run("DROP TABLE documents");
      this.writer.run("ALTER TABLE _documents_rebuild RENAME TO documents");
      for (const { sql } of indexes) this.writer.run(sql);
    })();
    this.writer.run("PRAGMA optimize = 0x10002");
  }

  private statistics(): string {
    try {
      const row = this.writer.query("SELECT group_concat(idx || ':' || stat) AS s FROM (SELECT idx, stat FROM sqlite_stat1 ORDER BY idx)").get() as { s: string | null } | null;
      return row?.s ?? "";
    } catch {
      return ""; // never analyzed: no statistics table yet
    }
  }

  /**
   * Lets the file grow only as far as the disk's reserve (see disk.ts). Beyond that SQLite answers
   * that the database is full, while deletes still have room for the log they need. Halved, since a
   * new page is written to the log first and to the file later.
   */
  private limitGrowth() {
    if (this.path === ":memory:") return;
    const disk = diskRoom(this.path);
    const limited = disk !== null && disk.room < GROWTH_CHECK_BYTES;
    if (!limited && !this.growthLimited) return;
    if (limited !== this.growthLimited) {
      this.growthLimited = limited;
      this.setAutocheckpoint();
    }
    let pages = MAX_PAGES;
    this.nearlyFull = false;
    if (limited) {
      const pragma = (name: string) => Number(Object.values(this.writer.query(`PRAGMA ${name}`).get() as Row)[0]);
      const used = pragma("page_count");
      const pageSize = pragma("page_size");
      const onlyInLog = Math.max(0, used * pageSize - (statSync(this.path, { throwIfNoEntry: false })?.size ?? 0));
      pages = used + Math.floor(Math.max(0, disk.room - onlyInLog) / 2 / pageSize);
      this.nearlyFull = (pages - used) * pageSize < NEARLY_FULL_BYTES;
    }
    this.writer.run(`PRAGMA max_page_count = ${pages}`);
  }

  private get recentlyFull() {
    return performance.now() - this.lastFull < FULL_FOR_MS;
  }

  storageFull(): string | null {
    if (this.path === ":memory:") return null;
    const disk = diskRoom(this.path);
    return this.recentlyFull || (disk !== null && disk.room <= 0) ? describeFullDisk(this.path) : null;
  }

  /** SQLite's "database or disk is full" as an error that says what to do about it; others as they are. */
  private explained(err: unknown): unknown {
    if ((err as { code?: string } | null)?.code !== "SQLITE_FULL") return err;
    this.lastFull = performance.now();
    return new StorageFullError(describeFullDisk(this.path));
  }

  /**
   * `write`: one write's own state. An error such as a full disk makes SQLite undo the whole
   * transaction, and a handler that caught it would go on writing outside of any. So from then on
   * everything it tries fails with that same error.
   */
  private exec(db: Database, write?: { lost?: unknown }): Exec {
    const attempt = <T>(fn: () => T): T => {
      if (write?.lost) throw write.lost;
      try {
        return fn();
      } catch (err) {
        if (!write) throw err;
        const explained = this.explained(err);
        if (!db.inTransaction) write.lost = explained;
        throw explained;
      }
    };
    return {
      all: async (sql, params = [], choose) => attempt(() => allNow(db, sql, params, choose)),
      get: async (sql, params = []) => attempt(() => (db.query(sql).get(...(params as any[])) as Row | null) ?? null),
      run: async (sql, params = []) => attempt(() => ({ changes: db.query(sql).run(...(params as any[])).changes })),
    };
  }

  async init() {}

  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    // In-memory databases have a single connection, so reads queue behind writes (and must not
    // see a group that hasn't committed).
    if (this.reader === this.writer) {
      return this.writes.run(() => {
        this.commitGroup();
        return whileOpen(this.exec(this.writer), fn);
      });
    }
    return this.reads.run(async () => {
      this.reader.run("BEGIN");
      try {
        return await whileOpen(this.exec(this.reader), fn);
      } finally {
        this.reader.run("COMMIT");
      }
    });
  }

  /**
   * Group commit: writes queued behind each other share one transaction, each in a savepoint so
   * a failing one is undone alone. The group commits a turn after no write is waiting (or once
   * it's grown big or old), and only then are its callers answered, so N writes cost one fsync.
   * A write with something to do once it's committed closes its group itself.
   */
  write<T>(fn: (tx: Exec) => Promise<T>, onCommitted?: (result: T) => void): Promise<T> {
    this.waitingWrites++;
    const done = this.writes.run(async () => {
      this.waitingWrites--;
      // A write that doesn't fit undoes its whole group, so when one might not, each is on its own.
      if (this.nearlyFull || this.recentlyFull) this.commitGroup();
      if (!this.writer.inTransaction) {
        this.limitGrowth();
        this.writer.run("BEGIN IMMEDIATE");
        this.groupStarted = performance.now();
      }
      this.writer.run("SAVEPOINT onebase_write");
      let result: T;
      const own: { lost?: unknown } = {};
      try {
        result = await whileOpen(this.exec(this.writer, own), fn);
        if (own.lost) throw own.lost;
        this.writer.run("RELEASE onebase_write");
      } catch (caught) {
        const err = own.lost ?? this.explained(caught);
        if (this.writer.inTransaction) {
          this.writer.run("ROLLBACK TO onebase_write");
          this.writer.run("RELEASE onebase_write");
          this.endGroupIfDone();
        } else {
          // SQLite rolled the whole transaction back (I/O error, disk full): the group is lost.
          this.failGroup(err);
        }
        throw err;
      }
      const committed = new Promise<void>((resolve, reject) => this.group.push({ resolve, reject }));
      if (!onCommitted) this.endGroupIfDone();
      else if (this.commitGroup()) onCommitted(result);
      return { result, committed };
    });
    return done.then(async ({ result, committed }) => {
      await committed;
      return result;
    });
  }

  private endGroupIfDone() {
    if (this.group.length >= GROUP_MAX_WRITES || performance.now() - this.groupStarted >= GROUP_MAX_MS) {
      this.commitGroup();
    } else if (this.waitingWrites === 0) {
      this.commitNextTurn();
    }
  }

  /**
   * A request only becomes a queued write once its handler has run, and a write with nothing
   * ahead of it runs before the next socket is even read. So nothing would ever be waiting: the
   * group waits one turn of the event loop for the requests that have already arrived.
   */
  private commitNextTurn() {
    this.groupTurn ??= setImmediate(() => {
      this.groupTurn = null;
      // Otherwise the last of those writes comes back here when it's done.
      if (this.waitingWrites === 0) void this.writes.run(async () => this.commitGroup());
    });
  }

  /** Commits the open group, if any, and answers its writes. False if it failed. Runs on the write queue. */
  private commitGroup(): boolean {
    if (this.groupTurn) {
      clearImmediate(this.groupTurn);
      this.groupTurn = null;
    }
    if (!this.writer.inTransaction) return true;
    try {
      this.writer.run("COMMIT");
    } catch (err) {
      this.failGroup(this.explained(err));
      return false;
    }
    const group = this.group;
    this.group = [];
    for (const w of group) w.resolve();
    this.checkLog();
    const before = this.writeCount;
    this.writeCount += group.length;
    if (Math.floor(before / OPTIMIZE_EVERY_WRITES) !== Math.floor(this.writeCount / OPTIMIZE_EVERY_WRITES)) {
      void this.optimize().catch(() => {}); // queued behind the writes waiting now
    }
    return true;
  }

  private failGroup(err: unknown) {
    try {
      if (this.writer.inTransaction) this.writer.run("ROLLBACK");
    } catch {}
    const group = this.group;
    this.group = [];
    for (const w of group) w.reject(err);
  }

  /**
   * Writes a consistent copy of the database to `path`, and checks it, on a thread of its own: reads
   * and writes go on meanwhile. Without a thread it's done on this one, and `log` says so.
   */
  async snapshot(path: string, opts: { signal?: AbortSignal; log?: Logger } = {}): Promise<void> {
    // The usual size on a small server too. It's mapped only while the copy is made, and that takes about a quarter less time.
    const mmapBytes = mmapSize(SQLITE_MMAP_MB * 2 ** 20);
    // Another connection to an in-memory database would find it empty.
    const noThread = this.path === ":memory:" ? "in memory" : await this.snapshotAside(path, mmapBytes, opts.signal);
    if (noThread === null) return;
    opts.log?.warn(`Copying the database on the main thread, so nothing else is answered until it's done: a thread for it didn't start (${noThread}).`);
    await this.reads.run(async () => copyDatabase(this.reader, path));
    const damage = findDamage(Database, path, mmapBytes > 0);
    if (damage) throw new Error(`The snapshot failed its integrity check (${damage}).`);
  }

  /** snapshotOnThread(), with the log left to it until it's done with the database. */
  private async snapshotAside(to: string, mmapBytes: number, signal?: AbortSignal): Promise<string | null> {
    let copied = false;
    const onCopied = () => {
      if (copied) return;
      copied = true;
      if (--this.copying > 0) return;
      this.stopPacing?.();
      this.setAutocheckpoint();
    };
    if (this.copying++ === 0) {
      this.setAutocheckpoint();
      this.stopPacing = this.paceLog();
    }
    try {
      return await snapshotOnThread({ from: this.path, to, mmapBytes, signal, onCopied });
    } finally {
      onCopied();
    }
  }

  private logBytes(): number {
    return statSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  }

  async countAside(sql: string): Promise<Row[] | null> {
    if (!this.counts || (statSync(this.path, { throwIfNoEntry: false })?.size ?? 0) + this.logBytes() < COUNT_ASIDE_BYTES) return null;
    return this.counts.run(sql);
  }

  /** Holds writes back when they make the log grow too fast for a backup, until the returned function is called. */
  private paceLog(): () => void {
    const budget = new LogBudget(this.logBytes(), performance.now());
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    let pausing = false;
    const timer = setInterval(() => {
      const wait = budget.wait(this.logBytes(), performance.now());
      if (!wait || pausing) return;
      pausing = true;
      // One pause at a time, in the writes' own queue: those already waiting go first.
      void this.writes.run(async () => {
        this.commitGroup();
        await Promise.race([Bun.sleep(wait), stopped]);
        pausing = false;
      });
    }, COPY_LOG_CHECK_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  }

  async explain(tx: Exec, sql: string, params: unknown[]) {
    // Not through tx.all(): a cached (never finalized) EXPLAIN statement pins the
    // reader connection's WAL snapshot in bun:sqlite, so later reads never see new commits.
    // Either connection yields the same plan.
    const db = this.reader.inTransaction ? this.reader : this.writer;
    const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
    try {
      return (stmt.all(...(params as any[])) as Row[]).map((r) => String(r.detail));
    } finally {
      stmt.finalize();
    }
  }

  async close() {
    if (this.optimizeTimer) clearInterval(this.optimizeTimer);
    if (this.maintainTimer) clearInterval(this.maintainTimer);
    this.stopPacing?.(); // a copy still being made has a connection of its own, and can finish
    this.counts?.close();
    try {
      await this.optimize();
    } catch {}
    // Before the writer: the last connection to close empties the log and deletes it.
    await Promise.all([this.vectors?.close(), this.scanner?.close(), this.checkpointer?.close()]);
    if (this.reader !== this.writer) this.reader.close();
    this.closed = true;
    this.writer.close();
  }
}

// ---------- Postgres (Bun.SQL) ----------

const CHANNEL = "onebase_commits";

/** Writes that share a transaction. Postgres looks up more than 64 savepoints of one in a slower way. */
const PG_GROUP_WRITES = 64;
/** No other write joins a transaction that has been going for this long. */
const PG_GROUP_MS = 50;
/** Instances that conflict take turns (see PgWrites), for this many transactions at most before they try without. */
const PG_TURNS = 64;
/** What a turn may cost the others: the wait for those that are going, and its own time. After one that took longer there are none for a while. */
const PG_TURN_MS = 250;
const PG_TURN_REST_MS = 10_000;
/** A write that has lost this often asks for a turn all the same: next to many short ones it might lose until it's refused. */
const PG_TURN_LOSSES = 5;
/** But after each turn there's none for this many times as long as it took, so the others have most of the time to themselves. */
const PG_TURN_APART = 3;
/** A turn that has time for fewer writes than this isn't worth stopping the others for. */
const PG_TURN_WRITES = 8;
/** For this long after a commit of a server that knows nothing of turns, this one writes as that one does. */
const PG_OLDER_MS = 60_000;
/** Marks the notices of servers that take turns. The JSON in front of it reads the same. */
const PG_TAKES_TURNS = " ";
/** How often a write is tried on its own. */
const PG_ATTEMPTS = 20;
/** After this many of them it waits a little before each. */
const PG_AT_ONCE = 3;
/** A write that takes longer than this doesn't keep the ones before it waiting: they are saved without it. */
const PG_SLOW_MS = 250;
/** How long to go on asking whether a transaction was saved, when the connection was lost while saving it. */
const PG_UNSURE_MS = 2000;
/** Changes whose answer the engine doesn't look at, so nothing waits for it (see PgWrites). */
const PG_UNSEEN = /^(INSERT INTO documents|UPDATE documents|DELETE FROM documents|INSERT INTO _scheduled|UPDATE _scheduled SET state = 'done|SELECT pg_notify|INSERT INTO _auth_sessions|(INSERT INTO|UPDATE) _auth_attempts|DELETE FROM _auth_attempts(?! WHERE "key" IN))\b/;
/** The one of them that counts all the same: a scheduled mutation has run, if the job was still this server's (see Scheduler.runJob). */
const PG_JOB_DONE = /^UPDATE _scheduled SET state = 'done\b/;
/** After this many of them, or this much, a write waits for the database to catch up. */
const PG_UNSEEN_MAX = 256;
const PG_UNSEEN_CHARS = 1 << 20;
/** A nested mutation's savepoint, as savepoint() names it. */
const PG_SAVEPOINT = /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) (sp_\w+)$/;

const converted = new Map<string, string>();
/** Converts `?` placeholders to $1, $2... (our SQL never has `?` inside literals). */
export function numbered(sql: string): string {
  const known = converted.get(sql);
  if (known !== undefined) return known;
  let i = 0;
  const made = sql.replace(/\?/g, () => `$${++i}`);
  // The same few come again and again. Those without a placeholder may have a name of their own in them.
  if (i && converted.size < 1000) converted.set(sql, made);
  return made;
}

const PG_LOCK_TIMEOUT = "55P03";

/** Another transaction touched the same rows, or kept its lock for too long, so Postgres refused this one. It can be done again. */
const pgConflict = (err: any) => err?.errno === "40001" || err?.errno === "40P01" || err?.errno === PG_LOCK_TIMEOUT;

const lostConnections = new WeakSet<object>();
/**
 * Whether a write failed because its connection to Postgres was lost, or there was none. Only this driver says so of its own errors:
 * a function may throw one that looks the same, about another database. The write may have been saved all the same.
 */
export const connectionLost = (err: unknown) => typeof err === "object" && err !== null && lostConnections.has(err);
export const pgCutOff = (err: any) => /^(57P|08)/.test(err?.errno) || /^ERR_POSTGRES_CONNECTION_/.test(err?.code);
/** For an error that is the driver's own. */
function noteLost(err: any, lost = pgCutOff(err)) {
  if (lost && typeof err === "object" && err !== null) lostConnections.add(err);
  return err;
}

type PgOutcome = { value: unknown } | { err: unknown };
type PgWrite = {
  fn: (tx: Exec) => Promise<unknown>;
  committed?: (result: any) => void;
  ahead?: Ahead;
  answer: (outcome: PgOutcome) => void;
  /** Conflicts it had in a transaction of its own. */
  conflicts: number;
  /** Something it hadn't waited for failed: now it waits for every answer, so the app sees what failed, and where. */
  careful: boolean;
  /** It took too long to share the transaction of others. */
  slow: boolean;
};

/** What Postgres calls a transaction, and which server it was that did. */
type PgName = { id: string; up: string; at: string };

/**
 * Group commit for Postgres. Writes run one after another, in the order they were asked for. The
 * ones that are waiting when a transaction starts share it, each in a savepoint, so one that fails
 * is undone alone; all of them are answered once it has committed. Saving takes several trips to
 * the database and a wait for its disk, however much there is to save.
 *
 * What isn't looked at (BEGIN, an insert, a savepoint) is sent without waiting for its answer.
 * Postgres works through it in order and refuses everything after a failure, so nothing is saved
 * then, and the writes run again: together after a conflict, otherwise in ever smaller groups.
 *
 * A transaction with many writes holds many rows, so two instances soon wait for each other. After
 * a conflict they take turns: every transaction holds a shared lock, and now asks for it alone.
 * That waits for the transactions already going, holds up new ones, and leaves nobody to conflict
 * with. Where that isn't worth it, because of slow writes, there's one write to a transaction, next to
 * those of the others, and it waits as long as it has to. One that keeps losing there still gets a turn now and then.
 *
 * An older onebase knows nothing of turns, and would hardly ever get to save what both change. While
 * one is running (its notices have no PG_TAKES_TURNS), nothing is shared: see PostgresDriver.apart.
 */
class PgWrites {
  private readonly queue: PgWrite[] = [];
  private busy = false;
  /** How many may share a transaction now. */
  private room = PG_GROUP_WRITES;
  /** How many more transactions take turns, or have only one write, and how many will after the next conflict. */
  private turns = 0;
  private single = 0;
  private wary = 2;

  /** `rest`: until when nobody takes turns, from when one that keeps losing may all the same, and until when an older onebase counts as running. */
  constructor(
    private readonly sql: any,
    private readonly rest: { until: number; next: number; older: number },
    private readonly apart: PostgresDriver["apart"],
    private readonly readsAhead: boolean,
  ) {}

  add<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void, ahead?: Ahead): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const answer = (o: PgOutcome) => ("err" in o ? reject(o.err) : resolve(o.value as T));
      // Whoever's write starts the queue, each runs as the call it belongs to (its log lines, say).
      this.queue.push({ fn: AsyncResource.bind(fn), committed, ahead, answer, conflicts: 0, careful: false, slow: false });
      if (!this.busy) void this.run();
    });
  }

  private async run() {
    this.busy = true;
    while (this.queue.length) await this.next();
    this.busy = false;
  }

  /**
   * Only writes that are waiting already: a transaction sees the database as it was at its first
   * statement, and a later write may have been asked for because of something saved since.
   */
  private take(): PgWrite[] {
    const alone = (w: PgWrite) => this.single || w.careful || w.committed;
    let n = 1;
    if (!alone(this.queue[0]!)) while (n < this.room && n < this.queue.length && !alone(this.queue[n]!)) n++;
    return this.queue.splice(0, n);
  }

  private async next() {
    const group: PgWrite[] = [];
    let outcomes: PgOutcome[];
    if (performance.now() < this.rest.older) {
      const { fn, committed, answer } = this.queue.shift()!;
      return this.apart(fn).then((value) => (committed?.(value), answer({ value }))).catch((err) => answer({ err }));
    }
    const now = performance.now();
    const inTurn = this.turns > 0 && (now >= this.rest.until || (now >= this.rest.next && this.queue[0]!.conflicts >= PG_TURN_LOSSES));
    try {
      outcomes = await this.transaction(group, inTurn);
    } catch (err) {
      // Nothing was saved, so it can all run again.
      if (!group.length) group.push(...this.take());
      const only = group.length === 1 ? group[0]! : null;
      if (pgConflict(err)) {
        // At once: whoever was first has just finished, or waits for its turn too.
        if (inTurn) {
          if ((err as any).errno === PG_LOCK_TIMEOUT) this.rest.until = performance.now() + PG_TURN_REST_MS;
          this.leaveTurns();
        } else if (!this.single) {
          this.turns = this.wary;
          this.wary = Math.min(PG_TURNS, this.wary * 2);
          if (performance.now() < this.rest.until) this.leaveTurns();
        } else if (only!.conflicts >= 2) {
          this.turns = 1; // it keeps losing
        }
        if (only && ++only.conflicts >= PG_ATTEMPTS) return only.answer({ err });
        // Without turns, many that try again at once would keep losing to each other.
        if (only && !inTurn && only.conflicts > PG_AT_ONCE) await Bun.sleep(Math.random() * 10 * 2 ** Math.min(6, only.conflicts - PG_AT_ONCE));
      } else if (only) {
        if (only.careful) return only.answer({ err });
        only.careful = true;
      } else {
        this.room = Math.max(1, group.length >> 2); // until the one that failed is on its own
      }
      this.queue.unshift(...group);
      return;
    }
    if (inTurn) this.turns = Math.max(0, this.turns - 1);
    else if (this.single) this.single--;
    else if (group[outcomes.length]?.slow) {
      this.single = this.wary; // there may be more like it
      this.wary = Math.min(PG_TURNS, this.wary * 2);
    } else if (group.length > 1) this.wary = Math.max(2, this.wary >> 1);
    this.room = Math.min(PG_GROUP_WRITES, this.room * 2);
    this.queue.unshift(...group.slice(outcomes.length)); // the transaction's time was up before these were done
    outcomes.forEach((outcome, i) => {
      const { committed, answer } = group[i]!;
      try {
        if (committed && "value" in outcome) committed(outcome.value);
        answer(outcome);
      } catch (err) {
        answer({ err });
      }
    });
  }

  /** One write to a transaction from now on, for as long as there would have been turns. */
  private leaveTurns() {
    this.single = Math.max(this.single, this.turns);
    this.turns = 0;
  }

  /** Puts waiting writes into `group` and runs them in one transaction, as many as there is time for. Returns what to answer them. Throws if nothing was saved. */
  private async transaction(group: PgWrite[], inTurn: boolean): Promise<PgOutcome[]> {
    let conn: any;
    try {
      conn = await this.sql.reserve();
    } catch (err) {
      group.push(...this.take());
      noteLost(err, true);
      return group.map(() => ({ err }));
    }
    const outcomes: PgOutcome[] = [];
    const asked = performance.now();
    /** The first failure that keeps the transaction from being saved. */
    let broken: { err: unknown } | undefined;
    const failed = (err: unknown) => void (broken ??= { err });
    const tell = (query: any) => void query.execute().catch(failed);
    const check = () => {
      if (broken) throw broken.err;
    };
    try {
      tell(conn`BEGIN ISOLATION LEVEL SERIALIZABLE`);
      // Before the first query, which is what decides how recent the data is that it sees. Any table would do.
      if (inTurn) {
        tell(conn`SET LOCAL lock_timeout = '250ms'`); // PG_TURN_MS
        await conn`LOCK TABLE _meta IN EXCLUSIVE MODE`.execute().catch(failed);
      } else {
        tell(conn`LOCK TABLE _meta IN ROW SHARE MODE`);
      }
      group.push(...this.take()); // more have come while this waited for its turn
      check();
      let name: PgName | undefined;
      conn`SELECT txid_current()::text AS id, pg_postmaster_start_time()::text AS up, now()::text AS at`.execute().then((rows: PgName[]) => (name = rows[0]), failed);
      const shared = group.length > 1;
      const hurried = inTurn || shared;
      // A shared transaction waits this long for a row that another one has changed. That mostly ends in a conflict anyway, or is a
      // deadlock, which Postgres looks for after a second.
      if (hurried) tell(conn`SET LOCAL lock_timeout = '50ms'`);
      let running = group[0]!;
      let began = 0;
      const exec = this.exec(conn, running.careful, failed, (id) => running.ahead?.loaded(id), () => {
        const took = performance.now() - began;
        if (inTurn && !outcomes.length && took > PG_TURN_MS && running.conflicts < PG_ATTEMPTS / 2) {
          // The others have waited enough. It goes on next to them, until it has lost too often.
          failed({ errno: PG_LOCK_TIMEOUT });
          throw new Error("This write runs again, next to those of other servers.");
        }
        if (!outcomes.length || took < PG_SLOW_MS) return;
        running.slow = true;
        throw new Error("This write runs again, in a transaction of its own.");
      });
      exec.loadEarly(group.flatMap((w) => w.ahead?.ids ?? []));
      const started = performance.now();
      let until = Infinity;
      for (const w of group) {
        if ((began = performance.now()) > until) break;
        running = w;
        const point: Promise<unknown> | null = shared ? conn`SAVEPOINT onebase_write`.execute().catch(failed) : null;
        let outcome: PgOutcome;
        exec.begin();
        try {
          outcome = { value: await whileOpen(exec, w.fn) };
        } catch (err) {
          outcome = { err };
        }
        w.ahead?.done();
        check();
        if ("err" in outcome || (w.slow && outcomes.length)) {
          if (!shared) {
            tell(conn`ROLLBACK`);
            return [outcome];
          }
          // Something before this write may have failed without anyone knowing yet. Then its savepoint wasn't made, and this would
          // go back to an earlier write's: the transaction would work again and be saved without that write.
          await point;
          check();
          tell(conn`ROLLBACK TO SAVEPOINT onebase_write`);
        }
        if (shared) tell(conn`RELEASE SAVEPOINT onebase_write`);
        if (w.slow && outcomes.length) break;
        // One that failed is told so once the others are saved: it may have failed because of what they wrote.
        outcomes.push(outcome);
        if (until === Infinity) until = performance.now() + PG_GROUP_MS;
      }
      // One wait for all the jobs in it. By then the transaction's name is known too: should the connection be lost while saving, only
      // that can tell whether they have run, and nobody is there to ask for them again.
      if (exec.job()) {
        await exec.job();
        check();
      }
      // COMMIT waits for others that are sending a notice, however long they take to save.
      if (hurried) tell(conn`SET LOCAL lock_timeout TO DEFAULT`);
      const took = performance.now() - started;
      let command: string;
      try {
        command = (await conn`COMMIT`.execute()).command;
      } catch (err) {
        if (pgConflict(err)) throw err;
        // The connection was lost, say. It mustn't run again unless it's certain that it wasn't saved.
        const saved = name && (await this.saved(name));
        if (saved === false) throw err;
        if (!saved) return outcomes.map(() => ({ err: noteLost(err) }));
        command = "COMMIT";
      }
      // That's how Postgres answers when something before it had failed.
      if (command !== "COMMIT") throw new Error("Nothing was saved: a statement in this transaction had failed.");
      // Calls that a write didn't wait for are answered together with COMMIT. What it returned may still change because of them: they go first.
      await new Promise((resolve) => setImmediate(resolve));
      if (inTurn && took > PG_TURN_MS) this.rest.until = performance.now() + PG_TURN_REST_MS;
      if (inTurn && took / outcomes.length > PG_GROUP_MS / PG_TURN_WRITES) this.leaveTurns();
      return outcomes;
    } catch (err) {
      tell(conn`ROLLBACK`);
      throw noteLost(broken?.err ?? err);
    } finally {
      if (inTurn) this.rest.next = performance.now() + (performance.now() - asked) * PG_TURN_APART;
      conn.release();
    }
  }

  /** Whether a transaction was saved, asked on another connection. Undefined when that can't be told. */
  private async saved({ id, up, at }: PgName): Promise<boolean | undefined> {
    const end = performance.now() + PG_UNSURE_MS;
    for (let wait = 5; performance.now() < end; wait *= 2) {
      // After a crash Postgres may give the same id to another transaction. It starts with a checkpoint then, or is another server.
      const asked = this.sql`SELECT txid_status(${id}::bigint) AS status, pg_postmaster_start_time() = ${up}::timestamptz
        AND checkpoint_time < date_trunc('second', ${at}::timestamptz) AS same FROM pg_control_checkpoint()`;
      const rows = await Promise.race([asked.execute().catch(() => null), Bun.sleep(end - performance.now())]);
      const { status, same } = rows?.[0] ?? {};
      if (status === "aborted") return false;
      if (status === "committed" && same) return true;
      if (rows?.[0] && status !== "in progress") return;
      await Bun.sleep(wait); // still saving, or the database can't be reached
    }
  }

  /**
   * `next` is called before every statement, and may throw. `useful` is told which documents were loaded by id, and are small enough to load ahead.
   * `begin` has to be called before each write, and `loadEarly` may be, before the first.
   * `job`: the answer for the last job that was marked done without waiting for it.
   */
  private exec(conn: any, careful: boolean, failed: (err: unknown) => void, useful: (id: string) => void, next: () => void): Exec & { begin(): void; loadEarly(ids: string[]): void; job(): Promise<void> | undefined } {
    /** Reads that aren't answered yet. */
    let asking = 0;
    const ask = async (sql: string, params: unknown[] = [], write = false) => {
      next();
      loaded.sending(sql, params, write);
      asking++;
      try {
        return await conn.unsafe(numbered(sql), params);
      } catch (err) {
        // A handler may catch this and go on, but its transaction can't be saved any more.
        if (pgConflict(err) || pgCutOff(err)) failed(err);
        throw err;
      } finally {
        asking--;
      }
    };
    const loaded = new LoadedDocuments(
      async (id) => {
        const [row] = await ask(LOAD_DOCUMENT_TEXT, [id]);
        return row ?? null;
      },
      this.readsAhead && !careful
        ? async (id) => {
            try {
              return (await conn.unsafe(numbered(LOAD_SMALL_DOCUMENT), [id]))[0] ?? null;
            } catch (err) {
              failed(err); // whether anybody loads it or not: nothing works in this transaction any more
              throw err;
            }
          }
        : undefined,
    );
    /**
     * The savepoints that are open, by name. In the database they're numbered: Bun overlaps a statement
     * without parameters with others only if it's prepared, and a name of its own each time would be
     * prepared each time. They end in the opposite order (see turns.ts), so a number is free again then.
     */
    let open: string[] = [];
    const savepoint = async (verb: string, name: string) => {
      const points = open; // this write's: the next one starts with none
      if (verb === "SAVEPOINT") points.push(name);
      const at = points.indexOf(name);
      const sql = `${verb} onebase_nested_${at + 1}`;
      // Whether undoing worked is what savepoint() goes by. The others fail only after another failure, and then nothing is saved.
      if (careful || asking || verb.startsWith("ROLLBACK")) await ask(sql, [], true);
      else {
        next();
        await unwaited(conn(Object.defineProperty([sql], "raw", { value: [sql] })));
      }
      if (verb === "RELEASE SAVEPOINT") points.splice(at);
      return { changes: 0 };
    };
    let unseen = 0;
    let chars = 0;
    let job: Promise<void> | undefined;
    /** Sends a statement without waiting for its answer, unless the database has too many to catch up with. */
    const unwaited = async (query: any, params: unknown[] = [], answered?: (result: { count: number }) => void) => {
      const sent = query.execute().then(answered, failed);
      if (answered) job = sent;
      for (const p of params) if (typeof p === "string") chars += p.length;
      if (++unseen >= PG_UNSEEN_MAX || chars >= PG_UNSEEN_CHARS) {
        unseen = chars = 0;
        await sent;
      }
    };
    return {
      begin: () => {
        loaded.begin();
        open = [];
      },
      loadEarly: (ids) => loaded.loadEarly(ids),
      job: () => job,
      all: async (sql, params) => {
        const found = loaded.finding(sql);
        const rows = [...(await ask(sql, params))];
        found(rows);
        return rows;
      },
      get: async (sql, params) => {
        if (careful || sql !== LOAD_DOCUMENT || typeof params?.[0] !== "string") return (await ask(sql, params))[0] ?? null;
        next();
        const row = await loaded.load(params[0]);
        if (comesEarly(row)) useful(params[0]);
        return row;
      },
      run: async (sql, params = []) => {
        const [, verb, name] = PG_SAVEPOINT.exec(sql) ?? [];
        if (verb) return savepoint(verb, name!);
        // While a call that the handler may not wait for is reading, the handler's own writes give it the time they take.
        if (careful || asking || !PG_UNSEEN.test(sql)) return { changes: (await ask(sql, params, true)).count ?? 0 };
        next();
        loaded.sending(sql, params, true);
        // Then it all runs again, waiting for each answer, and the job's own mutation hears of it.
        const lost = ({ count }: { count: number }) => void (count || failed(new Error("A job in this transaction was no longer this server's.")));
        await unwaited(conn.unsafe(numbered(sql), params), params, PG_JOB_DONE.test(sql) ? lost : undefined);
        return { changes: 1 };
      },
    };
  }
}

export class PostgresDriver implements Driver {
  /** $ONEBASE_INDEX_STATS=off: Postgres alone decides which index a query reads. */
  readonly dialect: Dialect = ["0", "false", "no", "off"].includes(process.env.ONEBASE_INDEX_STATS?.toLowerCase() ?? "")
    ? postgresDialect
    : { ...postgresDialect, indexStats: new IndexStats((fn) => this.read(fn)) };
  readonly kind = "postgres";
  readonly shared = true;
  /** $ONEBASE_SHARED_WRITES=off: one transaction per write, as before there were shared ones. */
  protected readonly sharing: boolean = !["0", "false", "no", "off"].includes(process.env.ONEBASE_SHARED_WRITES?.toLowerCase() ?? "");
  /** $ONEBASE_READ_AHEAD=off: a mutation's documents are loaded when it asks for them, and no sooner. */
  readonly readsAhead: boolean = this.sharing && !["0", "false", "no", "off"].includes(process.env.ONEBASE_READ_AHEAD?.toLowerCase() ?? "");
  readonly pipelined: boolean = this.sharing && !((envNumber("ONEBASE_WRITE_CONCURRENCY") ?? 1) >= 2);
  readonly directJobs: boolean = this.pipelined;
  private readonly sql: InstanceType<typeof Bun.SQL>;
  /** Shared by all writes, also those that run side by side. */
  private readonly rest = { until: 0, next: 0, older: 0 };
  private readonly writes: PgWrites;

  constructor(private readonly url: string) {
    // $ONEBASE_DB_POOL: connections this instance may hold. Reads, writes and live-query re-runs share them.
    this.sql = new Bun.SQL(url, { max: Math.max(2, envNumber("ONEBASE_DB_POOL") ?? 10) });
    this.writes = new PgWrites(this.sql, this.rest, this.apart, this.readsAhead);
  }

  get description() {
    const u = new URL(this.url);
    return `postgres://${u.host}${u.pathname}`;
  }

  private exec(tx: any): Exec {
    return {
      all: async (sql, params = []) => [...(await tx.unsafe(numbered(sql), params))],
      get: async (sql, params = []) => (await tx.unsafe(numbered(sql), params))[0] ?? null,
      run: async (sql, params = []) => ({ changes: (await tx.unsafe(numbered(sql), params)).count ?? 0 }),
    };
  }

  async init() {
    await this.sql.begin(async (tx: any) => {
      // Serialize schema setup when several instances start at once.
      await tx.unsafe("SELECT pg_advisory_xact_lock(7302461)");
      for (const ddl of this.dialect.ddl) {
        // Even with IF NOT EXISTS, this locks the table first. It would wait for an index that another
        // instance is building there (postgres-indexes.ts), and everybody's writes would wait for it.
        const index = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(ddl)?.[1];
        if (index && (await tx.unsafe("SELECT to_regclass($1::text)::text AS name", [index]))[0]?.name) continue;
        await tx.unsafe(ddl);
      }
    });
  }

  /** For what can't run in a transaction, or may take minutes: it isn't one of the pool's. */
  readonly connect?: () => Promise<Connection> = async () => {
    const sql = new Bun.SQL(this.url, { max: 1 });
    // At once, whatever is still running on it. Without the timeout, Bun waits for a reserved connection forever.
    const close = () => sql.close({ timeout: 0 }).catch(() => {});
    try {
      // Reserved, so nothing goes on on another connection if this one is lost.
      return { ...this.exec(await sql.reserve()), close };
    } catch (err) {
      await close();
      throw err;
    }
  };

  /**
   * Nothing waits for the answer to BEGIN, which comes with the first statement's, or to COMMIT,
   * which has nothing to save. So a read takes as many trips to the database as its statements do.
   */
  async read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    const conn: any = await this.sql.reserve();
    /** Statements that failed, or aren't answered yet. */
    let open = 1;
    /** The part of `open` that is BEGIN. */
    let beginning = 1;
    const begun = conn`BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute().then(() => (open--, (beginning = 0)));
    begun.catch(() => {});
    /** Statements sent with early() that aren't answered yet. */
    let early = 0;
    // Bun doesn't overlap a statement that has no parameters with others, unless it's prepared.
    const beside = (sql: string) => conn(Object.defineProperty([sql], "raw", { value: [sql] }));
    const unsafe = async (sql: string, params: unknown[]) => {
      const overlaps = (open > beginning || early > 0) && !params.length;
      open++;
      const rows = await (overlaps ? beside(sql) : conn.unsafe(sql, params));
      open--;
      return rows;
    };
    // Not in `open`: if it fails, every statement after it fails too, and what came before it stands.
    const sendEarly = async (sql: string, params: unknown[]) => {
      early++;
      try {
        return [...(await (params.length ? conn.unsafe(numbered(sql), params) : beside(sql)))];
      } finally {
        early--;
      }
    };
    let ended: Promise<{ command: string }>;
    let result: T;
    try {
      result = await whileOpen({ ...this.exec({ unsafe }), early: sendEarly }, fn);
    } finally {
      // The next one to use the connection gets it once all of this has been answered.
      ended = conn`COMMIT`.execute();
      ended.catch(() => {});
      conn.release();
    }
    if (open) {
      // Maybe one that `fn` caught or didn't wait for: then what it returns can't be trusted.
      await begun;
      if ((await ended).command !== "COMMIT") {
        // As Bun's sql.begin() says it.
        throw new Bun.SQL.PostgresError("COMMIT was rolled back by the server because the transaction was already aborted", {
          code: "ERR_POSTGRES_COMMIT_ROLLED_BACK",
        });
      }
    }
    return result;
  }

  /** With $ONEBASE_WRITE_CONCURRENCY the caller decides how many run side by side, each in a transaction of its own. */
  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void, ahead?: Ahead): Promise<T> {
    if (!this.sharing) return this.apart(fn);
    return (this.pipelined ? this.writes : new PgWrites(this.sql, this.rest, this.apart, this.readsAhead)).add(fn, committed, ahead);
  }

  /** One write in a transaction of its own that waits for every answer. */
  readonly apart = <T>(fn: (tx: Exec) => Promise<T>): Promise<T> =>
    // Serialization failures (another instance touched the same rows) are retried.
    retrying(
      () => {
        let cut = false;
        let thrown: unknown; // by `fn`: whatever else fails is the driver's own
        const unsafe = (tx: any) => async (sql: string, params: unknown[]) => {
          try {
            return await tx.unsafe(sql, params);
          } catch (err) {
            cut ||= pgCutOff(err);
            throw err;
          }
        };
        return this.sql
          .begin(async (tx: any) => {
            await tx.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
            return whileOpen(this.exec({ unsafe: unsafe(tx) }), fn).catch((err) => Promise.reject((thrown = err)));
          })
          .catch((err: unknown) => Promise.reject(noteLost(err, cut || (err !== thrown && pgCutOff(err))))) as Promise<T>;
      },
      (err: any) => err?.errno === "40001" || err?.errno === "40P01",
    );

  /**
   * The oldest transaction that's still running, in any database of this server. Whatever isn't
   * visible yet was written by that one or by a later one, and each row says which one (xmin).
   */
  async moment() {
    const row = await this.read((tx) => tx.get("SELECT (txid_snapshot_xmin(txid_current_snapshot()) % 4294967296)::text AS xid"));
    return row!.xid as string;
  }

  /** Reads the whole table, but only its row headers: 40 ms for 500,000 documents. */
  async writtenSince(tx: Exec, moment: string, limit: number) {
    // By age, as transaction numbers start over after four billion.
    const rows = await tx.all("SELECT id FROM documents WHERE age(xmin) <= age(?::text::xid) LIMIT ?::bigint", [moment, limit]);
    return rows.map((r) => r.id as string);
  }

  async publish(tx: Exec, message: string) {
    // NOTIFY is transactional: it's delivered only if the transaction commits.
    await tx.run("SELECT pg_notify(?, ?)", [CHANNEL, this.sharing ? message + PG_TAKES_TURNS : message]);
  }

  async subscribe(onMessage: (message: string) => void, onMissed?: () => void) {
    const heard = (message: string) => {
      if (message.endsWith(PG_TAKES_TURNS)) return onMessage(message.slice(0, -1));
      this.rest.older = performance.now() + PG_OLDER_MS;
      onMessage(message);
    };
    let before = false;
    // Bun connects again by itself when the connection is lost, but nobody keeps what was said meanwhile.
    await this.sql.listen(CHANNEL, heard, () => {
      if (before) onMissed?.();
      before = true;
    });
  }

  async close() {
    await this.sql.close();
  }
}

// ---------- Commit log (libSQL, MySQL) ----------

const COMMIT_POLL_MS = 200;
const COMMIT_RETENTION_MS = 60_000;

/**
 * For databases without LISTEN/NOTIFY: each mutation writes its message to a _commits table in
 * its transaction, and every instance polls the table for messages it hasn't seen.
 */
async function pollCommits(rows: Exec, onMessage: (message: string) => void): Promise<ReturnType<typeof setInterval>> {
  const seen = new Map<string, number>();
  let since = Date.now();
  // Commits already in the log are older than anything this instance will read, so don't replay them.
  const existing = await rows.all("SELECT id, at FROM _commits WHERE at > ?", [since - 5000]).catch(() => []);
  for (const r of existing) seen.set(r.id, r.at);
  let busy = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      // Look back a few seconds: a slow transaction can commit after newer ones.
      const fresh = await rows.all("SELECT id, at, payload FROM _commits WHERE at > ? ORDER BY at", [since - 5000]);
      for (const r of fresh) {
        if (seen.has(r.id)) continue;
        seen.set(r.id, r.at);
        onMessage(r.payload);
      }
      since = now;
      for (const [id, at] of seen) if (at < now - 10_000) seen.delete(id);
      if (Math.random() < 0.02) await rows.run("DELETE FROM _commits WHERE at < ?", [now - COMMIT_RETENTION_MS]);
    } catch {
      // Transient network errors: try again next tick.
    } finally {
      busy = false;
    }
  };
  return setInterval(poll, COMMIT_POLL_MS);
}

// ---------- Turso / libSQL ----------
// sqld answers HTTP 429 once more than --max-concurrent-requests (128 by default) are in
// flight, and Turso rate-limits too. An open transaction sends one request at a time, so
// bursts (say, hundreds of subscriptions running for the first time) queue here instead.
const MAX_TRANSACTIONS = 32;

/** The server didn't run the transaction (another writer holds the lock, or it's shedding load), so it can be retried. */
function libsqlRetryable(err: any): boolean {
  if (/SQLITE_BUSY|database is locked/i.test(String(err?.code ?? err?.message))) return true;
  // Only the client's own errors: a mutation may throw anything.
  if (err?.name !== "LibsqlError" && err?.name !== "LibsqlBatchError") return false;
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.status === 429 || /too many requests/i.test(e.message)) return true;
  }
  return false;
}

/**
 * Remote libSQL (Turso, sqld). Other instances learn about commits by polling a small
 * _commits log written inside each mutation's transaction.
 */
export class LibsqlDriver implements Driver {
  readonly dialect: Dialect = { ...sqliteDialect, remote: true };
  readonly kind = "libsql";
  readonly shared = true;
  private client: any;
  private polling: ReturnType<typeof setInterval> | null = null;
  private readonly open = new Semaphore(MAX_TRANSACTIONS);

  constructor(
    private readonly url: string,
    private readonly authToken?: string,
  ) {}

  get description() {
    const u = new URL(this.url);
    return `${u.protocol}//${u.host}`;
  }

  private exec(tx: any): Exec {
    const toRows = (rs: any): Row[] =>
      rs.rows.map((row: any) => Object.fromEntries(rs.columns.map((c: string, i: number) => [c, row[i]])));
    return {
      all: async (sql, args = []) => toRows(await tx.execute({ sql, args })),
      get: async (sql, args = []) => toRows(await tx.execute({ sql, args }))[0] ?? null,
      run: async (sql, args = []) => ({ changes: (await tx.execute({ sql, args })).rowsAffected }),
    };
  }

  async init() {
    const { createClient } = await import("@libsql/client/web");
    // Queries run inside mutations, where user code may not call fetch().
    this.client = createClient({ url: this.url, authToken: this.authToken, fetch: unguardedFetch });
    const ddl = [...this.dialect.ddl, "CREATE TABLE IF NOT EXISTS _commits (id TEXT PRIMARY KEY, at REAL NOT NULL, payload TEXT NOT NULL)"];
    // Another server may be writing while this one starts.
    await retrying(() => this.client.batch(ddl, "write"), libsqlRetryable);
  }

  private async transaction<T>(mode: "read" | "write", fn: (tx: Exec) => Promise<T>): Promise<T> {
    const tx = await this.client.transaction(mode);
    try {
      const result = await whileOpen(this.exec(tx), fn);
      await tx.commit();
      return result;
    } catch (err) {
      await tx.rollback().catch(() => {});
      if ((err as any)?.code === "TRANSACTION_TIMEOUT") {
        // Not a LibsqlError, so it isn't retried: the same work would run out of time again.
        throw new Error(
          "The libSQL server ended this transaction because it stayed open too long (sqld and Turso allow about 5 seconds). " +
            "Every read and write in a function is a round trip to the server, so do less in one mutation: write in several smaller ones, or schedule the rest.",
          { cause: err },
        );
      }
      throw err;
    } finally {
      tx.close();
    }
  }

  // A retry gives up its slot while it backs off.
  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return retrying(() => this.open.run(() => this.transaction("read", fn)), libsqlRetryable);
  }

  write<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return retrying(() => this.open.run(() => this.transaction("write", fn)), libsqlRetryable);
  }

  async publish(tx: Exec, message: string) {
    await tx.run("INSERT INTO _commits (id, at, payload) VALUES (?, ?, ?)", [newId(), Date.now(), message]);
  }

  async subscribe(onMessage: (message: string) => void) {
    this.polling = await pollCommits(this.exec(this.client), onMessage);
  }

  async close() {
    if (this.polling) clearInterval(this.polling);
    this.client?.close();
  }
}

// ---------- MySQL (Bun.SQL) ----------

/** MySQL 8's defaults plus ANSI_QUOTES, so "identifiers" are quoted as in the other databases. */
const MYSQL_MODE = "ANSI_QUOTES,ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";
const MYSQL_MIN_VERSION = [8, 0, 21]; // JSON_VALUE(... RETURNING ...)

/** The engine writes upserts as SQLite/Postgres do; MySQL spells them ON DUPLICATE KEY UPDATE. */
function onDuplicateKey(sql: string): string {
  return sql.replace(/ON CONFLICT\s*\([^)]*\)\s*DO UPDATE SET (.*)$/s, (_, sets: string) =>
    `ON DUPLICATE KEY UPDATE ${sets.replace(/excluded\.(\w+)/g, "VALUES($1)")}`,
  );
}

const MYSQL_DEADLOCK = 1213;
const MYSQL_DUPLICATE_INDEX = 1061;
const MYSQL_NO_PRIVILEGE = 1142;

/** Statements that change nothing, so it does no harm if one runs outside of the transaction it was meant for. */
const MYSQL_READS = /^\s*(SELECT|WITH)\b/i;
/** A transaction's own state: the deadlock that undid it, the statements that aren't answered yet, and the last write. */
type MysqlOwn = { lost?: unknown; asked: Set<Promise<void>>; write: Promise<void> | null };

/** Deadlocks and lock wait timeouts: MySQL rolled the transaction back (or can be retried). */
function mysqlRetryable(err: any): boolean {
  return err?.errno === MYSQL_DEADLOCK || err?.errno === 1205;
}

/**
 * MySQL 8.0.21+. Each transaction runs on a connection of its own (session settings stick to a
 * connection), mutations at SERIALIZABLE, which in InnoDB makes every read lock what it read.
 * Other instances learn about commits by polling the _commits log, as with libSQL.
 */
export class MysqlDriver implements Driver {
  readonly dialect = mysqlDialect;
  readonly kind = "mysql";
  readonly shared = true;
  private readonly sql: InstanceType<typeof Bun.SQL>;
  private polling: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly url: string) {
    const u = new URL(url);
    // Bun reads most options from the URL, but not this one; it's needed for caching_sha2_password without TLS.
    const allowPublicKeyRetrieval = u.searchParams.get("allowPublicKeyRetrieval") === "true";
    u.searchParams.delete("allowPublicKeyRetrieval");
    this.sql = new Bun.SQL(u.toString(), { adapter: "mysql", max: 10, foundRows: true, allowPublicKeyRetrieval } as any);
  }

  get description() {
    const u = new URL(this.url);
    return `mysql://${u.host}${u.pathname}`;
  }

  /**
   * `own`: one transaction's own state. A deadlock makes MySQL undo the whole transaction, and
   * whatever it's sent after that is saved outside of any. So from then on everything the handler
   * tries fails with that same error, and a write isn't sent before all that came before it is
   * answered: with Promise.all, those already on their way would be saved, and the handler run again.
   */
  private exec(conn: any, own?: MysqlOwn): Exec {
    const send = async (sql: string, params: unknown[]) => {
      if (own?.lost) throw own.lost;
      try {
        return await conn.unsafe(onDuplicateKey(sql), params);
      } catch (err) {
        if (own && (err as any)?.errno === MYSQL_DEADLOCK) own.lost = err;
        throw err;
      }
    };
    const run = (sql: string, params: unknown[] = []): Promise<any> => {
      if (!own) return send(sql, params);
      const reads = MYSQL_READS.test(sql);
      const before = reads ? own.write : own.asked.size ? Promise.allSettled(own.asked) : null;
      const answer = before ? before.then(() => send(sql, params)) : send(sql, params);
      const over = answer.then(
        () => void own.asked.delete(over),
        () => void own.asked.delete(over),
      );
      own.asked.add(over);
      if (!reads) own.write = over;
      return answer;
    };
    return {
      all: async (sql, params) => [...(await run(sql, params))],
      get: async (sql, params) => (await run(sql, params))[0] ?? null,
      run: async (sql, params) => ({ changes: (await run(sql, params)).affectedRows ?? 0 }),
    };
  }

  private async transaction<T>(isolation: string, start: string, fn: (tx: Exec) => Promise<T>): Promise<T> {
    const conn = await this.sql.reserve();
    try {
      await conn.unsafe(`SET SESSION sql_mode = '${MYSQL_MODE}', SESSION time_zone = '+00:00', SESSION transaction_isolation = '${isolation}'`);
      await conn.unsafe(start);
      const own: MysqlOwn = { asked: new Set(), write: null };
      try {
        const result = await whileOpen(this.exec(conn, own), fn);
        while (own.asked.size) await Promise.all(own.asked); // what the handler didn't wait for is part of it too
        if (own.lost) throw own.lost;
        await conn.unsafe("COMMIT");
        return result;
      } catch (err) {
        own.lost ??= err; // for writes that still wait to be sent
        await conn.unsafe("ROLLBACK").catch(() => {});
        throw err;
      }
    } finally {
      conn.release();
    }
  }

  async init() {
    const [{ v }] = await this.sql.unsafe("SELECT VERSION() AS v");
    if (/mariadb/i.test(v)) {
      throw new Error(
        `onebase doesn't support MariaDB (${v}): its JSON type is plain text, so documents can't be compared or ordered by value. ` +
          `Use MySQL 8.0.21+, Postgres, SQLite or libSQL.`,
      );
    }
    const version = String(v).split(/[.-]/).map(Number);
    const diff = MYSQL_MIN_VERSION.map((n, i) => (version[i] ?? 0) - n).find((d) => d !== 0) ?? 0;
    if (diff < 0) {
      throw new Error(`onebase needs MySQL ${MYSQL_MIN_VERSION.join(".")} or later; this server is ${v}.`);
    }
    await this.transaction("READ-COMMITTED", "START TRANSACTION", async (tx) => {
      // Serialize schema setup when several instances start at once (DDL commits as it goes).
      await tx.get("SELECT GET_LOCK('onebase_init', 60)");
      try {
        for (const ddl of this.dialect.ddl) await tx.run(ddl);
        for (const { table, name, columns } of MYSQL_ADDED_INDEXES) {
          const found = await tx.get("SELECT 1 AS found FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1", [table, name]);
          // On a huge table another instance may still be building it, long after GET_LOCK gave up waiting. And the user
          // may create tables but not indexes: what the index is for is slower then, but works.
          if (!found) await tx.run(`CREATE INDEX ${name} ON ${table}(${columns})`).catch((err) => {
            if (err?.errno !== MYSQL_DUPLICATE_INDEX && err?.errno !== MYSQL_NO_PRIVILEGE) throw err;
          });
        }
      } finally {
        await tx.get("SELECT RELEASE_LOCK('onebase_init')");
      }
    });
  }

  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return this.transaction("REPEATABLE-READ", "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY", fn);
  }

  write<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return retrying(() => this.transaction("SERIALIZABLE", "START TRANSACTION", fn), mysqlRetryable);
  }

  async publish(tx: Exec, message: string) {
    await tx.run("INSERT INTO _commits (id, at, payload) VALUES (?, ?, ?)", [newId(), Date.now(), message]);
  }

  async subscribe(onMessage: (message: string) => void) {
    this.polling = await pollCommits(this.exec(this.sql), onMessage);
  }

  async close() {
    if (this.polling) clearInterval(this.polling);
    await this.sql.close();
  }
}

/**
 * Picks a driver from a URL:
 *   ./data/db.sqlite or file:./db.sqlite → SQLite
 *   postgres://user:pass@host/db         → Postgres
 *   mysql://user:pass@host/db            → MySQL 8.0.21+
 *   libsql://my-db.turso.io, https://…   → Turso / libSQL (token from ?authToken= or $LIBSQL_AUTH_TOKEN)
 */
export function createDriver(url: string): Driver {
  if (/^postgres(ql)?:\/\//.test(url)) return new PostgresDriver(url);
  if (/^mysql:\/\//.test(url)) return new MysqlDriver(url);
  if (/^(libsql|https?|wss?):\/\//.test(url)) {
    const u = new URL(url);
    const token = u.searchParams.get("authToken") ?? process.env.LIBSQL_AUTH_TOKEN ?? process.env.TURSO_AUTH_TOKEN ?? undefined;
    u.searchParams.delete("authToken");
    return new LibsqlDriver(u.toString(), token);
  }
  return new SqliteDriver(url.replace(/^file:/, ""));
}

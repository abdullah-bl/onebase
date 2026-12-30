// Database drivers. The engine only talks to this interface, so the same functions run on
// a local SQLite file, Postgres, MySQL, or Turso/libSQL.

import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { describeFullDisk, diskRoom, StorageFullError } from "./disk";
import { MYSQL_ADDED_INDEXES, mysqlDialect, newId, postgresDialect, sqliteDialect, vector32, vectorDistanceCos, type Dialect } from "./dialect";
import { WriteGroups, type GroupDatabase, type GroupTransaction } from "./write-groups";
import { alreadyFinished, unguardedFetch } from "./guard";
import { VectorCache, withVectorCache } from "./vectors";

export type Row = Record<string, any>;

/** A connection inside a transaction. All SQL uses `?` placeholders. */
export interface Exec {
  all(sql: string, params?: unknown[]): Promise<Row[]>;
  get(sql: string, params?: unknown[]): Promise<Row | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
}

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
  init(): Promise<void>;
  /** Runs `fn` on a consistent read-only snapshot. */
  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T>;
  /**
   * Runs `fn` in a serializable read-write transaction. It may be retried on conflicts.
   * `committed` (pipelined drivers only) is called once it has committed, before the next write
   * starts; if it throws, so does the write, which stays committed.
   */
  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void): Promise<T>;
  /** Sends a message to other instances once the transaction commits. */
  publish?(tx: Exec, message: string): Promise<void>;
  /** Receives messages published by any instance (including this one). */
  subscribe?(onMessage: (message: string) => void): Promise<void>;
  /** Query plan lines, used for missing-index warnings (SQLite only). */
  explain?(tx: Exec, sql: string, params: unknown[]): Promise<string[]>;
  /** Refreshes the planner's statistics (SQLite only); called after indexes are created. */
  optimize?(): Promise<void>;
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

/**
 * Runs `fn` with a `tx` that refuses every statement once `fn` is done. A call nobody awaited can
 * come that late, and would run outside of any transaction, or in somebody else's.
 */
export async function whileOpen<T>(tx: Exec, fn: (tx: Exec) => Promise<T>): Promise<T> {
  let open = true;
  try {
    return await fn({
      all: (sql, params) => (open ? tx.all(sql, params) : Promise.reject(alreadyFinished())),
      get: (sql, params) => (open ? tx.get(sql, params) : Promise.reject(alreadyFinished())),
      run: (sql, params) => (open ? tx.run(sql, params) : Promise.reject(alreadyFinished())),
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
/** A group commit closes after this many writes or this long, even while more are waiting. */
const GROUP_MAX_WRITES = 512;
const GROUP_MAX_MS = 20;
/** How much memory vector indexes may use, unless ONEBASE_VECTOR_MEMORY_MB says otherwise (0: none, SQL ranks them). */
const VECTOR_MEMORY_MB = 2048;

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

/** Turns on memory-mapped reads for one connection (see SQLITE_MMAP_MB). */
function useMmap(db: Database) {
  const mb = envNumber("ONEBASE_SQLITE_MMAP_MB") ?? SQLITE_MMAP_MB;
  db.run(`PRAGMA mmap_size = ${Math.floor(mb * 2 ** 20)}`);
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
  readonly kind = "sqlite";
  readonly shared = false;
  readonly pipelined = true;
  readonly writer: Database;
  /** The SQLite synchronous mode the writer runs with (ONEBASE_SYNCHRONOUS). */
  readonly synchronous: string;
  reader: Database;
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

  constructor(readonly path: string) {
    const vectorMb = envNumber("ONEBASE_VECTOR_MEMORY_MB") ?? VECTOR_MEMORY_MB;
    this.vectors = vectorMb > 0 ? new VectorCache(vectorMb * 2 ** 20, envNumber("ONEBASE_VECTOR_WORKERS") ?? undefined) : null;
    this.dialect = this.vectors ? withVectorCache(this.vectors) : sqliteDialect;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.writer = new Database(path, { create: true, strict: true });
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
    this.writer.run("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") useMmap(this.writer);
    addVectorFunctions(this.writer);
    for (const sql of this.dialect.ddl) this.writer.run(sql);
    // Without statistics SQLite can't tell a selective index from a useless one, and a range
    // query on an expression index falls back to scanning the table and sorting it. Analyze what
    // was never analyzed now, and keep the statistics fresh as the data grows.
    this.writer.run("PRAGMA analysis_limit = 1000");
    this.writer.run("PRAGMA optimize = 0x10002");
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
    }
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
      // A read in progress still uses the WAL, and waiting for it here would stall this thread
      // (and so the read itself). Another process's reader makes the checkpoint stop short instead.
      if (!this.reader.inTransaction) {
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
    this.growthLimited = limited;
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
      all: async (sql, params = []) => attempt(() => db.query(sql).all(...(params as any[])) as Row[]),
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

  /** Writes a consistent copy of the database to `path` without blocking writers. */
  snapshot(path: string): Promise<void> {
    const quoted = path.replace(/'/g, "''");
    return this.reads.run(async () => void this.reader.run(`VACUUM INTO '${quoted}'`));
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
    try {
      await this.optimize();
    } catch {}
    await this.vectors?.close();
    if (this.reader !== this.writer) this.reader.close();
    this.writer.close();
  }
}

// ---------- Postgres (Bun.SQL) ----------

const CHANNEL = "onebase_commits";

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

export class PostgresDriver implements Driver {
  readonly dialect = postgresDialect;
  readonly kind = "postgres";
  readonly shared = true;
  private readonly sql: InstanceType<typeof Bun.SQL>;

  constructor(private readonly url: string) {
    // $ONEBASE_DB_POOL: connections this instance may hold. Reads, writes and live-query re-runs share them.
    this.sql = new Bun.SQL(url, { max: Math.max(2, envNumber("ONEBASE_DB_POOL") ?? 10) });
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
      for (const ddl of this.dialect.ddl) await tx.unsafe(ddl);
    });
  }

  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return this.sql.begin(async (tx: any) => {
      await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      return whileOpen(this.exec(tx), fn);
    }) as Promise<T>;
  }

  write<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    // Serialization failures (another instance touched the same rows) are retried.
    return retrying(
      () =>
        this.sql.begin(async (tx: any) => {
          await tx.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
          return whileOpen(this.exec(tx), fn);
        }) as Promise<T>,
      (err: any) => err?.errno === "40001" || err?.errno === "40P01",
    );
  }

  async publish(tx: Exec, message: string) {
    // NOTIFY is transactional: it's delivered only if the transaction commits.
    await tx.get("SELECT pg_notify(?, ?)", [CHANNEL, message]);
  }

  async subscribe(onMessage: (message: string) => void) {
    await this.sql.listen(CHANNEL, onMessage);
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

/** A message to nobody. It takes an id in the commit log, so nothing else can be saved with it. */
const NOBODY = '{"o":"nobody"}';
/** How long to go on asking. Well within COMMIT_RETENTION_MS, after which the id may be gone. */
const SAVED_MS = 20_000;

/** See GroupDatabase.saved. If the id isn't in the log this puts it there, so the transaction can't be saved any more if it's still on its way. */
async function savedWith(id: string, rows: Exec): Promise<boolean | null> {
  const until = performance.now() + SAVED_MS;
  for (let i = 0; performance.now() < until; i++) {
    // Fails if the id is there. If that was this very call, whose answer got lost, the message says so.
    await rows.run("INSERT INTO _commits (id, at, payload) VALUES (?, ?, ?)", [id, Date.now(), NOBODY]).catch(() => {});
    const row = await rows.get("SELECT payload FROM _commits WHERE id = ?", [id]).catch(() => null);
    if (row) return row.payload !== NOBODY;
    await Bun.sleep(Math.min(1000, 20 * 2 ** i));
  }
  return null;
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

/** Not a LibsqlError, so it isn't retried: the same work would run out of time again. */
class TransactionTooLong extends Error {
  constructor(cause: unknown) {
    super(
      "The libSQL server ended this transaction because it stayed open too long (sqld and Turso allow about 5 seconds). " +
        "Every read and write in a function is a round trip to the server, so do less in one mutation: write in several smaller ones, or schedule the rest.",
      { cause },
    );
  }
}

/** See GroupDatabase.why. */
function libsqlWhy(err: any) {
  if (libsqlRetryable(err)) return "conflict";
  if (err instanceof TransactionTooLong) return "late";
  // Only what the server answered about a statement has one of these.
  return err?.name === "LibsqlBatchError" || /^SQLITE/.test(err?.code) ? "failed" : "lost";
}

const libsqlRows = (rs: any): Row[] => rs.rows.map((row: any) => Object.fromEntries(rs.columns.map((c: string, i: number) => [c, row[i]])));

type LibsqlStatement = { sql: string; args: unknown[]; write: number };

/** What nobody waits for is sent together with the next statement that somebody does, or with COMMIT. */
class LibsqlTransaction implements GroupTransaction {
  write = 0;
  unsure = false;
  broken: { err: unknown } | null = null;
  readonly failed = new Set<number>();
  private waiting: LibsqlStatement[] = [];
  private tx: Promise<any> | null = null;
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly client: any) {}

  tell(sql: string, args: unknown[] = []) {
    this.waiting.push({ sql, args, write: this.write });
  }

  sent() {
    return this.last;
  }

  async ask(sql: string, args: unknown[] = []) {
    if (this.broken) throw this.broken.err;
    if (this.failed.size) throw new Error("Something before this failed.");
    const rs = await this.send([...this.waiting.splice(0), { sql, args, write: this.write }]);
    return { rows: libsqlRows(rs), changes: rs.rowsAffected };
  }

  /** Runs these in one trip, each if the one before it worked, and returns the result of the last. */
  private send(stmts: LibsqlStatement[]): Promise<any> {
    this.tx ??= this.client.transaction("write") as Promise<any>;
    const result = this.tx
      .then((tx) => tx.batch(stmts))
      .then(
        (all) => all.at(-1),
        (err) => {
          const at = libsqlWhy(err) === "failed" && /^SQLITE/.test(err.code) ? err.statementIndex : undefined;
          if (at === undefined) this.broken ??= { err: err?.code === "TRANSACTION_TIMEOUT" ? new TransactionTooLong(err) : err };
          else if (at < stmts.length - 1) this.failed.add(stmts[at]!.write);
          throw this.broken?.err ?? err;
        },
      );
    this.last = Promise.all([this.last, result.catch(() => {})]);
    return result;
  }

  async undo(point: string) {
    const at = this.waiting.findIndex((s) => s.sql === `SAVEPOINT ${point}`);
    this.waiting.length = Math.max(0, at);
    if (at < 0) await this.send([{ sql: `ROLLBACK TO SAVEPOINT ${point}`, args: [], write: this.write }]).catch((err) => (this.broken ??= { err }));
  }

  async commit() {
    await this.last;
    if (this.broken) throw this.broken.err;
    if (this.failed.size) throw new Error("Something before this failed.");
    if (!this.tx && !this.waiting.length) return;
    try {
      await this.send([...this.waiting.splice(0), { sql: "COMMIT", args: [], write: this.write }]);
    } catch (err) {
      if (!this.failed.size) this.broken ??= { err };
      this.unsure = libsqlWhy(err) === "lost";
      throw err;
    }
    (await this.tx).close();
  }

  async rollback() {
    this.waiting.length = 0;
    const tx = await this.tx?.catch(() => null);
    this.tx = null;
    await tx?.rollback().catch(() => {});
    tx?.close();
  }
}

/**
 * Remote libSQL (Turso, sqld). Other instances learn about commits by polling a small
 * _commits log written inside each mutation's transaction.
 */
export class LibsqlDriver implements Driver, GroupDatabase {
  readonly dialect = sqliteDialect;
  readonly kind = "libsql";
  readonly shared = true;
  readonly pipelined = true;
  private client: any;
  private readonly writes = new WriteGroups(this);
  /** One transaction at a time writes. */
  readonly locksRows = false;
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
    return {
      all: async (sql, args = []) => libsqlRows(await tx.execute({ sql, args })),
      get: async (sql, args = []) => libsqlRows(await tx.execute({ sql, args }))[0] ?? null,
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

  // A retry gives up its slot while it backs off.
  read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return retrying(() => this.open.run(() => this.snapshot(fn)), libsqlRetryable);
  }

  private async snapshot<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    const tx = await this.client.transaction("read");
    try {
      const result = await whileOpen(this.exec(tx), fn);
      await tx.commit();
      return result;
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw (err as any)?.code === "TRANSACTION_TIMEOUT" ? new TransactionTooLong(err) : err;
    } finally {
      tx.close();
    }
  }

  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void): Promise<T> {
    return this.writes.add(fn, committed);
  }

  async begin() {
    return new LibsqlTransaction(this.client);
  }

  why(err: unknown) {
    return libsqlWhy(err);
  }

  undoable() {
    return true;
  }

  saved(id: string) {
    return savedWith(id, this.exec(this.client));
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

const mysqlSession = (isolation: string) =>
  `SET SESSION sql_mode = '${MYSQL_MODE}', SESSION time_zone = '+00:00', SESSION transaction_isolation = '${isolation}'`;

const MYSQL_DEADLOCK = 1213;
const MYSQL_DUPLICATE_INDEX = 1061;

/** Deadlocks and lock wait timeouts: MySQL rolled the transaction back (or can be retried). */
function mysqlRetryable(err: any): boolean {
  return err?.errno === MYSQL_DEADLOCK || err?.errno === 1205;
}

/**
 * On a connection with autocommit off. After a deadlock MySQL has undone the whole transaction, and
 * what was sent since then is in a new one: with autocommit it would be saved by itself.
 */
class MysqlTransaction implements GroupTransaction {
  write = 0;
  unsure = false;
  broken: { err: unknown } | null = null;
  readonly failed = new Set<number>();
  private open = false;
  private last: Promise<unknown> = Promise.resolve();

  /** `drop`: called if the connection can't be used any more. */
  constructor(
    private readonly conn: any,
    private readonly drop: () => void,
  ) {}

  /** `told`: the write it belongs to, if nobody looks at the answer. */
  private send(sql: string, params: unknown[] = [], told?: number): Promise<any> {
    this.open = true;
    const result = this.conn.unsafe(onDuplicateKey(sql), params).execute() as Promise<any>;
    const noted = result.catch((err) => {
      if (mysqlWhy(err) !== "failed") this.broken ??= { err };
      else if (told !== undefined) this.failed.add(told);
    });
    this.last = Promise.all([this.last, noted]);
    return result;
  }

  tell(sql: string, params?: unknown[]) {
    if (!this.broken && !this.failed.size) void this.send(sql, params, this.write);
  }

  sent() {
    return this.last;
  }

  async ask(sql: string, params?: unknown[]) {
    // A handler that caught a deadlock would go on writing outside of the transaction it was in.
    if (this.broken) throw this.broken.err;
    if (this.failed.size) throw new Error("Something before this failed.");
    const rows = await this.send(sql, params);
    return { rows: [...rows], changes: rows.affectedRows ?? 0 };
  }

  async undo(point: string) {
    await this.send(`ROLLBACK TO SAVEPOINT ${point}`).catch((err) => (this.broken ??= { err }));
  }

  async commit() {
    await this.last;
    if (this.broken) throw this.broken.err;
    if (this.failed.size) throw new Error("Something before this failed.");
    if (!this.open) return;
    try {
      await this.send("COMMIT");
    } catch (err) {
      this.broken ??= { err };
      this.unsure = true;
      throw err;
    }
    this.open = false;
  }

  async rollback() {
    if (!this.open) return;
    this.open = false;
    await this.conn.unsafe("ROLLBACK").catch((err: unknown) => {
      this.broken ??= { err };
      this.drop();
    });
  }
}

/** See GroupDatabase.why. */
function mysqlWhy(err: any) {
  if (mysqlRetryable(err)) return "conflict";
  return typeof err?.errno === "number" ? "failed" : "lost";
}

/**
 * MySQL 8.0.21+. Each read runs on a connection of its own (session settings stick to a connection),
 * and mutations share one, at SERIALIZABLE, which in InnoDB makes every read lock what it read.
 * Other instances learn about commits by polling the _commits log, as with libSQL.
 */
export class MysqlDriver implements Driver, GroupDatabase {
  readonly dialect = mysqlDialect;
  readonly kind = "mysql";
  readonly shared = true;
  readonly pipelined = true;
  private readonly sql: InstanceType<typeof Bun.SQL>;
  /** The one connection that writes, and how it's reserved: it keeps its settings, so they aren't sent again each time. */
  private readonly writer: InstanceType<typeof Bun.SQL>;
  private writing: Promise<any> | null = null;
  private readonly writes = new WriteGroups(this);
  readonly locksRows = true;
  private polling: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly url: string) {
    const u = new URL(url);
    // Bun reads most options from the URL, but not this one; it's needed for caching_sha2_password without TLS.
    const allowPublicKeyRetrieval = u.searchParams.get("allowPublicKeyRetrieval") === "true";
    u.searchParams.delete("allowPublicKeyRetrieval");
    const connect = (max: number) => new Bun.SQL(u.toString(), { adapter: "mysql", max, foundRows: true, allowPublicKeyRetrieval } as any);
    this.sql = connect(10);
    this.writer = connect(1);
  }

  get description() {
    const u = new URL(this.url);
    return `mysql://${u.host}${u.pathname}`;
  }

  private exec(conn: any): Exec {
    const run = (sql: string, params: unknown[] = []) => conn.unsafe(onDuplicateKey(sql), params);
    return {
      all: async (sql, params) => [...(await run(sql, params))],
      get: async (sql, params) => (await run(sql, params))[0] ?? null,
      run: async (sql, params) => ({ changes: (await run(sql, params)).affectedRows ?? 0 }),
    };
  }

  private async transaction<T>(isolation: string, start: string, fn: (tx: Exec) => Promise<T>): Promise<T> {
    const conn = await this.sql.reserve();
    try {
      await conn.unsafe(mysqlSession(isolation));
      await conn.unsafe(start);
      try {
        const result = await whileOpen(this.exec(conn), fn);
        await conn.unsafe("COMMIT");
        return result;
      } catch (err) {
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
          // On a huge table another instance may still be building it, long after GET_LOCK gave up waiting.
          if (!found) await tx.run(`CREATE INDEX ${name} ON ${table}(${columns})`).catch((err) => {
            if (err?.errno !== MYSQL_DUPLICATE_INDEX) throw err;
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

  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void): Promise<T> {
    return this.writes.add(fn, committed);
  }

  async begin() {
    const writing = (this.writing ??= this.reserveWriter());
    const drop = () => {
      if (this.writing !== writing) return;
      this.writing = null;
      void writing.then((conn) => conn.release()).catch(() => {});
    };
    try {
      return new MysqlTransaction(await writing, drop);
    } catch (err) {
      drop();
      throw err;
    }
  }

  private async reserveWriter() {
    const conn = await this.writer.reserve();
    try {
      // If it was used before, there may be something unfinished in it, which mustn't be saved.
      await conn.unsafe("ROLLBACK");
      await conn.unsafe(`${mysqlSession("SERIALIZABLE")}, SESSION autocommit = 0`);
      return conn;
    } catch (err) {
      conn.release();
      throw err;
    }
  }

  why(err: unknown) {
    return mysqlWhy(err);
  }

  /** Other statements, such as CREATE TABLE, save what came before them. */
  undoable(sql: string) {
    return /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|DO|SAVEPOINT|RELEASE|ROLLBACK TO)\b/i.test(sql);
  }

  saved(id: string) {
    return savedWith(id, this.exec(this.sql));
  }

  async publish(tx: Exec, message: string) {
    await tx.run("INSERT INTO _commits (id, at, payload) VALUES (?, ?, ?)", [newId(), Date.now(), message]);
  }

  async subscribe(onMessage: (message: string) => void) {
    this.polling = await pollCommits(this.exec(this.sql), onMessage);
  }

  async close() {
    if (this.polling) clearInterval(this.polling);
    await this.writing?.then((conn) => conn.release()).catch(() => {});
    await Promise.all([this.sql.close(), this.writer.close()]);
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

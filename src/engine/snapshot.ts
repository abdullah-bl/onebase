// Copies a SQLite database for a backup, and checks the copy, on a thread of its own: both take as
// long as the disk needs for the whole file, and on the server's one thread nothing would be
// answered meanwhile (with a big database and little memory, for longer than the watchdog waits).
//
// While the copy is read, SQLite can't start its write-ahead log over, so the log holds everything
// written since. Moving that into the database takes as long as the disk needs too, and SQLite would
// leave it to the next commit, on the server's thread. So this thread does it, before the check.

import type { Database } from "bun:sqlite";
import { memoryStatFile } from "./memory";

/** `mmapBytes`: how much of the database to read through memory-mapping, as the server's own connections do. */
type Order = { from: string; to: string; mmapBytes: number };
type Answer = { ready: true } | { copied: true } | { done: true } | { error: string };

/** Writes a consistent copy of the database `db` has open to `path`. Writers aren't held up. */
export function copyDatabase(db: Database, path: string) {
  db.run(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
}

/**
 * Moves what's in the log of the database `db` has open into the database, but for the last bit.
 * Neither reads nor writes wait for it, so writes add to the log meanwhile: hence the rounds.
 */
export function emptyLog(db: Database) {
  let before = -1;
  for (let round = 0; round < 100; round++) {
    const { log, checkpointed } = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number };
    // No further: it's done, or a long read elsewhere still needs the rest.
    if (log - checkpointed < 1000 || checkpointed === before) return;
    before = checkpointed;
  }
}

/** The log may grow by this much during a copy at any speed… */
const LOG_FREE_BYTES = 256 * 2 ** 20;
/** …and by this much a millisecond from then on. */
const LOG_BYTES_PER_MS = 16_000;
/** Writes are held back for at most this long at a time, so that small ones get their turn behind a huge one. */
const LOG_MAX_WAIT_MS = 250;

/**
 * How long to hold writes back while the database is copied, so that writes going flat out all the
 * while neither fill the disk nor outrun emptying the log. Only growth counts: the file may be big
 * from before. (Where an undone transaction left it bigger than the log in it, the log fills that
 * first, unseen; it's room on the disk that was already taken.)
 */
export class LogBudget {
  private free = LOG_FREE_BYTES;
  /** Time the growth so far should still take. */
  private owedMs = 0;

  constructor(
    private size: number,
    private now: number,
  ) {}

  /** Given the log's size now: milliseconds to wait before more is written, or 0. */
  wait(size: number, now: number): number {
    const grown = Math.max(0, size - this.size);
    const over = Math.max(0, grown - this.free);
    this.free -= grown - over;
    this.owedMs = Math.max(0, this.owedMs + over / LOG_BYTES_PER_MS - (now - this.now));
    this.size = size;
    this.now = now;
    return Math.min(this.owedMs, LOG_MAX_WAIT_MS);
  }
}

/**
 * What's wrong with the SQLite file at `path`, or null. quick_check skips the slow index comparison,
 * which a copy can't get wrong. `mapped`: read the file through memory-mapping, all of it (SQLite
 * stops at 2 GB). With a file bigger than the memory there was, mapping only 256 MB took 8 times as long.
 */
export function findDamage(Sqlite: typeof Database, path: string, mapped = false): string | null {
  let result: string;
  try {
    const db = new Sqlite(path, { readonly: true });
    try {
      if (mapped) db.run("PRAGMA mmap_size = 0x7fffffff");
      result = String((db.query("PRAGMA quick_check").get() as Record<string, unknown> | null)?.quick_check ?? "no answer");
    } finally {
      db.close();
    }
  } catch (err) {
    result = err instanceof Error ? err.message : String(err);
  }
  return result === "ok" ? null : result;
}

/**
 * The thread's program. Run from its text, like the watchdog's, so that it's in a compiled binary
 * without further ado: it can use only what it's given.
 */
function snapshotMain(copy: typeof copyDatabase, empty: typeof emptyLog, damage: typeof findDamage) {
  const scope = globalThis as any;
  const { Database: Sqlite } = scope.process.getBuiltinModule("bun:sqlite");
  scope.onmessage = ({ data }: { data: Order }) => {
    let answer: Answer;
    try {
      const db = new Sqlite(data.from, { readwrite: true, create: false });
      try {
        db.run("PRAGMA busy_timeout = 5000");
        db.run(`PRAGMA mmap_size = ${data.mmapBytes}`);
        copy(db, data.to);
        try {
          empty(db);
        } catch {} // the copy is good, and the server's next commit does what's left
      } finally {
        db.close();
      }
      scope.postMessage({ copied: true } satisfies Answer);
      const found = damage(Sqlite, data.to, data.mmapBytes > 0);
      answer = found ? { error: `The snapshot failed its integrity check (${found}).` } : { done: true };
    } catch (err) {
      answer = { error: err instanceof Error ? err.message : String(err) };
    }
    scope.postMessage(answer);
  };
  scope.postMessage({ ready: true } satisfies Answer);
}

/** How often the kernel is made to count again while the database is copied (see keepCounting). */
const RECOUNT_MS = 50;

/**
 * Keeps short what the server's commits wait for the disk while the database is copied, until the
 * returned function is called.
 *
 * In a container with a memory limit, Linux makes whoever writes to a file wait while too much of
 * what the container wrote isn't on the disk yet, and the copy is written faster than most disks
 * take it. But the kernel goes by a count that it brings up to date only every 2 seconds, so a commit
 * on the server's thread could wait for that long, or a few times that, after there was room again.
 * Reading memory.stat has it count at once. On a thread of its own, since a commit that waits holds
 * up the server's, and the copy the snapshot's.
 */
export function keepCounting(file = memoryStatFile()): () => void {
  if (!file) return () => {};
  const url = URL.createObjectURL(new Blob([`(${recountMain})(${JSON.stringify(file)}, ${RECOUNT_MS})`], { type: "text/javascript" }));
  try {
    const worker = new Worker(url);
    worker.onerror = () => {}; // then commits may wait longer
    return () => {
      worker.terminate();
      URL.revokeObjectURL(url);
    };
  } catch {
    URL.revokeObjectURL(url);
    return () => {};
  }
}

/** That thread's program, run from its text as well. */
function recountMain(file: string, everyMs: number) {
  const { readFileSync } = (globalThis as any).process.getBuiltinModule("node:fs");
  setInterval(() => {
    try {
      readFileSync(file);
    } catch {}
  }, everyMs);
}

/**
 * Copies the database at `from` to `to`, and checks the copy. Resolves with null, or with why there
 * is no thread to do it on; rejects when the copy fails, or once `signal` aborts. `onCopied` is called
 * when it's done with the database, and has only the copy left to check.
 */
export function snapshotOnThread({ signal, onCopied, ...order }: Order & { signal?: AbortSignal; onCopied?: () => void }): Promise<string | null> {
  const url = URL.createObjectURL(new Blob([`(${snapshotMain})(${copyDatabase}, ${emptyLog}, ${findDamage})`], { type: "text/javascript" }));
  let worker: Worker | undefined;
  let abort: (() => void) | undefined;
  let stopCounting: (() => void) | undefined;
  return new Promise<string | null>((resolve, reject) => {
    signal?.throwIfAborted();
    let ready = false;
    const lost = (reason: string) => (ready ? reject(new Error(`The snapshot's thread stopped: ${reason}`)) : resolve(reason));
    try {
      worker = new Worker(url);
    } catch (err) {
      return lost(err instanceof Error ? err.message : String(err));
    }
    abort = () => reject(signal!.reason);
    signal?.addEventListener("abort", abort);
    worker.onerror = (event) => lost(event.message);
    worker.addEventListener("close", () => lost("it ended early"));
    worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if ("error" in data) return reject(new Error(data.error));
      if ("copied" in data) {
        stopCounting?.();
        return onCopied?.();
      }
      if ("done" in data) return resolve(null);
      ready = true;
      stopCounting = keepCounting();
      worker!.postMessage(order satisfies Order);
    };
  }).finally(() => {
    if (abort) signal?.removeEventListener("abort", abort);
    stopCounting?.();
    worker?.terminate(); // in the middle of the copy, it ends when SQLite is done with it
    URL.revokeObjectURL(url);
  });
}

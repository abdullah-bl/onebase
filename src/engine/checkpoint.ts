// Moves what SQLite's write-ahead log holds into the database (a "checkpoint") on a thread of its
// own. It waits for the disk twice, and SQLite leaves it to whichever commit takes the log past
// 1,000 pages: on the server's one thread nothing would be answered meanwhile.
//
// What's saved, and when, is as before: a commit is in the log before its write is answered, and
// this only copies from there. SQLite's own locks keep the thread, the writer and readers apart.

import { openSync } from "node:fs";

/** What the thread is asked for: opening the database, one pass over the log, one that also lets it start over, or closing the database. */
type Order = { path: string; synchronous: string; file: number | null } | "pass" | "restart" | "close";
/** Its answer: what went wrong, or null. */
type Answer = string | null;

/**
 * The thread's program. Run from its text, like the watchdog's, so that it's in a compiled binary
 * without further ado: it can use only what it's given.
 */
function checkpointMain() {
  const scope = globalThis as any;
  const { Database } = scope.process.getBuiltinModule("bun:sqlite");
  const { fdatasyncSync } = scope.process.getBuiltinModule("node:fs");
  let db: any;
  let file: number | null = null;
  scope.onmessage = ({ data }: { data: Order }) => {
    let answer: Answer = null;
    try {
      if (data === "pass") {
        // Waits for nobody: what a read in progress still needs is left for the next pass.
        db.run("PRAGMA wal_checkpoint(PASSIVE)");
        // SQLite has the disk write what was moved only once nothing is left in the log, so while writes
        // wait (below). Doing it here as well leaves little for then.
        if (file !== null) fdatasyncSync(file);
      } else if (data === "restart") {
        // Reads that began before the last write keep pages from being moved, but not for long. RESTART
        // would wait for them too, but can miss its turn for as long as one read follows another.
        const giveUp = performance.now() + 50;
        let left = 1;
        while (left > 0 && performance.now() < giveUp) {
          const { log, checkpointed } = db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
          left = log - checkpointed;
          if (left > 0) scope.Bun.sleepSync(1);
        }
        if (left <= 0) {
          // Now it only waits for the reads in progress: new ones don't use the log.
          db.run("PRAGMA busy_timeout = 50");
          db.run("PRAGMA wal_checkpoint(RESTART)");
          db.run("PRAGMA busy_timeout = 0");
        }
      } else if (data === "close") {
        db.close();
      } else {
        db = new Database(data.path, { readwrite: true, create: false });
        db.run("PRAGMA busy_timeout = 0");
        db.run(`PRAGMA synchronous = ${data.synchronous}`); // decides whether a pass waits for the disk
        file = data.file;
      }
    } catch (err) {
      answer = err instanceof Error ? err.message : String(err);
    }
    scope.postMessage(answer);
  };
}

/**
 * A handle on the database file to flush it with. It's never closed, on purpose: closing any handle
 * a process has on a file ends all its locks on that file, also those SQLite's connections rely on.
 */
function openForSync(path: string): number | null {
  try {
    return openSync(path, "r+");
  } catch {
    return null; // then writes wait a little longer
  }
}

export class CheckpointThread {
  private readonly worker: Worker;
  private answered: ((answer: Answer) => void) | null = null;
  /** The last thing asked for: one at a time, in order. */
  private last: Promise<void>;
  private lost = false;

  /** `onLost` is called if it doesn't work, or no longer: from then on pass() does nothing. Throws if no thread can be made. */
  constructor(path: string, synchronous: string, private readonly onLost: () => void) {
    const url = URL.createObjectURL(new Blob([`(${checkpointMain})()`], { type: "text/javascript" }));
    this.worker = new Worker(url);
    this.worker.onmessage = ({ data }: MessageEvent<Answer>) => this.answered?.(data);
    this.worker.onerror = () => this.lose();
    this.worker.addEventListener("close", () => this.lose());
    this.last = this.ask({ path, synchronous, file: synchronous === "OFF" ? null : openForSync(path) }).then(() => URL.revokeObjectURL(url));
  }

  /** Resolves once everything asked for so far is done. */
  get done(): Promise<void> {
    return this.last;
  }

  /** Moves what's in the log now, after what was asked for before. Never rejects. */
  pass(): Promise<void> {
    return (this.last = this.last.then(() => this.ask("pass")));
  }

  /**
   * The same, after which the next write starts the log over, unless a read goes on for long. Only
   * while nothing is written: a write would have to wait for it on the server's thread.
   */
  restart(): Promise<void> {
    return (this.last = this.last.then(() => this.ask("restart")));
  }

  /** Ends the thread once it's done, and its connection with it. */
  async close(): Promise<void> {
    await (this.last = this.last.then(() => this.ask("close")));
    this.lost = true;
    this.worker.terminate();
  }

  private async ask(order: Order): Promise<void> {
    if (this.lost) return;
    const answer = await new Promise<Answer>((resolve) => {
      this.answered = resolve;
      (this.worker as any).ref();
      this.worker.postMessage(order);
    });
    this.answered = null;
    (this.worker as any).unref(); // only something still to do keeps the process alive
    if (answer !== null) this.lose();
  }

  private lose() {
    if (this.lost) return;
    this.lost = true;
    this.worker.terminate();
    this.answered?.(null);
    this.onLost();
  }
}

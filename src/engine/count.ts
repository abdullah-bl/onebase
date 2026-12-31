// Counts for the dashboard on a thread of their own. A count reads all of an index: with millions of
// documents that takes as long as the disk needs, and on the server's one thread nothing would be
// answered meanwhile. Not on the query workers, where live queries would wait behind it.
//
// Each count has a connection of its own and a thread that ends with it, so that nothing is kept
// between two looks at the dashboard. Starting one takes a few milliseconds. The file isn't mapped into
// memory: that made no count faster, and what's mapped looks like memory the server uses.

type Rows = Record<string, any>[];
type Order = { path: string; sql: string };
type Answer = { ready: true } | { rows: Rows } | { error: string };

/**
 * The thread's program. Run from its text, like the snapshot's, so that it's in a compiled binary
 * without further ado: it can use only what it's given.
 */
function countMain() {
  const scope = globalThis as any;
  const { Database } = scope.process.getBuiltinModule("bun:sqlite");
  scope.onmessage = ({ data }: { data: Order }) => {
    let answer: Answer;
    try {
      const db = new Database(data.path, { readonly: true });
      try {
        db.run("PRAGMA busy_timeout = 5000");
        answer = { rows: db.query(data.sql).all() };
      } finally {
        db.close();
      }
    } catch (err) {
      answer = { error: err instanceof Error ? err.message : String(err) };
    }
    scope.postMessage(answer);
  };
  scope.postMessage({ ready: true } satisfies Answer);
}

export class Counts {
  /** The last run of each count, and the one after it, if anybody waits for that. */
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly waiting = new Map<string, Promise<Rows | null>>();
  /** Ends the runs in progress. */
  private readonly ends = new Set<(err: Error) => void>();
  private closed = false;
  /** Runs started, for tests. */
  runs = 0;

  constructor(private readonly path: string) {}

  /**
   * The rows of `sql`, or null when there can't be a thread. The same count runs once at a time,
   * however many ask for it: those who come during a run share the next one, which sees every commit
   * made before they asked.
   */
  run(sql: string): Promise<Rows | null> {
    let count = this.waiting.get(sql);
    if (!count) {
      const before = this.running.get(sql) ?? Promise.resolve();
      count = before.then(() => {
        this.waiting.delete(sql);
        return this.onThread(sql);
      });
      const done = count.then(() => {}, () => {}).then(() => {
        if (this.running.get(sql) === done) this.running.delete(sql);
      });
      this.running.set(sql, done);
      this.waiting.set(sql, count);
    }
    return count;
  }

  private async onThread(sql: string): Promise<Rows | null> {
    if (this.closed) throw new Error("The server is stopping.");
    this.runs++;
    const url = URL.createObjectURL(new Blob([`(${countMain})()`], { type: "text/javascript" }));
    let worker: Worker | undefined;
    let end!: (err: Error) => void;
    try {
      return await new Promise<Rows | null>((resolve, reject) => {
        this.ends.add((end = reject));
        let ready = false;
        const lost = (reason: string) => (ready ? reject(new Error(`The count's thread stopped: ${reason}`)) : resolve(null));
        try {
          worker = new Worker(url);
        } catch {
          return resolve(null);
        }
        worker.onerror = (event) => lost(event.message);
        worker.addEventListener("close", () => lost("it ended early"));
        worker.onmessage = ({ data }: MessageEvent<Answer>) => {
          if ("rows" in data) return resolve(data.rows);
          if ("error" in data) return reject(new Error(data.error));
          ready = true;
          worker!.postMessage({ path: this.path, sql } satisfies Order);
        };
      });
    } finally {
      this.ends.delete(end);
      worker?.terminate(); // in the middle of a count, it ends when SQLite is done with it
      URL.revokeObjectURL(url);
    }
  }

  /** Gives up the counts in progress and the ones that wait: nobody is there for the answers. */
  close() {
    this.closed = true;
    for (const end of [...this.ends]) end(new Error("The server is stopping."));
  }
}

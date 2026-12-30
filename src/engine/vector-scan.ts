// Vector searches of a SQLite index that isn't in memory: a worker thread reads the vectors from
// the file, on its own read-only connection, and compares every one of them. The answer is the
// one SQL gives. It takes as long as reading the vectors does, but nobody else waits for that.
//
// Documents are looked at only for a filter, and then nearest first until enough of them match:
// finding a document takes much longer than comparing a vector.

import type { Database } from "bun:sqlite";
import type { VectorHit } from "./dialect";

/** What to search. A filter is the SQL conditions a document must meet, and what they're bound to. */
export type VectorScan = {
  name: string;
  vector: number[];
  limit: number;
  filter: { from: string; where: string; params: unknown[] } | null;
};

/** `read`: how many vectors the index has, unless the search didn't need to read them all. */
export type VectorScanned = { hits: VectorHit[]; read: number | null };

/** The worker ends after this long without a search. */
const IDLE_MS = 30_000;

/**
 * Searches on `db`. Null when what it finds isn't what it was asked to search: the index was made
 * again since. Workers run this from its source text, so it can't use anything from outside.
 */
export function scanVectors(db: Database, { name, vector, limit, filter }: VectorScan, stopped: () => boolean): VectorScanned | null {
  const query = Float32Array.from(vector);
  const dimensions = query.length;
  let ny = 0;
  for (let i = 0; i < dimensions; i++) ny += query[i]! * query[i]!;

  let rows = `SELECT doc_id AS id, vec FROM "${name}"`;
  let bound: any[] = [];
  let matches: ((id: string) => boolean) | null = null;
  let all = true;
  if (filter) {
    const params = filter.params as any[];
    const matching = `SELECT id, vec FROM ${filter.from} WHERE ${filter.where}`;
    const explain = db.prepare(`EXPLAIN QUERY PLAN ${matching}`);
    const plan = explain.all(...params) as { detail: string }[];
    explain.finalize(); // left open, it would hold on to this snapshot for the searches after this one
    // An index of the app's own finds the documents that match: only those are read, as in SQL.
    if (plan.some(({ detail }) => /\bdocuments USING (COVERING )?INDEX (?!documents_by_creation_time|sqlite_autoindex)/.test(detail))) {
      rows = matching;
      bound = params;
      all = false;
    } else {
      const check = db.query(`SELECT 1 FROM documents WHERE id = ? AND ${filter.where}`);
      matches = (id) => check.get(id, ...params) !== null;
    }
  }

  const ids: string[] = [];
  const distances: number[] = [];
  for (const { id, vec } of db.query(rows).iterate(...bound) as Iterable<{ id: string; vec: Uint8Array }>) {
    if (vec.byteLength !== dimensions * 4 || stopped()) return null;
    const x = vec.byteOffset % 4 === 0 ? new Float32Array(vec.buffer, vec.byteOffset, dimensions) : new Float32Array(vec.slice().buffer);
    // The same sums as cosineDistance(), to the last bit.
    let dot = 0;
    let nx = 0;
    for (let i = 0; i < dimensions; i++) {
      dot += x[i]! * query[i]!;
      nx += x[i]! * x[i]!;
    }
    ids.push(id);
    distances.push(nx === 0 || ny === 0 ? 1 : 1 - dot / Math.sqrt(nx * ny));
  }

  // A heap: the nearest first without sorting all of them. Equal distances go by id, as in SQL.
  const heap = Uint32Array.from(ids, (_, i) => i);
  let size = heap.length;
  const before = (a: number, b: number) => distances[a]! < distances[b]! || (distances[a] === distances[b] && ids[a]! < ids[b]!);
  const sink = (at: number) => {
    const item = heap[at]!;
    for (let child = 2 * at + 1; child < size; child = 2 * at + 1) {
      if (child + 1 < size && before(heap[child + 1]!, heap[child]!)) child++;
      if (!before(heap[child]!, item)) break;
      heap[at] = heap[child]!;
      at = child;
    }
    heap[at] = item;
  };
  for (let at = (size >> 1) - 1; at >= 0; at--) sink(at);
  const hits: VectorHit[] = [];
  while (size && hits.length < limit) {
    if (stopped()) return null;
    const nearest = heap[0]!;
    heap[0] = heap[--size]!;
    sink(0);
    if (!matches || matches(ids[nearest]!)) hits.push({ _id: ids[nearest]!, _score: 1 - distances[nearest]! });
  }
  return { hits, read: all ? ids.length : null };
}

/** A worker's whole program. Like scanVectors(), it runs from its source text. */
function workerMain(scan: typeof scanVectors, path: string, mmapBytes: number) {
  const scope = globalThis as any;
  let db: Database | null = null;
  let stop: Int32Array;
  scope.onmessage = async ({ data }: { data: any }) => {
    if (data.stop) {
      stop = data.stop;
      return;
    }
    if (data.close) {
      db?.close();
      return scope.close();
    }
    let found: VectorScanned | null = null;
    try {
      if (!db) {
        const sqlite = await import("bun:sqlite");
        db = new sqlite.Database(path, { readonly: true, strict: true });
        db.run("PRAGMA busy_timeout = 5000");
        db.run(`PRAGMA mmap_size = ${mmapBytes}`);
      }
      db.run("BEGIN"); // one snapshot, from the first read on
      found = scan(db, data.scan, () => Atomics.load(stop, 0) !== 0);
      db.run("COMMIT");
    } catch {
      // The main thread searches in SQL instead, and reports what's wrong if that fails too.
      found = null;
    }
    if (!found) {
      db?.close(); // whatever it was doing, the next search starts afresh
      db = null;
    }
    scope.postMessage(found);
  };
}

type Job = { scan: VectorScan; resolve: (found: VectorScanned | null) => void };

/**
 * One worker, searching one index at a time while the rest wait in order. More at once would keep
 * reading different snapshots without a pause, and SQLite's log can only start over in a pause.
 */
export class VectorScanner {
  private worker: Worker | null = null;
  private running: Job | null = null;
  private readonly waiting: Job[] = [];
  /** Tells the worker to give up what it's doing. */
  private readonly stopFlag = new Int32Array(new SharedArrayBuffer(4));
  private stopped = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whoever's closing, waiting for the search that's running. */
  private whenDone: (() => void) | null = null;

  /** `pause` runs before each search, when nothing here is reading the file. */
  constructor(
    private readonly path: string,
    private readonly mmapBytes: number,
    private readonly pause: () => Promise<void>,
  ) {}

  /** False when searches have to run in SQL, on the main thread. */
  get usable() {
    return !this.stopped;
  }

  get started() {
    return this.worker !== null;
  }

  /** The nearest documents in a snapshot taken from now on. Null when it couldn't: search again, in case the index changed. */
  run(scan: VectorScan): Promise<VectorScanned | null> {
    if (this.stopped) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiting.push({ scan, resolve });
      if (!this.running) void this.next();
    });
  }

  private async next() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.running = this.waiting.shift() ?? null;
    if (!this.running) {
      (this.worker as any)?.unref(); // an idle worker mustn't keep the process alive
      this.idleTimer = setTimeout(() => void this.end(), IDLE_MS);
      (this.idleTimer as any).unref?.();
      return;
    }
    await this.pause().catch(() => {}); // only housekeeping
    if (this.stopped) return this.finished(null);
    this.worker ??= this.start();
    (this.worker as any).ref();
    this.worker.postMessage({ scan: this.running.scan });
  }

  private start(): Worker {
    const url = URL.createObjectURL(new Blob([`(${workerMain})(${scanVectors}, ${JSON.stringify(this.path)}, ${this.mmapBytes})`], { type: "text/javascript" }));
    const worker = new Worker(url);
    worker.onmessage = ({ data }) => this.finished(data);
    worker.onerror = (event) => this.fail(worker, event.message);
    worker.addEventListener("close", () => this.fail(worker, "it exited"));
    worker.postMessage({ stop: this.stopFlag });
    return worker;
  }

  private finished(found: VectorScanned | null) {
    const job = this.running;
    this.running = null;
    job?.resolve(found);
    if (!this.stopped) return void this.next();
    this.whenDone?.();
  }

  /** Ends the worker, which is idle, and settles once its connection is closed too. */
  private end(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return Promise.resolve();
    (worker as any).ref();
    return new Promise((resolve) => {
      worker.addEventListener("close", () => resolve());
      worker.postMessage({ close: true });
    });
  }

  private fail(worker: Worker, reason: unknown) {
    if (this.stopped || this.worker !== worker) return;
    console.error(`onebase: the vector search worker stopped (${reason}); indexes that aren't in memory are searched on the main thread from now on.`);
    this.worker = null;
    this.stop();
    this.finished(null);
  }

  private stop() {
    this.stopped = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    Atomics.store(this.stopFlag, 0, 1);
    for (const job of this.waiting.splice(0)) job.resolve(null);
  }

  /** Gives up the searches that wait and the one that's running, once it has noticed: the worker is never ended while it reads the file. */
  async close() {
    this.stop();
    if (this.running) await new Promise<void>((resolve) => (this.whenDone = resolve));
    await this.end();
  }
}

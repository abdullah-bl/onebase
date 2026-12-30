// Runs live-query re-runs on worker threads, so that a write many people's queries depend on
// doesn't hold up the main thread while all of them run again. Only for SQLite on a file: each
// worker opens its own read-only connection to it (WAL lets any number of readers in alongside
// the writer). Shared databases (Postgres, MySQL, libSQL) always run queries on the main thread.
//
// Which runs come here is sync.ts's choice. Background re-runs, the ones nobody is waiting for, once
// a round of them has kept the main thread busy for a few milliseconds, so a small fan-out never
// pays for a thread. And any run of a query that has proved slow (see SlowQueries), which would hold
// up every other call on the main thread. Everything else stays there.
//
// Slow queries wait for a worker in a queue of their own. One that has waited a few times as long as
// it takes runs on the main thread after all, as it would without workers. Otherwise, with more of
// them than the workers can do, they'd wait ever longer while the main thread has time to spare.
//
// Snapshots: a re-run is sent only after the commit that caused it has finished, and the worker
// starts its read transaction after it gets the message, so it sees that commit. Commits that land
// while it runs are caught by sync.ts as for any run (`pending` / `dirty`).
//
// A worker runs one query at a time, in the order they were sent; a few are sent ahead so it never
// waits for the next. A query's time limit starts when the one before it on that worker has
// finished. One past its limit is stopped with its worker (worker.terminate() works even in the
// middle of `while (true) {}`); the queries sent behind it, which never started, go to another.

import { availableParallelism } from "node:os";
import { SHARE_ENV } from "node:worker_threads";
import type { UserIdentity } from "../server";
import { fromWire, type CodeSource } from "./action-wire";
import type { LogLine } from "./calllog";
import { OnebaseError, type ReadSet } from "./database";
import type { CallLimits } from "./limits";
import type { FromQueryThread, ToQueryThread } from "./query-wire";
import { formatMs, type Logger } from "./runtime";

/** Workers beyond the first are stopped after being idle this long. */
const IDLE_MS = 30_000;
/** Queries sent ahead to each worker, so it goes straight from one to the next. */
export const QUERIES_PER_WORKER = 4;

/** At most this many query workers: one core stays for the main thread. */
export const maxQueryWorkers = () => Math.max(1, availableParallelism() - 1);

/**
 * Query workers when nothing says how many: two, or fewer on a small machine, none on a single
 * core. One worker already takes most of the work off the main thread; the second mostly gets a
 * large fan-out to its subscribers sooner. They start only once a fan-out is large enough to need
 * them (see SubscriptionManager.pump) or a query has proved slow, so a small app never starts one.
 */
export const defaultQueryWorkers = () => Math.min(2, availableParallelism() - 1);
/** A round of background re-runs works on the main thread this long before the rest goes to the workers. */
export const QUERY_WORKERS_AFTER_MS = 4;

/** A run that takes this long is a slow one, unless ONEBASE_SLOW_QUERY_MS says otherwise. */
export const SLOW_QUERY_MS = 2;
/** A slow query waits for a worker this many times as long as it takes. */
const PATIENCE = 3;

/**
 * Which queries have proved slow: two runs in a row that took `slowMs`, or a first one that took ten
 * times that. (A single slow run may be code that hasn't run before, or a garbage collection.) One
 * or two quick runs, wherever they ran, make it a quick one again.
 */
export class SlowQueries {
  /** `share`: how many of its latest runs were slow, from 0 to 1, a moving average. `ms`: how long they took, likewise. */
  private readonly runs = new Map<string, { share: number; ms: number }>();

  /** 0: none ever counts as slow. */
  constructor(private readonly slowMs: number) {}

  /** Takes note of a run. Whether the query is a slow one now. */
  took(name: string, ms: number): boolean {
    if (!this.slowMs) return false;
    const slow = ms >= this.slowMs;
    let run = this.runs.get(name);
    if (!run) this.runs.set(name, (run = { share: slow ? (ms >= 10 * this.slowMs ? 0.6 : 0.4) : 0, ms }));
    else {
      run.share = run.share * 0.6 + (slow ? 0.4 : 0);
      run.ms = run.ms * 0.6 + ms * 0.4;
    }
    return run.share >= 0.5;
  }

  has(name: string): boolean {
    return (this.runs.get(name)?.share ?? 0) >= 0.5;
  }

  /** How long a run of it may wait for a worker. Not at all while it has only just proved slow: that may have been chance. */
  patience(name: string): number {
    const run = this.runs.get(name);
    return run && run.share >= 0.7 ? run.ms * PATIENCE : 0;
  }

  /** About how long a run of it takes. */
  ms(name: string): number {
    return this.runs.get(name)?.ms ?? 0;
  }
}

/** `documents`: not a function, but a page of a table for the dashboard (`args` are documentsPage()'s). */
export type QueryCall = { name: string; args: unknown; identity: UserIdentity | null; documents?: true };

/** How a query run on a worker ended. */
export type QueryOutcome =
  | { ok: true; json: string; readSet: ReadSet; lines: LogLine[] }
  | { ok: false; error: Error; readSet: ReadSet; lines: LogLine[] }
  /** It needs the main thread (a function handle, or the workers can't run this code): run it there. */
  | { ok: false; mainThread: string; lines: LogLine[] };

type Job = {
  id: number;
  call: QueryCall;
  /** Time limit in ms (0: none), counted from when the job before it on its worker finished. */
  limitMs: number;
  /** For a query that has proved slow: how long it may wait for a worker. */
  patienceMs: number | null;
  /** Posted to its worker. */
  sent: boolean;
  /** Its worker has got to it, or the main thread runs it after all: it no longer waits for a worker. */
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (outcome: QueryOutcome) => void;
};

/** Whether it can take long: a slow query, or a page for the dashboard. */
const long = (job: Job) => job.patienceMs !== null || !!job.call.documents;
/** What such a job weighs next to a re-run: those go to another worker while there is one. */
const LONG_LOAD = 1000;

let nextJob = 1;

class Thread {
  readonly worker: Worker;
  readonly ready: Promise<boolean>;
  /** Handed to this worker, in the order it runs them: the first is running (once sent). */
  readonly queue: Job[] = [];
  dead = false;
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  failure: string | null = null;
  functions: string[] = [];
  /** It has loaded the code and takes queries. */
  loaded = false;
  /** The planner's statistics changed while it was loading. */
  outdated = false;

  constructor(entry: string | URL, init: ToQueryThread, onMessage: (thread: Thread, m: FromQueryThread) => void, onExit: (thread: Thread, reason: string) => void) {
    // SHARE_ENV: the code sees the environment variables set from the dashboard, as on the main thread.
    this.worker = new Worker(entry, { env: SHARE_ENV } as WorkerOptions);
    (this.worker as any).unref();
    let settle!: (ok: boolean) => void;
    this.ready = new Promise((resolve) => (settle = resolve));
    this.worker.onmessage = ({ data }: MessageEvent<FromQueryThread>) => {
      if (data.t === "ready") {
        this.functions = data.functions;
        this.loaded = true;
        return settle(true);
      }
      if (data.t === "failed") {
        this.failure = data.error;
        return settle(false);
      }
      onMessage(this, data);
    };
    this.worker.onerror = (event) => onExit(this, `the query's thread failed: ${event.message}`);
    this.worker.addEventListener("close", () => {
      settle(false);
      onExit(this, "the query's thread stopped (did a function call process.exit()?)");
    });
    this.worker.postMessage(init);
  }

  get load() {
    return this.queue.reduce((n, job) => n + (long(job) ? LONG_LOAD : 1), 0);
  }
}

export class QueryPool {
  private readonly threads: Thread[] = [];
  /** Why every query runs on the main thread instead, once workers couldn't load the code. */
  private broken: string | null = null;
  /** Queries seen needing the main thread; they run there from then on (until the next deploy). */
  private readonly mainOnly = new Set<string>();
  /** Slow queries no worker has room for yet. */
  private readonly waiting: Job[] = [];
  /** Slow queries that have waited long enough. */
  private readonly overdue: Job[] = [];
  private sendingBack = false;
  readonly slow: SlowQueries;
  /** Runs answered by a worker, for /api/metrics. */
  runs = 0;

  constructor(
    private readonly opts: {
      size: number;
      entry: string | URL;
      source: CodeSource;
      path: string;
      siteUrl: () => string;
      callLimits: CallLimits;
      /** See SlowQueries. */
      slowMs: number;
      log: Logger;
      /** The functions the main thread runs: a worker that finds others has different code. */
      functions: () => Iterable<string>;
    },
  ) {
    this.slow = new SlowQueries(opts.slowMs);
  }

  /** Queries a re-run may keep in flight here before waiting for one to finish. */
  get slots() {
    return this.opts.size * QUERIES_PER_WORKER;
  }

  /** Whether `name` may run here. False sends it to the main thread, as without workers. */
  accepts(name: string): boolean {
    return !this.broken && !this.mainOnly.has(name);
  }

  /** Whether a worker has loaded the code, so a query sent now doesn't wait for that. */
  get warm(): boolean {
    return this.threads.some((t) => t.loaded && !t.dead);
  }

  /** Starts the first worker, if there is none, so it is ready by the time it is needed. */
  warmUp() {
    if (!this.broken && !this.threads.some((t) => !t.dead)) this.idle(this.spawn());
  }

  /** A query ran, here or on the main thread. */
  took(name: string, ms: number) {
    if (this.slow.took(name, ms) && this.accepts(name)) this.warmUp(); // its next run comes here
  }

  /** Whether runs of this query come here because it has proved slow. */
  isSlow(name: string): boolean {
    return this.slow.has(name) && this.accepts(name);
  }

  /** How long a run of this slow query may wait for a worker. Null: it isn't one, or has to run on the main thread now. */
  patience(name: string): number | null {
    if (!this.isSlow(name)) return null;
    const ms = this.slow.patience(name);
    return ms || this.threads.some((t) => t.loaded && !t.queue.length) ? ms : null;
  }

  /** The planner's statistics changed: every worker opens the database again, to plan with the new ones. */
  reopen() {
    for (const t of this.threads) {
      if (t.loaded) t.worker.postMessage({ t: "reopen" } satisfies ToQueryThread);
      else t.outdated = true;
    }
  }

  /**
   * Runs a query on a worker. Never rejects: how it ended is in the outcome. `patienceMs` is for one
   * that has proved slow: after waiting that long for a worker, it's sent back to the main thread.
   */
  run(call: QueryCall, limitMs: number, patienceMs: number | null = null): Promise<QueryOutcome> {
    if (this.broken) return Promise.resolve({ ok: false, mainThread: this.broken, lines: [] });
    return new Promise((resolve) => {
      const job: Job = { id: nextJob++, call, limitMs, patienceMs, sent: false, settled: false, timer: null, resolve };
      this.assign(job);
    });
  }

  /** Puts a slow query in the queue for the workers, if there's none for it right now. */
  private wait(job: Job) {
    this.waiting.push(job);
    this.startWaiting();
    if (this.waiting.includes(job)) this.watch(job);
  }

  /** Has the main thread run a slow query unless a worker gets to it in time. */
  private watch(job: Job) {
    job.timer = setTimeout(() => {
      this.overdue.push(job);
      this.sendBack();
    }, job.patienceMs!);
  }

  /**
   * Has the main thread run the slow queries that have waited long enough: half of them in each turn
   * of the event loop, so that others get theirs in between, and the workers their next query. One
   * that was next on a worker runs there too, for nothing.
   */
  private sendBack() {
    if (this.sendingBack || !this.overdue.length) return;
    for (const job of this.overdue.splice(0, Math.ceil(this.overdue.length / 2))) {
      if (job.settled) continue; // a worker got to it just now
      const i = this.waiting.indexOf(job);
      if (i >= 0) this.waiting.splice(i, 1);
      job.settled = true;
      job.resolve({ ok: false, mainThread: "every query worker is busy", lines: [] });
    }
    this.sendingBack = true;
    setImmediate(() => {
      this.sendingBack = false;
      this.sendBack();
    });
  }

  /**
   * Gives slow queries to the workers that have room, the one waiting longest first. That's a worker
   * with nothing to do, or that will soon be done: with re-runs (they and slow queries take turns), or
   * with one other slow query, so that it goes straight from that to the next.
   */
  private startWaiting() {
    while (this.waiting.length) {
      const job = this.waiting[0]!;
      const ahead = (t: Thread) => t.queue.reduce((ms, j) => ms + (j.call.documents || (long(j) && t.queue.length > 1) ? Infinity : this.slow.ms(j.call.name)), 0);
      let best: Thread | null = null;
      for (const t of this.threads) if (t.loaded && ahead(t) <= job.patienceMs! && (!best || ahead(t) < ahead(best))) best = t;
      if ((!best || best.queue.length) && this.threads.length < this.opts.size && this.threads.every((t) => t.loaded)) this.idle(this.spawn());
      if (!best) return;
      this.waiting.shift();
      if (job.timer) clearTimeout(job.timer);
      job.timer = null;
      const i = this.overdue.indexOf(job);
      if (i >= 0) this.overdue.splice(i, 1);
      this.hand(best, job);
      if (!job.settled) this.watch(job); // behind another: that may take longer than usual
    }
  }

  /** Puts a job on the least busy worker, starting another while there are fewer than `size`. */
  private assign(job: Job) {
    if (job.patienceMs !== null) return this.wait(job);
    const open = this.threads.filter((t) => !t.dead);
    let thread = open.find((t) => t.load === 0);
    if (!thread && open.length < this.opts.size) thread = this.spawn();
    thread ??= open.reduce((a, b) => (b.load < a.load ? b : a));
    this.hand(thread, job);
  }

  private hand(thread: Thread, job: Job) {
    if (thread.idleTimer) clearTimeout(thread.idleTimer);
    thread.idleTimer = null;
    (thread.worker as any).ref(); // work waiting keeps the process alive
    thread.queue.push(job);
    if (thread.loaded) this.next(thread);
    else void thread.ready.then((ok) => (ok ? this.next(thread) : undefined));
  }

  private spawn(): Thread {
    const init: ToQueryThread = { t: "init-query", source: this.opts.source, path: this.opts.path, siteUrl: this.opts.siteUrl(), callLimits: this.opts.callLimits };
    const thread = new Thread(this.opts.entry, init, (t, m) => this.onMessage(t, m), (t, reason) => this.onExit(t, reason));
    void thread.ready.then((ok) => {
      if (!ok) return this.markBroken(thread.failure ?? "a worker stopped while loading the code");
      const main = new Set(this.opts.functions());
      const missing = [...main].filter((name) => !thread.functions.includes(name));
      const extra = thread.functions.filter((name) => !main.has(name));
      if (missing.length || extra.length) {
        return this.markBroken(`a worker loaded different code (${[...missing.map((n) => `missing ${n}`), ...extra.map((n) => `extra ${n}`)].slice(0, 5).join(", ")})`);
      }
      if (thread.outdated) this.reopen();
      this.startWaiting();
    });
    this.threads.push(thread);
    return thread;
  }

  /** Sends a ready worker the queries handed to it, and starts the time limit of the one it runs now. */
  private next(thread: Thread) {
    if (thread.dead || this.broken) return;
    for (const job of [...thread.queue]) {
      if (job.sent) continue;
      job.sent = true;
      try {
        thread.worker.postMessage({ t: "query", job: job.id, ...job.call } satisfies ToQueryThread);
      } catch (err) {
        // Never reached the worker: answered here, and the worker's order is unchanged.
        thread.queue.splice(thread.queue.indexOf(job), 1);
        if (job.patienceMs !== null) {
          job.settled = true;
          job.resolve({ ok: false, mainThread: "its arguments can't be copied to another thread", lines: [] });
          continue;
        }
        const error = new OnebaseError(`The arguments of ${job.call.name} can't be copied to another thread: ${err instanceof Error ? err.message : String(err)}`);
        job.resolve({ ok: false, error, readSet: { ids: new Set(), ranges: [] }, lines: [] });
      }
    }
    const head = thread.queue[0];
    if (!head) return this.idle(thread);
    if (!head.settled) {
      head.settled = true;
      if (head.timer) clearTimeout(head.timer);
      head.timer = null;
    }
    if (head.limitMs && !head.timer) head.timer = setTimeout(() => this.expire(thread, head), head.limitMs);
  }

  private finish(thread: Thread, job: Job, outcome: QueryOutcome) {
    if (job.timer) clearTimeout(job.timer);
    thread.queue.splice(thread.queue.indexOf(job), 1);
    if ("mainThread" in outcome) this.mainOnly.add(job.call.name);
    else this.runs++;
    job.resolve(outcome);
    this.startWaiting();
    this.next(thread);
  }

  private onMessage(thread: Thread, m: FromQueryThread) {
    if (m.t !== "done") return;
    // A worker answers in order: this is the one running.
    const job = thread.queue[0];
    if (!job || job.id !== m.job) return;
    if (!job.call.documents) this.took(job.call.name, m.ms);
    if ("mainThread" in m) return this.finish(thread, job, { ok: false, mainThread: m.mainThread, lines: m.lines });
    if (m.ok) return this.finish(thread, job, { ok: true, json: m.json, readSet: m.readSet, lines: m.lines });
    return this.finish(thread, job, { ok: false, error: fromWire(m.error), readSet: m.readSet, lines: m.lines });
  }

  /** A query ran past its time limit: it fails as it would on the main thread, and its worker is replaced. */
  private expire(thread: Thread, job: Job) {
    if (thread.dead || thread.queue[0] !== job) return;
    job.timer = null;
    const error = new OnebaseError(`${job.call.name} didn't finish within the query time limit (${formatMs(job.limitMs)}).`);
    this.took(job.call.name, job.limitMs);
    this.stopThread(thread);
    thread.queue.shift();
    // What it read is unknown, so the subscription watches everything until it runs again.
    job.resolve({ ok: false, error, readSet: { ids: new Set(), ranges: [] }, lines: [] });
    this.reassign(thread);
  }

  /** A worker stopped without being told to: the query it was running fails, the rest go to another. */
  private onExit(thread: Thread, reason: string) {
    if (thread.dead) return;
    this.opts.log.error(`Query worker: ${reason}`);
    this.stopThread(thread);
    const job = thread.queue[0]?.sent ? thread.queue.shift() : undefined;
    if (job) {
      if (job.timer) clearTimeout(job.timer);
      job.resolve({ ok: false, error: new OnebaseError(`The query failed: ${reason}.`), readSet: { ids: new Set(), ranges: [] }, lines: [] });
    }
    this.reassign(thread);
  }

  /** Queries that were waiting on a stopped worker. */
  private reassign(thread: Thread) {
    const waiting = thread.queue.splice(0);
    for (const job of waiting) {
      if (job.timer) clearTimeout(job.timer);
      job.timer = null;
      if (job.settled) continue; // the main thread ran it
      job.sent = false; // it never started: queries only read, so running it elsewhere is safe
      if (this.broken) job.resolve({ ok: false, mainThread: this.broken, lines: [] });
      else this.assign(job);
    }
    this.startWaiting();
  }

  private stopThread(thread: Thread) {
    thread.dead = true;
    if (thread.idleTimer) clearTimeout(thread.idleTimer);
    thread.worker.terminate();
    const i = this.threads.indexOf(thread);
    if (i >= 0) this.threads.splice(i, 1);
  }

  /** Nothing left on a worker: it no longer keeps the process alive, and all but one stop after a while. */
  private idle(thread: Thread) {
    (thread.worker as any).unref();
    if (thread.idleTimer || this.threads.filter((t) => !t.dead).length <= 1) return;
    thread.idleTimer = setTimeout(() => {
      thread.idleTimer = null;
      if (thread.load === 0 && !thread.dead) this.stopThread(thread);
    }, IDLE_MS);
    (thread.idleTimer as any).unref?.();
  }

  /** Every query runs on the main thread from now on (workers can't load this code). */
  private markBroken(reason: string) {
    if (this.broken) return;
    this.broken = reason;
    this.opts.log.warn(`Every query runs on the main thread: ${reason}.`);
    this.shutdown(reason);
  }

  /**
   * Stops every worker. Queries still waiting or running are answered "run on the main thread";
   * after a deploy their caller sees that the code changed and runs them again on the new code.
   */
  stop(reason = "the server is stopping") {
    this.broken ??= reason;
    this.shutdown(reason);
  }

  private shutdown(reason: string) {
    for (const job of this.waiting.splice(0)) {
      job.settled = true;
      if (job.timer) clearTimeout(job.timer);
      job.resolve({ ok: false, mainThread: reason, lines: [] });
    }
    for (const thread of [...this.threads]) {
      const jobs = thread.queue.splice(0);
      this.stopThread(thread);
      for (const job of jobs) {
        if (job.timer) clearTimeout(job.timer);
        job.resolve({ ok: false, mainThread: reason, lines: [] });
      }
    }
  }

  /** Workers running now (for tests and /api/metrics). */
  get size() {
    return this.threads.filter((t) => !t.dead).length;
  }
}

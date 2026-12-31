// Queries on Postgres that wait for a connection at the same moment go into one read-only
// transaction, as groups of writes do on SQLite. A write that thousands of signed-in users' queries
// depend on makes each of those run, and with a transaction each they'd queue for the few
// connections of the pool, one or more trips to the database at a time.
//
// Only the transaction is common, which is a snapshot of the database. Every run still asks for all
// it reads itself, and no row or result goes from one run to another.
//
// A run joins a group only before its transaction begins, so it reads everything committed before
// it was asked for, as in a transaction of its own. What one run does to the others in its group:
// - A statement that fails ends the transaction for all of them. Those it hits run again alone.
// - Statements on one connection are answered in turn. A group that takes much longer than a run
//   alone makes the function's next ones smaller, and nobody stays behind a statement that hangs.

import { AsyncLocalStorage } from "node:async_hooks";
import { whileOpen, type Driver, type Exec } from "./driver";
import { alreadyFinished, repeatedErrors, unguardedNow as now } from "./guard";
import { TimeLimitError } from "./limits";

/** How many runs share a transaction at most. */
export const MAX_READ_GROUP = 32;
/** A group may take this much longer than one run does. */
const EXTRA_MS = 10;
/** Without an answer for this much longer than one run takes, the group goes on without the statement it waits for. */
const STUCK_MS = 100;
/** A function that takes longer than this always reads alone. */
const SLOW_MS = 250;
/** How many runs go alone after a group of two was too slow: at first, and at most (it doubles). */
const REST = 8;
const MAX_REST = 1024;

type Run = {
  fn: (tx: Exec) => Promise<unknown>;
  /** Gives the caller its answer: that of this read. */
  answer: (read: Promise<unknown>) => void;
};

/** One function's runs, so a quick one doesn't wait for a slow one. */
type Lane = {
  waiting: Run[];
  /** A transaction has been asked for to take them. */
  asked: boolean;
  /** How many the next group may take. */
  size: number;
  /** How long a run by itself takes, about. */
  aloneMs: number;
  /** Runs that still go alone before groups are tried again, and how many the next time. */
  rest: number;
  nextRest: number;
};

/** One run's part in a group. */
type Part = { run: Run; open: Set<Promise<unknown>>; failed: boolean; left: boolean; /** The others waited for its statement. */ stuck: boolean; over: () => void };

/** The run that gets this error is repeated, so nobody needs to hear of it. */
function noted(err: unknown): unknown {
  if (err instanceof Error) repeatedErrors.add(err);
  return err;
}

export class ReadGroups {
  private readonly lanes = new Map<string, Lane>();
  /** Transactions, the runs in them, and runs that were repeated alone. */
  readonly counts = { groups: 0, runs: 0, repeated: 0 };
  /** Runs something outside of the call that happened to come first. */
  private readonly outside = AsyncLocalStorage.snapshot();

  constructor(
    private readonly driver: Pick<Driver, "read">,
    private readonly most = MAX_READ_GROUP,
    private readonly extraMs = EXTRA_MS,
  ) {}

  /** As driver.read(), maybe in one transaction with other runs of the function `name`. `fn` may run twice. */
  run<T>(name: string, fn: (tx: Exec) => Promise<T>): Promise<T> {
    let lane = this.lanes.get(name);
    if (!lane) this.lanes.set(name, (lane = { waiting: [], asked: false, size: 1, aloneMs: Infinity, rest: 0, nextRest: REST }));
    // What a run logs, say, belongs to its own call, whichever call began the transaction.
    const inContext = AsyncLocalStorage.snapshot();
    return new Promise<T>((resolve, reject) => {
      lane.waiting.push({ fn: (tx) => inContext(fn, tx), answer: (read) => void read.then(resolve as (value: unknown) => void, reject) });
      if (!lane.asked) this.outside(() => void this.transaction(lane));
    });
  }

  private async transaction(lane: Lane) {
    lane.asked = true;
    let runs: Run[] = [];
    const read = this.driver.read(async (tx) => {
      // The first statement takes the snapshot, so it's newer than what any of these waited for.
      runs = lane.waiting.splice(0, lane.size);
      lane.asked = false;
      if (lane.waiting.length) void this.transaction(lane);
      this.counts.groups++;
      this.counts.runs += runs.length;
      const began = now();
      if (runs.length > 1) {
        const smooth = await this.together(runs, tx, lane.aloneMs + STUCK_MS);
        return this.adapt(lane, runs.length, now() - began, smooth);
      }
      try {
        return await runs[0]!.fn(tx);
      } finally {
        this.adapt(lane, 1, now() - began, true);
      }
    });
    await read.catch(() => {});
    if (runs.length === 1) runs[0]!.answer(read);
    if (runs.length) return; // the others have their answers, however the transaction ended
    // It never began: there is no connection. Everyone who waited for it hears why.
    lane.asked = false;
    for (const run of lane.waiting.splice(0)) run.answer(read);
  }

  private adapt(lane: Lane, runs: number, ms: number, smooth: boolean) {
    if (runs === 1) {
      lane.aloneMs = ms < lane.aloneMs ? ms : lane.aloneMs + (ms - lane.aloneMs) / 8;
      if (lane.size > 1) return;
      if (lane.rest > 0) lane.rest--;
      else if (lane.aloneMs < SLOW_MS) lane.size = Math.min(2, this.most);
    } else if (!smooth || ms > lane.aloneMs + this.extraMs) {
      lane.size = Math.min(lane.size, runs >> 1);
      if (lane.size > 1) return;
      lane.rest = lane.nextRest;
      lane.nextRest = Math.min(MAX_REST, lane.nextRest * 2);
    } else {
      lane.size = Math.max(lane.size, Math.min(this.most, runs * 2));
      if (runs >= 8) lane.nextRest = REST;
    }
  }

  /** Runs them in one transaction, and says whether nothing went wrong in it. */
  private async together(runs: Run[], tx: Exec, patienceMs: number): Promise<boolean> {
    let smooth = true;
    /** Whose statements haven't been answered, in the order they were sent, which is that of the answers. */
    const sent = new Set<{ part: Part }>();
    let answered = now();
    const parts = new Set<Part>();
    const alone = (part: Part) => {
      smooth = false;
      this.counts.repeated++;
      part.run.answer(this.driver.read(part.run.fn));
    };
    const start = async (part: Part) => {
      const send = async <T>(statement: () => Promise<T>): Promise<T> => {
        if (part.left) throw noted(alreadyFinished());
        const entry = { part };
        sent.add(entry);
        const answer = statement();
        part.open.add(answer);
        try {
          return await answer;
        } catch (err) {
          part.failed = true;
          throw noted(err);
        } finally {
          part.open.delete(answer);
          sent.delete(entry);
          answered = now();
        }
      };
      const own: Exec = {
        all: (sql, params) => send(() => tx.all(sql, params)),
        get: (sql, params) => send(() => tx.get(sql, params)),
        run: (sql, params) => send(() => tx.run(sql, params)),
        // Answered in turn like the rest, so the others may have to wait for it. This run itself doesn't, once it has its result.
        early:
          tx.early &&
          (async (sql, params) => {
            const entry = { part };
            sent.add(entry);
            try {
              return await tx.early!(sql, params);
            } finally {
              sent.delete(entry);
              answered = now();
            }
          }),
      };
      let result: Promise<unknown>;
      let again = false;
      try {
        const value = await whileOpen(own, part.run.fn);
        // One it didn't wait for may still fail, and then what it returned can't be trusted (see PostgresDriver.read).
        if (part.open.size) await Promise.allSettled(part.open);
        result = Promise.resolve(value);
      } catch (err) {
        // Out of time while it waited for the database, maybe because of the others.
        again = err instanceof TimeLimitError && part.open.size > 0 && !part.stuck;
        result = Promise.reject(err);
        result.catch(() => {});
      }
      if (part.left) return;
      // Maybe another run's statement failed, and its own only because of that.
      if (again || part.failed) alone(part);
      else part.run.answer(result);
      part.over();
    };
    const all = Promise.all(
      runs.map((run) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const part: Part = { run, open: new Set(), failed: false, left: false, stuck: false, over: () => (parts.delete(part), resolve()) };
        parts.add(part);
        void start(part);
        return promise;
      }),
    );
    const every = patienceMs / 4;
    let looked = now();
    const timer = setInterval(() => {
      const late = now() - looked > every * 2;
      looked = now();
      // Late itself, this thread was busy: there may be answers it hasn't got to.
      const [first] = sent;
      if (late || !first || looked - answered < patienceMs) return;
      first.part.stuck = true;
      for (const part of [...parts]) {
        if (part === first.part) continue;
        part.left = true;
        alone(part);
        part.over();
      }
    }, every);
    await all;
    clearInterval(timer);
    return smooth;
  }
}

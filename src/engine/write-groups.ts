// Group commit for the databases on the network that keep a commit log (MySQL, libSQL). Saving takes
// several trips to the database and a wait for its disk, however much there is to save, so writes that
// wait for each other share a transaction.

import { AsyncResource } from "node:async_hooks";
import { whileOpen, type Exec, type Row } from "./driver";

/** No other write joins a transaction with this many, or one that has been going for this long. */
const GROUP_WRITES = 64;
const GROUP_MS = 50;
/** How often a write that comes first is tried when the database refuses its transaction for the sake of another. */
const ATTEMPTS = 8;
/** Changes whose answer the engine doesn't look at, so nothing waits for it. */
const UNSEEN = /^(INSERT INTO documents|UPDATE documents|DELETE FROM documents|INSERT INTO _scheduled|INSERT INTO _commits)\b/;
/** After this many of them, or this much, a write waits for the database to catch up. */
const UNSEEN_MAX = 256;
const UNSEEN_CHARS = 1 << 20;
/** A write that fails after waiting this long for the ones before it may have run out of time because of them. */
const WAITED_MS = 250;

export type Answer = { rows: Row[]; changes: number };

/**
 * One transaction, begun by its first statement. Statements run in the order they're given, and none
 * outside of it. Once something is in `failed` or `broken`, the rest is refused or skipped.
 */
export interface GroupTransaction {
  /** Which of the writes in it is running. */
  write: number;
  /** Runs a statement and answers it. */
  ask(sql: string, params?: unknown[]): Promise<Answer>;
  /** Runs a statement whose answer nobody looks at, now or together with the next one. */
  tell(sql: string, params?: unknown[]): void;
  /** Resolves when nothing that was sent is still waiting for its answer. */
  sent(): Promise<unknown>;
  /** The writes that told something that didn't work. */
  readonly failed: Set<number>;
  /** Why it can't be saved any more, whatever is undone. */
  readonly broken: { err: unknown } | null;
  /** Undoes everything since `SAVEPOINT point`. */
  undo(point: string): Promise<void>;
  /** Saves everything, or rejects if there's something in `failed` or `broken`. */
  commit(): Promise<void>;
  /** Whether a commit() that rejected may have saved everything all the same: its answer was lost. */
  readonly unsure: boolean;
  /** Undoes everything. What comes next is in a new transaction. */
  rollback(): Promise<void>;
}

export interface GroupDatabase {
  begin(): Promise<GroupTransaction>;
  /**
   * Why a transaction wasn't saved: it was refused for the sake of another one, so the same can work
   * in a moment; the connection was lost; it took longer than the database allows; or a statement failed.
   */
  why(err: unknown): "conflict" | "lost" | "late" | "failed";
  /** True if transactions lock what they touch, so those with many writes get in each other's way more. */
  readonly locksRows: boolean;
  /** Can a transaction undo this statement? */
  undoable(sql: string): boolean;
  /** Whether the transaction that put `id` in the commit log was saved. If not, it never will be. Null if there's no telling. */
  saved(id: string): Promise<boolean | null>;
}

type Outcome = { value: unknown } | { err: unknown };
type Write = {
  fn: (tx: Exec) => Promise<unknown>;
  committed?: (result: any) => void;
  answer: (outcome: Outcome) => void;
  /** Has a transaction of its own. */
  alone: boolean;
  /** Something it hadn't waited for failed: now it waits for every answer, so the app sees what failed, and where. */
  careful: boolean;
  conflicts: number;
  /** The connection was lost under it once. */
  lost: boolean;
  /** What it's told once the transaction it's in has committed. */
  outcome: Outcome | null;
  /** Something it put in the commit log: that's there if, and only if, it was saved. */
  mark: string | null;
};

/**
 * Runs writes one after another, in the order they were asked for. Those that are waiting join the
 * transaction of the one before, each in a savepoint, so one that fails is undone alone. All are
 * answered once it has committed. If something nobody waited for has failed, its write and those
 * after it are undone and run again. If nothing could be saved, all of them do.
 */
export class WriteGroups {
  private readonly queue: Write[] = [];
  private busy = false;
  /** How many more transactions have only one write, and how many will after the next conflict. */
  private single = 0;
  private wary = 2;

  constructor(private readonly db: GroupDatabase) {}

  add<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const answer = (o: Outcome) => ("err" in o ? reject(o.err) : resolve(o.value as T));
      // Whoever's write starts the queue, each runs as the call it belongs to (its log lines, say).
      this.queue.push({ fn: AsyncResource.bind(fn), committed, answer, alone: !!committed, careful: !!committed, conflicts: 0, lost: false, outcome: null, mark: null });
      if (!this.busy) void this.run();
    });
  }

  private async run() {
    this.busy = true;
    while (this.queue.length) await this.next();
    this.busy = false;
  }

  private async next() {
    let tx: GroupTransaction;
    try {
      tx = await this.db.begin();
    } catch (err) {
      for (const w of this.queue.splice(0, GROUP_WRITES)) w.answer({ err });
      return;
    }
    const group: Write[] = [];
    try {
      await this.transaction(tx, group);
    } catch (err) {
      this.queue.unshift(...(await this.toRepeat(group, err)));
      return;
    }
    if (this.single) this.single--;
    else if (group.length > 1) this.wary = Math.max(2, this.wary >> 1);
    for (const { outcome, committed, answer } of group) {
      try {
        if (committed && "value" in outcome!) committed(outcome.value);
        answer(outcome!);
      } catch (err) {
        answer({ err });
      }
    }
  }

  /** Nothing of `group` was saved, because of `err`. Answers those that have been tried enough and returns the others. */
  private async toRepeat(group: Write[], err: unknown): Promise<Write[]> {
    const first = group[0]!;
    const why = this.db.why(err);
    if (why === "conflict") {
      if (this.db.locksRows && group.length > 1) {
        this.single = this.wary;
        this.wary = Math.min(GROUP_WRITES, this.wary * 2);
      }
      if (++first.conflicts < ATTEMPTS) await Bun.sleep(Math.random() * 10 * 2 ** (first.conflicts - 1));
      else group.shift()!.answer({ err });
      return group;
    }
    if (why === "lost") {
      return group.filter((w) => {
        if (!w.lost && !w.careful) return (w.lost = true);
        w.answer({ err });
        return false;
      });
    }
    if (group.length === 1 && (first.careful || why === "late")) {
      first.answer({ err });
      return [];
    }
    for (const w of group) w.alone = w.careful = true;
    return group;
  }

  /** Whether the next write in the queue may be in the same transaction as `group`. */
  private joins(group: Write[], started: number): boolean {
    const next = this.queue[0];
    if (!next || !group.length) return !!next;
    return !next.alone && !group[0]!.alone && !this.single && group.length < GROUP_WRITES && performance.now() - started < GROUP_MS;
  }

  /** Moves writes from the queue to `group`, runs them and saves them. Throws if nothing was saved. */
  private async transaction(tx: GroupTransaction, group: Write[]) {
    const started = performance.now();
    try {
      for (;;) {
        while (!tx.failed.size && this.joins(group, started)) {
          group.push(this.queue.shift()!);
          if (await this.attempt(tx, group.at(-1)!, group.length - 1)) continue;
          this.queue.unshift(group.pop()!);
          break;
        }
        try {
          return await tx.commit();
        } catch (err) {
          if (tx.unsure) {
            await tx.rollback(); // lets go of what it has locked, in case it's still there
            const mark = group.findLast((w) => w.mark)?.mark;
            const saved = mark ? await this.db.saved(mark) : null;
            if (saved === false) throw err;
            if (saved === null) for (const w of group) w.outcome = { err };
            return;
          }
          if (tx.broken || !tx.failed.size) throw err;
          for (const n of tx.failed) group[n]!.careful = true;
          const first = Math.min(...tx.failed);
          tx.failed.clear();
          await this.undo(tx, first);
          this.queue.unshift(...group.splice(first));
        }
      }
    } catch (err) {
      await tx.rollback();
      throw tx.broken?.err ?? err;
    }
  }

  /** Undoes the `n`th write and those after it. */
  private async undo(tx: GroupTransaction, n: number) {
    // The first one has no savepoint: with it goes all there is.
    await (n ? tx.undo(`onebase_${n}`) : tx.rollback());
    if (tx.broken) throw tx.broken.err;
  }

  /** Runs a write as the `n`th of a transaction. False if it was undone and has to run in another one. */
  private async attempt(tx: GroupTransaction, w: Write, n: number): Promise<boolean> {
    tx.write = n;
    if (n) tx.tell(`SAVEPOINT onebase_${n}`);
    // It may have to wait for what the ones before it have sent. That isn't its own time.
    const began = performance.now();
    let waited = Infinity;
    void tx.sent().then(() => (waited = performance.now() - began));
    w.mark = null;
    try {
      w.outcome = { value: await whileOpen(this.exec(tx, w), w.fn) };
    } catch (err) {
      // It's told so once the others are saved: it may have failed because of what they wrote.
      w.outcome = { err };
    }
    if (tx.broken) throw tx.broken.err;
    if (tx.failed.size) return true; // it's undone with the one that failed, or is that one
    const misplaced = n > 0 && w.alone;
    if ("value" in w.outcome && !misplaced) return true;
    w.mark = null;
    await this.undo(tx, n);
    return !misplaced && !(n && waited > WAITED_MS);
  }

  private exec(tx: GroupTransaction, w: Write): Exec {
    let unseen = 0;
    let chars = 0;
    const ask = async (sql: string, params: unknown[] = []) => {
      if (!w.alone && !this.db.undoable(sql)) {
        w.alone = w.careful = true;
        if (tx.write) throw new Error("This needs a transaction of its own."); // it gets one: see `misplaced`
        await tx.ask("SELECT 1"); // nothing told may fail after this
      }
      return tx.ask(sql, params);
    };
    return {
      all: async (sql, params) => (await ask(sql, params)).rows,
      get: async (sql, params) => (await ask(sql, params)).rows[0] ?? null,
      run: async (sql, params = []) => {
        if (sql.startsWith("INSERT INTO _commits")) w.mark = params[0] as string;
        if (w.careful || !UNSEEN.test(sql)) return { changes: (await ask(sql, params)).changes };
        tx.tell(sql, params);
        for (const p of params) if (typeof p === "string") chars += p.length;
        if (++unseen >= UNSEEN_MAX || chars >= UNSEEN_CHARS) {
          unseen = chars = 0;
          await tx.ask("SELECT 1");
        }
        return { changes: 1 };
      },
    };
  }
}

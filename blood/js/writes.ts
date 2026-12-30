// Saving to Postgres. That takes the database a few milliseconds each time, however much there is to save. So what
// writes runs one after another in savepoints of a transaction that they share, and is answered once that is saved.

import { native } from "./native";
import { hooks, isConflict, isStale, PostgresError, Transaction, type Connection, type Pool } from "./postgres";
import { later, setTimeout } from "./tasks";

type Outcome = { value: unknown } | { err: unknown };
type Write = {
  /** They're counted as they come. */
  readonly number: number;
  /** What AsyncLocalStorage holds for it. */
  readonly context: unknown;
  readonly fn: (tx: Transaction) => Promise<unknown>;
  readonly answer: (how: Outcome) => void;
  /** How many seconds the database may take for a statement of it, 0 for as long as it needs. */
  readonly seconds: number;
  /** It has its answer, for going over a limit. */
  over: boolean;
  /** Something in its group failed that nobody had waited for. So it runs alone now, and waits for every answer. */
  careful: boolean;
  /** What to answer once it's saved. */
  outcome: Outcome | null;
};

/** So many writes share a transaction at most, and none joins after so many milliseconds. */
const GROUP = 256;
const GROUP_MS = 50;
/** As often as onebase tries again when another server touched the same rows. */
const ATTEMPTS = 8;

export class Writes {
  private readonly queue: Write[] = [];
  private added = 0;
  private busy = false;
  /** How many may share a transaction now: fewer after a conflict, since all of them have to run again then. */
  private room = GROUP;
  private attempts = 0;
  /** The open transaction: what's done in it, what runs now, and whether it's being saved. */
  private on: Connection | null = null;
  private done: Write[] = [];
  private running: { write: Write; tx: Transaction } | null = null;
  private saving = false;
  /** A deploy has been saved, and its code isn't in place yet: nothing writes until resume(). As in driver.ts. */
  private held: { over: Promise<void>; end: () => void } | null = null;

  constructor(private readonly pool: Pool) {}

  add<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const answer = (how: Outcome) => ("err" in how ? reject(how.err) : resolve(how.value as T));
      this.queue.push({ number: ++this.added, context: native.context(), fn, answer, seconds: hooks.seconds(), over: false, careful: false, outcome: null });
      if (!this.busy) this.start();
    });
  }

  /** In a turn that belongs to nobody. */
  private start() {
    this.busy = true;
    const before = native.context(undefined);
    later(async () => {
      while (this.queue.length) {
        if (this.held) await this.held.over;
        await this.group();
      }
      this.busy = false;
    });
    native.context(before);
  }

  resume() {
    this.held?.end();
    this.held = null;
  }

  private async group() {
    try {
      this.on = await this.pool.take();
    } catch (err) {
      for (const w of this.queue.splice(0)) this.tell(w, { err });
      return;
    }
    const on = this.on;
    await this.fill(on);
    const all = this.done;
    const why = on.broken;
    if (!why) on.proven();
    else if (!on.closed) on.undo();
    this.done = [];
    this.on = null;
    this.saving = false;
    this.pool.give(on);
    if (!why) {
      this.attempts = 0;
      this.room = Math.min(this.room * 2, GROUP);
      if (all.some((w) => !w.over && !("err" in w.outcome!) && hooks.isDeploy(w.context))) {
        let end!: () => void;
        this.held = { over: new Promise<void>((resolve) => (end = resolve)), end };
      }
      for (const w of all) this.tell(w, w.outcome!);
      return;
    }
    const waiting = all.filter((w) => !w.over);
    if (why.unsure) return waiting.forEach((w) => this.tell(w, { err: why }));
    // Nothing of it was saved, so it can all run again.
    if (isStale(on, why)) {
      this.pool.renew();
    } else if (isConflict(why)) {
      this.room = Math.max(1, Math.min(this.room, all.length) >> 2);
      if (++this.attempts >= ATTEMPTS) {
        this.attempts = 0;
        const first = waiting.shift();
        if (first) this.tell(first, { err: why });
      }
    } else if (all.length > waiting.length) {
      // Ended because one of them went over a limit. It has its answer.
    } else if (why.lost || (waiting.length === 1 && waiting[0]!.careful)) {
      return waiting.forEach((w) => this.tell(w, { err: why }));
    } else {
      for (const w of waiting) w.careful = true; // to find out which of them it was, and for the app to see where it failed
    }
    this.queue.unshift(...waiting);
    if (this.attempts) await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * 2 ** (this.attempts - 1)));
  }

  /** Runs writes in a transaction and saves it. If that didn't work, `on.broken` says why, and `done` has all that were in it. */
  private async fill(on: Connection) {
    const until = native.now() + GROUP_MS;
    let open = false;
    // The database shows a transaction everything as it was at its first statement. A write that comes after that may have been
    // called because of something that another server has saved since, so it has to wait for the next one.
    let last = 0;
    while (!on.broken && this.queue.length && this.done.length < this.room && (!open || (this.queue[0]!.number <= last && native.now() < until))) {
      const alone = !this.done.length;
      if (!alone && (this.queue[0]!.careful || this.done[0]!.careful)) break;
      const w = this.queue.shift()!;
      if (!open) on.tell("BEGIN ISOLATION LEVEL SERIALIZABLE", [], w.seconds);
      if (!open) last = this.added;
      open = true;
      if (!alone) on.tell("SAVEPOINT one", [], w.seconds);
      const tx = new Transaction(on, null, w.careful);
      this.running = { write: w, tx };
      w.outcome = await this.run(w, tx);
      this.running = null;
      // Also one that failed: it may have seen what the others wrote, so it's told once that is saved.
      if (!alone || on.broken || !("err" in w.outcome)) this.done.push(w);
      if (on.broken) return;
      if (!alone) {
        if ("err" in w.outcome) on.tell("ROLLBACK TO one", [], w.seconds);
        on.tell("RELEASE one", [], w.seconds);
      } else if ("err" in w.outcome) {
        open = false;
        this.tell(w, w.outcome);
        if (on.asked) return on.close(); // it was stopped, and what it asked for would go on
        on.undo();
      }
      if (hooks.isDeploy(w.context)) break; // those after it would write without knowing the new indexes
    }
    if (!open || on.broken) return;
    this.saving = true;
    const limits = this.done.map((w) => w.seconds);
    try {
      await on.query("COMMIT", [], limits.includes(0) ? 0 : Math.max(...limits));
    } catch (err) {
      const e = (on.broken ??= err as PostgresError);
      e.unsure = e.lost;
    }
  }

  /** As the call it belongs to, in a turn of its own. */
  private run(w: Write, tx: Transaction): Promise<Outcome> {
    return new Promise((resolve) => {
      const before = native.context(w.context);
      later(() => {
        try {
          hooks.check();
        } catch (err) {
          return resolve({ err });
        }
        tx.run(w.fn).then((value) => resolve({ value }), (err) => resolve({ err }));
      });
      native.context(before);
    });
  }

  private tell(w: Write, how: Outcome) {
    if (w.over) return;
    w.over = true;
    const before = native.context(w.context);
    if (!("err" in how)) hooks.saved();
    if (hooks.isPlain(w.context)) w.answer(how);
    else later(() => w.answer(how));
    native.context(before);
  }

  /** Whether what runs now is one of them. */
  runs = (which: (context: unknown) => boolean) => !!this.running && which(this.running.write.context);
  /** Whether others can't go on, or aren't saved, until what runs now is over. */
  get others() {
    return this.queue.length > 0 || this.done.length > 0;
  }

  /** Whether one of them is being saved. */
  saves = (which: (context: unknown) => boolean) => this.saving && this.done.some((w) => which(w.context));

  /** Ends those of a call that went over a limit. */
  stop(which: (context: unknown) => boolean, err: Error) {
    if (this.running && which(this.running.write.context)) this.running.tx.stop(err);
    for (const w of this.queue.filter((w) => which(w.context))) {
      this.queue.splice(this.queue.indexOf(w), 1);
      this.tell(w, { err });
    }
    for (const w of this.done.filter((w) => !w.over && which(w.context))) {
      this.tell(w, { err });
      // It's told that nothing was saved, so nothing may be.
      if (!this.saving) this.on?.abandon();
    }
  }
}

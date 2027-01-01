// Saving to Postgres. That takes the database a few milliseconds each time, however much there is to save. So what
// writes runs one after another in savepoints of a transaction that they share, and is answered once that is saved.

import type { Ahead } from "../../src/engine/driver";
import { Held } from "./held";
import { native } from "./native";
import type { Asked, Search } from "./searches";
import { hooks, isConflict, isStale, PostgresError, Transaction, type Connection, type Pool } from "./postgres";
import { beginTurn, later, setTimeout } from "./tasks";

type Outcome = { value: unknown } | { err: unknown };
type Write = {
  /** They're counted as they come. */
  readonly number: number;
  /** What AsyncLocalStorage holds for it. */
  readonly context: unknown;
  readonly fn: (tx: Transaction) => Promise<unknown>;
  readonly answer: (how: Outcome) => void;
  /** The documents that it will probably load. */
  readonly ahead: Ahead | undefined;
  /** How many seconds the database may take for a statement of it, 0 for as long as it needs. */
  readonly seconds: number;
  /** It has its answer, for going over a limit. */
  over: boolean;
  /** Something in its group failed that nobody had waited for. So it runs alone now, and waits for every answer. */
  careful: boolean;
  readonly try?: Try;
  /** What to answer once it's saved. */
  outcome: Outcome | null;
};

/** So many writes share a transaction at most, and none joins after so many milliseconds. */
const GROUP = 256;
const GROUP_MS = 50;
/** Postgres looks up more savepoints of a transaction than this in a slower way. */
const POINTS = 64;
/** What a job for later is in took(). */
const JOB = 11;
/** As often as onebase tries when another server touches the same rows. */
const ATTEMPTS = 20;
/**
 * After so many, a transaction asks for its turn: each holds a lock on this table that others can share, and now it wants that alone.
 * As in driver.ts, so servers of both kinds wait for each other. Not every time: somebody may hold it for longer than this waits.
 */
const LOSES = 3;
const TURN = ["SET LOCAL lock_timeout = '250ms'", "LOCK TABLE _meta IN EXCLUSIVE MODE", "SET LOCAL lock_timeout TO DEFAULT"];
const NO_TURN = ["LOCK TABLE _meta IN ROW SHARE MODE"];

/** A client's mutation that the engine tries: see attempt() in call.c. */
export type Try = {
  readonly id: number;
  /** What the engine has of it, new each time that it runs. */
  message: { over?: true };
  begin(): object;
  /** The engine tries it now, and may ask this one for what was found. */
  starts(held: Held): void;
  readonly ahead: Ahead | undefined;
  /** What it will probably ask for: see searches.ts. And what it did, with the ids of documents that were here. */
  readonly searches: Search[];
  searched(asked: Asked[], loaded?: string[]): void;
  /** Not worth trying: only its searches are asked for early. */
  readonly known: boolean;
  /** Has onebase's own code run it. */
  whole(): Promise<unknown>;
  failed(err: unknown): void;
  /** Whether it could: so whoever sends it knows if it's worth trying. */
  tried(done: boolean): void;
  /** What it wrote, as in took(). */
  wrote: string;
};
const SAVED: Outcome = { value: null };
/** Others get their turn after so long. */
const TURN_MS = 5;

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
  private running: { write: Write; tx: Pick<Transaction, "stop"> } | null = null;
  private saving = false;
  /** A deploy has been saved, and its code isn't in place yet: nothing writes until resume(). As in driver.ts. */
  private held: { over: Promise<void>; end: () => void } | null = null;

  constructor(private readonly pool: Pool) {}

  add<T>(fn: (tx: Transaction) => Promise<T>, ahead?: Ahead): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const answer = (how: Outcome) => ("err" in how ? reject(how.err) : resolve(how.value as T));
      const context = native.context();
      const place = this.place;
      if (place && hooks.isOf(context, place.id)) this.place = null;
      const push = place && !this.place ? place.take : (w: Write) => void this.queue.push(w);
      push({ number: ++this.added, context, fn, answer, ahead, seconds: hooks.seconds(), over: false, careful: false, outcome: null });
      if (!this.busy) this.start();
    });
  }

  try(call: Try) {
    const fn = () => Promise.reject(new Error("That's for the engine."));
    this.queue.push({ number: ++this.added, context: native.context(), fn, try: call, answer: (how) => call.failed((how as { err: unknown }).err), ahead: call.ahead, seconds: hooks.seconds(), over: false, careful: false, outcome: null });
    if (!this.busy) this.start();
  }
  /** Who waits for the one that the engine tries now. */
  private trying: ((how: boolean | "stopped") => void) | null = null;
  tried(done: boolean) {
    this.trying?.(done);
  }
  /** Has the engine run it. Returns whether that's all, or it's for onebase's own code. */
  private async attempt(w: Write, held: Held): Promise<boolean> {
    const call = w.try!;
    beginTurn(w.context);
    const asked: Asked[] = (held.asked = []);
    call.starts(held);
    const over = new Promise<boolean | "stopped">((resolve) => (this.trying = resolve));
    this.running = { write: w, tx: { stop: (err: Error) => (this.tell(w, { err }), this.trying?.("stopped")) } };
    const how = native.attempt(call.begin(), held.there, !!w.ahead || call.searches.length > 0) && (await over);
    this.running = this.trying = null;
    if (how === "stopped") return true;
    call.tried(how);
    if (!how) return false;
    const [wrote, ids, ...changes] = native.took();
    if (ids && w.ahead) {
      for (const id of ids) w.ahead.loaded(id);
      w.ahead.done();
    }
    call.wrote = wrote;
    call.searched(asked, ids);
    held.took(changes, hooks.notices(wrote, changes.length > 0 && changes.includes(JOB)), w.seconds);
    w.outcome = SAVED;
    this.done.push(w);
    return true;
  }
  /** Has onebase's own code run one that the engine couldn't. Returns what that would have added to the queue, or null: then it will. */
  private whole(w: Write): Promise<Write | null> {
    return new Promise((resolve) => {
      const end = (full: Write | null) => {
        if (this.place === place) this.place = null;
        if (full) full.careful = w.careful;
        resolve(full);
      };
      const place = (this.place = { id: w.try!.id, take: end });
      w.over = true;
      const before = native.context(undefined);
      w.try!.whole();
      later(() => end(null)); // it waits for something else first
      native.context(before);
    });
  }
  private place: { id: number; take(w: Write): void } | null = null;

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

  private get inTurn() {
    return this.attempts >= LOSES && this.attempts % 2 === LOSES % 2;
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
      const tries = all.filter((w) => w.outcome === SAVED);
      if (tries.length) {
        for (const w of tries) {
          if (w.over) w.try!.message.over = true; // it was told something else
          w.over = true;
        }
        hooks.answer(tries.map((w) => w.try!));
      }
      for (const w of all) this.tell(w, w.outcome!);
      return;
    }
    native.dropped();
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
    if (this.attempts && !this.inTurn) await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * 2 ** Math.min(6, this.attempts - 1)));
  }

  /** Runs writes in a transaction and saves it. If that didn't work, `on.broken` says why, and `done` has all that were in it. */
  private async fill(on: Connection) {
    const until = native.now() + GROUP_MS;
    let turn = native.now() + TURN_MS;
    let open = false;
    // The database shows a transaction everything as it was at its first statement. A write that comes after that may have been
    // called because of something that another server has saved since, so it has to wait for the next one.
    let last = 0;
    let held: Held | null = null;
    while (!on.broken && this.queue.length && this.done.length < this.room && (held?.points ?? 0) < POINTS && (!open || (this.queue[0]!.number <= last && native.now() < until))) {
      const alone = !this.done.length;
      let searched: Try | null = null;
      if (!alone && (this.queue[0]!.careful || this.done[0]!.careful)) break;
      let w = this.queue.shift()!;
      if (!open) {
        // The lock comes before the first query, which is what decides how recent the data is that it sees.
        for (const sql of ["BEGIN ISOLATION LEVEL SERIALIZABLE", ...(this.inTurn ? TURN : NO_TURN)]) on.tell(sql, [], w.seconds);
        last = this.added;
        open = true;
        held = null;
        if (!w.careful) {
          held = new Held(on);
          const ids = [w, ...this.queue.slice(0, this.room - 1)].flatMap((w) => (w.careful ? [] : (w.ahead?.ids ?? [])));
          try {
            const searches = [w, ...this.queue.slice(0, this.room - 1)].flatMap((w) => (w.careful ? [] : (w.try?.searches ?? [])));
            await held.early(ids, searches, w.seconds);
          } catch (err) {
            hooks.forget();
            on.broken ??= err as PostgresError; // nothing works in this transaction any more
            return void this.done.push(w);
          }
        }
      }
      if (w.try) {
        if (held && !w.try.known && (await this.attempt(w, held))) {
          if (native.now() >= turn) {
            await new Promise<void>((resolve) => later(resolve));
            turn = native.now() + TURN_MS;
          }
          continue;
        }
        const full = await this.whole(w);
        if (!full) continue;
        if (held) (held.asked = []), (searched = w.try);
        w = full;
      }
      const tx = new Transaction(on, null, w.careful);
      tx.held = held;
      const next = this.queue[0];
      held?.begin(alone && (this.room === 1 || !next || next.careful || next.number > last), w.ahead?.loaded);
      this.running = { write: w, tx };
      w.outcome = await this.run(w, tx);
      this.running = null;
      w.ahead?.done();
      searched?.searched(held!.asked!);
      if (held) held.asked = null;
      const whole = held?.end(!("err" in w.outcome)) ?? !("err" in w.outcome);
      // Also one that failed: it may have seen what the others wrote, so it's told once that is saved.
      if (whole || on.broken) this.done.push(w);
      if (on.broken) return;
      if (!whole) {
        open = false;
        this.tell(w, w.outcome!);
        if (on.asked) return on.close(); // it was stopped, and what it asked for would go on
        on.undo();
      }
      if (hooks.isDeploy(w.context)) break; // those after it would write without knowing the new indexes
    }
    if (!open || on.broken) return;
    const limits = this.done.map((w) => w.seconds);
    const seconds = limits.includes(0) ? 0 : Math.max(...limits);
    // One that was stopped may have left questions. Their answers can say that something before them failed, which going back to its
    // savepoint has hidden from COMMIT.
    if (on.asked) await on.query("SELECT 1", [], seconds).catch(() => {});
    if (on.broken) return;
    this.saving = true;
    try {
      held?.last(seconds);
      await on.query("COMMIT", [], seconds);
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

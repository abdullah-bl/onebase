// Saving to Postgres. That takes the database a few milliseconds each time, however much there is to save. So what
// writes runs one after another in savepoints of a transaction that they share, and is answered once that is saved.
//
// The app's code may be stopped at any point, and then whatever its turn still had to do is gone. So this file goes on only once that code has
// nothing more to do in the turn, and from there on the turn has no limits: see mine().

import type { Ahead } from "../../src/engine/driver";
import { Held } from "./held";
import { native } from "./native";
import { LOAD_DOCUMENT } from "../../src/engine/loaded-documents";
import type { Asked, Found, Missing, Search } from "./searches";
import { hooks, isConflict, isStale, NOT_IN_TIME, PostgresError, Transaction, type Connection, type Pool } from "./postgres";
import { beginTurn, later, setTimeout, since, turn } from "./tasks";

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
 * After a conflict, servers take turns: each transaction holds a lock on this table that others can share, and now it wants that alone. So
 * it waits for those that are going, and nobody's left to lose against. As in driver.ts, so servers of both kinds wait for each other.
 */
const TURN = ["SET LOCAL lock_timeout = '250ms'", "LOCK TABLE _meta IN EXCLUSIVE MODE"];
const NO_TURN = ["LOCK TABLE _meta IN ROW SHARE MODE"];
/** For so many transactions after a conflict: twice as many after each, and half as many once some were saved without. */
const TURNS = 2;
const MOST_TURNS = 64;
/** When one didn't get its turn in time there are none for so long, as somebody holds the lock for longer. But one that has lost so often asks every second time. */
const REST_MS = 10_000;
const LOSES = 3;
/**
 * One that several writes share waits so long for a row that another server has changed. It would mostly lose anyway. Or both wait for each
 * other, which Postgres only looks for after a second.
 */
const HURRIED = "SET LOCAL lock_timeout = '50ms'";
/** But for its end it waits as long as it has to: there it's for others that are sending a notice. */
const PATIENT = "SET LOCAL lock_timeout TO DEFAULT";

/** A client's mutation that the engine tries: see attempt() in call.c. */
export type Try = {
  readonly id: number;
  /** What the engine has of it, new each time that it runs. */
  message: { over?: true };
  begin(): object;
  /** The engine tries it now, and may ask this one for what was found. Returns what has to be called when it goes on. */
  starts(held: Held): () => void;
  readonly ahead: Ahead | undefined;
  /** What it will probably ask for: see searches.ts. And what it did, with the ids of documents that were here. */
  readonly searches: Search[];
  searched(asked: Asked[], loaded?: string[], first?: (id: string) => Found | undefined): void;
  /** Of its function: how often it mostly has to wait for something, and how clear it is that fewer would do. See look(). */
  readonly looks: { rounds: number; enough: number };
  /** Not worth trying: only its searches are asked for early. */
  readonly known: boolean;
  /** Has onebase's own code run it. */
  whole(): Promise<unknown>;
  failed(err: unknown): void;
  /** Whether it could, and soon enough: so whoever sends it knows if it's worth trying. */
  tried(done: boolean): void;
  /** What it wrote, as in took(). */
  wrote: string;
};
/**
 * How it went: done; not at all; it went over a limit; or the engine's call, which waits for something. `asked`: what it has searched for so far.
 * `here`: to be called before it goes on.
 */
type Ran = { how: boolean | "stopped" | object; asked: Asked[]; here: () => void };
const drop = (ran: Ran | null) => void (ran && typeof ran.how === "object" && native.drop(ran.how));
/** One that can't wait where it is begins anew so often at most. Then onebase's own code runs it. */
const STOPS = 4;
/** So many find out first what they'll ask for. */
const LOOKING = 64;
/** One waits for something so often at most. */
const MOST_WAITS = 500;
/** They wait so often at most while they do. */
const ROUNDS = 32;
/** After so many calls more that waited less, there's one less. One that waited more takes away a few, and if that makes it so much less, there's another. */
const ENOUGH = 16;
const TAKES = 4;
const LACKING = -8;
const NONE: Set<Write> = new Set();
const SAVED: Outcome = { value: null };
/** What AsyncLocalStorage holds in the turns of this file, where none of the app's code runs, or only as in once(). See `resumes` in runtime.ts. */
export const WRITER: unknown[] = [];
/** Calls `fn` once whatever was called in this turn has nothing more to do. If that never ends, the turn is stopped, and then stop() is called. Returns whether that's later. */
const afterAll = (fn: () => void) => native.last(fn) || (fn(), false);
/** From here on the turn belongs to this file, and nothing may stop it. */
function mine() {
  native.context(WRITER);
  if (turn === WRITER) return;
  native.hurry(0, false);
  native.patience(0);
  beginTurn(WRITER, since);
}
/** In a turn of this file's own. */
function laterMine(fn: () => void) {
  const before = native.context(WRITER);
  later(fn);
  native.context(before);
}
/** Others get their turn after so long. */
const TURN_MS = 5;

export class Writes {
  private readonly queue: Write[] = [];
  private added = 0;
  private busy = false;
  /** How many may share a transaction now: fewer after a conflict, since all of them have to run again then. */
  private room = GROUP;
  private attempts = 0;
  /** How many more transactions take turns, and how many will after the next conflict. And until when none do. */
  private turns = 0;
  private wary = TURNS;
  private rest = 0;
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
  private trying: ((how: Ran["how"]) => void) | null = null;
  /** What that has done, if it was asked for already. */
  private took: ReturnType<typeof native.took> | null = null;
  tried(how: boolean | object) {
    const { trying } = this;
    // What the app has left to be done could change what the engine says of it.
    if (trying && afterAll(() => trying(how)) && how === true) this.took = native.took();
  }
  /** Has the engine run it with what's here, or go on with it. */
  private async once(w: Write, held: Held, on: Ran | null = null): Promise<Ran> {
    const call = w.try!, ran = on ?? { how: false, asked: [], here: () => {} };
    beginTurn(w.context);
    held.asked = ran.asked;
    held.missed = [];
    if (on) on.here();
    else ran.here = call.starts(held);
    this.took = null;
    const over = new Promise<Ran["how"]>((resolve) => {
      this.trying = (how) => (mine(), resolve(how));
      const stop = (err: Error) => {
        this.end(w, err);
        // It may have ended, and only what it left to be done was stopped.
        laterMine(() => resolve(this.took ? true : "stopped"));
      };
      this.running = { write: w, tx: { stop } };
    });
    // In a job of its own: if the app's function is stopped before its first `await`, this is waiting by then.
    void Promise.resolve().then(() => {
      native.patience(hooks.turn());
      if (!(on ? native.resume(on.how as object, held.there) : native.attempt(call.begin(), held.there, true))) this.tried(false);
    });
    ran.how = await over;
    this.running = this.trying = null;
    return ran;
  }
  /** Asks for what some of them wait for, or have stopped at. Returns whether `w` may go on. */
  private async get(w: Write, held: Held, all: Missing[]): Promise<boolean> {
    this.running = { write: w, tx: { stop: (err: Error) => this.tell(w, { err }) } };
    try {
      await held.get(all, (sql, params) => this.on!.tell(sql, params, w.seconds), w.seconds);
    } finally {
      this.running = null;
    }
    return !w.over;
  }
  /**
   * Those that mostly have to wait for something run once only to find out for what, side by side. So that's asked for together, and then they run one
   * after the other, each with what the ones before it have done. Nothing of this is kept. Those after `last` aren't for this transaction.
   */
  private async look(first: Write, last: number, held: Held): Promise<Set<Write>> {
    const all = [first, ...this.queue.slice(0, Math.min(LOOKING, this.room) - 1)].filter((w) => w.number <= last && !w.careful && w.try && !w.try.known && w.try.looks.rounds > 0);
    if (all.length < 2) return NONE;
    const until = native.now() + GROUP_MS;
    let turn = native.now() + TURN_MS;
    let left = all.map((w) => ({ w, ran: null as Ran | null, rounds: 0 }));
    const found = new Set(all);
    try {
      while (left.length && native.now() < until) {
        const missing: Missing[] = [], next: typeof left = [];
        for (const one of left) {
          if (native.now() >= turn) {
            await new Promise<void>((resolve) => later(resolve));
            turn = native.now() + TURN_MS;
          }
          if (one.w.over) {
            drop(one.ran);
            continue;
          }
          const { looks } = one.w.try!, { how } = (one.ran = await this.once(one.w, held, one.ran));
          if (typeof how === "object") missing.push(...held.missing(how));
          else {
            one.ran = null;
            const id = how ? undefined : native.missed();
            if (id === undefined || held.there.has(id)) {
              if (how === true && ++looks.enough >= ENOUGH) looks.rounds--, (looks.enough = 0);
              continue;
            }
            missing.push({ sql: LOAD_DOCUMENT, params: [id] });
          }
          // That was the last, most likely: what comes after it would be done for nothing.
          if (++one.rounds >= looks.rounds) drop(one.ran);
          else next.push(one);
        }
        left = next;
        if (missing.length) await this.get(first, held, missing);
      }
    } finally {
      for (const { ran } of left) drop(ran);
      native.dropped();
      held.asked = null;
    }
    return found;
  }
  /** Has the engine run it. Returns whether that's all, or it's for onebase's own code. */
  private async attempt(w: Write, held: Held, looked: boolean): Promise<boolean> {
    const call = w.try!, { looks } = call;
    let ran = await this.once(w, held), waited = 0;
    for (let stops = 0; ran.how !== true; ) {
      if (ran.how === "stopped") return true;
      let missing: Missing[];
      if (ran.how) {
        // One that never ends is for onebase's own code, which has limits for that.
        if (++waited > MOST_WAITS) {
          drop(ran);
          break;
        }
        missing = held.missing(ran.how);
      } else {
        // It was about to change a document that isn't here, and can begin anew.
        const id = native.missed();
        if (id === undefined || stops++ >= STOPS || held.there.has(id)) break;
        missing = [{ sql: LOAD_DOCUMENT, params: [id] }];
      }
      if (!(await this.get(w, held, missing))) {
        drop(ran);
        return true;
      }
      ran = await this.once(w, held, ran.how ? ran : null);
    }
    // One that nobody looked at only says whether it's worth it.
    if (waited && (looked || !looks.rounds)) {
      if ((looks.enough -= TAKES) <= LACKING) (looks.rounds = Math.min(ROUNDS, looks.rounds + 1)), (looks.enough = 0);
    } else if (!waited && !looks.rounds && looks.enough < 0) looks.enough++;
    call.tried(ran.how === true);
    if (ran.how !== true) return false;
    const [wrote, ids, ...changes] = this.took ?? native.took();
    if (ids && w.ahead) {
      for (const id of ids) w.ahead.loaded(id);
      w.ahead.done();
    }
    call.wrote = wrote;
    call.searched(ran.asked, ids, held.first);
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
      laterMine(() => end(null)); // it waits for something else first
      native.context(before);
    });
  }
  private place: { id: number; take(w: Write): void } | null = null;

  /** In a turn that belongs to nobody. */
  private start() {
    this.busy = true;
    laterMine(async () => {
      while (this.queue.length) {
        if (this.held) await this.held.over;
        await this.group();
      }
      this.busy = false;
    });
  }

  resume() {
    if (this.held) laterMine(this.held.end);
    this.held = null;
  }

  private get inTurn() {
    return (this.turns > 0 && native.now() >= this.rest) || (this.attempts >= LOSES && this.attempts % 2 === LOSES % 2);
  }

  private async group() {
    try {
      this.on = await this.pool.take();
    } catch (err) {
      for (const w of this.queue.splice(0)) this.tell(w, { err });
      return;
    }
    const on = this.on, { inTurn } = this;
    await this.fill(on, inTurn);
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
      if (inTurn) this.turns = Math.max(0, this.turns - 1);
      else if (all.length > 1) this.wary = Math.max(TURNS, this.wary >> 1);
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
        const before = native.context(undefined);
        hooks.answer(tries.map((w) => w.try!));
        native.context(before);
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
      if (inTurn) {
        // Somebody takes none.
        this.turns = 0;
        if (why.errno === NOT_IN_TIME) this.rest = native.now() + REST_MS;
      } else {
        this.turns = this.wary;
        this.wary = Math.min(MOST_TURNS, this.wary * 2);
      }
      if (++this.attempts >= ATTEMPTS) {
        this.attempts = 0;
        const first = waiting.shift();
        if (first) this.tell(first, { err: why });
      }
      if (!this.inTurn) this.room = Math.max(1, Math.min(this.room, all.length) >> 2);
    } else if (on.abandoned || all.length > waiting.length) {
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
  private async fill(on: Connection, inTurn: boolean) {
    let until = native.now() + GROUP_MS;
    let turn = native.now() + TURN_MS;
    let open = false;
    // The database shows a transaction everything as it was at its first statement. A write that comes after that may have been
    // called because of something that another server has saved since, so it has to wait for the next one.
    let last = 0;
    let held: Held | null = null;
    let hurried = false;
    let looked = NONE;
    while (!on.broken && this.queue.length && this.done.length < this.room && (held?.points ?? 0) < POINTS && (!open || (this.queue[0]!.number <= last && native.now() < until))) {
      const alone = !this.done.length;
      let searched: Try | null = null;
      if (!alone && (this.queue[0]!.careful || this.done[0]!.careful)) break;
      let w = this.queue.shift()!;
      if (!open) {
        // The lock comes before the first query, which is what decides how recent the data is that it sees.
        hurried = inTurn || (this.room > 1 && this.queue.length > 0);
        for (const sql of ["BEGIN ISOLATION LEVEL SERIALIZABLE", ...(inTurn ? TURN : NO_TURN), ...(hurried ? [HURRIED] : [])]) on.tell(sql, [], w.seconds);
        last = this.added;
        open = true;
        held = null;
        if (!w.careful) {
          held = new Held(on);
          const ids = [w, ...this.queue.slice(0, this.room - 1)].flatMap((w) => (w.careful ? [] : (w.ahead?.ids ?? [])));
          try {
            const searches = [w, ...this.queue.slice(0, this.room - 1)].flatMap((w) => (w.careful ? [] : (w.try?.searches ?? [])));
            await held.early(ids, searches, w.seconds);
            looked = await this.look(w, last, held);
            until = native.now() + GROUP_MS; // or some that it looked at would have to wait for the next one, which looks again
          } catch (err) {
            hooks.forget();
            on.broken ??= err as PostgresError; // nothing works in this transaction any more
            return void this.done.push(w);
          }
        }
      }
      if (w.try) {
        if (w.over) continue; // while it was looked at
        let done = false;
        try {
          done = !!held && !w.try.known && (await this.attempt(w, held, looked.has(w)));
        } catch (err) {
          on.broken ??= err as PostgresError;
          return void this.done.push(w);
        }
        if (done) {
          if (native.now() >= turn) {
            await new Promise<void>((resolve) => later(resolve));
            turn = native.now() + TURN_MS;
          }
          continue;
        }
        const full = await this.whole(w);
        mine();
        if (!full) continue;
        if (held) (held.asked = []), (searched = w.try);
        w = full;
      }
      const tx = new Transaction(on, null, w.careful);
      tx.held = held;
      const next = this.queue[0];
      held?.begin(alone && (this.room === 1 || !next || next.careful || next.number > last), w.ahead?.loaded);
      const well = !("err" in (await this.run(w, tx)));
      w.ahead?.done();
      searched?.searched(held!.asked!);
      if (held) held.asked = null;
      const whole = held?.end(well) ?? well;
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
      if (hurried) on.tell(PATIENT, [], seconds);
      await on.query("COMMIT", [], seconds);
    } catch (err) {
      const e = (on.broken ??= err as PostgresError);
      e.unsure = e.lost;
    }
  }

  /**
   * Ends the one that runs from outside, and the transaction with it. It may have been stopped in the middle of what held.ts notes, like between a
   * savepoint and the note that it's there. So nobody knows what undoing only this one would leave. The others run again.
   */
  private end(w: Write, err: Error) {
    this.tell(w, { err });
    this.on!.abandon();
  }
  /**
   * As the call it belongs to, in a turn of its own. Until this goes on, it's the one that runs and can be undone, also when it's done already: if
   * it's stopped then, it has failed.
   */
  private run(w: Write, tx: Transaction): Promise<Outcome> {
    return new Promise((resolve) => {
      w.outcome = null;
      // None of these may refer to what holds them, or all that the call has made would stay until the engine looks for such circles.
      const over = () => {
        if (this.running?.write !== w) return;
        mine();
        this.running = null;
        resolve(w.outcome!);
      };
      const ends = (how: Outcome) => {
        if (this.running?.write !== w || w.outcome) return;
        w.outcome = how;
        afterAll(over);
      };
      // Not left to what `tx` does: that may be among what's gone.
      const stop = (err: Error) => {
        if (this.running?.write !== w) return;
        w.outcome = { err };
        tx.stop(err);
        this.end(w, err);
        laterMine(over);
      };
      this.running = { write: w, tx: { stop } };
      const before = native.context(w.context);
      later(() => {
        if (w.outcome) return;
        try {
          hooks.check();
        } catch (err) {
          return ends({ err });
        }
        tx.run(w.fn).then((value) => ends({ value }), (err) => ends({ err }));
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

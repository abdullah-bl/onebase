// Stands in for Bun.SQL, as far as onebase's PostgresDriver uses it: a pool of connections, transactions and
// notifications, over the connections that engines/postgres.c looks after. Each answer comes in a turn of its own.

import type { Ahead } from "../../src/engine/driver";
import type { Held } from "./held";
import { native } from "./native";
import { enqueue, setTimeout, whenFinished } from "./tasks";
import { Writes, type Try } from "./writes";

const OPEN = 0;
const QUERY = 1;
const NOTIFIED = 2;
const CLOSE = 3;
const BORROW = 4;
const GIVE = 5;
const RENEW = 6;
const FORGET = 7;
/** What finished() says of an answer that is rows. */
const ROWS = 2;
const RETRY_MS = 1000;
/** Among Postgres's own codes: it didn't answer in time. */
export const LATE = "LATE";

export type Rows = Record<string, unknown>[] & { count: number };

/** Named as Bun's error is: onebase looks at `errno`. */
export class PostgresError extends Error {
  override name = "PostgresError";
  code = "ERR_POSTGRES_SERVER_ERROR";
  /** It was committing when this happened: nobody knows whether it did. */
  unsure = false;
  /** `spoiled`: what failed is something before this that nobody waited for. */
  constructor(message: string, readonly errno: string | undefined, readonly detail: string | undefined, readonly lost: boolean, readonly spoiled = false) {
    super(message);
    if (lost) this.code = "ERR_POSTGRES_CONNECTION_CLOSED";
  }
}

export const hooks = {
  /** Something begins (1) to wait for the database, or has ended (-1). */
  waiting(_by: 1 | -1): void {},
  /** How many seconds a statement may take now, 0 for as long as it needs. */
  seconds: (): number => 0,
  /** How many ms a turn may take in which the app writes, 0 for as long as it needs. */
  turn: (): number => 0,
  /** Throws if nobody waits any more for what's being done. */
  check(): void {},
  /** What was being done has been saved. */
  saved(): void {},
  /** Whether whoever began a write runs only onebase's code once it's answered, so it needn't get a turn of its own. */
  isPlain: (_context: unknown): boolean => false,
  isDeploy: (_context: unknown): boolean => false,
  /** Whether that's what a call with this number has. */
  isOf: (_context: unknown, _id: number): boolean => false,
  /** Those of writes.ts's that the engine ran are saved. */
  answer(_all: Try[]): void {},
  /** Something that was asked early has failed. */
  forget(): void {},
  /** What to tell other servers of what a mutation wrote, as in took() of native.ts. */
  notices: (_wrote: string, _scheduled: boolean): string[] => [],
  /** Notifications are coming in again, and some may have been missed. */
  resumed(): void {},
};

function errorOf(text: string): PostgresError {
  const { message, code, detail, lost, spoiled } = JSON.parse(text);
  return new PostgresError(message, code, detail, lost, spoiled);
}

/** Asks for something, and waits for the answer. */
function ask<T = string>(send: (id: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = enqueue((fine, text) => {
      hooks.waiting(-1);
      if (fine === ROWS) {
        try {
          return resolve(native.rows() as T);
        } catch (err) {
          return reject(err);
        }
      }
      if (fine) return resolve(text as T);
      reject(errorOf(text));
    });
    try {
      send(id);
    } catch (err) {
      whenFinished.delete(id);
      throw err;
    }
    hooks.waiting(1);
  });
}

/** As Bun sends it. The database knows what type it should be. */
function parameter(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) return `\\x${Buffer.from(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength).toString("hex")}`;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Another server touched the same rows, or didn't let this one have its turn: the transaction has to be done again. */
export const NOT_IN_TIME = "55P03";
const CONFLICTS = ["40001", "40P01", NOT_IN_TIME];
export const isConflict = (err: unknown) => CONFLICTS.includes((err as PostgresError)?.errno as string);

export class Connection {
  number = 0;
  /** How many questions haven't been answered. */
  asked = 0;
  used = false;
  closed = false;
  /** Why nothing that was done in the open transaction can be saved. */
  broken: PostgresError | null = null;
  /** Statements that nobody has heard of whether they were prepared. */
  private unproven: string[] = [];

  async open() {
    try {
      await ask((id) => (this.number = native.postgres(id, OPEN, 0)));
    } catch (err) {
      this.close();
      throw err;
    }
    return this;
  }

  /** Returns whether the statement is prepared from now on, if this works. */
  private send(id: number, sql: string, params: unknown[], seconds: number) {
    return native.postgres(id, QUERY, this.number, sql, params.map(parameter), seconds) === 1;
  }

  /** Several may be under way: they're done in this order. */
  async query(sql: string, params: unknown[] = [], seconds = hooks.seconds()): Promise<Rows> {
    let fresh = false;
    this.asked++;
    try {
      return await ask<Rows>((id) => (fresh = this.send(id, sql, params, seconds)));
    } catch (err) {
      this.failed(err as PostgresError, fresh, sql);
      throw err;
    } finally {
      this.asked--;
    }
  }

  /** The same without a promise. Whoever calls it says for whom it waits: see `waiting` in runtime.ts. */
  ask(sql: string, params: unknown[], seconds: number, ok: (rows: Rows) => void, bad: (err: unknown) => void) {
    let fresh = false;
    this.asked++;
    const id = enqueue((fine, text) => {
      this.asked--;
      if (fine) {
        let rows: Rows;
        try {
          rows = native.rows() as Rows;
        } catch (err) {
          return bad(err);
        }
        return ok(rows);
      }
      const e = errorOf(text);
      this.failed(e, fresh, sql);
      bad(e);
    });
    try {
      fresh = this.send(id, sql, params, seconds);
    } catch (err) {
      whenFinished.delete(id);
      this.asked--;
      bad(err);
    }
  }
  private failed(e: PostgresError, fresh: boolean, sql: string) {
    if (fresh) this.forget(sql); // it may not have been prepared
    if (e.lost || e.spoiled || isConflict(e)) this.broken ??= e;
    if (e.lost) this.close();
  }

  /** Doesn't wait for the answer. If it fails, so does everything that's asked after it, until a ROLLBACK. */
  tell(sql: string, params: unknown[] = [], seconds = hooks.seconds()) {
    if (!this.closed && this.send(0, sql, params, seconds)) this.unproven.push(sql);
  }
  /** The database may not know it, so the next time it's prepared under another name. */
  private forget(sql: string) {
    if (!this.closed) native.postgres(0, FORGET, this.number, sql);
  }

  /** Undoes the open transaction. */
  undo() {
    for (const sql of this.unproven) this.forget(sql);
    this.unproven = [];
    this.tell("ROLLBACK");
    this.broken = null;
  }
  /** It was committed, so everything in it worked. */
  proven() {
    this.unproven = [];
  }

  close() {
    if (!this.closed && this.number) native.postgres(0, CLOSE, this.number);
    this.closed = true;
  }
  abandoned = false;
  /** Ends the transaction, and whatever still runs in it. */
  abandon() {
    this.abandoned = true;
    this.broken ??= new PostgresError("The transaction was given up", undefined, undefined, false);
    this.close();
  }
}

const ENDED = "This transaction has ended.";

/** What a transaction's function gets. Its queries run in the order they were asked, as in Bun, but needn't wait for each other's answers. */
export class Transaction {
  /** What it changes goes here first: see held.ts. */
  held: Held | null = null;
  /** Why nothing more may be done in it. */
  dead: Error | null = null;
  /** Ends it from outside: its function may never do so. */
  stop: (err: Error) => void = () => {};
  private readonly stopping = new Promise<never>((_, reject) => {
    this.stop = (err) => {
      if (this.dead) return;
      this.dead = err;
      reject(err);
    };
  });
  /** What went wrong last, if nothing has worked since: Postgres would answer COMMIT by undoing it all. */
  private failed: unknown = null;
  private last: Promise<unknown> = Promise.resolve();
  /**
   * `first`: what has to come before the first query. It's asked again if the connection turns out to be gone. `careful`: wait for
   * every answer, also one that says no more than that it worked.
   */
  constructor(public on: Connection, private readonly first: ((again: boolean) => void | Promise<void>) | null, readonly careful = true) {
    this.stopping.catch(() => {});
  }
  private begun: Promise<Rows> | null = null;

  unsafe(sql: string, params: unknown[] = []): Promise<Rows> {
    const mine = !this.first || this.begun ? this.next(sql, params) : (this.begun = this.start(sql, params));
    const before = this.last;
    this.last = mine.then(() => before.then(() => void (this.failed = null)), (err) => before.then(() => void (this.failed = err)));
    return mine;
  }
  /** Without waiting for the answer: see Connection.tell(). */
  tell(sql: string, params: unknown[]) {
    if (this.dead) throw this.dead;
    this.on.tell(sql, params);
    if (sql.startsWith("ROLLBACK TO")) this.last = this.last.then(() => void (this.failed = null));
  }

  private async next(sql: string, params: unknown[]): Promise<Rows> {
    if (this.first) await this.begun!.catch(() => {}); // until then the connection may be another
    if (this.dead) throw this.dead;
    return this.on.query(sql, params);
  }
  private async start(sql: string, params: unknown[]): Promise<Rows> {
    if (this.dead) throw this.dead;
    void this.first!(false);
    try {
      return await this.on.query(sql, params);
    } catch (err) {
      if (!isStale(this.on, err) || this.dead) throw err;
      await this.first!(true);
      return this.on.query(sql, params);
    }
  }

  /** Calls the transaction's function, and waits for everything that it asked. */
  async run<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      // Called in a job of its own: if it's stopped before its first `await`, this is waiting by then.
      const value = await Promise.race([Promise.resolve().then(() => fn(this)), this.stopping]);
      for (let seen; seen !== this.last; ) await Promise.race([(seen = this.last), this.stopping]); // it may not have waited itself
      if (this.dead ?? this.failed) throw this.dead ?? this.failed;
      return value;
    } finally {
      this.dead ??= new Error(ENDED);
    }
  }
}

/** The connection was closed while nobody used it, as when the database started again. Nothing has been done over it yet. */
export const isStale = (on: Connection, err: unknown) => on.used && (err as PostgresError).lost && (err as PostgresError).errno !== LATE;

export class Pool {
  private readonly max: number;
  private readonly open = new Map<Transaction, unknown>(); // and what AsyncLocalStorage held
  private readonly writes = new Writes(this);
  private closed = false;

  constructor(_url: string, options: { max?: number } = {}) {
    this.max = options.max ?? 10;
  }

  /** The engines share the connections: engines/postgres.c says whose turn it is. */
  async take(): Promise<Connection> {
    return this.now();
  }
  /** At once, if there's one that nobody uses. */
  now(): Connection | Promise<Connection> {
    if (this.closed) throw new Error("The database is closed.");
    const number = native.postgres(0, BORROW, this.max);
    if (number <= 0) return this.wait(number);
    const c = new Connection();
    c.number = number;
    c.used = true;
    return c;
  }
  private async wait(number: number): Promise<Connection> {
    number ||= Number(await ask((id) => native.postgres(id, BORROW, this.max)));
    const c = new Connection();
    if (number > 0) {
      c.number = number;
      c.used = true;
      return c;
    }
    try {
      return await c.open();
    } catch (err) {
      this.give(c);
      throw err;
    }
  }

  give(c: Connection) {
    c.used = true;
    native.postgres(0, GIVE, c.closed ? 0 : c.number);
  }

  /** One that nobody used is gone, so the others may be too. */
  renew() {
    native.postgres(0, RENEW, 0);
  }

  /** Runs `fn` in a transaction of its own. `reads`: it changes nothing, so nobody has to wait for its end. */
  /** `how`: true, it only reads; "undone", nothing it writes is kept. */
  async begin<T>(fn: (tx: Transaction) => Promise<T>, how: boolean | "undone" = false): Promise<T> {
    const reads = how === true;
    if (this.closed) throw new Error("The database is closed.");
    const on = await this.take();
    try {
      hooks.check();
    } catch (err) {
      this.give(on);
      throw err;
    }
    let begun = false;
    const tx = new Transaction(on, async (again) => {
      if (again) tx.on = await new Connection().open();
      begun = true;
      tx.on.tell(reads ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : how ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    });
    this.open.set(tx, native.context());
    try {
      const value = await tx.run(fn);
      if (begun && how === "undone") tx.on.undo();
      else if (begun && reads) tx.on.tell("COMMIT");
      else if (begun) await tx.on.query("COMMIT");
      tx.on.proven();
      return value;
    } catch (err) {
      if (tx.on.asked) tx.on.close(); // that ends what is still running there
      else if (begun) tx.on.undo();
      throw err;
    } finally {
      this.open.delete(tx);
      this.give(tx.on);
    }
  }

  /** Runs `fn` in a transaction that others may share: see writes.ts. */
  write<T>(fn: (tx: Transaction) => Promise<T>, ahead?: Ahead): Promise<T> {
    return this.closed ? Promise.reject(new Error("The database is closed.")) : this.writes.add(fn, ahead);
  }

  /** The same for a client's mutation that the engine may run. */
  try(call: Try) {
    this.writes.try(call);
  }
  /** The engine has run one, or can't, or that waits. */
  tried = (how: boolean | object) => this.writes.tried(how);

  /** Whether a call has asked for something to be saved, and doesn't know yet if it was. */
  resume = () => this.writes.resume();
  committing = (which: (context: unknown) => boolean) => this.writes.saves(which);

  /** Ends the transactions of a call that went over a limit. */
  writing(which: (context: unknown) => boolean) {
    return this.writes.runs(which);
  }
  get others() {
    return this.writes.others;
  }

  stop(which: (context: unknown) => boolean, err: Error) {
    for (const [tx, context] of this.open) if (which(context)) tx.stop(err);
    this.writes.stop(which, err);
  }

  /** Calls `fn` with what's sent to a channel. Its connection is made again whenever it's lost. */
  async listen(channel: string, fn: (message: string) => void) {
    const start = async () => {
      const c = await new Connection().open();
      await c.query(`LISTEN ${channel}`);
      return c;
    };
    const follow = async (c: Connection) => {
      for (;;) {
        try {
          fn(await ask((id) => native.postgres(id, NOTIFIED, c.number)));
        } catch (err) {
          if (!(err as PostgresError).lost) throw err;
          c.close();
          native.log(`warn ${(err as Error).message}. Until it's back, nothing can be read or saved.`, true);
          c = await again();
          native.log("Connected to the database again.", false);
          hooks.resumed();
        }
      }
    };
    const again = async (): Promise<Connection> => {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        try {
          return await start();
        } catch {}
      }
    };
    void follow(await start());
  }

  async close() {
    this.closed = true;
    this.renew();
  }
}

// Stands in for Bun.SQL, as far as onebase's PostgresDriver uses it: a pool of connections, transactions and
// notifications, over the connections that engines/postgres.c looks after. Each answer comes in a turn of its own.

import { native } from "./native";
import { enqueue, here, later, setTimeout, whenFinished } from "./tasks";

const OPEN = 0;
const QUERY = 1;
const NOTIFIED = 2;
const CLOSE = 3;
/** Statements each connection keeps prepared. Any others are planned each time. */
const MAX_STATEMENTS = 500;
const RETRY_MS = 1000;
/** Among Postgres's own codes: it didn't answer in time. */
export const LATE = "LATE";

type Rows = Record<string, unknown>[] & { count: number };

/** Named as Bun's error is: onebase looks at `errno`. */
export class PostgresError extends Error {
  override name = "PostgresError";
  code = "ERR_POSTGRES_SERVER_ERROR";
  /** It was committing when this happened: nobody knows whether it did. */
  unsure = false;
  constructor(message: string, readonly errno: string | undefined, readonly detail: string | undefined, readonly lost: boolean) {
    super(message);
    if (lost) this.code = "ERR_POSTGRES_CONNECTION_CLOSED";
  }
}

export const hooks = {
  /** Something begins (1) to wait for the database, or has ended (-1). */
  waiting(_by: 1 | -1): void {},
  /** How many seconds a statement may take now, 0 for as long as it needs. */
  seconds: (): number => 0,
  /** Throws if nobody waits any more for what's being done. */
  check(): void {},
  /** What was being done has been saved. */
  saved(): void {},
  /** Notifications are coming in again, and some may have been missed. */
  resumed(): void {},
};

/** Asks for something, and waits for the answer. */
function ask(send: (id: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = enqueue((fine, text) => {
      hooks.waiting(-1);
      if (fine) return resolve(text);
      const { message, code, detail, lost } = JSON.parse(text);
      reject(new PostgresError(message, code, detail, lost));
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

class Connection {
  number = 0;
  /** Asked something that hasn't been answered. */
  busy = false;
  used = false;
  closed = false;
  private readonly statements = new Map<string, number>();

  async open() {
    await ask((id) => (this.number = native.postgres(id, OPEN, 0)));
    return this;
  }

  async query(sql: string, params: unknown[] = []): Promise<Rows> {
    if (this.busy) throw new Error("One query at a time in a transaction.");
    let name = params.length ? (this.statements.get(sql) ?? -1) : -1;
    const fresh = name < 0;
    if (params.length && fresh && this.statements.size < MAX_STATEMENTS) this.statements.set(sql, (name = this.statements.size));
    this.busy = true;
    try {
      const { count, rows } = JSON.parse(await ask((id) => native.postgres(id, QUERY, this.number, sql, name, fresh, params.map(parameter), hooks.seconds())));
      return Object.assign(rows, { count });
    } catch (err) {
      // It may not have been prepared. The numbers stay as they are, so another gets a new one.
      if (fresh && name >= 0) this.statements.delete(sql), this.statements.set(`\0${name}`, name);
      if ((err as PostgresError).lost) this.close();
      throw err;
    } finally {
      this.busy = false;
    }
  }

  close() {
    if (!this.closed) native.postgres(0, CLOSE, this.number);
    this.closed = true;
  }
}

/** What a transaction's function gets. The queries of one run one after another, as in Bun. */
export class Transaction {
  /** Why nothing more may be done in it. */
  dead: Error | null = null;
  begun = false;
  committing = false;
  /** Set when it's ended from outside: its function may never end. */
  stopped: Error | null = null;
  stop: (err: Error) => void = () => {};
  /** What went wrong last, if nothing has worked since: Postgres would answer COMMIT by undoing it all. */
  failed: unknown = null;
  private last: Promise<unknown> = Promise.resolve();
  constructor(public on: Connection, private readonly renew: () => Promise<Connection>) {}

  unsafe(sql: string, params: unknown[] = []): Promise<Rows> {
    const mine = this.last.then(() => this.send(sql, params));
    this.last = mine.then(() => void (this.failed = null), (err) => void (this.failed = err));
    return mine;
  }

  /** Waits for everything it was asked. */
  async settled() {
    for (let seen; seen !== this.last; ) await (seen = this.last);
  }

  private async send(sql: string, params: unknown[]): Promise<Rows> {
    if (this.dead) throw this.dead;
    if (this.begun) return this.on.query(sql, params);
    this.begun = true;
    // BEGIN goes along with the first statement, which saves waiting for it.
    const first = () => (params.length ? this.on.query("BEGIN").then(() => this.on.query(sql, params)) : this.on.query(`BEGIN;${sql}`));
    try {
      return await first();
    } catch (err) {
      // It was closed while nobody used it, as when the database started again. Nothing has been done yet.
      if (!(err as PostgresError).lost || (err as PostgresError).errno === LATE || !this.on.used || this.dead) throw err;
      this.on = await this.renew();
      return first();
    }
  }
}

export class Pool {
  private readonly max: number;
  private count = 0;
  private readonly free: Connection[] = [];
  private readonly wanting: (() => void)[] = [];
  private readonly open = new Map<Transaction, unknown>(); // and what AsyncLocalStorage held
  private closed = false;

  constructor(_url: string, options: { max?: number } = {}) {
    this.max = options.max ?? 10;
  }

  private async take(): Promise<Connection> {
    while (!this.free.length && this.count >= this.max) {
      hooks.waiting(1);
      await new Promise<void>((resolve) => this.wanting.push(here(resolve)));
      hooks.waiting(-1);
    }
    return this.free.pop() ?? this.connect();
  }

  private async connect() {
    this.count++;
    try {
      return await new Connection().open();
    } catch (err) {
      this.count--;
      this.next();
      throw err;
    }
  }

  private give(c: Connection) {
    c.used = true;
    if (c.closed) this.count--;
    else this.free.push(c);
    this.next();
  }

  private next() {
    const go = this.wanting.shift();
    if (go) later(go);
  }

  async begin<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("The database is closed.");
    const on = await this.take();
    try {
      hooks.check();
    } catch (err) {
      this.give(on);
      throw err;
    }
    const tx = new Transaction(on, () => new Connection().open());
    const stopped = new Promise<never>((_, reject) => {
      tx.stop = (err) => {
        tx.dead ??= tx.stopped = err;
        reject(err);
      };
    });
    this.open.set(tx, native.context());
    try {
      const value = await Promise.race([fn(tx), stopped]);
      await tx.settled(); // the function may not have waited for all it asked
      if (tx.dead ?? tx.failed) throw tx.dead ?? tx.failed;
      tx.dead = new Error("This transaction has ended.");
      tx.committing = true;
      if (tx.begun) await tx.on.query("COMMIT").catch((err) => {
        err.unsure = err.lost;
        throw err;
      });
      return value;
    } catch (err) {
      tx.dead ??= new Error("This transaction has ended.");
      if (tx.on.busy && err === tx.stopped) tx.on.close(); // that ends what is still running there
      await tx.settled();
      if (tx.begun && !tx.on.closed) await tx.on.query("ROLLBACK").catch(() => tx.on.close());
      throw err;
    } finally {
      this.open.delete(tx);
      this.give(tx.on);
    }
  }

  /** Whether a call has asked for something to be saved, and doesn't know yet if it was. */
  committing = (which: (context: unknown) => boolean) => [...this.open].some(([tx, context]) => tx.committing && which(context));

  /** Ends the transactions of a call that went over a limit. */
  stop(which: (context: unknown) => boolean, err: Error) {
    for (const [tx, context] of this.open) if (which(context)) tx.stop(err);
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
    for (const c of this.free.splice(0)) c.close();
  }
}

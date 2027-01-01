// onebase's own Postgres driver, as it is, over postgres.ts. This adds what the server around it asks of a driver.

import { postgresDialect, type Dialect } from "../../src/engine/dialect";
import { OnebaseError } from "../../src/engine/database";
import { PostgresDriver, whileOpen, type Ahead, type Exec, type Row } from "../../src/engine/driver";
import { native } from "./native";
import { LATE, PostgresError, type Pool, type Transaction } from "./postgres";
import type { Try } from "./writes";

/** The database can't be reached, or doesn't answer. The log says why; a client is told what that means for it. */
export class Unreachable extends OnebaseError {}

const UNSURE = "The database didn't confirm that this was saved. It may still have been saved: check before you try again.";
/** How long a write that wasn't confirmed may still happen. */
const UNSURE_MS = 10 * 60_000;

/** What to say to a client. `saving`: it was a write, and whether it had got as far as committing. */
export function unreachable(why: string, late: boolean, saving: { unsure: boolean } | null) {
  if (saving?.unsure) return new Unreachable(why, UNSURE);
  const what = late ? "The database didn't answer in time." : "The database can't be reached right now.";
  return new Unreachable(why, `${what} ${saving ? "Nothing was saved. " : ""}Try again in a moment.`);
}

/** A transaction that can be ended from outside: see `dead` in driver.ts. */
class Tx implements Exec {
  all: Exec["all"];
  get: Exec["get"];
  run: Exec["run"];
  constructor({ all, get, run }: Exec, readonly on: Transaction) {
    this.all = all;
    this.get = get;
    this.run = run;
  }
  set dead(err: Error) {
    this.on.stop(err);
  }
}

/** Changes whose answer onebase doesn't look at. If one fails, the mutation runs again, and waits for each: see writes.ts. */
const UNSEEN = /^(INSERT INTO documents|UPDATE documents|DELETE FROM documents|INSERT INTO _scheduled|SAVEPOINT|RELEASE|ROLLBACK TO) /;

const ONE = Object.assign([], { count: 1 }) as never;
const ONE_CHANGE = { changes: 1 };

/** A document has its id and creation time in it when it gets here, and is still text until somebody looks inside: as in driver.ts. */
const documents = {
  parseDoc: ({ _id, _creationTime, ...fields }: any) => fields,
  wholeDoc: (row: Row) => row.doc,
  wholeDocs: native.documents,
};

export class HostPostgres extends PostgresDriver {
  /** With the two that build.ts makes database.ts call. */
  override readonly dialect = { ...postgresDialect, ...documents } as Dialect;

  /** Writes that wait for each other are saved together: see writes.ts. */
  override readonly pipelined = true;
  /** They take turns with those of other servers, and every notice says so. */
  protected override readonly sharing = true;
  /** The documents of waiting mutations are loaded together: see held.ts. Queries ask nothing ahead: see runtime.ts. */
  override readonly readsAhead = true;
  /** Every job is claimed before it runs: runtime.ts and the engine know no other way. */
  override readonly directJobs = false;

  /** Its connections are the server's. So a deploy creates indexes in its transaction, while other writes wait. */
  override readonly connect = undefined;

  /** For remote.ts. */
  get pool() {
    return this.inner.sql;
  }
  private get inner() {
    return this as unknown as { sql: Pool; exec(tx: Pick<Transaction, "unsafe">): Exec };
  }
  private readonly within = <T>(fn: (tx: Exec) => Promise<T>) => (tx: Transaction) => {
    const asks = this.inner.exec(tx);
    if (tx.held) return whileOpen(tx.held.exec(tx, asks), (exec) => fn(new Tx(exec, tx)));
    const run: Exec["run"] = (sql, params) => (UNSEEN.test(sql) ? this.tells(tx).run(sql, params) : asks.run(sql, params));
    return whileOpen(tx.careful ? asks : { ...asks, run }, (exec) => fn(new Tx(exec, tx)));
  };
  /** For rehearsal.blood: whatever is written is undone. */
  rehearses = false;

  /** Without waiting for the answer. */
  private tells(tx: Transaction): Exec {
    if (this.telling?.tx !== tx) this.telling = { tx, exec: this.inner.exec({ unsafe: async (sql, params = []) => (tx.tell(sql, params), ONE) }) };
    return this.telling.exec;
  }
  /** What tells() made last: writes run one after another. */
  private telling: { tx: Transaction; exec: Exec } | null = null;

  override read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return this.inner.sql.begin(this.within(fn), true).catch((err) => {
      throw err instanceof PostgresError && err.lost ? unreachable(err.message, err.errno === LATE, null) : err;
    });
  }
  /** `committed`: as in driver.ts. */
  override write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void, ahead?: Ahead): Promise<T> {
    if (this.rehearses) return this.inner.sql.begin(this.within(fn), "undone");
    const saved = this.inner.sql.write(this.within(fn), ahead).catch((err): never => {
      throw this.why(err);
    });
    if (!committed) return saved;
    return saved.then((value) => (committed(value), value));
  }
  /** Why a write failed, for whoever asked for it. */
  private why(err: unknown) {
    if (!(err instanceof PostgresError && err.lost)) return err;
    if (err.unsure) this.doubt();
    return unreachable(err.message, err.errno === LATE, err);
  }
  /** A client's mutation that the engine may be able to run: see writes.ts. */
  try(call: Try) {
    const { failed } = call;
    call.failed = (err) => failed(this.why(err));
    this.inner.sql.try(call);
  }
  /** Nobody waits for the answer: if it fails, so does saving. */
  override publish(tx: Exec, message: string) {
    const { on } = tx as Tx;
    return super.publish(on.held ? { ...tx, run: async (sql, params = []) => (on.held!.notify(sql, params), ONE_CHANGE) } : this.tells(on), message);
  }

  /** onebase knows its own commits, and ignores what the database says of them. Not of one that nobody knows has happened. */
  private doubtful = 0;
  doubt() {
    this.doubtful = Date.now() + UNSURE_MS;
  }
  override subscribe(onMessage: (message: string) => void) {
    return super.subscribe((m) => onMessage(Date.now() < this.doubtful ? m.replace(/^\{"o":"[^"]*"/, '{"o":""') : m));
  }

  /** Each transaction is committed by itself. */
  commit() {}
  stop(which: (context: unknown) => boolean, err: Error) {
    this.inner.sql.stop(which, err);
  }
  resume() {
    this.inner.sql.resume();
  }
  /** Ends a rehearsal, whatever it still does. */
  drop() {
    this.stop(() => true, new Error("tried"));
  }
  /** Whether what runs now is this one's write, which isn't being saved yet; and whether others wait for it. */
  writing(which: (context: unknown) => boolean) {
    return this.inner.sql.writing(which);
  }
  get others() {
    return this.inner.sql.others;
  }
  committing(which: (context: unknown) => boolean) {
    return this.inner.sql.committing(which);
  }
}

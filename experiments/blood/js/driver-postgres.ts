// onebase's own Postgres driver, as it is, over postgres.ts. This adds what the server around it asks of a driver.

import { postgresDialect, type Dialect } from "../../../src/engine/dialect";
import { OnebaseError } from "../../../src/engine/database";
import { PostgresDriver, type Exec, type Row } from "../../../src/engine/driver";
import { hooks, LATE, PostgresError, type Pool, type Transaction } from "./postgres";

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
  constructor({ all, get, run }: Exec, private readonly on: Transaction) {
    this.all = all;
    this.get = get;
    this.run = run;
  }
  set dead(err: Error) {
    this.on.stop(err);
  }
}

const wholeDoc = (row: Row) => ({ _id: row.id, _creationTime: Number(row.ct), ...postgresDialect.parseDoc(row.doc) });

export class HostPostgres extends PostgresDriver {
  /** With the two that build.ts makes database.ts call. */
  override readonly dialect = { ...postgresDialect, wholeDoc, wholeDocs: (rows: Row[]) => rows.map(wholeDoc) } as Dialect;

  constructor(url: string) {
    super(url);
    const inner = this as unknown as { exec(tx: Transaction): Exec };
    const exec = inner.exec.bind(this);
    inner.exec = (tx) => ((this.latest = tx), exec(tx));
  }
  /** The transaction whose function is about to be called: onebase makes its Exec right before. */
  private latest!: Transaction;
  private readonly stoppable = <T>(fn: (tx: Exec) => Promise<T>) => (tx: Exec) => fn(new Tx(tx, this.latest));

  private get pool() {
    return (this as unknown as { sql: Pool }).sql;
  }

  override read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return super.read(this.stoppable(fn)).catch((err) => {
      throw err instanceof PostgresError && err.lost ? unreachable(err.message, err.errno === LATE, null) : err;
    });
  }
  override write<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return super.write(this.stoppable(fn)).then(
      (value) => (hooks.saved(), value),
      (err) => {
        if (!(err instanceof PostgresError && err.lost)) throw err;
        if (err.unsure) this.doubt();
        throw unreachable(err.message, err.errno === LATE, err);
      },
    );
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
    this.pool.stop(which, err);
  }
  committing(which: (context: unknown) => boolean) {
    return this.pool.committing(which);
  }
  /** Postgres does it when it makes the index. */
  async fillVectors(_created: string[]) {}
}

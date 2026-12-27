// Clients' queries with a Postgres database: what fast.ts does for SQLite's. onebase takes each through its pool, a transaction, a time
// limit and a guard, which all wait for each other, and leaves garbage in circles behind. This does the same in one go.
//
// Whatever is out of the ordinary goes to onebase's own code, as in fast.ts.

import { identityFor, sha256 } from "../../src/engine/auth";
import { DatabaseImpl, type Doc, type ReadSet } from "../../src/engine/database";
import { isIdForTable } from "../../src/engine/dialect";
import type { Exec } from "../../src/engine/driver";
import { alreadyFinished } from "../../src/engine/guard";
import { Unreachable, unreachable } from "./driver-postgres";
import { checkReturn, contextOf, find, handle, host, readerCtx, readerDb, runtime, type Call, type Identity, type Known, type Scope } from "./fast";
import { note } from "./log";
import { native } from "./native";
import { Connection, isStale, LATE, PostgresError, type Pool, type Rows } from "./postgres";
import { beginTurn } from "./tasks";

type Statement = { sql: string; params: unknown[]; ok(rows: Rows): void; bad(err: unknown): void };

const BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
/** How long a statement may take, in seconds, as for every call a client waits for: see runtime.ts. */
const STATEMENT_S = 10;

/** Statements with their parameters numbered, as Postgres wants them. onebase uses the same few again and again. */
const numbers = new Map<string, string>();
function numbered(sql: string): string {
  const known = numbers.get(sql);
  if (known !== undefined) return known;
  let i = 0;
  const made = sql.replace(/\?/g, () => `$${++i}`);
  // Those without a parameter may have a name made up for them.
  if (i && numbers.size < 1000) numbers.set(sql, made);
  return made;
}

/** A transaction that only reads. It takes a connection when the first statement comes: see Transaction and Pool.begin() in postgres.ts. */
export class Reading implements Exec {
  dead: Error | null = null;
  /** How many statements haven't been answered. */
  asked = 0;
  /** When the last one was. */
  heard = 0;
  private on: Connection | null = null;
  /** 1: the first statement is under way, and the others wait for its answer. Until then the connection may be another. */
  private state: 0 | 1 | 2 = 0;
  private others: Statement[] | null = null;
  /** What went wrong last, if nothing has worked since: Postgres would answer COMMIT by undoing it all. */
  private wrong: { err: unknown } | null = null;
  /** Its function has returned. Called once nothing is under way any more. */
  private then: (() => void) | null = null;
  private over = false;
  constructor(private readonly pool: Pool) {}
  /** A query may answer with what it reads from. In onebase this is an object without anything a client gets to see. */
  toJSON() {
    return {};
  }

  all(sql: string, params: unknown[] = []): Promise<any[]> {
    return new Promise((ok, bad) => this.ask(sql, params, ok, bad));
  }
  get(sql: string, params: unknown[] = []): Promise<any> {
    return new Promise((ok, bad) => this.ask(sql, params, (rows) => ok(rows[0] ?? null), bad));
  }
  run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    return new Promise((ok, bad) => this.ask(sql, params, (rows) => ok({ changes: rows.count ?? 0 }), bad));
  }

  ask(sql: string, params: unknown[], ok: (rows: Rows) => void, bad: (err: unknown) => void) {
    if (this.over || this.then) return bad(this.dead ?? alreadyFinished());
    const s = { sql: numbered(sql), params, ok, bad };
    this.asked++;
    if (this.state === 2) return this.send(s, false);
    if (this.state === 1) return void (this.others ??= []).push(s);
    this.state = 1;
    let c;
    try {
      c = this.pool.now();
    } catch (err) {
      return this.failed(s, err);
    }
    if (c instanceof Connection) return this.begin(c, s);
    c.then((c) => (this.over ? this.pool.give(c) : this.begin(c, s)), (err) => this.failed(s, err));
  }
  private begin(c: Connection, s: Statement) {
    this.on = c;
    c.tell(BEGIN, [], STATEMENT_S);
    this.send(s, true);
  }
  private send(s: Statement, first: boolean) {
    const c = this.on!;
    c.ask(s.sql, s.params, STATEMENT_S, (rows) => {
      this.wrong = null;
      this.asked--;
      this.heard = native.now();
      if (first) this.go();
      s.ok(rows);
      if (!this.asked) this.then?.();
    }, (err) => {
      if (!first || !isStale(c, err) || this.over) return this.failed(s, err);
      new Connection().open().then((c) => (this.over ? this.pool.give(c) : this.begin(c, s)), (err) => this.failed(s, err));
    });
  }
  private failed(s: Statement, err: unknown) {
    this.wrong = { err };
    this.asked--;
    if (this.state === 1) this.go();
    s.bad(err);
    if (!this.asked) this.then?.();
  }
  private go() {
    this.state = 2;
    const { others } = this;
    this.others = null;
    if (others) for (const s of others) this.on && !this.on.closed ? this.send(s, false) : this.failed(s, this.wrong?.err ?? alreadyFinished());
  }

  /** Its function has returned: calls `then` when what it asked and didn't wait for has been answered. */
  settle(then: () => void) {
    this.then = then;
    if (!this.asked) then();
  }
  /** Throws if something went wrong that the function kept to itself. */
  check() {
    if (this.wrong) throw this.wrong.err;
  }
  /** Gives the connection back. Nothing refers to itself in a circle from then on, so it goes away without a search for garbage. */
  end(well: boolean) {
    if (this.over) return;
    this.over = true;
    this.then = null;
    const c = this.on;
    if (!c) return;
    if (well) {
      c.tell("COMMIT", [], STATEMENT_S);
      c.proven();
    } else if (this.asked) c.close(); // that ends what is still running there
    else c.undo();
    this.pool.give(c);
  }
}

/** onebase's database over Postgres. */
class Far extends DatabaseImpl {
  override get(...args: unknown[]): Promise<Doc | null> {
    const two = args.length > 1, id = args[two ? 1 : 0];
    if (typeof id !== "string" || !id || (two && !(typeof args[0] === "string" && !args[0].includes(".") && Object.hasOwn(runtime.catalog?.tables ?? {}, args[0]) && isIdForTable(id, args[0])))) return super.get(...args);
    this.readSet!.ids.add(id);
    return new Promise((ok, bad) => {
      (this.tx as Reading).ask("SELECT id, tbl, ct, doc FROM documents WHERE id = ?", [id], ([row]: any[]) => {
        try {
          this.budget!.read(row ? 1 : 0);
          if (row && two && row.tbl !== args[0]) return super.get(...args).then(ok, bad); // it says what's wrong
          ok(row && !row.tbl.includes(".") ? row.doc : null);
        } catch (err) {
          bad(err);
        }
      }, bad);
    });
  }
}

let generation = -1;
/** What every query's database has in common. */
let common: Far;
function databaseOf(k: Known, tx: Reading, readSet: ReadSet): any {
  if (generation !== runtime.codeGeneration) {
    generation = runtime.codeGeneration;
    const { driver, catalog, warnedQueries: warned } = runtime;
    const same = { dialect: driver.dialect, catalog, nextCreationTime: () => runtime.nextCreationTime(), warned, onWarning: runtime.dev ? runtime.warn : undefined, explain: driver.explain?.bind(driver) };
    common = new Far({ ...same, tx: null! });
    // For a database of another scope, which onebase then makes from these.
    Object.defineProperty(common, "opts", { get(this: Far) { return { ...same, tx: this.tx, readSet: this.readSet, budget: this.budget }; } });
  }
  const db = Object.create(common);
  db.budget = Object.create(k.budget!); // its counters are the call's own once they're counted
  db.tx = tx;
  db.readSet = readSet;
  return db;
}

// ---------- Who is calling ----------

/** What onebase's identifySession() asks one after another. The document gets its id and creation time from the columns of these names. */
const SESSION = "SELECT d.id, d.ct, d.doc, s.id AS session, s.expires, s.last_used FROM _auth_sessions s JOIN documents d ON d.id = s.user_id WHERE s.token_hash = ?";
const PREFIX = "ob_s_";
const DAY = 86_400_000;
/** null: onebase has something to do about it, or to say. The session is over or to be prolonged, or the user is gone. */
function personOf([row]: any[]): Identity {
  const now = Date.now();
  return row && Number(row.expires) >= now && now - Number(row.last_used) <= DAY ? identityFor(row.doc, row.session) : null;
}
/** Has onebase find out who that is with one statement instead of two transactions, if everything is as usual. */
export function identifyFaster() {
  const identify = runtime.identify.bind(runtime);
  runtime.identify = (token: string | null | undefined) => {
    if (!token?.startsWith(PREFIX) || !runtime.auth) return identify(token);
    const tx = new Reading(runtime.driver.pool);
    return tx.all(SESSION, [sha256(token)]).then((rows) => {
      tx.end(true);
      return personOf(rows) ?? identify(token);
    }, (err) => {
      tx.end(false);
      if (err instanceof PostgresError && err.lost) throw unreachable(err.message, err.errno === LATE, null);
      return identify(token);
    });
  };
}

// ---------- Queries ----------

/** One of the calls that the limits in runtime.ts are for. */
class Query {
  readonly kind = "query";
  readonly timer = null;
  readonly name: string;
  readonly tx: Reading;
  ctxDb: any;
  made: Record<string, unknown> | null = null;
  all: any = null;
  private readonly start = native.now();
  private over = false;
  /** Nobody knows yet who is calling. */
  private unknown = false;

  constructor(private readonly known: Known, readonly scope: Scope, public who: Identity, private readonly source: any, readonly lines: any[], readonly reads: ReadSet) {
    this.name = known.name;
    this.tx = new Reading(runtime.driver.pool);
    host.running.add(this);
    host.patient(scope, true);
  }

  /** The caller is whoever has this token. That's found out in the same transaction, so what the query reads is from the same moment. */
  runFor(token: string, args: unknown) {
    this.unknown = true;
    this.tx.ask(SESSION, [sha256(token)], (rows) => {
      if (this.over) return;
      const who = personOf(rows);
      if (!who) return this.again();
      this.who = who;
      this.unknown = false;
      this.run(args);
    }, () => this.over || this.again());
  }
  run(args: unknown) {
    this.ctxDb = databaseOf(this.known, this.tx, this.reads);
    const ctx = native.copy(readerCtx, this);
    ctx.db = native.copy(readerDb, this);
    try {
      handle(this.known, ctx, args, (value) => this.over || this.tx.settle(() => this.finish(value)), (err) => this.failed(err));
    } catch (err) {
      this.failed(err);
    }
  }
  private finish(value: unknown) {
    if (this.over) return;
    try {
      value = checkReturn(this.known, value);
      this.ctxDb.budget.check(); // a limit error the function caught still fails the query
      this.tx.check();
    } catch (err) {
      return this.failed(err);
    }
    this.leave(true);
    note(this.name, this.source, this.start, this.lines, this.known.fn.expectedMs, false);
    host.done(this.scope, value, { reads: host.readKeys(this.reads) });
  }
  end(err: Error) {
    this.tx.dead = err;
    this.failed(err);
  }
  private failed(err: unknown) {
    if (this.over) return;
    this.leave(false);
    if (err instanceof PostgresError && err.lost) err = unreachable(err.message, err.errno === LATE, null);
    if (!this.unknown) note(this.name, this.source, this.start, this.lines, this.known.fn.expectedMs, true, err);
    host.failed(this.scope, err, { reads: host.readKeys(this.reads), lost: err instanceof Unreachable || undefined });
  }
  /** Has the event loop send the whole request to onebase's own code. */
  private again() {
    this.leave(false);
    this.scope.over = true;
    native.emit(`{"id":${this.scope.id},"again":1}`, null);
  }
  private leave(well: boolean) {
    this.over = true;
    this.tx.end(well);
    host.running.delete(this);
    host.patient(this.scope, false);
  }
}

/** Returns false if onebase has to do it. `who`: as a text it's the token of a session. */
export function query(name: string, { id, args, who, from }: Omit<Call, "who"> & { who: Identity | string }): boolean {
  const token = typeof who === "string" ? who : null;
  const k = token && !runtime.auth ? null : find(name, "query");
  if (!k) {
    if (token) native.emit(`{"id":${id},"again":1}`, null);
    return !!token;
  }
  const reads: ReadSet = { ids: new Set(), ranges: [] }, lines: any[] = [];
  const scope: Scope = { id, name, kind: "query", over: false };
  const context = contextOf(scope, lines, { ...k.frame, reads });
  native.context(context);
  beginTurn(context);
  const q = new Query(k, scope, token ? null : (who as Identity), from ?? "client", lines, reads);
  if (token) q.runFor(token, args ?? {});
  else q.run(args ?? {});
  return true;
}

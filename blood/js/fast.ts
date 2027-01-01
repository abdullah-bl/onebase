// The app's own queries and mutations. The engine runs the ordinary ones itself, from the message to the answer: see engines/call.c. This
// file tells it which functions and tables there are, and goes on with a call as soon as something about it is out of the ordinary. From
// then on what the function uses is onebase's own `ctx`. It also runs what actions call while the engine has another mutation.
//
// Calls that aren't here, components, table hooks and whatever is wrong with a call go to onebase's own code from the beginning. build.ts
// stops if one of the functions this and the engine repeat has changed.

import { reasonOf, SLOW_MS, type CallSource } from "../../src/engine/calllog";
import { functionPathSymbol } from "../../src/api";
import { indexIdent, TableScope, validatesTable, type Catalog } from "../../src/engine/catalog";
import { DatabaseImpl, readerView, wellFormed, type Doc, type ReadSet, type Write as Written } from "../../src/engine/database";
import type { Exec, Row } from "../../src/engine/driver";
import { alreadyFinished, currentFunction, type FunctionFrame } from "../../src/engine/guard";
import { CallBudget } from "../../src/engine/limits";
import { Turns } from "../../src/engine/turns";
import type { RegisteredFunction, UserIdentity } from "../../src/server";
import type { AsyncLocalStorage } from "./async_hooks";
import { failure, PUT_OFF, READER, RUN, Tx, type HostDriver, type Write } from "./driver";
import { type Held, inStoredOrder, MOST_TOLD, TAKES_TURNS } from "./held";
import { counted, gather, lines as captured, merge, note, something, take } from "./log";
import { native } from "./native";
import { Searches } from "./searches";
import { beginTurn, clearTimeout, later, type setTimeout } from "./tasks";
import { searchOf } from "./windows";
import type { Try } from "./writes";

/** The clocks without onebase's guard, which only looks at what queries do. */
const now = Date.now;

/** `kind`: "other", an HTTP route. */
export type Scope = { id: number; name: string; kind: "query" | "mutation" | "action" | "other"; over: boolean; unlogged?: boolean; elsewhere?: boolean; fn?: object };
export type Identity = UserIdentity | null;
/** `asked`, `scope`: of the action that called it. */
export type Call = { id: number; args: unknown; who: Identity; from?: any; asked?: Asked; scope?: Scope };
/** All that it takes to run a client's mutation once more. */
export type Again = Call & { name: string; source: CallSource };

/** What runtime.ts has for calls. */
export type Host = {
  runtime: any;
  driver: HostDriver;
  /** Whether queries and mutations may go this way: only with SQLite. Actions may in any case. */
  short: boolean;
  /** Whether the engine tries mutations of clients, with Postgres: see writes.ts. */
  tries: boolean;
  scopes: AsyncLocalStorage<any>;
  running: Set<any>;
  done(scope: Scope, value: unknown, about?: object): void;
  failed(scope: Scope, err: unknown, about?: object): void;
  wrote(writes: Written[]): void;
  readKeys(reads: ReadSet): string[];
  /** Runs one that others had to wait for once more, when it's known that it ends. */
  putOff(call: Again): void;
  /** Mutations that others had to wait for. */
  slow: Set<string>;
  /** Whether an action or HTTP route runs in this engine, and not on a thread of its own. */
  isHere(fn: object, scope: Scope): boolean;
  /** The engine has run what it tried, or couldn't, or that waits for something. */
  tried(how: boolean | object): void;
  /** The rest of this turn may take as long as such a call. Returns how long it had left, or null if there's no limit of one's own. */
  beginLimit(kind: "query" | "mutation"): number | null;
  /** Whether the query that runs now won't run again if it takes too long. */
  last(is: number): void;
  /** With Postgres: a client begins to wait for a query, or no longer does. It isn't left to wait for long. */
  patient(scope: Scope, waits: boolean): void;
};
export let host: Host;
export let runtime: any;

/** An action or HTTP route that called a function, and the promise it waits for. */
export class Asked {
  readonly promise = native.promise();
  readonly context = native.context();
  answer(value: unknown, failed: boolean) {
    const before = native.context(this.context);
    native.fulfil(this.promise, value, failed);
    native.context(before);
  }
  /** In a turn of its own. */
  later(fn: () => void) {
    const before = native.context(this.context);
    later(fn);
    native.context(before);
  }
}

// ---------- The code as it is now ----------

/** One of the app's functions, and what's the same for all its calls. `inside`: clients can't call it. `misses`: see tryMutation(). For HTTP routes see acts.ts. */
export type Known = { name: string; type: "query" | "mutation" | "action" | "http"; inside: boolean; fn: RegisteredFunction; frame: FunctionFrame; budget: CallBudget | null; misses?: number; looks?: Try["looks"] };
/** Tables whose queries the engine takes (engines/hot.c and hot.blood), by their numbers there. */
let queried: { name: string; indexes: string[] }[] = [];
let numbers = new Map<string, number>();
/** `simple`: its documents can be written here. `number`: what the engine knows it by. */
type Table = { name: string; simple: boolean; validator: unknown; number: number };

let generation = -1;
let known = new Map<string, Known>();
let tables = new Map<string, Table>();
let hooked = false;
/** What the databases of all calls have in common. */
let common: Local;

function readCode() {
  generation = runtime.codeGeneration;
  known = new Map();
  tables = new Map();
  if (!host.short && !host.tries) return;
  hooked = [...runtime.mounts.values()].some((m) => m.hooks.length > 0);
  const catalog = runtime.catalog as Catalog | null;
  for (const [name, def] of Object.entries((catalog?.tables ?? {}) as Record<string, any>)) {
    if (name.includes(".")) continue; // a component's
    tables.set(name, { name, simple: !def.searchIndexes?.length && !def.vectorIndexes?.length, number: -1, validator: validatesTable(catalog!, name) ? def.validator : null });
  }
  readTables(catalog);
  tellCalls();
  native.knows(null, generation, [...tables.values()].flatMap((t) => [t.name, t.number, t.simple, t.validator]));
  const { dialect } = runtime.driver;
  const nextCreationTime = () => runtime.nextCreationTime();
  const same = { dialect, catalog, nextCreationTime, warned: runtime.warnedQueries, onWarning: runtime.dev ? runtime.warn : undefined };
  common = new Local({ ...same, tx: null! });
  // For a database of another scope, which onebase then makes from these.
  Object.defineProperty(common, "opts", {
    get(this: Local) {
      const { tx, readSet, writes, budget, call } = this as any;
      return { ...same, tx, readSet, writes, budget, revokeSessions: call && ((ids: string[]) => void call.revoked.push(...ids)) };
    },
  });
}

/** Tells the engine about the tables it takes queries of: all of the app's, but for those with an index on what onebase adds to a document. */
function readTables(catalog: Catalog | null) {
  queried = [];
  numbers = new Map();
  const all: unknown[] = [];
  for (const name of tables.keys()) {
    const { indexes } = catalog!.tables[name] as unknown as { indexes: { name: string; fields: string[] }[] };
    if (indexes.some(({ fields }) => !fields.length || fields.some((f) => f.startsWith("_")))) continue;
    numbers.set(name, queried.length);
    queried.push({ name, indexes: indexes.map((i) => i.name) });
    all.push([name, tables.get(name)!.simple, indexes.map((i) => [i.name, indexIdent("cl", name, i.name), i.fields])]);
  }
  if (!native.tables(JSON.stringify(all), runtime.callLimits, whole, ready, slowly, wellFormed, notUnique)) numbers = new Map();
  for (const table of tables.values()) table.simple &&= (table.number = numbers.get(table.name) ?? -1) >= 0;
}

// What the engine asks for when a query isn't one of the usual.

/** The query as onebase makes it. `bounds`: which comparison, the field and the value, one after another. */
function whole(db: Local, table: number, index: number, bounds: unknown[], descending: boolean): any {
  const { name, indexes } = queried[table]!;
  const query = DatabaseImpl.prototype.query.call(db, name) as any;
  if (index !== NO_INDEX) {
    query.withIndex(indexes[index] ?? "by_creation_time", bounds.length ? (q: any) => {
      for (let i = 0; i < bounds.length; i += 3) q[COMPARISONS[bounds[i] as number]!](bounds[i + 1], bounds[i + 2]);
    } : undefined);
  }
  if (descending) query.order("desc");
  return query;
}
const NO_INDEX = 255;
const COMPARISONS = ["eq", "gt", "gte", "lt", "lte"] as const;
/** Which connection a statement goes to now: 0, or READER. -1: it has to wait, or can't run any more. */
function ready(db: Local): number {
  const { call } = db;
  return call && call.waits() ? -1 : (db.on ?? -1);
}
/** Runs a query as onebase's own code would. `named`: the SQL with the index's name in it, which a deploy may just have dropped. */
function slowly(db: any, sql: string, named: string, params: unknown[], most: number, ok: (rows: unknown[]) => void, failed: (err: unknown) => void) {
  const limit = sql.includes(" LIMIT ") || !Number.isSafeInteger(most) ? "" : ` LIMIT ${most}`;
  const run = (text: string, otherwise: (err: any) => void) => void native.settled(db.tx.all(text + limit, params), ok, otherwise);
  if (named === sql) run(sql, failed);
  else run(named, (err) => (/no such index|no query solution/.test(err instanceof Error ? err.message : "") ? run(sql, failed) : failed(err)));
}
/** .unique() found two. */
function notUnique(table: number, docs: Doc[], promise: Promise<unknown>, rounds: number) {
  const query = DatabaseImpl.prototype.query.call(common, queried[table]!.name) as any;
  query.run = async () => ({ docs });
  native.settled(query.unique(), () => {}, (err) => native.settle(rounds, promise, err));
}

/** The function a client means, or with `inside` another function. null: onebase finds out what's wrong, or what to do. */
export function find(name: string, type: "query" | "mutation" | "action", inside = false): Known | null {
  if (generation !== runtime.codeGeneration) readCode();
  const k = known.get(name) ?? learn(name);
  return k && k.type === type && (inside || !k.inside) && !(hooked && type === "mutation") ? k : null;
}
function learn(name: string): Known | null {
  const fn = runtime.functions.get(name) as RegisteredFunction | undefined;
  if (!fn || runtime.componentFunctions.has(name) || /\.(ts|js):/.test(name)) return null;
  const frame = { type: fn.type, name, handle: (ref: unknown) => runtime.createHandle(ref, null) };
  const budget = fn.type === "action" ? null : new CallBudget(name, fn.type, runtime.callLimits);
  const k = { name, type: fn.type, inside: fn.visibility === "internal", fn, frame, budget };
  known.set(name, k);
  if (host.short || host.tries) {
    const type = k.type === "query" ? 1 : k.type === "mutation" && !hooked ? 0 : 2;
    native.knows(k, name, fn, fn.handler, fn.args, !!fn.returns, fn.expectedMs ?? SLOW_MS[k.type], type, k.inside);
  }
  return k;
}

// ---------- The database ----------

/**
 * A value in a key of what was read or written. Two that a database takes for the same have to be the same here: to SQLite true is 1, and
 * an object is its text. To Postgres the order of an object's fields doesn't matter.
 */
export function keyValue(value: unknown): string {
  switch (typeof value) {
    case "string": return value[0] === "{" || value[0] === "[" ? "{}" : JSON.stringify(value);
    case "boolean": return value ? "1" : "0";
    case "number": return JSON.stringify(value);
    case "bigint": return String(value);
    default: return typeof value === "object" && value ? "{}" : "null";
  }
}

/** What was written, as a commit listener sees it. `keys`: as the Blood half matches it with what was read, each on a line. null: nobody has looked yet. */
export class Change implements Written {
  constructor(readonly table: string, readonly id: string, readonly before: Doc | null, private readonly ct: number, private readonly text: string | null, readonly keys: string | null) {}
  get after(): Doc | null {
    return this.text === null ? null : { _id: this.id, _creationTime: this.ct, ...JSON.parse(this.text) };
  }
}

/** onebase's database over SQLite. The engine takes the queries of the app's tables, whoever runs the call. */
class Local extends DatabaseImpl {
  /** The mutation it belongs to. */
  declare call: Mutation | undefined;

  /** The connection its statements go to. -1: none will any more. undefined: one of onebase's own mutations has it, which goes by its turns. */
  get on(): number | undefined { return ((this.call ? this.call.tx : this.tx) as Tx).on_; }

  override query(name: unknown): any {
    const table = numbers.get(name as string);
    return table === undefined ? super.query(name) : native.query(this, table);
  }

  /** What onebase's mutationCtx() reads with, see Mutation.whole(). */
  override withTx(tx: Exec): DatabaseImpl {
    const db = Object.create(this);
    db.tx = tx;
    db.call = undefined; // it goes by its own turns: those of a mutation that this one's calls may be over already
    return (reader = db);
  }
}
/** The last one that withTx() made. */
let reader: Local;

// ---------- ctx ----------

const of = Symbol("call");

/** An object for each call to copy, whose `parts` are made when somebody asks for them. In every other way they're plain properties. */
export function template<C extends { made: Record<string, unknown> | null }>(plain: object, parts: Record<string, ((call: C) => unknown) | null>, more: PropertyDescriptorMap = {}, getters?: Record<string, () => unknown>): any {
  const object = {};
  for (const [name, make] of Object.entries(parts)) {
    if (!make) (object as any)[name] = (plain as any)[name];
    else {
      Object.defineProperty(object, name, {
        enumerable: true,
        configurable: true,
        get: getters?.[name] ?? function (this: any) {
          const call = (this[of].made === undefined ? native.full(this[of]) : this[of]) as C; // see engines/call.c
          return ((call.made ??= {})[name] ??= make(call));
        },
        set(this: object, value) {
          Object.defineProperty(this, name, { value, enumerable: true, configurable: true, writable: true });
        },
      });
    }
  }
  return Object.defineProperty(Object.defineProperties(object, more), of, { value: null, writable: true });
}

const bound = (name: string) => ({ ctxDb }: { ctxDb: any }) => ctxDb[name].bind(ctxDb);
const refusals = readerView(DatabaseImpl.prototype) as any;
const readerParts = { get: bound("get"), query: bound("query"), normalizeId: bound("normalizeId"), insert: null, patch: null, replace: null, delete: null };
export const readerDb = template<Query>(refusals, readerParts);
/** The parts of ctx that the engine has for the calls it runs itself, by their numbers in engines/call.c. */
const WRITER = ["get", "query", "normalizeId", "insert", "patch", "replace", "delete"] as const;
const GROUPS = ["auth", "storage", "scheduler"] as const;
const CTX = [...GROUPS, "runQuery", "runMutation"] as const;
const IN_GROUPS = [["auth", "getUserIdentity"], ["storage", "getUrl"], ["scheduler", "runAfter"], ["scheduler", "runAt"]] as const;
const [OF_CTX, OF_GROUPS] = [WRITER.length, WRITER.length + CTX.length] as const;
const writerParts = Object.fromEntries(WRITER.map((name) => [name, (m: Mutation) => m.whole().db[name]]));
const engineParts = Object.fromEntries(WRITER.map((name, i) => [name, native.part(i)]));
const engineDb = template<Mutation>({}, writerParts, {}, engineParts);
const engineReaderDb = template<Query>(refusals, readerParts, {}, engineParts);

type Parts<C> = Record<string, (call: C) => unknown>;
/** All of it, as onebase makes it. */
const queryParts = (q: Query) => (q.all ??= runtime.queryCtx(q.ctxDb, q.who, null));
const ofQuery: Parts<Query> = {
  auth: (q) => runtime.authFor(q.who, q.reads),
  storage: (q) => runtime.storageReader(q.tx, q.reads),
  runQuery: (q) => queryParts(q).runQuery,
  components: (q) => queryParts(q).components,
};
const ofMutation: Parts<Mutation> = Object.fromEntries([...CTX, "components"].map((name) => [name, (m: Mutation) => m.whole()[name]]));
export const readerCtx = template<Query>({ db: null }, { db: null, ...ofQuery });
const engineCtxParts = Object.fromEntries(CTX.map((name, i) => [name, native.part(OF_CTX + i)]));
const engineReaderCtx = template<Query>({ db: null }, { db: null, ...ofQuery }, {}, engineCtxParts);
const engineCtx = template<Mutation>({ db: null }, { db: null, ...ofMutation }, {}, engineCtxParts);

/** One of ctx's parts, for a call that isn't the engine's any more. */
function partOf(call: Query | Mutation, name: string): any {
  return call.kind === "query" ? ((call.made ??= {})[name] ??= ofQuery[name]!(call)) : call.whole()[name];
}
/** ctx.auth, ctx.storage or ctx.scheduler for those that are: `names`, what onebase has in it. Few of these are the engine's. */
function group(name: (typeof GROUPS)[number], names: string[]) {
  const object = {};
  for (const one of names) {
    const own = IN_GROUPS.findIndex(([g, n]) => g === name && n === one);
    Object.defineProperty(object, one, {
      enumerable: true,
      configurable: true,
      get: own >= 0 ? native.part(OF_GROUPS + own) : function (this: any) { return partOf(native.full(this[of]) as Query | Mutation, name)[one]; },
      set(this: object, value) {
        Object.defineProperty(this, one, { value, enumerable: true, configurable: true, writable: true });
      },
    });
  }
  return Object.defineProperty(object, of, { value: null, writable: true });
}
/** For mutations, then for queries, as call.c wants them. */
const groups = () => [
  group("auth", Object.keys({ ...runtime.authFor(null), ...runtime.authInMutation(null, null) })), group("auth", Object.keys(runtime.authFor(null))),
  group("storage", Object.keys(runtime.storageWriter(null, null, null))), group("storage", Object.keys(runtime.storageReader(null))),
  group("scheduler", Object.keys(runtime.schedulerFor(null, null))), null,
];

// ---------- Calls ----------

/** Sets what AsyncLocalStorage holds in a call: who waits for it, its console lines, and which function runs. */
export function enter(scope: Scope, lines: unknown[] | undefined, frame: FunctionFrame): unknown[] {
  const context = contextOf(scope, lines, frame);
  native.context(context);
  return context;
}
export function contextOf(scope: Scope, lines: unknown[] | undefined, frame: FunctionFrame): unknown[] {
  const context: unknown[] = [undefined, undefined, undefined];
  context[host.scopes.place] = scope;
  context[captured.place] = lines;
  context[(currentFunction as any).place] = frame;
  return context;
}

/** Runs the handler, and calls one of these when it's done. */
export function handle({ name, fn }: Known, ctx: unknown, args: unknown, ok: (value: unknown) => void, failed: (err: unknown) => void) {
  const checked = fn.args?.kind === "object" && native.fits(fn.args, args, null) ? args : runtime.checkArgs(name, fn, args);
  const result = (fn.handler as any)(ctx, checked);
  if (!native.settled(result, ok, failed)) Promise.resolve(result).then(ok, failed);
}
export const checkReturn = ({ name, fn }: Known, value: unknown) => (fn.returns ? runtime.checkReturn(name, fn, value) : value === undefined ? null : value);

/** Adds a call to onebase's log. */
let add: (call: object, cached?: boolean, expectedMs?: number) => void;
/** Notes a call that's over in the call log, as its track() does. `start`: by native.now(). */
export function record(k: Known, source: CallSource, at: number, start: number, lines: unknown, failed: boolean, err?: unknown) {
  const log = runtime.calls;
  const { name, type } = k;
  const ms = native.now() - start, id = log.nextId++;
  if (!failed) add.call(log, { id, at, name, type, source, ms, ok: true, lines }, false, k.fn.expectedMs);
  else log.add({ id, at, name, type, source, ms, ok: false, error: err instanceof Error ? err.message : String(err), reason: reasonOf(err, name, source), lines }, false, k.fn.expectedMs);
}

/** Why a mutation that waited behind a deploy ends here: with the new code it's one for onebase's own code, for example because tables have hooks now, or it's gone. */
const MOVED = new Error("moved");

const NO_JOBS: never[] = [];

/** A mutation that the engine doesn't run, or no longer: what onebase calls TxState, what the driver runs, and what the time limit stops. */
class Mutation implements Write {
  declare readonly name: string;
  declare readonly context: unknown[];
  declare readonly tx: Tx;
  declare budget: CallBudget;
  declare readonly turns: Turns;
  /** Says that one of its own writes is over. */
  declare readonly over: () => void;
  declare readonly writes: Written[];
  declare scheduled: boolean;
  declare lost: { error: unknown } | null;
  declare timer: ReturnType<typeof setTimeout> | null;
  declare made: Record<string, unknown> | null;
  declare private all: any;
  declare private inner: any;
  /** What the queries of `all` read with. */
  declare private reads: any;
  declare private value: unknown;
  declare private at: number;
  /** For which code `known` is. */
  declare private code: number;
  declare private start: number;
  declare private later: (() => Promise<void> | void)[] | null;
  declare private signedOut: string[] | null;
  declare private cursors: Map<string, number> | null;
  /** Where in what the driver has noted each mutation begins that the engine had it call. */
  declare marks: number[] | null;
  /** The mutation that called it, and what there was in `state` when it began. */
  declare outer: Mutation | null;
  declare before: { writes: number; mark: number; scheduled: boolean } | null;
  /** For the queries it asks: see asking(). */
  declare asks: Query | null;

  /** `asked`: null for a client's. `context`: what AsyncLocalStorage holds, if it has begun already. */
  constructor(private known: Known, readonly scope: Scope, readonly who: Identity, private readonly args: unknown, private readonly source: CallSource, private readonly asked: Asked | null, context?: unknown[]) {
    this.at = now();
    this.start = native.now();
    this.name = known.name;
    this.tx = new Tx(0);
    this.tx.rounds = 2;
    this.writes = [];
    this.scheduled = false;
    this.lost = this.timer = this.made = this.all = this.inner = this.reads = this.later = this.signedOut = this.cursors = this.marks = this.outer = this.before = this.asks = null;
    const turns = (this.turns = new Turns()) as any;
    this.over = () => {
      turns.writing--;
      turns.next();
    };
    this.context = context ?? enter(scope, [], known.frame);
    this.budget = Object.create(known.budget!); // its counters are the call's own once they're counted
    this.code = generation;
  }
  /**
   * The engine has run it so far: see engines/call.c. `wrote`: the parts of each Change. `note`: the first statement of it that's noted,
   * and `notes`: that of each mutation that runs in it.
   */
  static take(known: Known, { args, who, from, asked }: Call, at: number, start: number, context: unknown[], runs: boolean, closed: boolean, writing: number, reads: number, writes: number, bytes: number, wrote: any[], value: unknown, note: number, nesting: boolean, scheduled: boolean, notes: number[]): Mutation {
    const m = new Mutation(known, context[host.scopes.place] as Scope, who, args ?? {}, from, asked ?? null, context);
    m.at = at;
    m.start = start;
    m.value = value;
    Object.assign(m.budget as any, { reads, writes, bytes });
    Object.assign(m.turns as any, { closed, writing, nesting });
    m.scheduled = scheduled;
    for (let i = 0; i < wrote.length; i += 6) m.writes.push(new Change(wrote[i], wrote[i + 1], wrote[i + 2], wrote[i + 3], wrote[i + 4], wrote[i + 5]));
    runtime.calls.active++;
    runtime.stats.writes++;
    if (runs) {
      host.running.add(m);
      m.marks = host.driver.take(m, note, notes);
    } else {
      m.leave();
      m.tx.end();
    }
    return m;
  }
  /** What onebase calls TxState: its own, or for one that another called, the outermost's. */
  get state(): Mutation { return this; }
  /** The jobs that run without being claimed: none. */
  get direct() { return NO_JOBS; }
  /** Its function's promise has, or `how` it ended without one. */
  settled(value: unknown, how: 0 | 1 | 2 | 3) {
    const failed = (err: unknown) => this.undo(err);
    const ok = (value: unknown) => native.wait(1, () => this.close(value)) || this.close(value);
    if (how === 0) ok(value);
    else if (how === 1) failed(value);
    else if (how === 2) Promise.resolve(value).then(ok, failed);
    else Promise.reject(value).catch(failed);
  }
  get kind() { return "mutation" as const; }
  get light() { return true; }
  /** An action's can't: what else its turn has to do would be gone. */
  get canWait() { return !this.asked; }
  /** Whether a call of the function has to wait, or is refused, as in Turns. */
  waits(): boolean {
    const turns = this.turns as any;
    return turns.nesting || turns.closed || turns.queue.length > 0;
  }
  /** The database that whoever has its turn uses. */
  get db() {
    if (!this.inner) {
      const db = (this.inner = Object.create(common));
      db.tx = this.tx;
      db.budget = this.budget;
      db.writes = this.writes;
      db.call = this;
    }
    return this.inner;
  }
  /** Its ctx, as onebase makes it. Again, if the app still uses it when the mutation is over, and is then told so. */
  whole() {
    if (!this.all) {
      this.all = runtime.mutationCtx(this.state, this.turns, this.who, null);
      this.reads = reader;
      reader.call = this;
    }
    return this.all;
  }
  get reader(): Local { return this.whole(), this.reads; }
  // Few mutations have any of these.
  get afterCommit() { return (this.later ??= []); }
  get revoked() { return (this.signedOut ??= []); }
  get hookCursors() { return (this.cursors ??= new Map()); }
  set hookCursors(cursors) { this.cursors = cursors; }

  run() {
    runtime.stats.writes++;
    runtime.stats.writeWaitMs += native.now() - this.start;
    host.running.add(this);
    if (generation !== runtime.codeGeneration) readCode();
    if (this.code !== generation) {
      // A deploy went first while this waited: the new code runs, on the new tables.
      const known = find(this.name, "mutation", true);
      if (!known) return host.driver.undo(this, MOVED);
      this.known = known;
      this.budget = Object.create(known.budget!);
      this.code = generation;
    }
    const failed = (err: unknown) => this.undo(err);
    try {
      handle(this.known, this.whole(), this.args, (value) => native.wait(1, () => this.close(value)) || this.close(value), failed);
    } catch (err) {
      // Not here: undo() starts the next one, and a long queue of these would go ever deeper.
      Promise.reject(err).catch(failed);
    }
  }
  /** Changes a document, as the engine had begun to but can't: what onebase's functions do once they have it. Throws what's wrong. */
  write(how: 1 | 2 | 3, table: string, doc: Doc, value: unknown) {
    const { db, budget, tx, writes } = this.state;
    const { _id: id, _creationTime: ct } = doc;
    const text = how === 3 ? null : JSON.stringify(how === 1 ? db.patched(table, doc, value) : db.replaced(table, doc, value));
    budget.write(table, text);
    if (text === null) tx.send(RUN, "DELETE FROM documents WHERE id = ?", [id]);
    else tx.send(RUN, "UPDATE documents SET doc = ? WHERE id = ?", [text, id]);
    writes.push(new Change(table, id, doc, ct, text, null));
  }

  private undo(err: unknown) {
    this.turns.abort();
    host.driver.undo(this, this.lost ? this.lost.error : err);
  }
  /** The function has returned: it may start nothing more, but what it has started is part of it. */
  close(value: unknown) {
    if (host.driver.running !== this) return; // stopped meanwhile
    try {
      this.value = checkReturn(this.known, value);
    } catch (err) {
      return this.undo(err);
    }
    const turns = this.turns as any;
    if (!turns.writing && !turns.nesting) {
      turns.closed = true;
      return this.finish();
    }
    turns.close().then(() => this.finish());
  }
  finish() {
    if (host.driver.running !== this) return;
    try {
      if (this.lost) throw this.lost.error;
      this.budget.check(); // a limit error the function caught still undoes it
    } catch (err) {
      return this.undo(err);
    }
    const { precheck } = runtime;
    if (precheck) {
      // A deploy looks at these again, or at everything if they're too many: as in transact().
      if (precheck.touched.size + this.writes.length > 100_000) precheck.overflowed = true;
      else for (const { id } of this.writes) precheck.touched.add(id);
    }
    this.leave();
    host.driver.keep(this);
  }

  /** It went over a limit. */
  end(err: Error) {
    this.tx.dead = err;
    host.driver.undo(this, err);
  }
  private leave() {
    host.running.delete(this);
    if (this.timer) clearTimeout(this.timer);
    // These point back here. Without them its memory is free as soon as it's answered, and nobody has to look for garbage.
    this.made = this.all = this.inner = this.reads = this.asks = null;
  }

  saved() {
    if (this.later?.length || this.signedOut?.length || this.scheduled || runtime.commitListeners.some((l: any) => !l.idle?.())) {
      const context = this.context.slice();
      context[(currentFunction as any).place] = undefined;
      const before = native.context(context);
      this.tell().then(() => this.answer(), (err) => this.failed(err));
      native.context(before);
      return;
    }
    if (this.writes.length) host.wrote(this.writes);
    this.answer();
  }
  /** As the end of onebase's transact(). */
  private async tell() {
    if (this.signedOut?.length) runtime.notifyRevoked(this.signedOut);
    if (this.scheduled) runtime.pokeScheduler();
    const told = this.writes.length ? runtime.notifyCommit({ writes: this.writes, settle: undefined }) : null;
    if (this.later?.length) void runtime.finish(this.later);
    if (told) await told;
  }

  private answer() {
    this.record(false);
    const { asked, value } = this;
    // The app's code goes on after this, which may take long. There are others to answer.
    if (asked) asked.later(() => native.fulfil(asked.promise, value, false));
    else host.done(this.scope, value);
  }
  failed(err: unknown) {
    this.leave();
    if (err === PUT_OFF) {
      runtime.calls.active--;
      return host.putOff({ id: this.scope.id, name: this.name, args: this.args, who: this.who, source: this.source });
    }
    const { asked } = this;
    if (err === MOVED) {
      runtime.calls.active--;
      return asked!.later(() => runtime.runMutation(this.name, this.args, { identity: this.who, allowInternal: true, caller: null, settle: "none" }).then((value: unknown) => asked!.answer(value, false), (err: unknown) => asked!.answer(err, true)));
    }
    this.record(true, err);
    if (asked) asked.later(() => native.fulfil(asked.promise, err, true));
    else host.failed(this.scope, err);
  }

  private record(failed: boolean, err?: unknown) {
    record(this.known, this.source, this.at, this.start, this.context[captured.place], failed, err);
    runtime.calls.active--;
  }
}

// ---------- Functions that another one called, when the engine had begun with them: see engines/call.c ----------

/**
 * A mutation in another, as onebase's nestedMutation() has it. It's the outermost one, but for its turns and its own ctx. The engine still
 * says when it has ended, after as many rounds as in onebase. `runs`: it hasn't yet.
 */
function inside(outer: Mutation, known: Known, runs: boolean, closed: boolean, failed: boolean, writing: number, nesting: boolean, writes: number, depth: number, scheduled: boolean): Mutation {
  const { state } = outer;
  const turns = (runs ? outer.turns.begin() : new Turns()) as any;
  const m = Object.create(state, {
    ...Object.fromEntries(["made", "all", "reads", "asks", "timer"].map((name) => [name, { value: null, writable: true }])),
    state: { value: state }, outer: { value: outer }, turns: { value: turns },
    before: { value: { writes, mark: state.marks?.[depth - 1] ?? 0, scheduled } },
    over: { value: () => (turns.writing--, turns.next()) },
  }) as Mutation;
  Object.assign(turns, { closed, failed, writing, nesting });
  return m;
}
/** Its function has ended. false: it still does something, and says when it's over. */
function closeInside({ turns }: Mutation, failed: boolean, call: object): boolean {
  if (failed) turns.abort();
  const { writing, nesting } = turns as any;
  const over = turns.close();
  if (writing || nesting) over.then(() => native.nested(call));
  return !writing && !nesting;
}
/** It has failed: what it did is undone. */
function undoInside({ state, before }: Mutation) {
  const { writes, mark, scheduled } = before!;
  const err = host.driver.back(state, mark);
  if (err) {
    state.lost ??= { error: err };
    state.turns.abort(err);
  }
  state.writes.length = writes;
  // The engine leaves a mutation with any of these to this file.
  state.afterCommit.length = state.revoked.length = 0;
  state.scheduled = scheduled;
}
function endInside({ outer }: Mutation) {
  const turns = outer!.turns as any;
  turns.nesting = false;
  turns.next();
}
/** What the queries that a mutation asks have for a ctx. */
function asking(m: Mutation): Query {
  if (m.asks) return m.asks;
  const db = m.reader;
  const all = runtime.queryCtx(db, m.who, null, { state: m.state, turns: m.turns });
  return (m.asks = { kind: "query", ctxDb: db, who: m.who, made: { ...all, db: undefined }, all } as unknown as Query);
}

const nothingRead = () => ({ ids: new Set(), ranges: [], keys: [] }) as ReadSet;

/** A query that the engine doesn't run, or no longer. */
class Query {
  declare readonly name: string;
  declare readonly tx: Tx;
  declare readonly ctxDb: any;
  declare readonly reads: ReadSet;
  declare made: Record<string, unknown> | null;
  declare all: any;
  private start = native.now();
  private over = false;

  /** `asked`: null for a client's. */
  constructor(private readonly known: Known, readonly scope: Scope, readonly who: Identity, private readonly source: any, readonly lines: any[], private readonly asked: Asked | null, reads = nothingRead()) {
    this.name = known.name;
    this.reads = reads;
    this.tx = new Tx(READER);
    this.tx.rounds = 2;
    this.made = this.all = null;
    const db = (this.ctxDb = Object.create(common));
    db.budget = Object.create(known.budget!);
    db.tx = this.tx;
    db.readSet = this.reads;
  }
  /** The engine has run it so far: see engines/call.c. `count`: how many documents it has read, and `keys`: which, as readKeys() names them. */
  static take(known: Known, { who, from, last, asked }: Call & { last?: 1 }, start: number, context: any[], runs: boolean, count: number, keys: string[]): Query {
    const { reads } = context[(currentFunction as any).place] as { reads: ReadSet };
    const q = new Query(known, context[host.scopes.place] as Scope, who, from ?? "client", context[captured.place], asked ?? null, reads);
    q.start = start;
    q.ctxDb.budget.reads = count;
    for (const key of keys) (reads as any).keys.push(key);
    if (runs) {
      host.running.add(q);
      if (!asked) host.last(last ?? 0);
    } else {
      q.over = true;
      q.tx.end();
    }
    return q;
  }
  get kind() { return "query" as const; }
  get timer() { return null; }

  run(args: unknown) {
    host.running.add(this);
    const ctx = native.copy(readerCtx, this);
    ctx.db = native.copy(readerDb, this);
    try {
      handle(this.known, ctx, args, (value) => this.settled(value, 0), (err) => this.failed(err));
    } catch (err) {
      this.failed(err);
    }
  }
  /** Its function's promise has, or `how` it ended without one: see Mutation. */
  settled(value: unknown, how: 0 | 1 | 2 | 3) {
    if (how === 0) native.wait(4, () => this.finish(value)) || this.finish(value);
    else if (how === 2) Promise.resolve(value).then((value) => this.settled(value, 0), (err) => this.failed(err));
    else this.failed(value);
  }
  finish(value: unknown) {
    if (this.over) return;
    host.running.delete(this);
    try {
      value = checkReturn(this.known, value);
      this.ctxDb.budget.check(); // a limit error the function caught still fails the query
    } catch (err) {
      return this.failed(err);
    }
    this.over = true;
    this.tx.end();
    if (this.asked) return this.answer(value, false);
    note(this.name, this.source, this.start, this.lines, this.known.fn.expectedMs, false);
    host.done(this.scope, value, { reads: host.readKeys(this.reads) });
  }
  end(err: Error) {
    this.tx.dead = err;
    this.failed(err);
  }
  private failed(err: unknown) {
    if (this.over) return;
    this.over = true;
    this.tx.end();
    host.running.delete(this);
    if (this.asked) return this.answer(err, true);
    if (!this.scope.unlogged) note(this.name, this.source, this.start, this.lines, this.known.fn.expectedMs, true, err);
    host.failed(this.scope, err, { reads: host.readKeys(this.reads) });
  }
  /** To the function that called it. */
  private answer(value: unknown, failed: boolean) {
    record(this.known, this.source, Math.round(now() - native.now() + this.start), this.start, this.lines, failed, value);
    this.asked!.answer(value, failed);
  }
}

// ---------- Calls that the engine runs itself: see engines/call.c ----------

/** Has the call log know of all the mutations among them. It's told when somebody looks, or a second is over. */
function tellCalls() {
  const all = counted(false);
  if (all) merge(runtime.calls, all, "mutation");
}

/** Those that are saved together, for the driver. */
const ran = {
  saved() {
    runtime.calls.active--;
    if (runtime.commitListeners.some((l: any) => !l.idle?.())) {
      for (const m of native.kept() as Mutation[]) m.saved();
      return;
    }
    runtime.stats.writes += native.answer();
    if (runtime.calls.listeners.size) tellCalls();
  },
} as Write;

function letEngine() {
  const { driver, slow } = host;
  const { calls } = runtime;
  if (host.short) driver.ran = ran;
  const database = (m: Mutation | Query) => (m.kind === "query" ? m.ctxDb : m.reader) as Local;
  const ofDb = (m: Mutation | Query, part: number) => (m.kind === "query" ? readerParts[WRITER[part] as "get"](m) : m.whole().db[WRITER[part]!]);
  // In the order of the names in call.c.
  native.runs([
    runtime, slow, engineCtx, engineDb, engineReaderCtx, engineReaderDb, of, functionPathSymbol, host.scopes.place, ...groups(),
    () => driver.ready(),
    (k: Known, { id, scope }: Call) => contextOf(scope ?? { id, name: k.name, kind: k.type as "query" | "mutation", over: false }, [], k.type === "query" ? { ...k.frame, reads: nothingRead() } : k.frame),
    Mutation.take,
    beginTurn,
    (m: Mutation | Query, part: number) => {
      if (part < OF_CTX) return ofDb(m, part);
      if (part < OF_GROUPS) return partOf(m, CTX[part - OF_CTX]!);
      const [group, name] = IN_GROUPS[part - OF_GROUPS]!;
      return partOf(m, group)[name];
    },
    (m: Mutation | Query, part: number, ...args: unknown[]) => {
      if (part < OF_CTX) return ofDb(m, part)(...args);
      if (part < OF_GROUPS) return partOf(m, CTX[part - OF_CTX]!)(...args);
      const [group, name] = IN_GROUPS[part - OF_GROUPS]!;
      return partOf(m, group)[name](...args);
    },
    database,
    (m: Mutation, how: 1 | 2 | 3, table: string, doc: Doc, value: unknown) => m.write(how, table, doc, value),
    (m: Mutation) => m.over(),
    (err: unknown) => failure(err, 0),
    (m: Mutation | Query, value: unknown, how: 0 | 1 | 2 | 3) => m.settled(value, how),
    (m: Mutation | Query, value: unknown) => (m.kind === "query" ? m.finish(value) : m.close(value)),
    (m: Mutation) => m.finish(),
    checkReturn,
    () => (runtime.calls.active++, driver.kept()),
    (m: Mutation) => m.saved(),
    (queries: boolean) => (queries ? gather() : tellCalls()),
    Query.take,
    (queries: boolean) => void (queries && something()),
    () => {
      const before = native.context(undefined);
      runtime.pokeScheduler();
      native.context(before);
    },
    (name: string) => void (known.has(name) || learn(name)),
    ({ name, fn }: Known, args: unknown) => runtime.checkArgs(name, fn, args),
    (k: Known, outer: unknown[]) => {
      const context = outer.slice(), { place } = currentFunction as any;
      context[place] = { ...k.frame, reads: (outer[place] as FunctionFrame).reads };
      return context;
    },
    asking,
    inside,
    closeInside,
    undoInside,
    endInside,
    (asked: Asked, value: unknown, later: boolean) => (later ? asked.later(() => native.fulfil(asked.promise, value, false)) : asked.answer(value, false)),
    // Each in a turn of its own: if that goes over a limit, only what it does is lost.
    () => later(proceed),
    (how: boolean | object) => host.tried(how),
    inStoredOrder,
    ({ scope }: Call, value: unknown) => host.done(scope!, value),
    (table: string) => trying!.db.query(table),
    () => { throw alreadyFinished(); },
  ], host.tries);
  if (host.short) driver.earlier = earlier;
  // Whoever looks at the call log gets to see them.
  for (const name of ["recent", "metrics", "listen"] as const) {
    const look = calls[name].bind(calls);
    calls[name] = (...args: unknown[]) => (tellCalls(), look(...args));
  }
  // What failed came after the others.
  calls.add = (call: { ok: boolean; id: number }, cached?: boolean, expectedMs?: number) => {
    if (!call.ok) {
      const queries = take();
      if (queries) merge(calls, queries);
      tellCalls();
      call.id = calls.nextId++;
    }
    add.call(calls, call, cached, expectedMs);
  };
  const { totals } = calls;
  Object.defineProperty(calls, "totals", { get: () => (tellCalls(), totals) });
}

export function setUp(by: Host) {
  host = by;
  runtime = by.runtime;
  ({ add } = runtime.calls);
  if (!by.short && !by.tries) return;
  runtime.nextCreationTime = () => {
    const at = now();
    return (runtime.lastCreationTime = at > runtime.lastCreationTime ? at : runtime.lastCreationTime + 0.001);
  };
  letEngine();
}

// ---------- Mutations on Postgres: see attempt() in engines/call.c ----------

/** After so many more calls that the engine couldn't run than it could, a mutation isn't tried any more, but for one call in so many. */
const MISSES = 8;
const LOOK_AGAIN = 64;

/** Whether somebody here wants to hear of every write. */
const listens = () => runtime.commitListeners.some((l: any) => !l.idle?.());

/** App code may change its arguments, and may run again. */
function copyOf(value: any): any {
  if (typeof value !== "object" || !value) return value;
  if (Array.isArray(value)) return value.map(copyOf);
  const copy: any = {};
  for (const key in value) {
    if (key === "__proto__") Object.defineProperty(copy, key, { value: copyOf(value[key]), enumerable: true, configurable: true, writable: true });
    else copy[key] = copyOf(value[key]);
  }
  return copy;
}

const searches = new Searches();
export const forgetSearches = () => searches.forget();
/** With what the engine's mutation searches: what's here already, or it waits for it. */
let trying: { db: any } | null = null;
/** Returns what to call when it goes on after others were tried. */
function searchHere(k: Known, held: Held): () => void {
  const mine: { db: any } = { db: null };
  trying = mine;
  /** `again`: it has been asked for, and has to be here. `own`: what it had written there by the time it asked. */
  const all = (sql: string, params: unknown[] = [], again = false, own?: unknown[]): Row[] | Promise<Row[]> => {
    if (trying !== mine) throw alreadyFinished();
    const search = searchOf(sql, params);
    if (!search) return native.leave();
    if (!again) {
      const wrote = native.own(search.shape.table);
      if (wrote === false) return native.leave();
      own = wrote;
    }
    const rows = held.answer(sql, params, own);
    if (rows === null || (!rows && again)) return native.leave();
    if (!rows) return held.missed.push({ sql, params, more: own && own.length / 3 }), native.pause().then(() => all(sql, params, true, own));
    const note = held.note(sql, params);
    if (note) {
      note.after = native.loads();
      note.found = rows;
    }
    return rows;
  };
  const tx: Exec = { all: async (sql, params) => all(sql, params), get: async (sql, params) => {
    const rows = all(sql, params);
    return (rows instanceof Promise ? await rows : rows)[0] ?? null;
  }, run: async () => native.leave() };
  Object.defineProperty(mine, "db", { configurable: true, get() {
    const db = runtime.newDb(tx, { budget: Object.create(k.budget!) });
    Object.defineProperty(mine, "db", { value: db });
    return db;
  } });
  return () => void (trying = mine);
}

/** A client's mutation, for writes.ts. null: only onebase's own code can run it. `whole` has it do so. */
export function mutationToTry(name: string, call: Call, whole: () => Promise<unknown>): Try | null {
  if (!host.tries || host.slow.has(name) || listens()) return null;
  const k = find(name, "mutation");
  if (!k) return null;
  k.misses ??= 0;
  const args = call.args, user = call.who, early = searches.for(name, args, user);
  const known = k.misses >= MISSES && k.misses++ % LOOK_AGAIN > 0;
  if (known && !early.length) return null;
  const at = now(), start = native.now(), scope = call.scope!;
  const { id, who, from } = call;
  return {
    id,
    message: {},
    begin() {
      return (this.message = { id, call: name, kind: "mutation", args: copyOf(call.args), who, from, scope } as any);
    },
    ahead: runtime.readAhead.for(name, args),
    searches: early,
    searched: (asked, loaded, first) => (early.length || asked.length || loaded?.length) && searches.learn(name, args, user, early, asked, loaded, first),
    looks: k.looks ??= { rounds: 0, enough: 0 },
    known,
    starts: (held) => searchHere(k, held),
    whole,
    tried(done) {
      if (!done) k.misses!++;
      else if (k.misses! > 0) k.misses = k.misses! >= MISSES ? 0 : k.misses! - 1;
    },
    failed(err) {
      record(k, (from ?? "client") as CallSource, at, start, [], true, err);
      host.failed(scope, err);
    },
    wrote: "",
  };
}

/** What they wrote is saved. */
export function answerTried(all: Try[]) {
  native.cut();
  const heard = listens() ? all.map((t) => t.wrote).filter(Boolean) : [];
  runtime.stats.writes += native.answer();
  for (const { message } of all) (message as unknown as { scope: Scope }).scope.over = true;
  if (runtime.calls.listeners.size) tellCalls();
  // Somebody has begun to listen since they ran.
  for (const l of heard.length ? runtime.commitListeners.filter((l: any) => !l.idle?.()) : []) void l({ writes: JSON.parse(`[${heard.join()}]`) });
}

/** As onebase tells other servers of it: see broadcastMessages() in runtime.ts. */
export function noticesOf(wrote: string, scheduled: boolean): string[] {
  if (!wrote && !scheduled) return [];
  const text = `{"o":"${runtime.instanceId}","w":[${wrote}]${scheduled ? ',"s":true' : ""}}${TAKES_TURNS}`;
  if (text.length * 3 <= MOST_TOLD || Buffer.byteLength(text) <= MOST_TOLD) return [text];
  return runtime.broadcastMessages({ writes: JSON.parse(`[${wrote}]`), scheduled, direct: [], revoked: [] }).map((m: string) => m + TAKES_TURNS);
}

// For a function that an action calls. They return null if onebase has to do it.

type Next = { known: Known; scope: Scope; who: Identity; args: unknown; asked: Asked };
/** Mutations that actions called while the engine was running something. They begin in the order in which they were called. */
const waiting: Next[] = [];
function beginOne(next: Next): number {
  const left = host.beginLimit("mutation");
  const began = native.begin(next);
  if (left !== null) native.patience(left);
  return began;
}
/** The engine was free: begins with the next one. */
function proceed() {
  while (waiting.length) {
    const began = beginOne(waiting[0]!);
    if (began === 2) return;
    if (!began) return earlier();
    waiting.shift();
  }
}
/** Something else wants to write after them, or the engine can't take the next one. */
function earlier() {
  for (const next of waiting.splice(0)) byScript(next);
}
function byScript({ known, scope, who, args, asked }: Next) {
  const before = native.context(asked.context);
  runtime.calls.active++;
  const m = new Mutation(known, scope, who, args ?? {}, "function", asked);
  native.context(asked.context);
  host.driver.add(m);
  native.context(before);
}

export function queryInside(name: string, args: unknown, scope: Scope, who: Identity): Promise<unknown> | null {
  const k = host.short ? find(name, "query", true) : null;
  if (!k) return null;
  const asked = new Asked();
  const left = host.beginLimit("query");
  if (!native.begin({ id: 0, query: name, as: "query", args, who, from: "function", asked, scope })) {
    const q = new Query(k, scope, who, "function", [], asked);
    enter(scope, q.lines, { ...k.frame, reads: q.reads });
    q.run(args ?? {});
    native.context(asked.context);
  }
  if (left !== null) native.patience(left);
  return asked.promise;
}
export function mutateInside(name: string, args: unknown, scope: Scope, who: Identity): Promise<unknown> | null {
  const k = host.short && !(host.slow.size && host.slow.has(name)) ? find(name, "mutation", true) : null;
  if (!k) return null;
  const asked = new Asked();
  const next = { id: 0, call: name, kind: "mutation", args, who, from: "function", asked, scope, known: k } as const;
  if (waiting.length) waiting.push(next);
  else {
    const began = beginOne(next);
    if (began === 2) waiting.push(next);
    else if (!began) byScript(next);
  }
  return asked.promise;
}

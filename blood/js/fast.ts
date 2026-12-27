// What a client calls most: the app's own queries and mutations. onebase takes them through a dozen functions that wait
// for each other, and makes everything a function may use before it runs. That's little work for Bun, but most of what a
// call costs in an interpreter. This does the same in one go, and makes things when somebody asks for them.
//
// Whatever is out of the ordinary goes to onebase's own code: calls that aren't here, components, table hooks, search
// and vector indexes, and every error in a value. build.ts stops if one of the functions this repeats has changed.

import * as calllog from "../../src/engine/calllog";
import { functionPathSymbol } from "../../src/api";
import { indexIdent, TableScope, validatesTable, type Catalog } from "../../src/engine/catalog";
import * as database_ from "../../src/engine/database";
import { DatabaseImpl, readerView, type Doc, type ReadSet, type Write as Written } from "../../src/engine/database";
import { isIdForTable } from "../../src/engine/dialect";
import type { Exec } from "../../src/engine/driver";
import { currentFunction, type FunctionFrame } from "../../src/engine/guard";
import { CallBudget } from "../../src/engine/limits";
import { Turns } from "../../src/engine/turns";
import type { RegisteredFunction, UserIdentity } from "../../src/server";
import type { AsyncLocalStorage } from "./async_hooks";
import { DELETE, failure, INSERT, PUT_OFF, READER, Tx, UPDATE, type HostDriver, type Write } from "./driver";
import { counted, gather, merge, note, something } from "./log";
import { native } from "./native";
import { beginTurn, clearTimeout, later, type setTimeout } from "./tasks";

// build.ts exports these.
const { capture, reasonOf, bucketOf, FN_SLOT_MS, SLOW_MS } = calllog as any;
const { wellFormed } = database_ as any;
/** The clocks without onebase's guard, which only looks at what queries do. */
const now = Date.now;

/** `kind`: "other", an HTTP route. */
export type Scope = { id: number; name: string; kind: "query" | "mutation" | "action" | "other"; over: boolean; unlogged?: boolean; fn?: object };
export type Identity = UserIdentity | null;
export type Call = { id: number; args: unknown; who: Identity; from?: any };
/** All that it takes to run a client's mutation once more. */
export type Again = Call & { name: string; source: string };

/** What runtime.ts has for calls. */
export type Host = {
  runtime: any;
  driver: HostDriver;
  /** Whether queries and mutations may go this way: only with SQLite. Actions may in any case. */
  short: boolean;
  scopes: AsyncLocalStorage<any>;
  running: Set<any>;
  done(scope: Scope, value: unknown, about?: object): void;
  failed(scope: Scope, err: unknown, about?: object): void;
  wrote(writes: Written[]): void;
  readKeys(reads: ReadSet): string[];
  /** Has onebase's own code run a mutation. */
  whole(id: number, name: string, args: unknown, who: Identity, source: string): void;
  /** Runs one that others had to wait for once more, when it's known that it ends. */
  putOff(call: Again): void;
  /** Mutations that others had to wait for. */
  slow: Set<string>;
  /** Whether an action or HTTP route runs in this engine, and not on a thread of its own. */
  isHere(fn: object, scope: Scope): boolean;
  /** Whether the query that runs now won't run again if it takes too long. */
  last(is: boolean): void;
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

/** One of the app's functions, and what's the same for all its calls. `inside`: clients can't call it. For HTTP routes see acts.ts. */
export type Known = { name: string; type: "query" | "mutation" | "action" | "http"; inside: boolean; fn: RegisteredFunction; frame: FunctionFrame; budget: CallBudget | null; counts: any; countsUntil: number };
/** Tables whose queries the engine takes (engines/hot.c and hot.blood), by their numbers there. */
let queried: { name: string; indexes: string[] }[] = [];
let numbers = new Map<string, number>();
/** `simple`: its documents can be written here. `number`: what the engine knows it by. */
type Table = { name: string; simple: boolean; validator: unknown; number: number };
type Found = { id: string; tbl: string; ct: number; doc: Doc };

let generation = -1;
let known = new Map<string, Known>();
let tables = new Map<string, Table>();
let hooked = false;
/** What every query's database has in common, and every mutation's: see Local and Own. */
let common: Local;
let commonOwn: Own;

function readCode() {
  generation = runtime.codeGeneration;
  known = new Map();
  tables = new Map();
  if (!host.short) return;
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
  commonOwn = new Own({ ...same, tx: null! });
  // For a database of another scope, which onebase then makes from these.
  const opts = {
    get(this: Local) {
      const { tx, readSet, writes, budget, call } = this as any;
      return { ...same, tx, readSet, writes, budget, revokeSessions: call && ((ids: string[]) => void call.revoked.push(...ids)) };
    },
  };
  Object.defineProperty(common, "opts", opts);
  Object.defineProperties(commonOwn, { opts, tx: { get(this: Own) { return this.call.gate; } } });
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
  return call && call.waits() ? -1 : db.on;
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
  const k = { name, type: fn.type, inside: fn.visibility === "internal", fn, frame, budget, counts: null, countsUntil: 0 };
  known.set(name, k);
  if (host.short) {
    const type = fn.args?.kind !== "object" ? 2 : k.type === "query" ? 1 : k.type === "mutation" && !hooked ? 0 : 2;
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

/** What the write that prepare() saw last changes. */
let keys: string | null;
const VERBS = ["insert", "patch", "replace"] as const;
/** What native.change() does to a document. */
const [NEW, PATCH, REPLACE, GONE] = [0, 1, 2, 3] as const;

/** onebase's database over SQLite, for the app's tables. Each function takes as many rounds as onebase's: see `soon` in native.ts. */
class Local extends DatabaseImpl {
  /** The mutation it belongs to. */
  declare call: Mutation | undefined;
  /** Where its statements go. */
  protected get direct() { return (this.call ? this.call.tx : this.tx) as Tx; }

  /** The connection its statements go to. -1: none will any more. */
  get on(): number { return this.direct.on_; }

  override query(name: unknown): any {
    const table = numbers.get(name as string);
    return table === undefined ? super.query(name) : native.query(this, table);
  }

  /** The table, if its documents can be written here. */
  protected simple(name: unknown): Table | null {
    const table = tables.get(name as string);
    return table?.simple ? table : null;
  }

  /** The text a write stores: the document `value`, or `before` with its fields. */
  protected prepare(how: 0 | 1 | 2, table: Table, id: string, before: Doc | null, value: any): string {
    const text = native.change(how, table.number, id, before, value, table.validator);
    if (typeof text === "string") {
      keys = native.written();
      return text;
    }
    // Something's wrong with it, or only onebase's own code can tell.
    let next = value;
    if (how === PATCH) {
      const { _id, _creationTime, ...rest } = before!;
      next = rest;
      for (const k of Object.keys(value)) {
        if (value[k] !== undefined) next[k] = value[k];
        else delete next[k];
      }
    } else if (how === REPLACE) {
      const { _id, _creationTime, ...rest } = value;
      next = rest;
    }
    const clean = JSON.stringify((this as any).prepareValue(table.name, next, VERBS[how]));
    keys = null;
    return clean;
  }
  /** Counts what prepare() saw last as written. */
  protected spend(table: Table, text: string) {
    if (keys === null || !native.spend(this.budget!)) this.budget!.write(table.name, text);
  }

  /** An existing document, for a call with the table first or without. undefined: onebase has something to say about it. */
  protected find(args: unknown[], withTable: boolean): Found | null | undefined {
    const id = args[withTable ? 1 : 0];
    if (typeof id !== "string" || !id || (withTable && !(tables.has(args[0] as string) && isIdForTable(id, args[0] as string)))) return undefined;
    const row = this.direct.row(id) as any;
    return !row ? null : (withTable && row.tbl !== args[0]) || row.tbl.includes(".") ? undefined : row;
  }

  /** Stores a new document that was prepared, and returns its id. */
  protected add(table: Table, id: string, text: string, changed: string | null): string {
    const ct = runtime.nextCreationTime();
    this.direct.put(INSERT, [id, table.name, ct, text], text.length);
    (this as any).writes.push(new Change(table.name, id, null, ct, text, changed));
    return id;
  }

  override prepareInsert(name: unknown, value: unknown): () => Promise<string> {
    const table = this.simple(name);
    if (!table) return super.prepareInsert(name, value);
    const id = native.id(table.name);
    const text = this.prepare(NEW, table, id, null, value);
    const changed = keys;
    return () => {
      try {
        this.budget!.write(table.name, text);
        return native.soon(5, this.add(table, id, text, changed));
      } catch (err) {
        return Promise.reject(err);
      }
    };
  }

  override get(...args: unknown[]): Promise<Doc | null> {
    try {
      const row = this.find(args, args.length > 1);
      if (row !== undefined) {
        this.readSet?.ids.add(args[args.length > 1 ? 1 : 0] as string);
        this.budget!.read(row ? 1 : 0);
        return native.soon(4, row && row.doc);
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return super.get(...args);
  }

  override patch(...args: unknown[]): Promise<void> {
    return this.change(PATCH, args) ?? super.patch(...args);
  }
  override replace(...args: unknown[]): Promise<void> {
    return this.change(REPLACE, args) ?? super.replace(...args);
  }
  override delete(...args: unknown[]): Promise<void> {
    return this.remove(args) ?? super.delete(...args);
  }

  private rewrite(how: 1 | 2, table: Table, { id, doc: before, ct }: Found, value: unknown) {
    const text = this.prepare(how, table, id, before, value);
    this.spend(table, text);
    this.direct.put(UPDATE, [text, id], text.length);
    (this as any).writes.push(new Change(table.name, id, before, ct, text, keys));
  }
  private erase(table: Table, { id, doc: before, ct }: Found) {
    this.budget!.write(table.name, null);
    this.direct.put(DELETE, [id], 0);
    const known = native.change(GONE, table.number, id, before, undefined, null) === null;
    (this as any).writes.push(new Change(table.name, id, before, ct, null, known ? native.written() : null));
  }
  /** One of these that the engine had begun: see engines/call.c. */
  write(how: 1 | 2 | 3, name: string, id: string, doc: Doc, ct: number, value: unknown) {
    const table = tables.get(name)!, row = { id, tbl: name, ct, doc };
    if (how === GONE) this.erase(table, row);
    else this.rewrite(how, table, row, value);
  }

  /** Both return null if onebase has to do it. `over`: for a mutation's own, whose turn ends a round later. */
  protected change(how: 1 | 2, args: unknown[], over?: () => void): Promise<void> | null {
    const value = args[args.length > 2 ? 2 : 1];
    if (!native.plain(value)) return null;
    try {
      const row = this.find(args, args.length > 2);
      const table = row && this.simple(row.tbl);
      if (!table) return null;
      return native.after(5, () => this.rewrite(how, table, row!, value), over ? 7 : 6, over);
    } catch (err) {
      return over ? native.soon(1, err as never, over, 0, true) : Promise.reject(err);
    }
  }

  protected remove(args: unknown[], over?: () => void): Promise<void> | null {
    try {
      const row = this.find(args, args.length > 1);
      const table = row && this.simple(row.tbl);
      // Deleting a user ends their sign-ins too.
      if (table && table.name !== "users") {
        return native.after(5, () => this.erase(table, row!), over ? 6 : 5, over);
      }
    } catch (err) {
      return over ? native.soon(1, err as never, over, 0, true) : Promise.reject(err);
    }
    return null;
  }
}

/**
 * A mutation's ctx.db, which waits its turn (see turns.ts in onebase): what onebase's writerView() is. While nothing nested runs, it
 * is its turn. Then a write only has to count as one until it's over, since a nested mutation that begins meanwhile waits for it.
 */
class Own extends Local {
  declare call: Mutation;

  override insert(...args: [unknown, unknown]): Promise<string> {
    const { call } = this;
    const table = call.waits() ? null : this.simple(args[0]);
    if (!table) return call.whole().db.insert(...args);
    const id = native.id(table.name);
    let text: string;
    try {
      text = this.prepare(NEW, table, id, null, args[1]);
    } catch (err) {
      return Promise.reject(err);
    }
    (call.turns as any).writing++;
    try {
      this.spend(table, text);
      return native.soon(6, this.add(table, id, text, keys), call.over, 1);
    } catch (err) {
      return native.soon(1, err as never, call.over, 1, true);
    }
  }
  override get(...args: unknown[]): Promise<Doc | null> {
    return this.call.waits() ? this.call.whole().db.get(...args) : super.get(...args);
  }
  override patch(...args: unknown[]): Promise<void> {
    return this.quick(PATCH, args) ?? this.now((over) => this.change(PATCH, args, over)) ?? this.call.whole().db.patch(...args);
  }
  override replace(...args: unknown[]): Promise<void> {
    return this.quick(REPLACE, args) ?? this.now((over) => this.change(REPLACE, args, over)) ?? this.call.whole().db.replace(...args);
  }
  override delete(...args: unknown[]): Promise<void> {
    return this.now((over) => this.remove(args, over)) ?? this.call.whole().db.delete(...args);
  }
  /** change(), if everything is as usual: in fewer steps, but as many rounds. null: change() has to look at it. */
  private quick(how: 1 | 2, args: unknown[]): Promise<void> | null {
    const { call } = this;
    const three = args.length > 2;
    const id = args[three ? 1 : 0], value = args[three ? 2 : 1];
    if (typeof id !== "string" || !id || call.waits() || call.tx.on_ || !native.plain(value)) return null;
    const row = native.row(0, id) as { tbl: string; ct: number; doc: Doc } | null | undefined;
    const table = row && tables.get(row.tbl);
    if (!table || !table.simple || (three && args[0] !== row.tbl)) return null;
    (call.turns as any).writing++;
    return native.after(5, () => {
      const { doc } = row;
      let text = call.tx.rewrite(how, table.number, id, doc, value, table.validator, this.budget!);
      if (text !== undefined) keys = native.written();
      else {
        text = this.prepare(how, table, id, doc, value);
        this.spend(table, text);
        this.direct.put(UPDATE, [text, id], text.length);
      }
      (this as any).writes.push(new Change(table.name, id, doc, row.ct, text, keys));
    }, 7, call.over);
  }
  private now(write: (over: () => void) => Promise<void> | null): Promise<void> | null {
    const { call } = this;
    if (call.waits()) return null;
    const written = write(call.over);
    if (written) (call.turns as any).writing++;
    return written;
  }
}

/** What a mutation reads with, apart from ctx.db.get(). */
class Gate implements Exec {
  constructor(private readonly call: Mutation) {}
  all(sql: string, params?: unknown[]) {
    const { call } = this;
    return call.waits() ? call.turns.read(() => call.tx.all(sql, params)) : call.tx.all(sql, params);
  }
  get(sql: string, params?: unknown[]) {
    const { call } = this;
    return call.waits() ? call.turns.read(() => call.tx.get(sql, params)) : call.tx.get(sql, params);
  }
  run(sql: string, params?: unknown[]) {
    const { call } = this;
    return call.turns.write(() => call.tx.run(sql, params));
  }
}

/** The database of one call. Making a DatabaseImpl costs more than this. */
function database(of: Local, k: Known): any {
  const db = Object.create(of);
  db.budget = Object.create(k.budget!); // its counters are the call's own once they're counted
  return db;
}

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

const bound = (name: string) => (call: { ctxDb: any; again?: () => any }) => {
  const db = call.ctxDb ?? call.again!();
  return db[name].bind(db);
};
const refusals = readerView(DatabaseImpl.prototype) as any;
const readerParts = { get: bound("get"), query: bound("query"), normalizeId: bound("normalizeId"), insert: null, patch: null, replace: null, delete: null };
export const readerDb = template<Query>(refusals, readerParts);
/** The parts of ctx that the engine has for the calls it runs itself, by their numbers in engines/call.c. */
const WRITER = ["get", "query", "normalizeId", "insert", "patch", "replace", "delete"] as const;
const GROUPS = ["auth", "storage", "scheduler"] as const;
const CTX = [...GROUPS, "runQuery", "runMutation"] as const;
const IN_GROUPS = [["auth", "getUserIdentity"], ["storage", "getUrl"], ["scheduler", "runAfter"], ["scheduler", "runAt"]] as const;
const [OF_CTX, OF_GROUPS] = [WRITER.length, WRITER.length + CTX.length] as const;
const writerParts = Object.fromEntries(WRITER.map((name) => [name, bound(name)]));
const writerDb = template<Mutation>({}, writerParts);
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
const ofMutation: Parts<Mutation> = {
  auth: (m) => ({ ...runtime.authFor(m.who), ...runtime.authInMutation(m.state, m.turns) }),
  storage: (m) => runtime.storageWriter(m.state, m.turns, m.gate),
  scheduler: (m) => runtime.schedulerFor({ state: m.state, turns: m.turns }, null),
  runQuery: (m) => m.whole().runQuery,
  runMutation: (m) => m.whole().runMutation,
  components: (m) => m.whole().components,
};
export const readerCtx = template<Query>({ db: null }, { db: null, ...ofQuery });
const writerCtx = template<Mutation>({ db: null }, { db: null, ...ofMutation });
const engineCtxParts = Object.fromEntries(CTX.map((name, i) => [name, native.part(OF_CTX + i)]));
const engineReaderCtx = template<Query>({ db: null }, { db: null, ...ofQuery }, {}, engineCtxParts);
const engineCtx = template<Mutation>({ db: null }, { db: null, ...ofMutation }, {}, engineCtxParts);

/** One of ctx's parts, for a call that isn't the engine's any more. */
function partOf(call: Query | Mutation, name: string): any {
  return ((call.made ??= {})[name] ??= (call.kind === "query" ? ofQuery : (ofMutation as Parts<any>))[name]!(call as never));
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
  context[capture.place] = lines;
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

/** Where onebase's call log counts at the moment, and until when. `function`s have theirs in `Known`. */
let second: any = null, minute: any = null, from = 0, until = 0;
/**
 * As CallLog.add() for a call that went well, once add() has counted one in the same second. It has then made, or cleared, all that's
 * counted in, so only the numbers change.
 */
function count(log: any, k: Known, record: { at: number; ms: number; type: Known["type"]; [more: string]: unknown }) {
  const { at, ms } = record;
  const time = at + ms;
  if (!(time >= from && time < until && k.counts && k.countsUntil > time) || log.max <= 0 || log.listeners.size) {
    // Not before add() has been here for this one: find out where it counts.
    log.add(record, false, k.fn.expectedMs);
    const s = Math.floor(time / 1000), m = Math.floor(time / 60_000), slot = log.fnSlots.at(-1);
    second = log.seconds.buckets[s % 60];
    minute = log.minutes.buckets[m % 60];
    if (second?.at === s && minute?.at === m && slot?.at === Math.floor(time / FN_SLOT_MS)) {
      from = s * 1000;
      until = from + 1000;
      k.counts = slot.fns.get(k.name) ?? null; // null: it shares a row with others
      k.countsUntil = (slot.at + 1) * FN_SLOT_MS;
    } else until = 0;
    return;
  }
  log.totals.calls++;
  const b = bucketOf(ms);
  second.ok++;
  second.runs++;
  second.hist[b]++;
  minute.ok++;
  minute.runs++;
  minute.hist[b]++;
  const c = k.counts;
  c.calls++;
  c.runs++;
  c.lastAt = time;
  const { expectedMs } = k.fn;
  c.expectedMs = expectedMs;
  if (ms > (expectedMs ?? SLOW_MS[record.type])) c.over++;
  c.hist[b]++;
  if (ms > c.maxMs) c.maxMs = ms;
  log.records[log.head] = record;
  log.head = (log.head + 1) % log.max;
  if (log.count < log.max) log.count++;
}

/** Notes a call that's over in the call log, as its track() does. `start`: by native.now(). */
export function record(k: Known, source: string, at: number, start: number, lines: unknown, failed: boolean, err?: unknown) {
  const log = runtime.calls;
  const { name, type } = k;
  const ms = native.now() - start, id = log.nextId++;
  if (!failed) count(log, k, { id, at, name, type, source, ms, ok: true, lines });
  else log.add({ id, at, name, type, source, ms, ok: false, error: err instanceof Error ? err.message : String(err), reason: reasonOf(err, name, source), lines }, false, k.fn.expectedMs);
}

/** Why a mutation that waited behind a deploy ends here: with the new code it's one for onebase's own code, for example because tables have hooks now. */
const MOVED = new Error("moved");

/** A mutation: what onebase calls TxState, what the driver runs, and what the time limit stops. */
class Mutation implements Write {
  declare readonly name: string;
  declare readonly context: unknown[];
  declare readonly tx: Tx;
  /** null once it's over: see leave(). */
  declare ctxDb: Own | null;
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
  declare private reads: Gate | null;
  declare private value: unknown;
  declare private at: number;
  /** For which code's tables ctxDb is. */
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

  /** `canWait`: see Write in driver.ts. `asked`: null for a client's. `context`: what AsyncLocalStorage holds, if it has begun already. */
  constructor(private known: Known, readonly scope: Scope, readonly who: Identity, private readonly args: unknown, private readonly source: string, readonly canWait: boolean, private readonly asked: Asked | null = null, context?: unknown[]) {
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
    this.again();
  }
  /**
   * The engine has run it so far: see engines/call.c. `wrote`: the parts of each Change. `note`: the first statement of it that's noted,
   * and `notes`: that of each mutation that runs in it.
   */
  static take(known: Known, { id, args, who, from }: Call, at: number, start: number, context: unknown[], runs: boolean, closed: boolean, writing: number, reads: number, writes: number, bytes: number, wrote: any[], value: unknown, note: number, nesting: boolean, scheduled: boolean, notes: number[]): Mutation {
    const m = new Mutation(known, context[host.scopes.place] as Scope, who, args ?? {}, from, true, null, context);
    m.at = at;
    m.start = start;
    m.value = value;
    Object.assign(m.ctxDb!.budget as any, { reads, writes, bytes });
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
  /** Its function's promise has, or `how` it ended without one. */
  settled(value: unknown, how: 0 | 1 | 2 | 3) {
    const failed = (err: unknown) => this.undo(err);
    const ok = (value: unknown) => native.wait(1, () => this.close(value)) || this.close(value);
    if (how === 0) ok(value);
    else if (how === 1) failed(value);
    else if (how === 2) Promise.resolve(value).then(ok, failed);
    else Promise.reject(value).catch(failed);
  }
  /** Makes its ctx.db: again, if the app still uses it when the mutation is over, and is then told so. */
  again(): Own {
    const db = (this.ctxDb = database(commonOwn, this.known));
    db.writes = this.writes;
    db.call = this;
    this.code = generation;
    return db;
  }
  get kind() { return "mutation" as const; }
  get light() { return true; }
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
      db.budget = (this.ctxDb ?? this.again()).budget;
      db.writes = this.writes;
      db.call = this;
    }
    return this.inner;
  }
  get gate() { return (this.reads ??= new Gate(this)); }
  /** ctx as onebase makes it. */
  whole() { return (this.all ??= runtime.mutationCtx(this.state, this.turns, this.who, null)); }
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
    if (this.code !== generation && !this.moves()) return;
    const ctx = native.copy(writerCtx, this);
    ctx.db = native.copy(writerDb, this);
    const failed = (err: unknown) => this.undo(err);
    try {
      handle(this.known, ctx, this.args, (value) => native.wait(1, () => this.close(value)) || this.close(value), failed);
    } catch (err) {
      // Not here: undo() starts the next one, and a long queue of these would go ever deeper.
      Promise.reject(err).catch(failed);
    }
  }

  /** A deploy went first while this waited: the new code runs, on the new tables. false: it doesn't run here. */
  private moves(): boolean {
    const known = find(this.name, "mutation", !!this.asked);
    if (known) {
      this.known = known;
      this.again();
      return true;
    }
    try {
      runtime.resolve(this.name, "mutation", !!this.asked);
    } catch (err) {
      this.undo(err); // the new code doesn't have it
      return false;
    }
    host.driver.undo(this, MOVED);
    return false;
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
      this.ctxDb!.budget!.check(); // a limit error the function caught still undoes it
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
    this.ctxDb = this.made = this.all = this.inner = this.reads = this.asks = null;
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
    for (const fn of this.later ?? []) await fn();
    if (this.scheduled) runtime.pokeScheduler();
    if (this.writes.length) await runtime.notifyCommit({ writes: this.writes, settle: undefined });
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
      if (asked) return asked.later(() => runtime.runMutation(this.name, this.args, { identity: this.who, allowInternal: true, caller: null, settle: "none" }).then((value: unknown) => asked.answer(value, false), (err: unknown) => asked.answer(err, true)));
      return later(() => host.whole(this.scope.id, this.name, this.args, this.who, this.source));
    }
    this.record(true, err);
    if (asked) asked.later(() => native.fulfil(asked.promise, err, true));
    else host.failed(this.scope, err);
  }

  private record(failed: boolean, err?: unknown) {
    record(this.known, this.source, this.at, this.start, this.context[capture.place], failed, err);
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
  const db = Object.create(commonOwn);
  const m = Object.create(state, {
    ...Object.fromEntries(["made", "all", "inner", "reads", "asks", "timer"].map((name) => [name, { value: null, writable: true }])),
    state: { value: state }, outer: { value: outer }, turns: { value: turns }, ctxDb: { value: db },
    before: { value: { writes, mark: state.marks?.[depth - 1] ?? 0, scheduled } },
    over: { value: () => (turns.writing--, turns.next()) },
  }) as Mutation;
  Object.assign(turns, { closed, failed, writing, nesting });
  // When the outermost is over, this may still ask for something, and is told so.
  db.budget = (state.ctxDb ?? state.again()).budget;
  db.writes = state.writes;
  db.call = m;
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
  const db = m.state.db.withTx(m.gate);
  const all = runtime.queryCtx(db, m.who, null, { state: m.state, turns: m.turns });
  return (m.asks = { kind: "query", ctxDb: db, who: m.who, made: { ...all, db: undefined }, all } as unknown as Query);
}

const nothingRead = () => ({ ids: new Set(), ranges: [], keys: [] }) as ReadSet;

/** A query. */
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
  constructor(private readonly known: Known, readonly scope: Scope, readonly who: Identity, private readonly source: any, readonly lines: any[], private readonly asked: Asked | null = null, reads = nothingRead()) {
    this.name = known.name;
    this.reads = reads;
    this.tx = new Tx(READER);
    this.tx.rounds = 2;
    this.made = this.all = null;
    const db = (this.ctxDb = database(common, known));
    db.tx = this.tx;
    db.readSet = this.reads;
  }
  /** The engine has run it so far: see engines/call.c. `count`: how many documents it has read, and `keys`: which, as readKeys() names them. */
  static take(known: Known, { who, from, last }: Call & { last?: 1 }, start: number, context: any[], runs: boolean, count: number, keys: string[]): Query {
    const { reads } = context[(currentFunction as any).place] as { reads: ReadSet };
    const q = new Query(known, context[host.scopes.place] as Scope, who, from ?? "client", context[capture.place], null, reads);
    q.start = start;
    q.ctxDb.budget.reads = count;
    for (const key of keys) (reads as any).keys.push(key);
    if (runs) {
      host.running.add(q);
      host.last(!!last);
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
  driver.ran = ran;
  const database = (m: Mutation | Query) => (m.ctxDb ?? (m as Mutation).again()) as Own;
  // In the order of the names in call.c.
  native.runs([
    runtime, slow, engineCtx, engineDb, engineReaderCtx, engineReaderDb, of, functionPathSymbol, host.scopes.place, ...groups(),
    () => driver.ready(),
    (k: Known, { id }: Call) => contextOf({ id, name: k.name, kind: k.type as "query" | "mutation", over: false }, [], k.type === "query" ? { ...k.frame, reads: nothingRead() } : k.frame),
    Mutation.take,
    beginTurn,
    (m: Mutation | Query, part: number) => {
      if (part < OF_CTX) return ((m.made ??= {})[WRITER[part]!] ??= bound(WRITER[part]!)(m));
      if (part < OF_GROUPS) return partOf(m, CTX[part - OF_CTX]!);
      const [group, name] = IN_GROUPS[part - OF_GROUPS]!;
      return partOf(m, group)[name];
    },
    (m: Mutation | Query, part: number, ...args: unknown[]) => {
      if (part < OF_CTX) return (database(m) as any)[WRITER[part]!](...args);
      if (part < OF_GROUPS) return partOf(m, CTX[part - OF_CTX]!)(...args);
      const [group, name] = IN_GROUPS[part - OF_GROUPS]!;
      return partOf(m, group)[name](...args);
    },
    database,
    (m: Mutation, how: 1 | 2 | 3, table: string, id: string, doc: Doc, ct: number, value: unknown) => database(m).write(how, table, id, doc, ct, value),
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
  ]);
  // Whoever looks at the call log gets to see them.
  for (const name of ["recent", "metrics", "listen"] as const) {
    const look = calls[name].bind(calls);
    calls[name] = (...args: unknown[]) => (tellCalls(), look(...args));
  }
  const { totals } = calls;
  Object.defineProperty(calls, "totals", { get: () => (tellCalls(), totals) });
}

export function setUp(by: Host) {
  host = by;
  runtime = by.runtime;
  if (!by.short) return;
  runtime.nextCreationTime = () => {
    const at = now();
    return (runtime.lastCreationTime = at > runtime.lastCreationTime ? at : runtime.lastCreationTime + 0.001);
  };
  letEngine();
}

/** Both return false if onebase has to do it. */
export function mutate(name: string, call: Call, source: string, canWait = true): boolean {
  const k = find(name, "mutation");
  if (!k) return false;
  runtime.calls.active++;
  const m = new Mutation(k, { id: call.id, name, kind: "mutation", over: false }, call.who, call.args ?? {}, source, canWait);
  beginTurn(m.context);
  host.driver.add(m);
  return true;
}
export function query(name: string, call: Call): boolean {
  const k = find(name, "query");
  if (!k) return false;
  const q = new Query(k, { id: call.id, name, kind: "query", over: false }, call.who, call.from ?? "client", []);
  beginTurn(enter(q.scope, q.lines, { ...k.frame, reads: q.reads }));
  q.run(call.args ?? {});
  return true;
}

// The same for a function that another one calls. They return null if onebase has to do it.

export function queryInside(name: string, args: unknown, scope: Scope, who: Identity): Promise<unknown> | null {
  const k = host.short ? find(name, "query", true) : null;
  if (!k) return null;
  const asked = new Asked();
  const q = new Query(k, scope, who, "function", [], asked);
  enter(scope, q.lines, { ...k.frame, reads: q.reads });
  q.run(args ?? {});
  native.context(asked.context);
  return asked.promise;
}
export function mutateInside(name: string, args: unknown, scope: Scope, who: Identity): Promise<unknown> | null {
  const k = host.short && !(host.slow.size && host.slow.has(name)) ? find(name, "mutation", true) : null;
  if (!k) return null;
  runtime.calls.active++;
  const asked = new Asked();
  const m = new Mutation(k, scope, who, args ?? {}, "function", false, asked);
  native.context(asked.context);
  host.driver.add(m);
  return asked.promise;
}

import type { SchemaDefinition, SearchIndexDef, VectorIndexDef } from "../schema";
import type { PaginationOptions, PaginationResult } from "../server";
import { describeValue, isPlainObject, validate, type AnyValidator } from "../values";
import { besideCreation, cosineDistance, FIELD_PATH, isIdForTable, newId, systemKind, tableLiteral, type Dialect, type RankedVectors, type ValueKind } from "./dialect";
import type { Choose, Exec, Row } from "./driver";
import type { IndexBuild } from "./index-build";
import { indexIdent, TableScope, tableMount, validatesTable, type Catalog } from "./catalog";
import { unguardedNow } from "./guard";
import type { CallBudget } from "./limits";
import { searchFiltered, vectorFilterIndexes } from "./postgres-vectors";
import { changesCovered, type Cover, type ItemChange } from "./totals";

export type Doc = Record<string, unknown> & { _id: string; _creationTime: number };

/** What one query read; used to decide which writes affect it. */
export type ReadRange = {
  table: string;
  /** Equality conditions every matching document satisfies. */
  eq: [path: string, value: unknown][];
  /** Index range conditions (gt/gte/lt/lte). */
  bounds?: { field: string; op: "gt" | "gte" | "lt" | "lte"; value: unknown }[];
  /** The slice of index order that was scanned: keys after `after`, up to and including `until`. */
  window?: { keys: string[]; order: "asc" | "desc"; after?: unknown[]; until?: unknown[] };
  /** The documents hold totals, and the result depends only on these items in them (see totals.ts). */
  cover?: Cover;
};
export type ReadSet = {
  ids: Set<string>;
  ranges: ReadRange[];
  /** The query also read the clock or a random source, so its result can't be reused (see guard.ts). */
  impure?: boolean;
  /** The query asked who is calling, so its result belongs to that identity alone. */
  identity?: boolean;
};
export type Write = {
  table: string;
  id: string;
  before: Doc | null;
  after: Doc | null;
  /** The document holds totals: which item came and went, for a `cover`. */
  items?: ItemChange;
  /** Fields that `before` and `after` leave out, whether or not they have them: too long to tell another server (see shortWrite). */
  cut?: string[];
};

/** Whether a write says nothing about `path`: then it may have been, or become, any value. */
export const isCut = ({ cut }: { cut?: string[] }, path: string) => cut !== undefined && cut.includes(path.split(".", 1)[0]!);

export type DbOptions = {
  tx: Exec;
  dialect: Dialect;
  /** Every table's definition; null when there is no schema.ts and no component (any table, unvalidated). */
  catalog: Catalog | null;
  /** The tables this handle may use (default: the app's). */
  scope?: TableScope;
  nextCreationTime: () => number;
  readSet?: ReadSet;
  writes?: Write[];
  onWarning?: (message: string) => void;
  explain?: (tx: Exec, sql: string, params: unknown[]) => Promise<string[]>;
  /** Query shapes already warned about (shared per runtime). */
  warned?: Set<string>;
  /** The call's read and write limits; none for the system's own reads and writes. */
  budget?: CallBudget;
  /** Called with the sessions of a user that was deleted, so connections using them can be closed. */
  revokeSessions?: (sessionIds: string[]) => void;
  /** Indexes a deploy is filling: writes keep them in step too (see index-build.ts). */
  building?: readonly IndexBuild[];
};

export class OnebaseError extends Error {
  /** `clientMessage`: what a client sees instead, in production, when `message` says too much about the app. */
  constructor(
    message: string,
    readonly clientMessage?: string,
  ) {
    super(message);
    this.name = "OnebaseError";
  }

  /** The function whose arguments didn't fit its validator, when that's what this error is about. */
  argumentsOf?: string;
}

// ---- Value helpers ----

export function getPath(doc: Record<string, unknown>, path: string): unknown {
  let cur: any = doc;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

/** What Postgres finds at a path, undefined if nothing: unlike getPath(), no `length` of an array and no `constructor`. */
function storedAt(doc: Record<string, unknown>, path: string): unknown {
  let cur: any = doc;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
  if (typeof a === "object" && typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

const BOUND_OK = { gt: (c: number) => c > 0, gte: (c: number) => c >= 0, lt: (c: number) => c < 0, lte: (c: number) => c <= 0 };

/** Lexicographic comparison of index keys; null when the dialect can't decide. */
function compareKeys(a: unknown[], b: unknown[], paths: string[], d: Dialect): number | null {
  for (let i = 0; i < paths.length; i++) {
    const c = d.compare(a[i], b[i], systemKind(paths[i]!) ?? "json");
    if (c !== 0) return c;
  }
  return 0;
}

/** Could `doc` be part of what the query read? Anything undecidable counts as yes. */
function inRange(range: ReadRange, doc: Doc | null, d: Dialect, write: Write): boolean {
  if (!doc) return false;
  if (!range.eq.every(([p, v]) => isCut(write, p) || sameValue(getPath(doc, p), v))) return false;
  for (const b of range.bounds ?? []) {
    if (isCut(write, b.field)) continue;
    const c = d.compare(getPath(doc, b.field), b.value, systemKind(b.field) ?? "json");
    if (c !== null && !BOUND_OK[b.op](c)) return false;
  }
  const w = range.window;
  if (w && (w.after || w.until) && !w.keys.some((k) => isCut(write, k))) {
    const key = w.keys.map((k) => getPath(doc, k));
    const dir = w.order === "asc" ? 1 : -1;
    if (w.after) {
      const c = compareKeys(key, w.after, w.keys, d);
      if (c !== null && c * dir <= 0) return false;
    }
    if (w.until) {
      const c = compareKeys(key, w.until, w.keys, d);
      if (c !== null && c * dir > 0) return false;
    }
  }
  return true;
}

/** Does this write possibly change the result of a query that read `range`? */
export function writeAffects(range: ReadRange, write: Write, dialect: Dialect): boolean {
  if (range.table !== write.table) return false;
  if (range.cover && write.items && !changesCovered(range.cover, write.items)) return false;
  return inRange(range, write.before, dialect, write) || inRange(range, write.after, dialect, write);
}

/** Longer fields than this (as JSON) are left out of a write that is told to other servers without them. */
const TOLD_CHARS = 200;
const isLong = (value: unknown) => (typeof value === "string" ? value : typeof value === "object" && value ? JSON.stringify(value) : "").length > TOLD_CHARS;

/** The write without its long fields. What it's for, finding the live queries it may affect, rarely depends on those. */
export function shortWrite(write: Write): Write {
  const cut = new Set<string>();
  for (const doc of [write.before, write.after]) for (const k in doc) if (!cut.has(k) && isLong(doc[k])) cut.add(k);
  if (!cut.size) return write;
  const short = (doc: Doc | null) => doc && (Object.fromEntries(Object.entries(doc).filter(([k]) => !cut.has(k))) as Doc);
  return { ...write, before: short(write.before), after: short(write.after), cut: [...cut] };
}

/** How many arrays and objects may sit inside each other, the document itself included: SQLite's limit for JSON. */
export const MAX_NESTING = 1000;
export const NESTING_ERROR = `nested more than ${MAX_NESTING.toLocaleString("en-US")} levels deep`;

/** Rejects values that cannot round-trip through JSON, with a hint on how to store them. */
function checkStorable(value: unknown, path: string): void {
  const found = unstorable(value, 1);
  if (found) throw new OnebaseError(found.says(path + found.at));
}
type Unstorable = { at: string; says: (path: string) => string };
const wrong = (says: Unstorable["says"]): Unstorable => ({ at: "", says });
/** What's wrong with a value, and where in it: that's put together only if something is. */
function unstorable(value: unknown, depth: number): Unstorable | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : wrong((path) => `${path} is ${value}; only finite numbers can be stored.`);
  if (value instanceof Date) return wrong((path) => `${path} is a Date. Store a timestamp instead: date.getTime() with v.number().`);
  if (depth > MAX_NESTING) return wrong((path) => `${path.slice(0, 40)}… is ${NESTING_ERROR}, which can't be stored.`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const inside = i in value ? unstorable(value[i], depth + 1) : null;
      if (inside) return { at: `[${i}]${inside.at}`, says: inside.says };
    }
    return null;
  }
  if (isPlainObject(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return wrong((path) => `${path} is a ${proto?.constructor?.name ?? "class instance"}; only plain objects can be stored.`);
    for (const k of Object.keys(value)) {
      const inside = value[k] === undefined ? null : unstorable(value[k], depth + 1);
      if (inside) return { at: `.${k}${inside.at}`, says: inside.says };
    }
    return null;
  }
  return wrong((path) => `${path} is a ${typeof value}, which can't be stored. Use strings, numbers, booleans, null, arrays or objects.`);
}

/**
 * Half of a surrogate pair (what .slice() can leave of an emoji) isn't valid Unicode. Databases
 * turn it into U+FFFD in a query's parameters but not inside a JSON document (Postgres refuses
 * it there), so the two would never match. Both are stored and looked up as U+FFFD instead.
 * JSON.stringify() writes such a half, and only that, as \ud8xx to \udfxx; an escaped backslash
 * is matched first, so text that merely looks like one is left alone.
 */
const wellFormedJson = (json: string) => (json.includes("\\ud") ? json.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/g, (m) => (m === "\\\\" ? m : "\ufffd")) : json);

/** A value to compare documents with, made well-formed like the documents are. */
export function wellFormed(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (typeof value !== "object" || value === null) return value;
  const json = JSON.stringify(value);
  const fixed = wellFormedJson(json);
  return fixed === json ? value : JSON.parse(fixed);
}

/** The document as it is stored: without undefined fields, and with well-formed text. */
function cleanDocument(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(wellFormedJson(JSON.stringify(value)));
}

// ---- Filter expressions ----

type Expr =
  | { __expr: true; op: "field"; path: string }
  | { __expr: true; op: "lit"; value: unknown }
  | { __expr: true; op: string; args: Expr[] };

/**
 * Filter values built here. A plain object that only looks like one (say from a client's
 * arguments) is compared as a value, never compiled as an expression.
 */
const built = new WeakSet<object>();
const mark = <T extends object>(x: T): T => (built.add(x), x);
const isBuilt = (x: unknown): boolean => typeof x === "object" && x !== null && built.has(x);
const lit = (value: unknown): Expr => mark({ __expr: true, op: "lit", value: wellFormed(value) });
const toExpr = (x: unknown): Expr => (isBuilt(x) && (x as any).__expr ? (x as Expr) : lit(x));
const node = (op: string, args: unknown[]): Expr => mark({ __expr: true, op, args: args.map(toExpr) });

export const filterBuilder = {
  field: (path: string): Expr => {
    if (path !== "_id" && path !== "_creationTime" && !FIELD_PATH.test(path)) {
      throw new OnebaseError(`q.field("${path}"): invalid field path.`);
    }
    return mark({ __expr: true, op: "field", path });
  },
  eq: (a: unknown, b: unknown) => node("eq", [a, b]),
  neq: (a: unknown, b: unknown) => node("neq", [a, b]),
  lt: (a: unknown, b: unknown) => node("lt", [a, b]),
  lte: (a: unknown, b: unknown) => node("lte", [a, b]),
  gt: (a: unknown, b: unknown) => node("gt", [a, b]),
  gte: (a: unknown, b: unknown) => node("gte", [a, b]),
  and: (...xs: unknown[]) => node("and", xs),
  or: (...xs: unknown[]) => node("or", xs),
  not: (x: unknown) => node("not", [x]),
  add: (a: unknown, b: unknown) => node("add", [a, b]),
  sub: (a: unknown, b: unknown) => node("sub", [a, b]),
  mul: (a: unknown, b: unknown) => node("mul", [a, b]),
  div: (a: unknown, b: unknown) => node("div", [a, b]),
  mod: (a: unknown, b: unknown) => node("mod", [a, b]),
  neg: (a: unknown) => node("neg", [a]),
};

const COMPARE: Record<string, string> = { lt: "<", lte: "<=", gt: ">", gte: ">=" };
const ARITH: Record<string, string> = { add: "+", sub: "-", mul: "*", div: "/", mod: "%" };
const isNullLit = (e: Expr) => e.op === "lit" && ((e as any).value === null || (e as any).value === undefined);
const isArith = (e: Expr) => e.op in ARITH || e.op === "neg";

/** Compiles filter expressions to SQL, binding each literal with the type of what it's compared to. */
class ExprCompiler {
  constructor(
    private readonly d: Dialect,
    readonly params: unknown[],
  ) {}

  private kindOf(e: Expr, numeric: boolean): ValueKind | null {
    if (e.op === "field") return systemKind((e as any).path) ?? (numeric ? "num" : "json");
    if (isArith(e)) return "num";
    return null;
  }

  private operand(e: Expr, kind: ValueKind): string {
    if (e.op === "field") {
      const path = (e as any).path;
      return kind === "num" ? this.d.numField(path) : this.d.field(path);
    }
    if (e.op === "lit") {
      this.params.push(this.d.encode((e as any).value, kind));
      return this.d.placeholder(kind);
    }
    if (isArith(e)) return this.arith(e);
    return this.bool(e);
  }

  private arith(e: Expr): string {
    const args = (e as any).args as Expr[];
    if (e.op === "neg") return `(-${this.operand(args[0]!, "num")})`;
    return `(${this.operand(args[0]!, "num")} ${ARITH[e.op]} ${this.operand(args[1]!, "num")})`;
  }

  bool(e: Expr): string {
    const d = this.d;
    if (e.op === "lit") return d.boolLiteral(Boolean((e as any).value));
    if (e.op === "field") return d.isTrue(d.field((e as any).path));
    const args = (e as any).args as Expr[];
    switch (e.op) {
      case "and":
        return args.length ? `(${args.map((a) => this.bool(a)).join(" AND ")})` : d.boolLiteral(true);
      case "or":
        return args.length ? `(${args.map((a) => this.bool(a)).join(" OR ")})` : d.boolLiteral(false);
      case "not":
        return `(NOT ${this.bool(args[0]!)})`;
      case "eq":
      case "neq":
      case "lt":
      case "lte":
      case "gt":
      case "gte": {
        const [a, b] = args as [Expr, Expr];
        const numeric = isArith(a) || isArith(b);
        const kind = this.kindOf(a, numeric) ?? this.kindOf(b, numeric) ?? "json";
        if ((e.op === "eq" || e.op === "neq") && (isNullLit(a) || isNullLit(b))) {
          const other = this.operand(isNullLit(a) ? b : a, kind);
          const test = d.isNull(other, kind);
          return e.op === "eq" ? `(${test})` : `(NOT ${test})`;
        }
        const sa = this.operand(a, kind);
        const sb = this.operand(b, kind);
        if (e.op === "eq") return `(${sa} = ${sb})`;
        if (e.op === "neq") return d.distinct(sa, sb);
        return `(${sa} ${COMPARE[e.op]} ${sb})`;
      }
      default:
        if (isArith(e)) throw new OnebaseError(`.filter() needs a comparison, e.g. q.gt(q.add(...), 10), not a bare number.`);
        throw new OnebaseError(`Unknown filter operator "${e.op}".`);
    }
  }
}

/** Top-level `field == value` conditions, which every matching document must satisfy. */
function equalityConditions(e: Expr): [string, unknown][] {
  if (e.op === "and") return ((e as any).args as Expr[]).flatMap(equalityConditions);
  if (e.op === "eq") {
    const [a, b] = (e as any).args as Expr[];
    if (a!.op === "field" && b!.op === "lit") return [[(a as any).path, (b as any).value]];
    if (b!.op === "field" && a!.op === "lit") return [[(b as any).path, (a as any).value]];
  }
  return [];
}

/** The fields an expression compares in a way an index may look up. Not those in a neq, a not or arithmetic. */
function comparedFields(e: Expr): string[] {
  if (e.op === "field") return [(e as any).path];
  if (["and", "or", "eq", "lt", "lte", "gt", "gte"].includes(e.op)) return ((e as any).args as Expr[]).flatMap(comparedFields);
  return [];
}

/** The conditions an expression joins with "and", at its top level. */
const conditionsIn = (e: Expr): Expr[] => (e.op === "and" ? ((e as any).args as Expr[]).flatMap(conditionsIn) : [e]);

const FLIPPED = { eq: "eq", gt: "lt", gte: "lte", lt: "gt", lte: "gte" } as const;

/** `field <op> value`, either way round, as the condition .withIndex() would have made of it. */
function asCond(e: Expr): Cond[] {
  if (!(e.op in FLIPPED)) return [];
  const op = e.op as Cond["op"];
  const [a, b] = (e as any).args as [any, any];
  if (a.op === "field" && b.op === "lit") return [{ field: a.path, op, value: b.value }];
  return b.op === "field" && a.op === "lit" ? [{ field: b.path, op: FLIPPED[op], value: a.value }] : [];
}

// ---- Cursors ----

/** A cursor is the key of a page's last row. Fields that row lacks (undefined) are listed by position in an extra last entry. */
function encodeCursor(key: unknown[]): string {
  const missing = key.flatMap((v, i) => (v === undefined ? [i] : []));
  return Buffer.from(JSON.stringify(missing.length ? [...key, missing] : key)).toString("base64url");
}

function decodeCursor(cursor: string): unknown[] {
  try {
    const key = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (Array.isArray(key)) {
      const missing = key.at(-1); // the last entry of a key itself is an id or a position, never an array
      return Array.isArray(missing) ? key.slice(0, -1).map((v, i) => (missing.includes(i) ? undefined : v)) : key;
    }
  } catch {}
  throw new OnebaseError(`Invalid pagination cursor. Pass null for the first page, then the continueCursor you got back.`);
}

// ---- Search ----

/** Search queries return at most this many results, like Convex. */
export const MAX_SEARCH_RESULTS = 1024;
/** Most documents one .paginate() page returns. */
export const MAX_PAGE_SIZE = 8192;
/**
 * How many documents a loop over a query reads first, and how many times more with each step after that. Every step has to
 * pass those before it, so there are few: three reach the default read limit.
 */
const FIRST_STEP = 256;
const STEP_GROWTH = 32;

export const searchIndexName = (table: string, index: string) => indexIdent("sx", table, index);
const searchFiltersName = (table: string, index: string) => indexIdent("sf", table, index);

/**
 * Whether a search index's filter values get an index of their own. Reading them from a document means
 * parsing all of it, which takes about 0.1 ms with an embedding inside, for every document that matches.
 * Small documents gain little and would pay for it on every write.
 */
const indexesFilters = (d: Dialect, tableDef: any, index: SearchIndexDef) =>
  Boolean(d.searchFilters && index.filterFields.length && tableDef?.vectorIndexes?.length);

/** Words in a search string (letters, digits and combining marks), at most 16. */
export function searchTerms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).slice(0, 16);
}

/** Search results are ordered by relevance, so their cursors are positions in that order. */
function searchOffset(cursor: string): number {
  const key = decodeCursor(cursor);
  if (key[0] !== "search" || !Number.isInteger(key[1])) throw new OnebaseError("This cursor belongs to a different query.");
  return key[1] as number;
}

// ---- Vector search ----

/** Vector searches return 10 results unless asked for more, and at most 256, like Convex. */
export const DEFAULT_VECTOR_RESULTS = 10;
export const MAX_VECTOR_RESULTS = 256;

export const vectorIndexName = (table: string, index: string) => indexIdent("vx", table, index);

export type VectorSearchQuery = { vector: unknown; limit?: unknown; filter?: (q: any) => unknown };
type VectorFilter = { __vectorFilter: true; op: "eq"; field: string; value: unknown } | { __vectorFilter: true; op: "or"; args: VectorFilter[] };

const isVectorFilter = (x: unknown): x is VectorFilter => isBuilt(x) && (x as any).__vectorFilter === true;

/** The vector a document holds for `index`: null when the field is missing, an error when it isn't `dimensions` numbers. */
function documentVector(index: VectorIndexDef, table: string, doc: Record<string, unknown>): number[] | null {
  const value = getPath(doc, index.vectorField);
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length !== index.dimensions || value.some((x) => typeof x !== "number")) {
    throw new OnebaseError(
      `"${table}".${index.vectorField} must be an array of ${index.dimensions} numbers for vector index "${index.name}", ` +
        `got ${Array.isArray(value) ? `an array of ${value.length}` : describeValue(value)}.`,
    );
  }
  return value as number[];
}

/** The same, but null when it isn't. */
function fittingVector(index: VectorIndexDef, doc: Record<string, unknown>): number[] | null {
  const value = getPath(doc, index.vectorField);
  return Array.isArray(value) && value.length === index.dimensions && value.every((x) => typeof x === "number") ? value : null;
}

// ---- Queries ----

type Cond = { field: string; op: "eq" | "gt" | "gte" | "lt" | "lte"; value: unknown };
type Search = { index: SearchIndexDef; text: string; eq: Cond[] };
const COND_SQL = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" };

function condSql(d: Dialect, cond: Cond, params: unknown[]): string {
  const kind = systemKind(cond.field) ?? "json";
  const col = d.field(cond.field);
  if (cond.op === "eq" && (cond.value === null || cond.value === undefined)) return d.isNull(col, kind);
  params.push(d.encode(cond.value, kind));
  return `${col} ${COND_SQL[cond.op]} ${d.placeholder(kind)}`;
}

type Key = { sql: string; kind: ValueKind; field?: string };
/** `fixed`: how many of the leading keys have one value in all these rows. */
type Part = { sql: string; params: unknown[]; fixed?: number };
/** An index a query could read, and the conditions on `fields` that say which part of it. In `order` if creation time is next. */
type Way = Part & { index: string; fields: string[]; order: boolean };

const allOf = (...parts: Part[]): Part => ({
  sql: parts.map((p) => p.sql).filter(Boolean).join(" AND "),
  params: parts.flatMap((p) => p.params),
});

/** Up to this part of a table is few documents: an index that finds more isn't sure to be the best way. */
const FEW = 0.05;
/** How many times more documents another index has to have for Postgres not to be offered it. */
const MANY_TIMES = 4;
/** A query that was to find few documents and took longer than this may have found many. */
const SLOW_MS = 5;

/** Postgres reads at most this many stretches of an index apart: each may read a whole page, and takes time to plan. */
const MAX_APART = 16;

/**
 * q.eq(field, null) finds both a missing field and a stored null. For Postgres that's an OR, for which it reads every match and
 * sorts them, but each of the two alone is in index order. So this returns every way to pick one of the two for each such
 * field: maps from the condition for both to the one for the pick.
 */
function nullsApart(d: Dialect, conds: Cond[]): Map<string, string>[] {
  let picks = [new Map<string, string>()];
  for (const { field, op, value } of conds) {
    if (op !== "eq" || (value !== null && value !== undefined) || systemKind(field)) continue;
    const col = d.field(field);
    const both = d.isNull(col, "json");
    picks = picks.flatMap((pick) => [`${col} IS NULL`, `${col} = 'null'::jsonb`].map((one) => new Map(pick).set(both, one)));
  }
  return picks;
}

/**
 * Conditions for the rows on one side of `key` in index order; each row meets at most one of them.
 * Usually that's a single row comparison, which reads the index from that key. But comparing with
 * NULL is never true, so rows and keys with a missing field need conditions of their own.
 */
function rowsBeyond(d: Dialect, keys: Key[], key: unknown[], op: "<" | "<=" | ">" | ">="): Part[] {
  const isNull = (i: number) => key[i] === undefined || (key[i] === null && d.jsonNullIsNull);
  const value = (i: number) => d.encode(key[i], keys[i]!.kind);
  const nullsBeyond = d.nullsFirst === op.startsWith("<");
  const parts: Part[] = [];
  let same: Part = { sql: "", params: [] }; // rows equal to the key in every field so far
  for (let i = 0; i < keys.length; i++) {
    let end = i;
    while (end < keys.length && !isNull(end)) end++;
    if (end > i && keys[i]!.kind === "ct") {
      parts.push(allOf(same, besideCreation(d, op, value(i), value(i + 1))));
    } else if (end > i) {
      const run = keys.slice(i, end);
      const sql = `(${run.map((k) => k.sql).join(", ")}) ${end === keys.length ? op : op[0]} (${run.map((k) => d.placeholder(k.kind)).join(", ")})`;
      parts.push(allOf(same, { sql, params: run.map((_, j) => value(i + j)) }));
    }
    for (; i < end; i++) {
      const k = keys[i]!;
      if (nullsBeyond && k.kind === "json") parts.push(allOf(same, { sql: `${k.sql} IS NULL`, params: [] }));
      same = allOf(same, { sql: `${k.sql} = ${d.placeholder(k.kind)}`, params: [value(i)] });
    }
    if (i < keys.length) {
      if (!nullsBeyond) parts.push(allOf(same, { sql: `${keys[i]!.sql} IS NOT NULL`, params: [] }));
      same = allOf(same, { sql: `${keys[i]!.sql} IS NULL`, params: [] });
    }
  }
  return parts;
}

/**
 * The rows after one key, up to and including another, or both, as stretches of the index in the order
 * they're read. SQLite can't seek with a row comparison that starts with an expression: it reads the index
 * from its start. In each of these, every field but the last is fixed, so it starts at the right place.
 * `bounded`: the query bounds the first field, which rules out a missing one.
 */
function indexStretches(d: Dialect, keys: Key[], asc: boolean, after?: unknown[], until?: unknown[], bounded = false): Part[] {
  const last = keys.length - 2; // creation time and id come last, and seek as a pair
  const [past, short] = asc ? [">", "<"] : ["<", ">"];
  const value = (key: unknown[], i: number) => d.encode(key[i], keys[i]!.kind) ?? null;
  const at = (key: unknown[], i: number, op: string): Part => ({ sql: `${keys[i]!.sql} ${op} ${d.placeholder(keys[i]!.kind)}`, params: [value(key, i)] });
  const missing = (i: number): Part => ({ sql: `${keys[i]!.sql} IS NULL`, params: [], fixed: 1 });
  // Every value sorts after minus infinity; with IS NOT NULL SQLite would read through the missing ones.
  const present = (i: number): Part => ({ sql: `${keys[i]!.sql} >= -9e999`, params: [] });
  /** Rows equal to the key in its first `n` fields. */
  const same = (key: unknown[], n: number) => allOf(...keys.slice(0, n).map((_, i) => (value(key, i) === null ? missing(i) : at(key, i, "="))));
  const pair = (key: unknown[], op: string): Part => ({
    sql: `(${keys[last]!.sql}, ${keys[last + 1]!.sql}) ${op} (?, ?)`,
    params: [value(key, last), value(key, last + 1)],
  });
  /** Rows equal to the key in its first `n` fields that also meet `rest`. */
  const within = (key: unknown[], n: number, ...rest: Part[]): Part => ({ ...allOf(same(key, n), ...rest), fixed: n + (rest[0]?.fixed ?? 0) });
  // An ascending index starts with the rows that lack the field.
  const lacking = (i: number) => (keys[i]!.kind !== "json" || (i === 0 && bounded) ? [] : [missing(i)]);
  const start = (key: unknown[], from: number) => {
    const parts = [within(key, last, pair(key, past))];
    for (let i = last - 1; i >= from; i--) {
      const rest = value(key, i) === null ? (asc ? [present(i)] : []) : [at(key, i, past), ...(asc ? [] : lacking(i))];
      parts.push(...rest.map((r) => within(key, i, r)));
    }
    return parts;
  };
  const end = (key: unknown[], from: number) => {
    const parts: Part[] = [];
    for (let i = from; i < last; i++) {
      const rest = value(key, i) === null ? (asc ? [] : [present(i)]) : [...(asc ? lacking(i) : []), at(key, i, short)];
      parts.push(...rest.map((r) => within(key, i, r)));
    }
    return [...parts, within(key, last, pair(key, `${short}=`))];
  };
  if (!after || !until) return after ? start(after, 0) : until ? end(until, 0) : [];
  // Between two keys, the fields they share are fixed.
  let shared = 0;
  while (shared < last && value(after, shared) === value(until, shared)) shared++;
  if (shared === last) return [within(after, last, pair(after, past), pair(until, `${short}=`))];
  const [a, b] = [value(after, shared), value(until, shared)];
  const ordered = d.compare(a, b, keys[shared]!.kind) ?? 0;
  if (asc ? ordered > 0 : ordered < 0) return [{ sql: "0", params: [] }]; // the end comes first: no rows
  const between = within(after, shared, ...(a === null ? [] : [at(after, shared, past)]), ...(b === null ? [] : [at(until, shared, short)]));
  return [...start(after, shared + 1), between, ...end(until, shared + 1)];
}

/** The ways worth looking at, first the one to read in the order asked for. `sure` if the planner knows no other. */
type Ways = { ways: Way[]; sure: boolean };

type Query = Parameters<Choose>[0];

/** A statement named an index that a deploy has dropped since. */
const indexGone = (err: unknown) => /no such index|no query solution/.test(err instanceof Error ? err.message : "");

/** Where to look for part of the matches: the first `limit` of them among `count` documents in order, from the `skip`th on. */
type Page = { limit: number; within: (query: Query, skip: number, count: number, limit: number) => Row[] };

/** How much further ahead of the documents read the indexes are looked at, shared among them. */
const AHEAD = 8;

/**
 * Finds a shorter way for `sql`, which took SQLite `ms` before, reading `planned`. Its planner goes by what a value has on
 * average: for a "failed" job and a "done" one alike, and it may take the whole table for less than either. This looks at
 * the values asked for: is there a 100th entry? Then a 200th, and so on, until one index has none. Finding that out takes a
 * small part of the time of reading as many documents. For a page of the matches, reading in order may fill it long before
 * that, so documents are read in between, a few more each time. Null, for the planner's way: if that's about as short, or
 * no other turned up in a small part of `ms`.
 */
function shorterWay(d: Dialect, waysToRead: () => Ways | null, sql: string, params: unknown[], page: ((way: Way) => Page) | null, byTime: boolean): Choose {
  return (query, { ms, index: planned }) => {
    const started = unguardedNow();
    const { ways, sure } = waysToRead() ?? { ways: [], sure: false };
    if (!ways.some((w) => w.index !== planned)) return null;
    const from = (way: Way) => `FROM documents ${d.indexedBy!(way.index)}`;
    const ends = (way: Way, at: number) => !query(`SELECT 1 ${from(way)} WHERE ${way.sql} LIMIT 1 OFFSET ?`, [...way.params, at]).length;
    const usual = ways.find((w) => w.index === planned);
    // Read for a page: the planner's way if it's in the order asked for, which costs nothing if it fills the page.
    const own = byTime && usual?.order ? usual : ways[0]!;
    const inOrder = page && page(own);
    // The planner's way wins a tie. When it's all documents either way, those of an index that conditions look up are quicker
    // to sort than to read in another's order.
    const last = !own.fields.length && (inOrder || !own.order) ? own : undefined;
    const inTurn = [...new Set([...(usual ? [usual] : []), ...ways.filter((w) => w !== last), ...ways])];
    // Documents that take a quarter of `ms` at most, wherever in the file they are.
    const worthwhile = Math.max(100, Math.floor(ms * 250));
    const found: Row[] = [];
    let skip = 0;
    let gained = 0;
    try {
      for (let most = inOrder ? Math.min(100, 2 * (inOrder.limit + 10)) : 100; ; most *= inOrder ? 4 : 2) {
        // Looking further ahead costs less than reading documents for nothing. Needless if the next ones should fill the page.
        const ahead = Math.min(worthwhile, skip ? Math.ceil(most * Math.max(1, AHEAD / ways.length)) : most);
        let short = inOrder && gained * 3 >= inOrder.limit - found.length ? undefined : inTurn.find((w) => ends(w, ahead));
        if (short && usual && short !== usual && ends(usual, 2 * ahead)) short = usual;
        if (short && !(skip && short === own)) return short === usual ? null : { rows: query(sql.replace("FROM documents", () => from(short)), params) };
        if (!sure || (!inOrder && ahead === worthwhile)) return null;
        if (inOrder && most >= inOrder.limit) {
          const rows = inOrder.within(query, skip, short ? -1 : most - skip, inOrder.limit - found.length);
          found.push(...rows);
          if (short || found.length >= inOrder.limit) return { rows: found, usual: own === usual };
          gained = rows.length;
          skip = most;
        }
        // The next round takes about four times as long as all before it.
        if (unguardedNow() - started > ms / 32) return null;
      }
    } catch (err) {
      if (!indexGone(err)) throw err;
      return null;
    }
  };
}

class QueryImpl {
  private indexName: string | null = null;
  private indexFields: string[] = [];
  private rangeConds: Cond[] = [];
  private filters: Expr[] = [];
  private direction: "asc" | "desc" = "asc";
  private search: Search | null = null;

  constructor(
    private readonly db: DatabaseImpl,
    private readonly table: string,
    /** Order by this field, indexed or not (queryBy). Pages are then counted from the start, like a search's. */
    private readonly sortField?: string,
  ) {
    if (sortField) this.indexFields = [sortField];
  }

  withIndex(indexName: string, range?: (q: any) => unknown) {
    if (this.indexName) throw new OnebaseError(`.withIndex() can only be called once per query.`);
    if (this.search) throw new OnebaseError(`A query can use .withSearchIndex() or .withIndex(), not both.`);
    const fields = this.db.indexFields(this.table, indexName);
    this.indexName = indexName;
    this.indexFields = fields;
    if (range) {
      const conds: Cond[] = [];
      const b: any = {};
      for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
        b[op] = (field: string, value: unknown) => {
          conds.push({ field, op, value: wellFormed(value) });
          return b;
        };
      }
      range(b);
      this.checkRange(conds);
      this.rangeConds = conds;
    }
    return this;
  }

  private checkRange(conds: Cond[]) {
    // Like Convex, every index ends with _creationTime, so it can follow the declared fields.
    const fields = this.indexFields.at(-1) === "_creationTime" ? this.indexFields : [...this.indexFields, "_creationTime"];
    const where = `index "${this.indexName}" on "${this.table}" (fields: ${fields.join(", ")})`;
    let pos = 0;
    let i = 0;
    for (; i < conds.length && conds[i]!.op === "eq"; i++, pos++) {
      const cond = conds[i]!;
      if (cond.field !== fields[pos]) {
        throw new OnebaseError(
          fields.includes(cond.field)
            ? `.eq("${cond.field}") is out of order for ${where}. Call .eq() on fields in index order: ${fields.join(" → ")}.`
            : `"${cond.field}" is not part of ${where}. Use .filter() for other fields, or add it to the index.`,
        );
      }
    }
    for (; i < conds.length; i++) {
      const cond = conds[i]!;
      if (cond.op === "eq") {
        throw new OnebaseError(`.eq("${cond.field}") must come before range conditions (gt/gte/lt/lte) for ${where}.`);
      }
      if (cond.field !== fields[pos]) {
        throw new OnebaseError(
          `Range condition on "${cond.field}" is not allowed for ${where}. ` +
            `After the .eq() conditions, only "${fields[pos] ?? "(no more fields)"}" can have gt/gte/lt/lte. Use .filter() otherwise.`,
        );
      }
    }
    const lower = conds.filter((c) => c.op === "gt" || c.op === "gte").length;
    const upper = conds.filter((c) => c.op === "lt" || c.op === "lte").length;
    if (lower > 1 || upper > 1) {
      throw new OnebaseError(`Use at most one lower bound (gt/gte) and one upper bound (lt/lte) for ${where}.`);
    }
  }

  withSearchIndex(indexName: string, build: (q: any) => unknown) {
    if (this.indexName || this.search) throw new OnebaseError(`A query can use .withSearchIndex() or .withIndex() once, not both.`);
    const index = this.db.searchIndex(this.table, indexName);
    const where = `search index "${indexName}" on "${this.table}"`;
    let text: string | null = null;
    const eq: Cond[] = [];
    const finalizer = {
      __searchFilter: true,
      eq: (field: string, value: unknown) => {
        if (!index.filterFields.includes(field)) {
          throw new OnebaseError(
            `"${field}" isn't a filter field of ${where} (filterFields: ${index.filterFields.join(", ") || "none"}). ` +
              `Add it to filterFields in schema.ts, or use .filter() after .withSearchIndex().`,
          );
        }
        eq.push({ field, op: "eq", value: wellFormed(value) });
        return finalizer;
      },
    };
    const result = build({
      search: (field: string, query: unknown) => {
        if (text !== null) throw new OnebaseError(`Call q.search() once per .withSearchIndex().`);
        if (field !== index.searchField) throw new OnebaseError(`${where} searches "${index.searchField}", not "${field}".`);
        if (typeof query !== "string") throw new OnebaseError(`q.search("${field}", text) needs a string, got ${describeValue(query)}.`);
        text = query;
        return finalizer;
      },
    });
    if (text === null || result !== finalizer) {
      throw new OnebaseError(`.withSearchIndex("${indexName}", (q) => q.search("${index.searchField}", text)) must return q.search(...).`);
    }
    this.search = { index, text, eq };
    return this;
  }

  fullTableScan() {
    return this;
  }

  order(direction: "asc" | "desc") {
    if (this.search) throw new OnebaseError(`Search results are ordered by relevance; .order() can't be used with .withSearchIndex().`);
    if (direction !== "asc" && direction !== "desc") {
      throw new OnebaseError(`.order() takes "asc" or "desc", got ${describeValue(direction)}.`);
    }
    this.direction = direction;
    return this;
  }

  filter(predicate: unknown) {
    if (typeof predicate === "function") {
      const result = predicate(filterBuilder);
      if (!isBuilt(result) || !(result as any).__expr) {
        throw new OnebaseError(
          `.filter() callback must return a q expression, e.g. .filter(q => q.eq(q.field("done"), false)).\n` +
            `It receives a filter builder, not a document. For plain JS filtering use (await query.collect()).filter(doc => ...), ` +
            `or the shorthand .filter({ done: false }).`,
        );
      }
      this.filters.push(result as Expr);
    } else if (isPlainObject(predicate)) {
      const parts = Object.entries(predicate)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => filterBuilder.eq(filterBuilder.field(k), v));
      if (parts.length) this.filters.push(filterBuilder.and(...parts));
    } else {
      throw new OnebaseError(`.filter() takes a callback (q => q.eq(...)) or an object ({ field: value }).`);
    }
    return this;
  }

  /** Ordering key: the index fields, then creation time, then id as a tiebreaker. */
  private keys(): Key[] {
    const d = this.db.dialect;
    const fields = this.indexFields.filter((f) => f !== "_creationTime");
    return [...fields.map((f) => ({ sql: d.field(f), kind: (systemKind(f) ?? "json") as ValueKind, field: f })), { sql: "ct", kind: "ct" as ValueKind }, { sql: "id", kind: "id" as ValueKind }];
  }

  private condSql(cond: Cond, params: unknown[]): string {
    return condSql(this.db.dialect, cond, params);
  }

  /**
   * To read a whole range with one end, like q.gt("score", 5), Postgres may read the table instead: it has no statistics for
   * an index of one table's documents, and guesses that a third of them match. Of a range with two ends it expects 0.5%, and
   * reads the index. So this gives it the other one: the last value in the index, which nothing in the range can be beyond.
   */
  private otherEnd(): string[] {
    const { dialect: d } = this.db;
    const [cond, ...more] = this.rangeConds;
    if (d.name !== "postgres" || !cond || more.length || cond.op === "eq" || systemKind(cond.field)) return [];
    // For this much, reading the table is as good or better.
    if ((d.indexStats?.part(indexIdent("cl", this.table, this.indexName!), cond.field, [cond]) ?? 0) > 0.07) return [];
    const col = d.field(cond.field);
    const [op, dir] = cond.op.startsWith("g") ? ["<=", "DESC"] : [">=", "ASC"];
    return [`${col} ${op} (SELECT ${col} FROM documents WHERE tbl = ${tableLiteral(this.table)} AND ${col} IS NOT NULL ORDER BY ${col} ${dir} LIMIT 1)`];
  }

  /**
   * For Postgres, which can't tell what a condition leaves (see index-stats.ts): the fields whose .filter() it shouldn't look
   * up in an index of theirs. That's when .withIndex() finds few documents, and those indexes have many times more to go
   * through. Null when that isn't certain for every index it could take: then it decides alone. `most`: with more documents
   * than that, it wouldn't have been so.
   */
  private filtersAside(): { fields: Set<string>; index: string; most: number } | null {
    const { indexStats: stats } = this.db.dialect;
    if (!stats || !this.indexName || !this.rangeConds.length || !this.filters.length || this.sortField) return null;
    const conditions = this.filters.flatMap(conditionsIn);
    const conds = [...this.rangeConds, ...conditions.flatMap(asCond)];
    const others = this.db.indexesOf(this.table).filter((i) => i.name !== this.indexName && !this.rangeConds.some((c) => c.field === i.fields[0]));
    const leads = (f: string) => systemKind(f) !== null || others.some((i) => i.fields[0] === f);
    if (!conditions.flatMap(comparedFields).some(leads)) return null;
    if (conds.some((c) => systemKind(c.field)) || conditions.some((e) => !asCond(e).length && comparedFields(e).some(leads))) return null;
    /** The part of an index that these conditions, on its first fields, leave to go through. */
    const part = (name: string, fields: string[], conds: Cond[]) => {
      let left = 1;
      for (const field of fields) {
        const on = conds.filter((c) => c.field === field);
        if (!on.length) break;
        const met = stats.part(indexIdent("cl", this.table, name), field, on);
        if (met === null) return null;
        left *= met;
        if (!on.some((c) => c.op === "eq")) break;
      }
      return left;
    };
    const own = part(this.indexName, this.indexFields, this.rangeConds);
    if (own === null || own > FEW) return null;
    const aside = new Set<string>();
    const keep = new Set<string>();
    let most = FEW;
    for (const { name, fields } of others) {
      if (!conds.some((c) => c.field === fields[0])) continue;
      const left = part(name, fields, conds);
      if (left === null) return null;
      if (left < own * MANY_TIMES) keep.add(fields[0]!);
      else {
        aside.add(fields[0]!);
        most = Math.min(most, left / MANY_TIMES);
      }
    }
    for (const field of keep) aside.delete(field);
    const index = indexIdent("cl", this.table, this.indexName);
    most = Math.ceil(most * stats.rows(index, this.indexFields[0]!));
    return aside.size && !stats.wrong(index, this.rangeConds, most) ? { fields: aside, index, most } : null;
  }

  /** After a query that took long: has Postgres count, in the background, whether .withIndex() finds as few documents as it should. */
  private checkFound({ index, most }: { index: string; most: number }) {
    const params: unknown[] = [];
    const conds = [`tbl = ${tableLiteral(this.table)}`, ...this.rangeConds.map((c) => this.condSql(c, params)), ...this.otherEnd()];
    const sql = `SELECT COUNT(*) AS n FROM (SELECT 1 FROM documents WHERE ${conds.join(" AND ")} LIMIT ${most + 1}) AS found`;
    this.db.dialect.indexStats!.check(index, this.rangeConds, most, async (tx) => Number((await tx.all(sql, params))[0]!.n));
  }

  /** `skip`: leaves out as many documents from the start, instead of those up to a cursor. `later`: more of a query that ran already. */
  private async run(opts: { limit?: number; cursor?: string | null; endCursor?: string | null; skip?: number; later?: boolean }) {
    if (this.search) return this.runSearch(this.search, opts);
    const d = this.db.dialect;
    const asc = this.direction === "asc";
    const params: unknown[] = [];
    const where = [`tbl = ${tableLiteral(this.table)}`];
    for (const cond of this.rangeConds) {
      // SQLite seeks with one bound on each side. Where a cursor is the nearer one, the + leaves it the only choice.
      const cursor = cond.op !== "eq" && (cond.op.startsWith("g") === asc ? opts.cursor : opts.endCursor);
      where.push(`${cursor && d.name === "sqlite" ? "+" : ""}${this.condSql(cond, params)}`);
    }
    if (opts.limit === undefined) where.push(...this.otherEnd());
    const compiler = new ExprCompiler(d, params);
    const aside = this.filtersAside();
    for (const f of this.filters) {
      if (!aside) where.push(compiler.bool(f));
      // Written like this, Postgres can't look it up in an index.
      else for (const e of conditionsIn(f)) where.push(aside.fields.has(asCond(e)[0]?.field ?? "") ? `COALESCE(${compiler.bool(e)}, FALSE)` : compiler.bool(e));
    }

    const keys = this.keys().map((k, i) => ({ ...k, alias: `k${i}` }));
    // On Postgres, keyAt() finds these in the document. As columns, it would unpack every large document that matches for them
    // before it sorts, also those past the LIMIT. Only where the parts of a UNION ALL are sorted by them they have to be columns.
    const inDoc = (k: Key) => d.name === "postgres" && k.kind === "json";
    const columns = (of: typeof keys) => of.map((k) => `${k.sql} AS ${k.alias}`).join(", ");
    const select = columns(keys.filter((k) => !inDoc(k)));
    // A field pinned by q.eq() is the same in every row, so it can't change the order; leaving it
    // out lets the planner read the index in order (with it SQLite sorts the rows instead).
    const pinned = new Set(this.rangeConds.filter((c) => c.op === "eq").map((c) => c.field));
    const ordering = keys.filter((k) => !(k.field && pinned.has(k.field)));
    const shared = [...params];
    /** A cursor's values for the fields in `ordering`. */
    const position = (cursor: string) => {
      const key = decodeCursor(cursor);
      if (key.length !== keys.length || key[0] === "search" || keys.some((k, i) => k.kind !== "json" && (key[i] ?? null) === null)) {
        throw new OnebaseError("This cursor belongs to a different query.");
      }
      return orderingKey(key);
    };
    const orderingKey = (key: unknown[]) => key.filter((_, i) => ordering.includes(keys[i]!));
    // A field sort may have no index to seek in, so its pages skip rows instead.
    const skip = opts.skip ?? (this.sortField && opts.cursor ? searchOffset(opts.cursor) : 0);
    const after = opts.cursor && !this.sortField ? position(opts.cursor) : undefined;
    const until = opts.endCursor ? position(opts.endCursor) : undefined;
    let ranges: Part[];
    if (d.name === "sqlite") {
      ranges = indexStretches(d, ordering, asc, after, until, this.rangeConds.some((c) => c.op !== "eq" && c.field === ordering[0]!.field));
    } else {
      ranges = after ? rowsBeyond(d, ordering, after, asc ? ">" : "<") : [];
      if (until) {
        const ends = rowsBeyond(d, ordering, until, asc ? "<=" : ">=");
        ranges = ranges.length ? ranges.flatMap((r) => ends.map((e) => allOf(r, e))) : ends;
      }
    }

    // Never load more than the call may still read: one row past that is enough to know it's over.
    const left = this.db.budget?.readsLeft() ?? Infinity;
    const limit = opts.limit !== undefined && opts.limit <= left ? opts.limit : left === Infinity ? opts.limit : left + 1;
    const dir = asc ? "ASC" : "DESC";
    const inOrder = (by: "sql" | "alias", fixed = 0) => ` ORDER BY ${ordering.slice(fixed).map((k) => `${k[by]} ${dir}`).join(", ")}`;
    const sorted = (by: "sql" | "alias", fixed = 0) =>
      `${inOrder(by, fixed)}${limit === undefined ? "" : ` LIMIT ${Math.floor(limit)}${skip ? ` OFFSET ${skip}` : ""}`}`;
    const rows = (range?: Part, selected = select) =>
      `SELECT id, ct, doc, ${selected} FROM documents WHERE ${[...where, ...(range ? [range.sql] : [])].join(" AND ")}${sorted("sql", range?.fixed)}`;
    let sql: string;
    if (ranges.length > 1 && d.name !== "mysql") {
      const each = [...params];
      params.splice(0, params.length, ...ranges.flatMap((r) => [...each, ...r.params]));
      if (d.name === "postgres") {
        // Given an OR, Postgres reads the index from its start on every page. Read apart, each range starts at its key.
        sql = `SELECT * FROM (${ranges.map((r) => `(${rows(r, columns(keys))})`).join(" UNION ALL ")}) AS ranges${sorted("alias")}`;
      } else {
        // SQLite answers a UNION ALL one part after the other and stops at the LIMIT, so stretches past the end of the
        // page aren't read. The LIMIT in each part keeps its ORDER BY, which SQLite may drop from a subquery without one.
        const most = limit === undefined ? -1 : Math.floor(limit);
        const part = (r: Part) => `SELECT * FROM (${rows(r)}${limit === undefined ? " LIMIT -1" : ""})`;
        sql = `${ranges.map(part).join(" UNION ALL ")} LIMIT ${most}`;
      }
    } else {
      sql = rows(ranges.length > 1 ? { sql: `(${ranges.map((r) => `(${r.sql})`).join(" OR ")})`, params: [] } : ranges[0]);
      params.push(...ranges.flatMap((r) => r.params));
    }
    // Only for a part of the matches: to read them all, one way is as good as the other.
    const picks = d.name === "postgres" && opts.limit !== undefined ? nullsApart(d, this.rangeConds) : [];
    const stretches = ranges.length ? ranges : [{ sql: "", params: [] }];
    if (picks.length > 1 && picks.length * stretches.length <= MAX_APART) {
      // Sorted by every key: Postgres knows that = leaves a field one value, but not that IS NULL does.
      const inOrder = `ORDER BY ${keys.map((k) => `${k.sql} ${dir}`).join(", ")} LIMIT ${Math.floor(limit!)}`;
      const apart = picks.flatMap((pick) =>
        stretches.map((r) => `(SELECT id, ct, doc, ${columns(keys)} FROM documents WHERE ${[...where.map((w) => pick.get(w) ?? w), r.sql].filter(Boolean).join(" AND ")} ${inOrder})`),
      );
      sql = `SELECT * FROM (${apart.join(" UNION ALL ")}) AS ranges${sorted("alias")}`;
      params.splice(0, params.length, ...picks.flatMap(() => stretches.flatMap((r) => [...shared, ...r.params])));
    }

    const index = this.indexToRead(opts.limit !== undefined);
    // A cursor is a place in each of several indexes only in creation order, where the rest is a single stretch. Other pages after
    // the first are left to the planner.
    const several = !index && d.indexedBy && this.filters.length > 0 && !(ranges.length && ordering[0]!.kind !== "ct");
    const inOrderOf = (own: Way): Page => {
      const part = `SELECT id, ct, doc, ${select} FROM documents ${d.indexedBy!(own.index)} WHERE ${own.sql}${inOrder("sql")} LIMIT ? OFFSET ?`;
      const matching = `SELECT * FROM (${part}) WHERE ${where.slice(1).join(" AND ")} LIMIT ?`;
      return { limit: Math.floor(limit!), within: (query, skip, count, most) => query(matching, [...own.params, count, skip, ...shared, most]) };
    };
    const choose = several ? shorterWay(d, () => this.waysToRead(ranges[0]), sql, params, opts.limit === undefined || until ? null : inOrderOf, ordering[0]!.kind === "ct") : undefined;
    // Looked up by a field, the index leaves few documents for the filter: nothing to warn about. Awaited all the same, so
    // that every read takes as many turns: reads side by side end in the order they began.
    await this.db.checkPlan(sql, params, this.table, opts.later || index?.fields.length ? [] : this.filters);
    const began = aside ? unguardedNow() : 0;
    const raw = await this.rows(sql, params, index?.name, choose);
    if (aside && unguardedNow() - began > SLOW_MS) this.checkFound(aside);
    const docs = raw.map((row) => ({ _id: row.id, _creationTime: Number(row.ct), ...d.parseDoc(row.doc) }) as Doc);
    // Only the last row's key is ever needed (for a cursor or the read window), so keys are decoded
    // on demand rather than for every row: a full scan would otherwise build one array per document.
    const keyAt = (i: number): unknown[] => {
      if (this.sortField) return ["search", skip + i + 1];
      return keys.map((k) => {
        if (inDoc(k)) return storedAt(docs[i]!, k.field!);
        const value = raw[i]![k.alias];
        if (k.kind === "ct") return Number(value);
        // Databases sort a missing field apart from a JSON null, but drivers return null for both.
        if (value === null && k.field && getPath(docs[i]!, k.field) !== null) return undefined;
        return d.decode(value, k.kind);
      });
    };
    this.db.budget?.read(docs.length);
    // The scan covered keys after the cursor, up to the end cursor or the last row of a full page.
    const full = opts.limit !== undefined && docs.length > 0 && docs.length === opts.limit;
    this.recordRead({
      keys: ordering.map((k) => k.field ?? (k.kind === "ct" ? "_creationTime" : "_id")),
      after,
      until: until ?? (full && !this.sortField ? orderingKey(keyAt(docs.length - 1)) : undefined),
    });
    return { docs, keyAt };
  }

  /** Runs run()'s SQL, on SQLite reading the index indexToRead() chose, or else a shorter way than the planner's if `choose` finds one. */
  private async rows(sql: string, params: unknown[], index: string | undefined, choose?: Choose) {
    const { dialect: d, tx } = this.db;
    if (d.indexedBy && index) {
      const from = `FROM documents ${d.indexedBy(indexIdent("cl", this.table, index))}`;
      try {
        return await tx.all(sql.replaceAll("FROM documents", () => from), params);
      } catch (err) {
        // A call that was running when a deploy dropped the index: the planner finds another way.
        if (!indexGone(err)) throw err;
      }
    }
    return tx.all(sql, params, choose);
  }

  /**
   * The index to name in SQLite's SQL, and which of its fields the conditions look documents up by.
   * Left alone, SQLite's planner may read the whole table by creation time, even for one document:
   * without a q.eq(), and with one on a field where many documents share a value. Its statistics come
   * from about 1,000 entries of each index, and by those a table can seem smaller than one value.
   * An index whose fields are all pinned by equality, in .withIndex() or .filter(), holds just the
   * documents that match those, in creation order, so reading it is never more work. The planner
   * still decides where it does well, or knows better: in creation order, when another index can look
   * up a field this one can't, and for a filter over the whole table, which may match very little.
   */
  private indexToRead(limited: boolean): { name: string; fields: string[] } | null {
    if (!this.db.dialect.indexedBy || this.sortField) return null;
    const filtered = this.filters.flatMap(comparedFields);
    if (filtered.some((f) => systemKind(f))) return null;
    const asked = new Set([...filtered, ...this.rangeConds.map((c) => c.field)]);
    const pinned = new Set([...this.filters.flatMap(equalityConditions).map(([f]) => f), ...this.rangeConds.filter((c) => c.op === "eq").map((c) => c.field)]);
    // Looked up by: its first fields that are pinned, and the one after them if it has a condition.
    // Every index ends with the creation time, whether it names it or not.
    const indexes = this.db.indexesOf(this.table).map(({ name, fields: declared }) => {
      const fields = declared.at(-1) === "_creationTime" ? declared.slice(0, -1) : declared;
      const end = fields.findIndex((f) => !pinned.has(f));
      return { name, whole: fields.length > 0 && end < 0, fields: end < 0 ? fields : fields.slice(0, asked.has(fields[end]!) ? end + 1 : end) };
    });
    const best = (index: { fields: string[] }) => indexes.every((i) => i.fields.every((f) => index.fields.includes(f)));

    if (this.indexFields.every((f) => f === "_creationTime" || pinned.has(f))) {
      const whole = indexes.find((i) => i.whole && best(i));
      if (whole) return whole;
    }
    const own = indexes.find((i) => i.name === this.indexName);
    if (!own || this.indexFields[0] === "_creationTime") return null;
    if (!this.filters.length) return own;
    return (limited || this.rangeConds.length > 0) && best(own) ? own : null;
  }

  /**
   * Where indexToRead() leaves it open: the indexes that conditions look documents up by, for shorterWay() to choose from.
   * First the one to read in the order asked for: the one .withIndex() named, or one that's in creation order.
   * `sure` is false when the planner may know another way, for a q.or().
   */
  private waysToRead(cursor: Part | undefined): Ways | null {
    const { dialect: d } = this.db;
    if (!d.indexedBy || this.sortField || !this.filters.length) return null;
    const conditions = this.filters.flatMap(conditionsIn);
    const conds = [...this.rangeConds, ...conditions.flatMap(asCond)];
    if (conds.some((c) => c.field === "_id")) return null; // that has an index of its own
    const declared = this.db.indexesOf(this.table);
    const way = (index: string, fields: string[]): Way => {
      const used: Cond[] = [];
      let i = 0;
      for (; i < fields.length; i++) {
        const on = conds.filter((c) => c.field === fields[i]);
        const eq = on.find((c) => c.op === "eq");
        // SQLite looks up by one lower and one upper bound, and nothing after those.
        used.push(...(eq ? [eq] : [on.find((c) => c.op.startsWith("g")), on.find((c) => c.op.startsWith("l"))].filter((c) => c !== undefined)));
        if (!eq) break;
      }
      const order = i >= fields.length - 1;
      const where = [`tbl = ${tableLiteral(this.table)}`];
      const params: unknown[] = [];
      // Before a bound on the creation time: of two on the same side, SQLite looks up by the one it sees first.
      if (order && cursor) {
        where.push(cursor.sql);
        params.push(...cursor.params);
      }
      where.push(...used.map((c) => this.condSql(c, params)));
      return { index, fields: [...new Set(used.map((c) => c.field))], order, sql: where.join(" AND "), params };
    };
    const byTime = way("documents_by_creation_time", ["_creationTime"]);
    const ways = declared.map((i) => way(indexIdent("cl", this.table, i.name), i.fields.at(-1) === "_creationTime" ? i.fields : [...i.fields, "_creationTime"]));
    const named = this.indexFields[0] === "_creationTime" ? undefined : ways[declared.findIndex((i) => i.name === this.indexName)];
    const own = named ?? ways.find((w) => w.order && w.fields.length > 0) ?? byTime;
    // Left out: an index that others look documents up in by the same fields or more. Of equals, one in order stays.
    const others: Way[] = [];
    for (const w of [...ways, byTime].sort((a, b) => Number(b.order) - Number(a.order))) {
      if (w === own || !w.fields.length || [own, ...others].some((o) => w.fields.every((f) => o.fields.includes(f)))) continue;
      others.splice(0, others.length, ...others.filter((o) => !o.fields.every((f) => w.fields.includes(f))), w);
    }
    if (!own.fields.length && !others.length) return null;
    const leads = (f: string) => systemKind(f) || declared.some((i) => i.fields[0] === f);
    return { ways: [own, ...others], sure: !conditions.some((e) => e.op === "or" && comparedFields(e).some(leads)) };
  }

  /** Relevance-ordered search; each row's key is its position, for cursors. */
  private async runSearch(search: Search, opts: { limit?: number; cursor?: string | null; endCursor?: string | null }) {
    const d = this.db.dialect;
    const eq: [string, unknown][] = search.eq.map((c) => [c.field, c.value]);
    for (const f of this.filters) eq.push(...equalityConditions(f));
    // Any write to a matching document can change relevance order, so there's no narrower window.
    this.db.readSet?.ranges.push({ table: this.table, eq });

    const terms = searchTerms(search.text);
    const offset = opts.cursor ? searchOffset(opts.cursor) : 0;
    const end = Math.min(opts.endCursor ? searchOffset(opts.endCursor) : Infinity, MAX_SEARCH_RESULTS);
    const limit = Math.min(opts.limit ?? Infinity, end - offset);
    if (!terms.length || limit <= 0) return { docs: [] as Doc[], keyAt: (i: number): unknown[] => ["search", offset + i + 1] };

    const sql = d.searchSql(searchIndexName(this.table, search.index.name), search.index.searchField);
    const query = d.searchQuery(terms);
    const params: unknown[] = [query];
    const where = [sql.match, `tbl = ${tableLiteral(this.table)}`];
    for (const cond of search.eq) where.push(this.condSql(cond, params));
    const compiler = new ExprCompiler(d, params);
    for (const f of this.filters) where.push(compiler.bool(f));
    if (sql.rankTakesQuery) params.push(query);
    const capped = Math.min(limit, (this.db.budget?.readsLeft() ?? Infinity) + 1);
    const select = (from: string, conds: string[]) =>
      this.db.tx.all(
        `SELECT id, ct, doc FROM ${from} WHERE ${conds.join(" AND ")} ORDER BY ${sql.rank}, ct DESC, id LIMIT ${Math.floor(capped)} OFFSET ${offset}`,
        params,
      );
    const rows = await this.searchRows(search, sql.from, where, select);
    this.db.budget?.read(rows.length);
    return {
      docs: rows.map((row) => ({ _id: row.id, _creationTime: Number(row.ct), ...d.parseDoc(row.doc) }) as Doc),
      keyAt: (i: number): unknown[] => ["search", offset + i + 1],
    };
  }

  /** Runs runSearch()'s SQL, on SQLite reading the values it filters by from their index if there is one. */
  private async searchRows(search: Search, from: string, where: string[], select: (from: string, where: string[]) => ReturnType<Exec["all"]>) {
    const { dialect: d } = this.db;
    if (search.eq.length && this.db.indexesFilters(this.table, search.index)) {
      const named = `JOIN documents ${d.indexedBy!(searchFiltersName(this.table, search.index.name))}`;
      try {
        return await select(from.replace("JOIN documents", () => named), [...where, d.searchFilters!.condition]);
      } catch (err) {
        // As in rows(): a call that was running when a deploy dropped the index.
        if (!/no such index|no query solution/.test(err instanceof Error ? err.message : "")) throw err;
      }
    }
    return select(from, where);
  }

  private recordRead(scanned: { keys: string[]; after?: unknown[]; until?: unknown[] }) {
    if (!this.db.readSet) return;
    const eq: [string, unknown][] = this.rangeConds.filter((c) => c.op === "eq").map((c) => [c.field, c.value]);
    for (const f of this.filters) eq.push(...equalityConditions(f));
    const bounds = this.rangeConds.filter((c) => c.op !== "eq") as NonNullable<ReadRange["bounds"]>;
    this.db.readSet.ranges.push({
      table: this.table,
      eq,
      bounds,
      window: { order: this.direction, ...scanned },
    });
  }

  async collect(): Promise<Doc[]> {
    return (await this.run({})).docs;
  }

  /**
   * How many documents .collect() would return, counted by the database instead of loaded. In everything else it's like
   * .collect(): they count towards the read limit, and the same writes re-run a live query.
   */
  async count(): Promise<number> {
    // A search returns 1,024 documents at most: few enough to load.
    if (this.search || this.sortField) return (await this.collect()).length;
    const { dialect: d, budget } = this.db;
    const params: unknown[] = [];
    const where = [`tbl = ${tableLiteral(this.table)}`, ...this.rangeConds.map((c) => this.condSql(c, params)), ...this.otherEnd()];
    const compiler = new ExprCompiler(d, params);
    // Both as in run(): what Postgres shouldn't look up in an index is written so that it can't, and one more than the call may
    // still read is enough to know it's over.
    const aside = this.filtersAside();
    for (const e of aside ? this.filters.flatMap(conditionsIn) : this.filters) {
      const sql = compiler.bool(e);
      where.push(aside?.fields.has(asCond(e)[0]?.field ?? "") ? `COALESCE(${sql}, FALSE)` : sql);
    }
    const left = budget?.readsLeft() ?? Infinity;
    const matches = `FROM documents WHERE ${where.join(" AND ")}`;
    const sql = left === Infinity ? `SELECT COUNT(*) AS n ${matches}` : `SELECT COUNT(*) AS n FROM (SELECT 1 ${matches} LIMIT ${left + 1}) AS matches`;
    const index = this.indexToRead(false);
    const choose = !index && d.indexedBy && this.filters.length ? shorterWay(d, () => this.waysToRead(undefined), sql, params, null, false) : undefined;
    await this.db.checkPlan(sql, params, this.table, index?.fields.length ? [] : this.filters);
    const began = aside ? unguardedNow() : 0;
    const [row] = await this.rows(sql, params, index?.name, choose);
    if (aside && unguardedNow() - began > SLOW_MS) this.checkFound(aside);
    const n = Number(row!.n);
    budget?.read(n);
    this.recordRead({ keys: [] });
    return n;
  }

  async take(n: number): Promise<Doc[]> {
    if (!Number.isInteger(n) || n < 0) throw new OnebaseError(`.take(n) needs a non-negative integer, got ${describeValue(n)}.`);
    return (await this.run({ limit: n })).docs;
  }

  async first(): Promise<Doc | null> {
    return (await this.run({ limit: 1 })).docs[0] ?? null;
  }

  async unique(): Promise<Doc | null> {
    const rows = (await this.run({ limit: 2 })).docs;
    if (rows.length > 1) {
      throw new OnebaseError(
        `.unique() found more than one "${this.table}" document (e.g. ${rows[0]!._id} and ${rows[1]!._id}). ` +
          `Use .first() if any match is fine.`,
      );
    }
    return rows[0] ?? null;
  }

  async paginate(options: PaginationOptions): Promise<PaginationResult<Doc>> {
    if (!options || typeof options.numItems !== "number") {
      throw new OnebaseError(
        `.paginate() needs { numItems, cursor }. Take it from your args: args: { paginationOpts: paginationOptsValidator }.`,
      );
    }
    if (!Number.isInteger(options.numItems) || options.numItems < 0) {
      throw new OnebaseError(`.paginate() needs numItems to be a non-negative integer, got ${describeValue(options.numItems)}.`);
    }
    // numItems comes from the client: a larger page is cut to MAX_PAGE_SIZE, and the rest follows on the next page.
    const numItems = Math.min(options.numItems, MAX_PAGE_SIZE);
    const cursor = options.cursor || null;
    if (options.endCursor) {
      const { docs } = await this.run({ cursor, endCursor: options.endCursor, limit: MAX_PAGE_SIZE + 1 });
      if (docs.length > MAX_PAGE_SIZE) throw new OnebaseError(`.paginate() page between cursors has more than ${MAX_PAGE_SIZE} documents.`);
      return { page: docs, isDone: false, continueCursor: options.endCursor };
    }
    const { docs, keyAt } = await this.run({ cursor, limit: numItems + 1 });
    const isDone = docs.length <= numItems;
    const page = docs.slice(0, numItems);
    return {
      page,
      isDone,
      continueCursor: page.length ? encodeCursor(keyAt(page.length - 1)) : (cursor ?? ""),
    };
  }

  /**
   * `for await (const doc of query)`. Where it can, it reads more only when the loop asks for more, each time several times as
   * many documents: a loop that ends early leaves the rest unread, and one that doesn't costs about what .collect() does.
   */
  async *[Symbol.asyncIterator]() {
    // Little else in here: whatever this function holds is saved and restored for every document.
    const next = this.steps();
    for (let docs = await next(); docs; docs = await next()) {
      for (const doc of docs) yield doc;
    }
  }

  /** The documents of a loop: each call reads some more, until there are none. */
  private steps(): () => Promise<Doc[] | null> {
    let done = false;
    if (!this.readsInSteps()) {
      return async () => {
        if (done) return null;
        done = true;
        return this.collect();
      };
    }
    // The loop may go on to change this query, or a document it was given: what comes next stays the same.
    const query: QueryImpl = Object.assign(Object.create(QueryImpl.prototype), this, { rangeConds: [...this.rangeConds], filters: [...this.filters] });
    let from: Parameters<QueryImpl["run"]>[0] = {};
    let limit = FIRST_STEP;
    let read = 0;
    return async () => {
      if (done) return null;
      const { docs, keyAt } = await query.run({ ...from, limit });
      read += docs.length;
      done = docs.length < limit;
      // Skipping is quicker than comparing every key with a cursor's, but it runs filters again.
      if (!done) from = query.filters.length ? { later: true, cursor: encodeCursor(keyAt(limit - 1)) } : { later: true, skip: read };
      limit *= STEP_GROWTH;
      return docs;
    };
  }

  /**
   * Whether a loop may read this query in steps: that has to give the documents .collect() would, for about the same work.
   * Only a query has a read set, and it reads one snapshot. In a mutation, later steps would see what the loop itself wrote.
   * With a remote database each step is a trip. A search ranks every match each time. After a filter, a step can only go on
   * from the last document in creation order, and not if another index may answer the filter: every step would sort all matches.
   */
  private readsInSteps(): boolean {
    const { dialect: d, readSet } = this.db;
    if (!readSet || d.name !== "sqlite" || d.remote || this.search || this.sortField) return false;
    if (!this.filters.length) return true;
    const pinned = this.rangeConds.filter((c) => c.op === "eq").map((c) => c.field);
    const byTime = this.indexFields.every((f) => f === "_creationTime" || pinned.includes(f));
    if (!byTime) return false;
    const others = this.db.indexesOf(this.table).filter((i) => i.name !== this.indexName);
    return !this.filters.flatMap(comparedFields).some((f) => systemKind(f) || others.some((i) => i.fields[0] === f));
  }
}

// ---- Database ----

export class DatabaseImpl {
  readonly tx: Exec;
  readonly dialect: Dialect;
  readonly readSet?: ReadSet;
  readonly scope: TableScope;
  readonly budget?: CallBudget;
  private readonly catalog: Catalog | null;
  private readonly writes?: Write[];
  private readonly onWarning?: (message: string) => void;
  private readonly explain?: DbOptions["explain"];
  private readonly nextCreationTime: () => number;

  constructor(private readonly opts: DbOptions) {
    this.tx = opts.tx;
    this.dialect = opts.dialect;
    this.catalog = opts.catalog;
    this.scope = opts.scope ?? TableScope.app;
    this.readSet = opts.readSet;
    this.budget = opts.budget;
    this.writes = opts.writes;
    this.onWarning = opts.onWarning;
    this.explain = opts.explain;
    this.nextCreationTime = opts.nextCreationTime;
    this.warned = opts.warned ?? new Set();
  }

  /** The same transaction, read set and writes, limited to another scope's tables. */
  withScope(scope: TableScope): DatabaseImpl {
    return scope === this.scope ? this : new DatabaseImpl({ ...this.opts, warned: this.warned, scope });
  }

  /** The same database, read set and writes, with its statements sent through `tx`. */
  withTx(tx: Exec): DatabaseImpl {
    return new DatabaseImpl({ ...this.opts, warned: this.warned, tx });
  }

  /** The same transaction, with what it reads filed elsewhere. */
  withReadSet(readSet: ReadSet): DatabaseImpl {
    return new DatabaseImpl({ ...this.opts, warned: this.warned, readSet });
  }

  /** Checks a table name this scope uses and returns its stored name. */
  private checkTable(table: unknown): string {
    if (typeof table !== "string") {
      throw new OnebaseError(`Expected a table name string, got ${describeValue(table)}.`);
    }
    return this.scope.table(table, this.catalog);
  }

  private tableDef(table: string) {
    return this.catalog?.tables[table] as any;
  }

  indexFields(table: string, indexName: string): string[] {
    if (indexName === "by_creation_time") return ["_creationTime"];
    const def = this.tableDef(table);
    const index = def?.indexes.find((i: { name: string }) => i.name === indexName);
    if (!index) {
      const names = ["by_creation_time", ...(def?.indexes.map((i: { name: string }) => i.name) ?? [])].join(", ");
      throw new OnebaseError(
        `Index "${indexName}" doesn't exist on "${table}". Available: ${names}. ` +
          `Add it in schema.ts: defineTable({...}).index("${indexName}", ["field"]).`,
      );
    }
    return index.fields;
  }

  indexesOf(table: string): { name: string; fields: string[] }[] {
    return this.tableDef(table)?.indexes ?? [];
  }

  private readonly warned: Set<string>;

  indexesFilters(table: string, index: SearchIndexDef): boolean {
    return indexesFilters(this.dialect, this.tableDef(table), index);
  }

  searchIndex(table: string, indexName: string): SearchIndexDef {
    const indexes = (this.tableDef(table)?.searchIndexes ?? []) as SearchIndexDef[];
    const index = indexes.find((i) => i.name === indexName);
    if (!index) {
      throw new OnebaseError(
        `Search index "${indexName}" doesn't exist on "${table}". ` +
          (indexes.length
            ? `Available: ${indexes.map((i) => i.name).join(", ")}.`
            : `Add one in schema.ts: defineTable({...}).searchIndex("${indexName}", { searchField: "body" }).`),
      );
    }
    return index;
  }

  vectorIndex(table: string, indexName: unknown): VectorIndexDef {
    const indexes = (this.tableDef(table)?.vectorIndexes ?? []) as VectorIndexDef[];
    const index = indexes.find((i) => i.name === indexName);
    if (!index) {
      throw new OnebaseError(
        `Vector index ${typeof indexName === "string" ? `"${indexName}"` : describeValue(indexName)} doesn't exist on "${table}". ` +
          (indexes.length
            ? `Available: ${indexes.map((i) => i.name).join(", ")}.`
            : `Add one in schema.ts: defineTable({...}).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1536 }).`),
      );
    }
    return index;
  }

  /** Checks the table's vector fields and keeps vector indexes in step with a write (where the database doesn't index documents itself). */
  private async syncVectors(table: string, id: string, doc: Record<string, unknown> | null) {
    const indexes = (this.tableDef(table)?.vectorIndexes ?? []) as VectorIndexDef[];
    const building = this.opts.building?.length ? this.opts.building.filter((b) => b.vector && b.table === table) : [];
    if (!indexes.length && !building.length) return;
    const entries = indexes.map((i) => ({ name: vectorIndexName(table, i.name), vector: doc ? documentVector(i, table, doc) : null }));
    // The running code doesn't know this index, so a vector that doesn't fit it is left out, not an error.
    for (const b of building) entries.push({ name: b.building, vector: doc && fittingVector(b.vector!, doc) });
    await this.dialect.syncVector?.(this.tx, id, entries);
  }

  /**
   * The documents nearest to `query.vector` by cosine similarity, most similar first, as
   * `{ _id, _score }` with `_score` from -1 to 1. Wrapped, because `results` may finish after
   * the transaction: ranking in memory doesn't need it, and other reads can carry on. Or it's
   * `waiting`, to search again in a new transaction after that; never with `now`.
   */
  async vectorSearch(table: unknown, indexName: unknown, query: VectorSearchQuery, now = false): Promise<RankedVectors> {
    const t = this.checkTable(table);
    const index = this.vectorIndex(t, indexName);
    const where = `vector index "${index.name}" on "${t}"`;
    if (!isPlainObject(query)) throw new OnebaseError(`vectorSearch() needs { vector, limit?, filter? }, got ${describeValue(query)}.`);
    const { vector, limit = DEFAULT_VECTOR_RESULTS, filter } = query;
    if (!Array.isArray(vector) || vector.length !== index.dimensions || vector.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
      throw new OnebaseError(
        `${where} needs a vector of ${index.dimensions} numbers, got ${Array.isArray(vector) ? `an array of ${vector.length}` : describeValue(vector)}.`,
      );
    }
    if (!vector.some((x) => x !== 0)) throw new OnebaseError(`vectorSearch() can't rank by a vector of all zeros.`);
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_VECTOR_RESULTS) {
      throw new OnebaseError(`vectorSearch() limit must be a whole number from 1 to ${MAX_VECTOR_RESULTS}, got ${describeValue(limit)}.`);
    }

    const d = this.dialect;
    let match: VectorFilter | null = null;
    if (filter !== undefined) {
      if (typeof filter !== "function") throw new OnebaseError(`vectorSearch() filter must be a callback: filter: (q) => q.eq("field", value).`);
      const builder = {
        eq: (field: string, value: unknown): VectorFilter => {
          if (!index.filterFields.includes(field)) {
            throw new OnebaseError(`"${field}" isn't a filter field of ${where} (filterFields: ${index.filterFields.join(", ") || "none"}). Add it to filterFields in schema.ts.`);
          }
          return mark({ __vectorFilter: true, op: "eq", field, value: wellFormed(value) });
        },
        or: (...args: VectorFilter[]): VectorFilter => {
          if (!args.every(isVectorFilter)) throw new OnebaseError(`q.or() takes q.eq(...) or q.or(...) filters.`);
          return mark({ __vectorFilter: true, op: "or", args });
        },
      };
      const result = filter(builder);
      if (!isVectorFilter(result)) throw new OnebaseError(`vectorSearch() filter must return q.eq(...) or q.or(...).`);
      match = result;
    }
    const ranked = await d.rankVectors?.(this.tx, vectorIndexName(t, index.name), index, vector as number[], limit as number, match, now);
    if (ranked) return ranked;

    const sql = d.vectorSql(vectorIndexName(t, index.name), index);
    const params: unknown[] = [d.encodeVector(vector)];
    const conds = [`tbl = ${tableLiteral(t)}`, ...sql.where];
    if (match) {
      const compile = (f: VectorFilter): string =>
        f.op === "eq"
          ? condSql(d, { field: f.field, op: "eq", value: f.value }, params)
          : f.args.length
            ? `(${f.args.map(compile).join(" OR ")})`
            : d.boolLiteral(false);
      conds.push(compile(match));
    }
    if ("vector" in sql) {
      // No distance function in the database: rank every matching document here.
      const rows = await this.tx.all(`SELECT id, ${sql.vector} AS vec FROM ${sql.from} WHERE ${conds.join(" AND ")}`, params.slice(1));
      const ranked = rows
        .map((row) => {
          const vec = typeof row.vec === "string" ? JSON.parse(row.vec) : row.vec;
          return { _id: row.id as string, distance: cosineDistance(vec, vector as number[]) };
        })
        .sort((a, b) => a.distance - b.distance || (a._id < b._id ? -1 : 1))
        .slice(0, limit as number)
        .map(({ _id, distance }) => ({ _id, _score: 1 - distance }));
      return { results: Promise.resolve(ranked) };
    }
    if (d.scanVectors && !now) {
      const filter = match && { from: sql.from, where: conds.join(" AND "), params: params.slice(1) };
      const scanned = await d.scanVectors(this.tx, { name: vectorIndexName(t, index.name), vector: vector as number[], limit: limit as number, filter });
      if (scanned) return scanned;
    }
    if (match && d.name === "postgres") {
      const any = (f: VectorFilter): { field: string; value: unknown }[] => (f.op === "eq" ? [f] : f.args.flatMap(any));
      const rows = await searchFiltered(this.tx, {
        name: t,
        table: this.tableDef(t),
        index,
        vector: vector as number[],
        limit: limit as number,
        any: any(match),
        filter: { sql: conds.at(-1)!, params: params.slice(1) },
      });
      return { results: Promise.resolve(rows.map((row) => ({ _id: row.id, _score: 1 - Number(row.distance) }))) };
    }
    params.push(params[0]); // the distance again, for ORDER BY
    await d.vectorSetup?.(this.tx, limit as number);
    const rows = await this.tx.all(
      `SELECT id, ${sql.distance} AS distance FROM ${sql.from} WHERE ${conds.join(" AND ")} ORDER BY ${sql.distance}, id LIMIT ${limit as number}`,
      params,
    );
    return { results: Promise.resolve(rows.map((row) => ({ _id: row.id as string, _score: 1 - Number(row.distance) }))) };
  }

  /** Keeps the table's search indexes in step with a write (a no-op where the database indexes documents itself). */
  private async syncSearch(table: string, id: string, doc: Record<string, unknown> | null) {
    const indexes = (this.tableDef(table)?.searchIndexes ?? []) as SearchIndexDef[];
    const building = this.opts.building?.length ? this.opts.building.filter((b) => b.search && b.table === table) : [];
    if ((!indexes.length && !building.length) || !this.dialect.syncSearch) return;
    const entry = (name: string, field: string) => {
      const value = doc ? getPath(doc, field) : undefined;
      return { name, text: typeof value === "string" ? value : null };
    };
    const entries = indexes.map((i) => entry(searchIndexName(table, i.name), i.searchField));
    for (const b of building) entries.push(entry(b.building, b.search!.searchField));
    await this.dialect.syncSearch(this.tx, id, entries);
  }

  /** Warns once per query shape when filters can't use an index. */
  async checkPlan(sql: string, params: unknown[], table: string, filters: Expr[]) {
    if (!this.onWarning || filters.length === 0 || this.warned.has(sql)) return;
    this.warned.add(sql);
    const fields = [...new Set(filters.flatMap(equalityConditions).map(([f]) => f))];
    let indexed: boolean;
    const indexes = (this.tableDef(table)?.indexes ?? []) as { name: string; fields: string[] }[];
    if (this.explain) {
      const plan = await this.explain(this.tx, sql, params);
      const names = indexes.map((i) => indexIdent("cl", table, i.name));
      indexed = plan.some((line) => names.some((n) => line.includes(n)));
    } else {
      // Without a query planner to ask, check whether some index starts with a filtered field.
      indexed = indexes.some((i) => fields.includes(i.fields[0]!));
    }
    if (indexed) return;
    const hint = fields.length
      ? `Add .index("by_${fields.join("_")}", [${fields.map((f) => `"${f}"`).join(", ")}]) to "${table}" in schema.ts and it will be used automatically.`
      : `Consider an index on the fields you filter by.`;
    this.onWarning(`Query on "${table}" reads every document to apply .filter(). ${hint}`);
  }

  private validateDoc(table: string, value: Record<string, unknown>) {
    const tableDef = this.tableDef(table);
    if (!tableDef || !validatesTable(this.catalog!, table)) return;
    const errors = validate(tableDef.validator as AnyValidator, value, "document");
    if (errors.length) {
      throw new OnebaseError(`Invalid "${table}" document:\n  - ${errors.join("\n  - ")}`);
    }
  }

  private prepareValue(table: string, value: unknown, verb: string): Record<string, unknown> {
    if (!isPlainObject(value)) throw new OnebaseError(`db.${verb}() needs an object, got ${describeValue(value)}.`);
    for (const sys of ["_id", "_creationTime"]) {
      if (sys in value && value[sys] !== undefined) {
        throw new OnebaseError(`Don't pass "${sys}" to db.${verb}(); it is set automatically.`);
      }
    }
    checkStorable(value, "document");
    const clean = cleanDocument(value);
    this.validateDoc(table, clean);
    return clean;
  }

  private async loadRaw(id: string): Promise<{ table: string; doc: Doc } | null> {
    const row = await this.tx.get("SELECT id, tbl, ct, doc FROM documents WHERE id = ?", [id]);
    return row && this.rawOf(row);
  }

  private rawOf(row: Row): { table: string; doc: Doc } {
    return { table: row.tbl, doc: { _id: row.id, _creationTime: Number(row.ct), ...this.dialect.parseDoc(row.doc) } };
  }

  private requireId(id: unknown, verb: string): string {
    if (typeof id !== "string" || id.length === 0) {
      throw new OnebaseError(`db.${verb}() needs a document id (string), got ${describeValue(id)}.`);
    }
    return id;
  }

  /**
   * Convex's current form names the table first: db.get("messages", id), db.patch("messages",
   * id, value), db.replace(...), db.delete("messages", id). Both forms work; with a table, an id
   * from another table is an error. Returns the expected stored table (or null) and the rest.
   */
  private tableFirst(args: unknown[], idForm: number, verb: string): { table: string | null; rest: unknown[] } {
    if (args.length <= idForm) return { table: null, rest: args };
    const table = this.checkTable(args[0]);
    const id = args[1];
    if (typeof id === "string" && id && !isIdForTable(id, table)) {
      throw new OnebaseError(`db.${verb}("${args[0]}", id): "${id}" isn't an id for "${args[0]}".`);
    }
    return { table, rest: args.slice(1) };
  }

  // -- DatabaseReader --

  async get(...args: unknown[]): Promise<Doc | null> {
    const { table, rest } = this.tableFirst(args, 1, "get");
    const docId = this.requireId(rest[0], "get");
    this.readSet?.ids.add(docId);
    const raw = await this.loadRaw(docId);
    this.budget?.read(raw ? 1 : 0);
    if (raw && table && raw.table !== table) throw new OnebaseError(`db.get("${args[0]}", id): "${docId}" is a "${raw.table}" document.`);
    return this.owned(raw);
  }

  /** Another component's (or the app's) documents don't exist as far as this scope is concerned. */
  private owned(raw: { table: string; doc: Doc } | null): Doc | null {
    return raw && this.scope.owns(raw.table) ? raw.doc : null;
  }

  /**
   * For built-in auth: a row of `table`, and the user it belongs to as get() gives it, or null.
   * On Postgres that's one trip to the database instead of two. The document's columns keep their names
   * there, so none of `columns` may be called one of those.
   */
  async rowAndUser(table: "_auth_sessions" | "_auth_accounts", columns: string[], where: string, params: unknown[]): Promise<{ row: Row; user: Doc | null } | null> {
    if (this.dialect.name !== "postgres") {
      const row = await this.tx.get(`SELECT ${columns.join(", ")} FROM ${table} WHERE ${where}`, params);
      return row && { row, user: await this.get(row.user_id) };
    }
    const row = await this.tx.get(
      `SELECT d.id, d.tbl, d.ct, d.doc, a.* FROM (SELECT ${columns.join(", ")} FROM ${table} WHERE ${where}) a LEFT JOIN documents d ON d.id = a.user_id`,
      params,
    );
    return row && { row, user: this.owned(row.id === null ? null : this.rawOf(row)) };
  }

  query(table: unknown) {
    return new QueryImpl(this, this.checkTable(table));
  }

  /** A query in the order of any field, indexed or not: without an index it sorts the whole table. For the dashboard. */
  queryBy(table: unknown, field: string) {
    return new QueryImpl(this, this.checkTable(table), field);
  }

  /** Synchronous, like Convex: ids carry a tag for their table. */
  normalizeId(table: string, id: string): string | null {
    return isIdForTable(id, this.checkTable(table)) ? id : null;
  }

  // -- DatabaseWriter --

  async insert(table: unknown, value: unknown): Promise<string> {
    return this.prepareInsert(table, value)();
  }

  /** Checks and serializes a new document now; the function it returns stores it, maybe later. */
  prepareInsert(table: unknown, value: unknown): () => Promise<string> {
    const t = this.checkTable(table);
    const doc = this.prepareValue(t, value, "insert");
    const json = JSON.stringify(doc);
    return () => this.store(t, doc, json);
  }

  private async store(t: string, doc: Record<string, unknown>, json: string): Promise<string> {
    this.budget?.write(t, json);
    const id = newId(t);
    const ct = this.nextCreationTime();
    await this.tx.run(`INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ${this.dialect.docPlaceholder})`, [id, t, ct, json]);
    await this.syncSearch(t, id, doc);
    await this.syncVectors(t, id, doc);
    this.writes?.push({ table: t, id, before: null, after: { _id: id, _creationTime: ct, ...doc } });
    return id;
  }

  private async existing(id: unknown, verb: string, table: string | null = null) {
    const docId = this.requireId(id, verb);
    const raw = await this.loadRaw(docId);
    if (!raw) throw new OnebaseError(`db.${verb}(): document "${docId}" doesn't exist (it may have been deleted).`);
    if (table && raw.table !== table) throw new OnebaseError(`db.${verb}(): "${docId}" is a "${raw.table}" document, not "${table}".`);
    if (!this.scope.owns(raw.table)) {
      const owner = tableMount(raw.table);
      throw new OnebaseError(
        owner
          ? `db.${verb}(): document "${docId}" belongs to component "${owner}"; change it through the component's functions.`
          : `db.${verb}(): document "${docId}" isn't in this component's tables.`,
      );
    }
    return { id: docId, table: raw.table, doc: raw.doc };
  }

  private async writeDoc(table: string, before: Doc, fields: Record<string, unknown>) {
    const json = JSON.stringify(fields);
    this.budget?.write(table, json);
    await this.tx.run(`UPDATE documents SET doc = ${this.dialect.docPlaceholder} WHERE id = ?`, [json, before._id]);
    await this.syncSearch(table, before._id, fields);
    await this.syncVectors(table, before._id, fields);
    this.writes?.push({ table, id: before._id, before, after: { _id: before._id, _creationTime: before._creationTime, ...fields } });
  }

  /** The fields that a patch of `doc` stores. */
  private patched(table: string, doc: Doc, value: unknown) {
    if (!isPlainObject(value)) throw new OnebaseError(`db.patch() needs an object, got ${describeValue(value)}.`);
    const { _id, _creationTime, ...current } = doc;
    for (const sys of ["_id", "_creationTime"] as const) {
      if (value[sys] !== undefined && value[sys] !== doc[sys]) {
        throw new OnebaseError(`db.patch() can't change "${sys}".`);
      }
    }
    const { _id: _a, _creationTime: _b, ...changes } = value;
    const merged: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(changes)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return this.prepareValue(table, merged, "patch");
  }

  /** The fields that `value` in place of `doc` stores. */
  private replaced(table: string, doc: Doc, value: unknown) {
    if (isPlainObject(value)) {
      const { _id, _creationTime, ...rest } = value;
      if (_id !== undefined && _id !== doc._id) throw new OnebaseError(`db.replace() can't change "_id".`);
      value = rest;
    }
    return this.prepareValue(table, value, "replace");
  }

  async patch(...args: unknown[]): Promise<void> {
    const { table: expected, rest } = this.tableFirst(args, 2, "patch");
    const { table, doc } = await this.existing(rest[0], "patch", expected);
    await this.writeDoc(table, doc, this.patched(table, doc, rest[1]));
  }

  /**
   * patch() of a document that holds totals, saying which item came and went (see totals.ts). For
   * several at once it's written once, and told as one write for each, as if they came one by one.
   */
  async patchTotals(id: string, value: unknown, items: ItemChange | ItemChange[]): Promise<void> {
    await this.patch(id, value);
    const write = this.writes?.findLast((w) => w.id === id);
    if (!write) return;
    const [first, ...rest] = Array.isArray(items) ? items : [items];
    write.items = first;
    const { table, before, after } = write;
    for (const more of rest) this.writes!.push({ table, id, before, after, items: more });
  }

  async replace(...args: unknown[]): Promise<void> {
    const { table: expected, rest } = this.tableFirst(args, 2, "replace");
    const { table, doc } = await this.existing(rest[0], "replace", expected);
    await this.writeDoc(table, doc, this.replaced(table, doc, rest[1]));
  }

  async delete(...args: unknown[]): Promise<void> {
    const { table: expected, rest } = this.tableFirst(args, 1, "delete");
    const { id: docId, table, doc } = await this.existing(rest[0], "delete", expected);
    this.budget?.write(table, null);
    await this.tx.run("DELETE FROM documents WHERE id = ?", [docId]);
    await this.syncSearch(table, docId, null);
    await this.syncVectors(table, docId, null);
    this.writes?.push({ table, id: docId, before: doc, after: null });
    if (table === "users") await this.forgetSignIns(docId, doc);
  }

  /**
   * Deleting a user also ends their sign-ins: sessions, agent connections, the accounts that sign in to them (an
   * Apple id, an email) and the sign-in codes and limiter counts that hold their email address.
   */
  private async forgetSignIns(userId: string, doc: Record<string, any>) {
    const sessions = (await this.tx.all("SELECT id FROM _auth_sessions WHERE user_id = ?", [userId])).map((r) => r.id as string);
    await this.tx.run("DELETE FROM _auth_sessions WHERE user_id = ?", [userId]);
    await this.tx.run("DELETE FROM _auth_accounts WHERE user_id = ?", [userId]);
    for (const c of await this.tx.all("SELECT id FROM _mcp_connections WHERE user_id = ?", [userId])) {
      await this.tx.run("DELETE FROM _mcp_tokens WHERE connection_id = ?", [c.id]);
    }
    await this.tx.run("DELETE FROM _mcp_connections WHERE user_id = ?", [userId]);
    await this.tx.run('DELETE FROM _auth_attempts WHERE "key" = ?', [`verify:${userId}`]);
    const email = typeof doc.email === "string" ? doc.email.toLowerCase() : "";
    if (email) {
      for (const purpose of ["verify", "reset", "signin", "known"]) await this.tx.run("DELETE FROM _auth_codes WHERE kind = ?", [`${purpose}:${email}`]);
      const like = `%${email.replace(/[!%_]/g, "!$&")}%`;
      const keys = (await this.tx.all("SELECT \"key\" FROM _auth_attempts WHERE \"key\" LIKE ? ESCAPE '!'", [like])).map((r) => r.key as string);
      for (const key of keys) {
        // password:<email>|<client>, code:<email>|<client>, code:<email>, send:<email>
        const rest = key.slice(key.indexOf(":") + 1);
        if (rest === email || rest.startsWith(`${email}|`)) await this.tx.run('DELETE FROM _auth_attempts WHERE "key" = ?', [key]);
      }
    }
    if (sessions.length) this.opts.revokeSessions?.(sessions);
  }
}

/** A read-only view: what a query's ctx.db exposes. */
export function readerView(db: DatabaseImpl) {
  return {
    get: db.get.bind(db),
    query: db.query.bind(db),
    normalizeId: db.normalizeId.bind(db),
    ...Object.fromEntries(
      ["insert", "patch", "replace", "delete"].map((m) => [
        m,
        () => {
          throw new OnebaseError(`ctx.db.${m}() isn't available in a query. Queries are read-only; move writes into a mutation.`);
        },
      ]),
    ),
  };
}

/** What a mutation's ctx.db exposes: `reads` and `db` are the same database, and each write goes through `turn`. */
export function writerView(reads: DatabaseImpl, db: DatabaseImpl, turn: <T>(write: () => Promise<T>) => Promise<T>) {
  return {
    ...readerView(reads),
    insert: async (table: unknown, value: unknown) => turn(db.prepareInsert(table, value)),
    patch: (...args: unknown[]) => turn(() => db.patch(...args)),
    replace: (...args: unknown[]) => turn(() => db.replace(...args)),
    delete: (...args: unknown[]) => turn(() => db.delete(...args)),
  };
}

/**
 * The newest creation time of any document, 0 when there is none. The creation-time index starts
 * with the table's name, so MAX(ct) alone reads all of it: from a cold disk, seconds for a million
 * documents. This looks up each table's newest instead. Which tables there are comes from the same
 * index, not from the schema: documents of a table that's no longer in the schema count too.
 */
export async function newestCreationTime(tx: Exec, dialect: Dialect): Promise<number> {
  const row = await tx.get(dialect.name === "mysql" ? NEWEST_PER_GROUP : NEWEST_PER_TABLE);
  return Number(row?.ct ?? 0);
}

/** Goes from each table's name to the next one, which SQLite and Postgres don't do for GROUP BY. */
const NEWEST_PER_TABLE =
  "WITH RECURSIVE t(tbl) AS (SELECT MIN(tbl) FROM documents " +
  "UNION ALL SELECT (SELECT MIN(d.tbl) FROM documents d WHERE d.tbl > t.tbl) FROM t WHERE t.tbl IS NOT NULL) " +
  "SELECT MAX((SELECT MAX(d.ct) FROM documents d WHERE d.tbl = t.tbl)) AS ct FROM t";
/** MySQL does ("Using index for group-by"), and doesn't look up the query above in the index. */
const NEWEST_PER_GROUP = "SELECT MAX(newest.ct) AS ct FROM (SELECT MAX(ct) AS ct FROM documents GROUP BY tbl) newest";

/** An index that's complete already, under the name `building`, to become `name`. */
export type BuiltIndex = { name: string; def: string; building: string };

/** The indexes (and search and vector indexes) declared in the schema: what creates them, by name. */
export function wantedIndexes(dialect: Dialect, schema: SchemaDefinition<any> | null): Map<string, { def: string; create: string[] }> {
  const wanted = new Map<string, { def: string; create: string[] }>();
  for (const [table, def] of Object.entries(schema?.tables ?? {})) {
    for (const index of (def as any).indexes as { name: string; fields: string[] }[]) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(index.name)) {
        throw new Error(`Invalid index name "${index.name}" on table "${table}".`);
      }
      const name = indexIdent("cl", table, index.name);
      const columns = [...index.fields.map((f) => dialect.field(f)), "ct", "id"];
      const sql = dialect.createIndex(name, table, columns);
      wanted.set(name, { def: sql, create: [sql] });
    }
    for (const index of ((def as any).searchIndexes ?? []) as SearchIndexDef[]) {
      const name = searchIndexName(table, index.name);
      wanted.set(name, dialect.searchIndex(name, table, index.searchField));
      if (indexesFilters(dialect, def, index)) {
        const filters = searchFiltersName(table, index.name);
        const sql = dialect.searchFilters!.index(filters, table, index.filterFields);
        wanted.set(filters, { def: sql, create: [sql] });
      }
    }
    for (const index of ((def as any).vectorIndexes ?? []) as VectorIndexDef[]) {
      const name = vectorIndexName(table, index.name);
      wanted.set(name, dialect.vectorIndex(name, table, index));
      for (const filter of dialect.name === "postgres" ? vectorFilterIndexes(table, def as any, index) : []) {
        wanted.set(filter.name, { def: filter.sql, create: [filter.sql] });
      }
    }
  }
  return wanted;
}

/**
 * Creates the indexes declared in the schema and drops the ones that were removed. `built`: those
 * that only need their name (see postgres-indexes.ts and index-build.ts).
 */
export async function applySchema(
  tx: Exec,
  dialect: Dialect,
  schema: SchemaDefinition<any> | null,
  built: readonly BuiltIndex[] = [],
): Promise<{ created: string[]; dropped: string[] }> {
  const wanted = wantedIndexes(dialect, schema);
  const existing = new Map((await tx.all("SELECT name, def FROM _indexes")).map((r) => [r.name as string, r.def as string]));
  const created: string[] = [];
  const dropped: string[] = [];
  for (const [name, def] of existing) {
    if (wanted.get(name)?.def !== def) {
      await tx.run(dialect.dropIndex(name));
      await tx.run("DELETE FROM _indexes WHERE name = ?", [name]);
      dropped.push(name);
    }
  }
  for (const [name, { def, create }] of wanted) {
    if (existing.get(name) === def) continue;
    await tx.run(dialect.dropIndex(name)); // left over from an older version
    const ready = built.find((index) => index.name === name && index.def === def);
    if (ready) await tx.run(`ALTER ${dialect.name === "postgres" ? "INDEX" : "TABLE"} "${ready.building}" RENAME TO "${name}"`);
    else for (const sql of create) await tx.run(sql);
    await tx.run("INSERT INTO _indexes (name, def) VALUES (?, ?)", [name, def]);
    created.push(name);
  }
  // SQLite: with no search indexes left, their row id map is no longer needed.
  if (dialect.name === "sqlite" && dropped.some((n) => n.startsWith("sx_")) && ![...wanted.keys()].some((n) => n.startsWith("sx_"))) {
    await tx.run("DELETE FROM _search_ids");
  }
  return { created, dropped };
}

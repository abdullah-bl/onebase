// What a search on Postgres has found, kept right while writes of the same transaction change documents: see held.ts. A window has the first
// documents of an index with certain values, in order, and knows of all up to the last of them. A document that's written is taken out, and put
// where it belongs now if that's within the window. The next one that takes the first task of a list needn't ask the database which that is.
//
// Whenever it isn't clear where Postgres would have a document, the window is given up.

/** What a statement of onebase's searches for. `where`: fields with one value each, and then `bounds` for the next one; each has a parameter. `most`:
 * how many it wants. `also`: columns that repeat the creation time or the id. */
export type Shape = { sql: string; table: string; where: string[]; bounds: Bound[]; order: { by: string; field: boolean; down: boolean }[]; most: number; also: [name: string, of: "ct" | "id"][] };

/** `field` null: the creation time. */
type Bound = { field: string | null; op: string };
/** Only documents with certain values in some fields, or within bounds, sorted by others and by when they were made. A name with a quote in it isn't worth the trouble. */
const SHAPE = /^SELECT id, ct, doc((?:, (?:ct|id) AS k\d+)*) FROM documents WHERE tbl = '([^']+)'((?: AND \(doc -> '[^'?]+'\) = \?::text::jsonb)*)((?: AND (?:\(doc -> '[^'?]+'\) [<>]=? \?::text::jsonb|ct [<>]=? \?::double precision))*) ORDER BY ((?:(?:\(doc -> '[^'?]+'\)|ct|id) (?:ASC|DESC)(?:, )?)+) LIMIT (\d+)$/;
const shapes = new Map<string, Shape | null>();
export function shapeOf(sql: string): Shape | null {
  let shape = shapes.get(sql);
  if (shape === undefined) {
    const m = SHAPE.exec(sql);
    shape = m && {
      sql,
      table: m[2]!,
      where: [...m[3]!.matchAll(/'([^']+)'/g)].map((f) => f[1]!),
      bounds: [...m[4]!.matchAll(/(?:'([^']+)'\)|ct) ([<>]=?) /g)].map((b) => ({ field: b[1] ?? null, op: b[2]! })),
      order: m[5]!.split(", ").map((key) => {
        const field = /'([^']+)'/.exec(key)?.[1];
        return { by: field ?? key.split(" ")[0]!, field: field !== undefined, down: key.endsWith("DESC") };
      }),
      most: Number(m[6]),
      also: [...m[1]!.matchAll(/(ct|id) AS (k\d+)/g)].map((c) => [c[2]!, c[1] as "ct" | "id"]),
    };
    if (shapes.size < 1000) shapes.set(sql, shape);
  }
  return shape;
}
/** As JSON, a text, a number, true, false or null: these are the same for Postgres if they read the same. */
const SIMPLE = /^(".*"|-?\d.*|true|false|null)$/s;
/** The search without its limit: what it goes by. null: it can't be kept. */
export function searchOf(sql: string, params: unknown[]): { key: string; shape: Shape } | null {
  const shape = shapeOf(sql);
  if (!shape || shape.where.length + shape.bounds.length !== params.length) return null;
  for (const [i, p] of params.entries()) {
    if (shape.bounds[i - shape.where.length]?.field === null ? !Number.isFinite(p) : typeof p !== "string" || !SIMPLE.test(p)) return null;
  }
  return { key: `${sql.slice(0, sql.lastIndexOf(" "))}\0${params.join("\0")}`, shape };
}

/** How jsonb orders two values, as a number. NaN: that's for Postgres to say. Of texts it depends on how the database sorts them. */
function compareValues(a: unknown, b: unknown): number {
  const x = rankOf(a), y = rankOf(b);
  if (x !== y) return x - y;
  return typeof a === "string" ? (a === b ? 0 : NaN) : Number(a) < Number(b) ? -1 : Number(a) > Number(b) ? 1 : 0;
}
const rankOf = (v: unknown) => (v === null ? 0 : typeof v === "string" ? 1 : typeof v === "number" ? 2 : typeof v === "boolean" ? 3 : NaN);

/** Which of the bounds something is outside of, by its values. -1: none. undefined: that isn't clear. */
function outside(bounds: Bound[], params: unknown[], valueOf: (field: string | null) => unknown): number | undefined {
  let sure = true;
  for (const [i, { field, op }] of bounds.entries()) {
    const value = valueOf(field), bound = params[i];
    if (value === undefined) return i;
    const there = field === null ? (value as number) - (bound as number) : compareValues(value, JSON.parse(bound as string));
    if (Number.isNaN(there)) sure = false;
    else if (!(op[0] === "<" ? there < 0 : there > 0) && !(there === 0 && op.length === 2)) return i;
  }
  return sure ? -1 : undefined;
}
/** Whether all that's within `want` is within `have` too. */
function isWider(have: Bound[], haveParams: unknown[], want: Bound[], wantParams: unknown[]): boolean {
  return have.every(({ field, op }, i) =>
    want.some((w, j) => {
      if (w.field !== field || w.op[0] !== op[0]) return false;
      const a = wantParams[j], b = haveParams[i];
      const there = a === b ? 0 : field === null ? (a as number) - (b as number) : compareValues(JSON.parse(a as string), JSON.parse(b as string));
      return there === 0 ? op.length === 2 || w.op.length === 1 : op[0] === "<" ? there < 0 : there > 0;
    }),
  );
}
/** Whether what this search finds with `have` says what it finds with `want`. */
export function covers(sql: string, have: unknown[], want: unknown[]): boolean {
  const shape = shapeOf(sql), n = shape?.where.length ?? 0;
  return !!shape?.bounds.length && have.length === want.length && shape.where.every((_, i) => have[i] === want[i]) && isWider(shape.bounds, have.slice(n), shape.bounds, want.slice(n));
}

/** `keys`: what it's sorted by. */
type Entry = { id: string; ct: number; keys: unknown[] };

class Window {
  private readonly bounds: unknown[];
  constructor(readonly key: string, readonly shape: Shape, readonly params: unknown[], readonly entries: Entry[], /** The last that it knows of. null: there are no more. */ readonly end: Entry | null) {
    this.bounds = params.slice(shape.where.length);
  }

  entry(id: string, ct: number, doc: any): Entry {
    return { id, ct, keys: this.shape.order.map(({ by, field }) => (field ? doc[by] : by === "ct" ? ct : id)) };
  }
  has(doc: any): boolean {
    return this.shape.where.every((field, i) => Object.hasOwn(doc, field) && JSON.stringify(doc[field]) === this.params[i]);
  }
  /** Whether it's within the bounds. undefined: that isn't clear. */
  within(ct: number, doc: any): boolean | undefined {
    const at = outside(this.shape.bounds, this.bounds, (field) => (field === null ? ct : Object.hasOwn(doc, field) ? doc[field] : undefined));
    return at === undefined ? undefined : at < 0;
  }
  /** The ids of the first `most`, or undefined if that isn't known. `of`: a search for the same with its own bounds, which may be closer. */
  first(most: number, of?: Shape, params?: unknown[]): string[] | undefined {
    const { entries, end, shape } = this;
    if (!of || !params) return end && entries.length < most ? undefined : entries.slice(0, most).map((e) => e.id);
    const { bounds } = of, own = params.slice(of.where.length);
    if (!isWider(shape.bounds, this.bounds, bounds, own)) return;
    // What's within the bounds comes in one piece only if it's sorted by that first.
    const places = bounds.map(({ field }) => shape.order.findIndex((o) => o.by === (field ?? "ct") && o.field === (field !== null)));
    if (places.some((at) => at < 0 || shape.order.slice(0, at).some((o) => !o.field || !shape.where.includes(o.by)))) return;
    const ids: string[] = [];
    for (const e of entries) {
      if (ids.length === most) return ids;
      const at = outside(bounds, own, (field) => e.keys[places[bounds.findIndex((b) => b.field === field)]!]);
      if (at === undefined) return;
      if (at < 0) ids.push(e.id);
      // Past the far end there are no more. One without a value is somewhere else.
      else if ((bounds[at]!.op[0] === "<") !== shape.order[places[at]!]!.down && e.keys[places[at]!] !== undefined) return ids;
    }
    return end && ids.length < most ? undefined : ids;
  }
  /** Whether a document that was `before` is where it was, or as little in here as it was. */
  isSame(before: any, doc: any): boolean {
    const same = (field: string) => Object.hasOwn(before, field) === Object.hasOwn(doc, field) && isSame([before[field]], [doc[field]]);
    const { where, bounds, order } = this.shape;
    return where.every(same) && bounds.every(({ field }) => field === null || same(field)) && order.every(({ by, field }) => !field || same(by));
  }
  /** Which comes first. NaN: that's for Postgres to say. Of texts it depends on how the database sorts them. */
  compare(a: Entry, b: Entry): number {
    if (a.id === b.id && isSame(a.keys, b.keys)) return 0;
    for (const [i, { down }] of this.shape.order.entries()) {
      const x = a.keys[i], y = b.keys[i];
      if (typeof x === "number" && typeof y === "number") {
        if (x !== y) return x < y !== down ? -1 : 1;
      } else if (x === undefined || typeof x === "object" || x !== y) return NaN;
    }
    return NaN;
  }
  /** Returns false if it isn't clear any more what there is. `before`: what it was, if that's known. */
  change(id: string, ct: number, doc: any | null, before: any | null): boolean {
    const { entries, end } = this;
    if (doc && before && this.isSame(before, doc)) return true;
    const at = entries.findIndex((e) => e.id === id);
    const inside = !!doc && this.has(doc) && this.within(ct, doc);
    if (inside === false) return at < 0 || !!entries.splice(at, 1);
    if (inside === undefined) return false;
    const e = this.entry(id, ct, doc);
    if (at >= 0) {
      if (isSame(e.keys, entries[at]!.keys)) return true;
      entries.splice(at, 1);
    }
    if (end) {
      const there = this.compare(e, end);
      if (there > 0) return true;
      if (there !== 0 && !(there < 0)) return false;
    }
    let to = 0;
    for (; to < entries.length; to++) {
      const there = this.compare(e, entries[to]!);
      if (there < 0) break;
      if (!(there > 0)) return false;
    }
    entries.splice(to, 0, e);
    return true;
  }
}
const isSame = (a: unknown[], b: unknown[]) => a.every((x, i) => x === b[i] || (typeof x === "object" && JSON.stringify(x) === JSON.stringify(b[i])));

export class Windows {
  private readonly all = new Map<string, Window>();
  /** By what they have in common with searches that only have other bounds. */
  private readonly alike = new Map<string, Window[]>();
  /** Those of a table, by the first value that they go by, and by the documents in them. They may be gone from `all`. */
  private readonly tables = new Map<string, { fields: Set<string>; places: Map<string, Window[]>; holding: Map<string, Window[]> }>();

  /** `asked`: how many documents the database was asked for. */
  add(key: string, shape: Shape, params: unknown[], rows: { id: string; ct: number; doc: any }[], asked: number) {
    if (asked === 0) return; // that says nothing
    const w = new Window(key, shape, params, [], null);
    for (const { id, ct, doc } of rows) w.entries.push(w.entry(id, ct, doc));
    const full = rows.length < asked ? w : new Window(key, shape, params, w.entries, w.entries[w.entries.length - 1]!);
    this.all.set(key, full);
    push(this.alike, alikeOf(shape, params), full);
    let t = this.tables.get(shape.table);
    if (!t) this.tables.set(shape.table, (t = { fields: new Set(), places: new Map(), holding: new Map() }));
    const field = shape.where[0] ?? "";
    t.fields.add(field);
    push(t.places, `${field}\0${shape.where.length ? params[0] : ""}`, full);
    for (const { id } of rows) push(t.holding, id, full);
  }
  /** The ids that a search finds, or undefined if that's for the database to say. */
  find(key: string, shape: Shape, params: unknown[], most = shape.most): string[] | undefined {
    const found = this.all.get(key)?.first(most);
    if (found || !shape.bounds.length || !this.all.size) return found;
    for (const w of this.alike.get(alikeOf(shape, params)) ?? []) {
      const ids = this.all.get(w.key) === w ? w.first(most, shape, params) : undefined;
      if (ids) return ids;
    }
  }
  /** The same if these documents are others now, or gone. Nothing changes here. `before`: the fields that one had. null: that isn't clear, whatever else is known. */
  with(others: Map<string, { ct: number; text: string } | null>, before: (id: string) => string | undefined, key: string, shape: Shape, params: unknown[]): string[] | undefined | null {
    let docs: { id: string; ct: number; doc: any; old: any }[] | undefined, unclear = false;
    const own = this.all.get(key);
    for (const w of own ? [own] : shape.bounds.length ? (this.alike.get(alikeOf(shape, params)) ?? []) : []) {
      if (this.all.get(w.key) !== w) continue;
      docs ??= [...others].map(([id, now]) => {
        const old = now ? before(id) : undefined;
        return { id, ct: now?.ct ?? 0, doc: now && JSON.parse(now.text), old: old === undefined ? null : JSON.parse(old) };
      });
      const copy = new Window(w.key, w.shape, w.params, w.entries.slice(), w.end);
      if (!docs.every(({ id, ct, doc, old }) => copy.change(id, ct, doc, old))) {
        unclear = true;
        continue;
      }
      const ids = w === own ? copy.first(shape.most) : copy.first(shape.most, shape, params);
      if (ids) return ids;
    }
    return unclear ? null : undefined;
  }
  /** A document is another now. `text`: its fields, or null if it's gone. `before`: those it had, if that's known. */
  change(table: string | null, id: string, ct: number, text: string | null, before: string | undefined) {
    if (!this.all.size) return;
    if (table === null) return this.clear();
    const t = this.tables.get(table);
    if (!t) return;
    const doc = text === null ? null : JSON.parse(text), found = new Set(t.holding.get(id));
    if (doc) {
      for (const field of t.fields) {
        if (field !== "" && !Object.hasOwn(doc, field)) continue;
        const there = t.places.get(field === "" ? "\0" : `${field}\0${JSON.stringify(doc[field])}`);
        if (there) for (const w of there) found.add(w);
      }
    }
    if (!found.size) return;
    const old = doc && before !== undefined ? JSON.parse(before) : null;
    for (const w of found) {
      if (this.all.get(w.key) !== w) continue;
      if (!w.change(id, ct, doc, old)) this.all.delete(w.key);
      else if (doc && !t.holding.get(id)?.includes(w)) push(t.holding, id, w);
    }
  }
  clear() {
    if (!this.all.size) return;
    this.all.clear();
    this.alike.clear();
    this.tables.clear();
  }
}
const alikeOf = (shape: Shape, params: unknown[]) => JSON.stringify([shape.table, shape.where, params.slice(0, shape.where.length), shape.order]);
function push<T>(to: Map<string, T[]>, key: string, value: T) {
  const there = to.get(key);
  if (there) there.push(value);
  else to.set(key, [value]);
}

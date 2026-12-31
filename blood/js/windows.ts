// What a search on Postgres has found, kept right while writes of the same transaction change documents: see held.ts. A window has the first
// documents of an index with certain values, in order, and knows of all up to the last of them. A document that's written is taken out, and put
// where it belongs now if that's within the window. The next one that takes the first task of a list needn't ask the database which that is.
//
// Whenever it isn't clear where Postgres would have a document, the window is given up.

/** What a statement of onebase's searches for. `most`: how many it wants. `also`: columns that repeat the creation time or the id. */
export type Shape = { sql: string; table: string; where: string[]; order: { by: string; field: boolean; down: boolean }[]; most: number; also: [name: string, of: "ct" | "id"][] };

/** Only documents with certain values in some fields, sorted by others and by when they were made. A name with a quote in it isn't worth the trouble. */
const SHAPE = /^SELECT id, ct, doc((?:, (?:ct|id) AS k\d+)*) FROM documents WHERE tbl = '([^']+)'((?: AND \(doc -> '[^'?]+'\) = \?::text::jsonb)*) ORDER BY ((?:(?:\(doc -> '[^'?]+'\)|ct|id) (?:ASC|DESC)(?:, )?)+) LIMIT (\d+)$/;
const shapes = new Map<string, Shape | null>();
export function shapeOf(sql: string): Shape | null {
  let shape = shapes.get(sql);
  if (shape === undefined) {
    const m = SHAPE.exec(sql);
    shape = m && {
      sql,
      table: m[2]!,
      where: [...m[3]!.matchAll(/'([^']+)'/g)].map((f) => f[1]!),
      order: m[4]!.split(", ").map((key) => {
        const field = /'([^']+)'/.exec(key)?.[1];
        return { by: field ?? key.split(" ")[0]!, field: field !== undefined, down: key.endsWith("DESC") };
      }),
      most: Number(m[5]),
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
  if (!shape || shape.where.length !== params.length || !params.every((p) => typeof p === "string" && SIMPLE.test(p))) return null;
  return { key: `${sql.slice(0, sql.lastIndexOf(" "))}\0${params.join("\0")}`, shape };
}

/** `keys`: what it's sorted by. */
type Entry = { id: string; ct: number; keys: unknown[] };

class Window {
  constructor(readonly key: string, readonly shape: Shape, readonly params: string[], readonly entries: Entry[], /** The last that it knows of. null: there are no more. */ readonly end: Entry | null) {}

  entry(id: string, ct: number, doc: any): Entry {
    return { id, ct, keys: this.shape.order.map(({ by, field }) => (field ? doc[by] : by === "ct" ? ct : id)) };
  }
  has(doc: any): boolean {
    return this.shape.where.every((field, i) => Object.hasOwn(doc, field) && JSON.stringify(doc[field]) === this.params[i]);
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
  /** Returns false if it isn't clear any more what there is. */
  change(id: string, ct: number, doc: any | null): boolean {
    const { entries, end } = this;
    const at = entries.findIndex((e) => e.id === id);
    if (!doc || !this.has(doc)) return at < 0 || !!entries.splice(at, 1);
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
  /** Those of a table, by the first value that they go by, and by the documents in them. They may be gone from `all`. */
  private readonly tables = new Map<string, { fields: Set<string>; places: Map<string, Window[]>; holding: Map<string, Window[]> }>();

  /** `asked`: how many documents the database was asked for. */
  add(key: string, shape: Shape, params: string[], rows: { id: string; ct: number; doc: any }[], asked: number) {
    const w = new Window(key, shape, params, [], null);
    for (const { id, ct, doc } of rows) w.entries.push(w.entry(id, ct, doc));
    const full = rows.length < asked ? w : new Window(key, shape, params, w.entries, w.entries[w.entries.length - 1]!);
    this.all.set(key, full);
    let t = this.tables.get(shape.table);
    if (!t) this.tables.set(shape.table, (t = { fields: new Set(), places: new Map(), holding: new Map() }));
    const field = shape.where[0] ?? "";
    t.fields.add(field);
    push(t.places, `${field}\0${params[0] ?? ""}`, full);
    for (const { id } of rows) push(t.holding, id, full);
  }
  /** The ids that a search finds, or undefined if that's for the database to say. */
  find(key: string, most: number): string[] | undefined {
    const w = this.all.get(key);
    if (!w || (w.end && w.entries.length < most)) return;
    return w.entries.slice(0, most).map((e) => e.id);
  }
  /** A document is another now. `text`: its fields, or null if it's gone. */
  change(table: string | null, id: string, ct: number, text: string | null) {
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
    for (const w of found) {
      if (this.all.get(w.key) !== w) continue;
      if (!w.change(id, ct, doc)) this.all.delete(w.key);
      else if (doc && !t.holding.get(id)?.includes(w)) push(t.holding, id, w);
    }
  }
  clear() {
    if (!this.all.size) return;
    this.all.clear();
    this.tables.clear();
  }
}
function push<T>(to: Map<string, T[]>, key: string, value: T) {
  const there = to.get(key);
  if (there) there.push(value);
  else to.set(key, [value]);
}

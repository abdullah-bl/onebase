// What the writes of a transaction change on Postgres. It's kept here and sent together, before the transaction is saved or somebody
// reads it: one statement for all new documents and one for all changed ones, and a document that ten writes change is sent once. For the
// database that's half the work. The documents that writes will probably load, by the ids in their arguments, are asked for together too,
// before the first one runs, and so is what they'll probably search for. So most writes needn't wait for the database at all.
//
// A write that fails is forgotten here. It only needs a savepoint if something had to be sent while it ran.

import type { Exec, Row } from "../../src/engine/driver";
import { comesEarly, LOAD_DOCUMENT, LOAD_DOCUMENT_TEXT, LOAD_SMALL_DOCUMENT } from "../../src/engine/loaded-documents";
import { native } from "./native";
import type { Connection, Transaction } from "./postgres";
import { type Asked, costly, type Missing, paramsOf, restOf, type Search } from "./searches";
import { searchOf, type Shape, Windows } from "./windows";

/** A document's fields as text. `own`: a write made it, so they aren't in the database's order yet. The engine reads these too: see find_there() in call.c. */
type Kept = { tbl: string; ct: number; text: string; own: boolean };
type Change = { how: "insert" | "update" | "delete"; id: string; tbl: string | null; ct: number; text: string };
/** What was sent for an outer layer after an inner one's savepoint. Going back to that undoes it, so it has to be sent again. */
type Sent = { of: Layer; changes: Map<string, Change>; others: Other[]; notices: string[] };
type Other = [sql: string, params: unknown[]];

/** What the writes before have done, or the one that runs, or a mutation inside it: whatever can be undone alone. */
class Layer {
  /** Documents as they are now. null: there's none. */
  kept = new Map<string, Kept | null>();
  changes = new Map<string, Change>();
  others: Other[] = [];
  notices: string[] = [];
  /** It has a savepoint in the database. */
  point = false;
  sent: Sent[] = [];
  constructor(readonly name: string) {}
}

const INSERT = "INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)";
const UPDATE = "UPDATE documents SET doc = ?::text::jsonb WHERE id = ?";
const DELETE = "DELETE FROM documents WHERE id = ?";
const NOTIFY = "SELECT pg_notify(?, ?)";
const SCHEDULE = "INSERT INTO _scheduled (id, fn, run_at, args, state) VALUES (?, ?, ?, ?, 'pending')";
/** By their numbers in call.c. Any other is a job for later. */
const CHANGES: (Change["how"] | undefined)[] = [undefined, "insert", "update", "delete"];
/** For each search, how often in a row nobody could tell what it's made of. Trying to takes long, so then it's only tried now and then. */
const unclear = new Map<string, number>();
/** From so often on it's only tried every so many times, and it's known of so many searches. */
const UNCLEAR = 16;
const TRY_AGAIN = 61; // no multiple of how often one asks, or it would always be the same one
const MOST_UNCLEAR = 1000;
/** Sent later as it is: nobody looks at the answer. */
const LATER = /^INSERT INTO _scheduled \([\w, ]+\) VALUES \([^()]*\)$/;
const POINT = /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) \w+$/;

// All in one JSON text, which needs no escaping. LATERAL and OFFSET 0: it looks up one after another by the primary key. Reading the whole
// table, as Postgres may prefer with a small one, would conflict with every write of another server.
const LOAD_ALL = `SELECT one.* FROM jsonb_array_elements_text($1::text::jsonb) AS i(id) CROSS JOIN LATERAL (${LOAD_SMALL_DOCUMENT.replace("id = ?", "id = i.id")}) AS one`;
const INSERT_ALL = "INSERT INTO documents (id, tbl, ct, doc) SELECT e->>0, e->>1, (e->>2)::double precision, e->3 FROM jsonb_array_elements($1::text::jsonb) AS e";
const UPDATE_ALL = "UPDATE documents AS d SET doc = e->1 FROM jsonb_array_elements($1::text::jsonb) AS e WHERE d.id = e->>0";
/** The same for UPDATE_ALL, which can't have LATERAL. */
const ONE_BY_ONE = "SELECT set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true), set_config('enable_seqscan', 'off', true)";
const NOTIFY_ALL = "SELECT pg_notify($1, m) FROM jsonb_array_elements_text($2::text::jsonb) AS m";
/** Where onebase tells other servers: see driver.ts. */
const CHANNEL = "onebase_commits";
/** Fewer changes than this go one by one. */
const FEW = 3;

/** After this many characters it's all sent, and the documents that were loaded are forgotten. */
const MOST_HELD = 1 << 20;
const MOST_KEPT = 1 << 22;
/** So many documents are loaded together at most. */
const MOST_EARLY = 512;
/** So many documents that a query found are kept, for a write that changes them next. */
const MOST_FOUND = 4;
/** So many searches of a write are noted. */
const MOST_NOTED = 16;
/** What's asked for early may depend on what was asked for just before, this many times in a row. */
const ROUNDS = 4;

/** Early searches find so many documents at most, and so many characters together. */
const MANY = 50;
const MOST_SEARCHED = 1 << 18;

/** What's asked for together, by the keys of searchOf(). `most`: how many it may find. */
type Asking = Map<string, { sql: string; params: unknown[]; over(): void; shape: Shape; most: number }>;
/** Which documents a statement reads: of one table, or true, any. `found`: its rows are whole documents of that table. */
type Reads = { documents: string | boolean; scheduled: boolean; found: boolean };
const known = new Map<string, Reads>();
function readsOf(sql: string): Reads {
  let r = known.get(sql);
  if (!r) {
    const tables = new Set([...sql.matchAll(/\btbl = '([^']+)'/g)].map((m) => m[1]!));
    const times = sql.match(/\bdocuments\b/g)?.length ?? 0;
    const one = times === 1 && tables.size === 1 && !/\bOR\b|\bUNION\b/.test(sql) ? [...tables][0]! : null;
    r = { documents: times > 0 && (one ?? true), scheduled: sql.includes("_scheduled"), found: !!one && /^SELECT id, ct, doc, .*? FROM documents WHERE tbl = /.test(sql) };
    if (known.size < 1000) known.set(sql, r);
  }
  return r;
}

/** The same search, for so many documents, as text. */
const early = (sql: string, most: number) => numbered(`${sql.slice(0, sql.lastIndexOf(" ")).replace("SELECT id, ct, doc", "SELECT id, ct, doc::text AS doc")} ${most}`);

/** As numbered() in driver.ts, which can't be loaded before the server around it is there. */
const numbers = new Map<string, string>();
function numbered(sql: string): string {
  let text = numbers.get(sql);
  if (text === undefined) {
    let i = 0;
    numbers.set(sql, (text = sql.replace(/\?/g, () => `$${++i}`)));
  }
  return text;
}

/** With its id and creation time. */
const whole = (id: string, ct: number, text: string) => `{"_id":${JSON.stringify(id)},"_creationTime":${ct}${text === "{}" ? "}" : `,${text.slice(1)}`}`;
/** Without them. */
function fieldsOf(id: string, ct: number, doc: any): string {
  const text = JSON.stringify(doc), start = whole(id, ct, "{}").slice(0, -1);
  if (!text.startsWith(start)) return JSON.stringify({ ...doc, _id: undefined, _creationTime: undefined });
  return text.length === start.length + 1 ? "{}" : `{${text.slice(start.length + 1)}`;
}

/** jsonb has an object's fields in this order: the shorter name first, in bytes. */
function inOrder(a: string, b: string): number {
  if (a === b) return 0;
  const x = native.encode(a), y = native.encode(b);
  if (x.length !== y.length) return x.length - y.length;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}
/** Without calling itself: the engine's stack ends long before the thousand levels that a document may have. */
function sorted(value: any): any {
  const top = [value], left: [of: any, key: string | number][] = [[top, 0]];
  for (let next; (next = left.pop()); ) {
    const [of, key] = next, old = of[key];
    if (typeof old !== "object" || !old) continue;
    const copy: any = Array.isArray(old) ? old.slice() : Object.fromEntries(Object.keys(old).sort(inOrder).map((k) => [k, old[k]]));
    Object.defineProperty(of, key, { value: copy, enumerable: true, configurable: true, writable: true });
    for (const k of Array.isArray(copy) ? copy.keys() : Object.keys(copy)) if (typeof copy[k] === "object") left.push([copy, k]);
  }
  return top[0];
}
/** What the database would answer for a document that was just written. For the engine too, which may have only the text. */
export function inStoredOrder(of: Kept | string): string {
  if (typeof of === "string") return JSON.stringify(sorted(JSON.parse(of)));
  if (of.own) (of.text = inStoredOrder(of.text)), (of.own = false);
  return of.text;
}

export class Held {
  private readonly base = new Layer("");
  /** The innermost is the last. */
  private layers: Layer[] = [this.base];
  private heldChars = 0;
  private keptChars = 0;
  /** Goes up with whatever may change a document. An answer from before that isn't kept. */
  private epoch = 0;
  /** How many savepoints the transaction has had. */
  points = 0;
  /** The write that runs is the only one in its transaction, which can be undone instead. */
  private solo = false;
  private useful: ((id: string) => void) | undefined;

  constructor(private readonly on: Connection) {}

  /** What was found early. */
  private readonly windows = new Windows();

  /** Asks for documents that the writes will probably load, and what they'll probably search for. */
  async early(ids: Iterable<string>, searches: Search[], seconds: number) {
    const now = Date.now();
    let all = new Set(ids), left = searches;
    for (const search of left) search.params = null; // from a transaction that lost
    for (let round = 0; round < ROUNDS && (all.size || left.length); round++) {
      // How often each is asked. Every write may take a document away from those that the next one finds.
      const asked: Asking = new Map(), later: Search[] = [];
      for (const search of left) {
        const { sql } = search.kind, params = paramsOf(search, now, this.first);
        if (!params) {
          later.push(search);
          continue;
        }
        search.params = params;
        if (sql === LOAD_DOCUMENT) {
          if (typeof params[0] === "string" && !this.base.kept.has(params[0])) all.add(params[0]);
          continue;
        }
        this.toAsk(asked, sql, params, () => costly(search));
      }
      if (all.size || asked.size) await this.ask([...all].slice(0, MOST_EARLY), asked, seconds);
      else if (later.length === left.length) return;
      all = new Set();
      left = later;
    }
  }
  /** `over`: it finds too much. */
  private toAsk(asked: Asking, sql: string, params: unknown[], over: () => void, more = 0) {
    const one = searchOf(sql, params);
    if (!one || (!more && this.windows.find(one.key, one.shape, params))) return;
    const { key, shape } = one, a = asked.get(key);
    if (a) a.most = Math.max(a.most, Math.min(shape.most + more, MANY)) + 1;
    else if (asked.size < MOST_EARLY) asked.set(key, { sql, params, over, shape, most: Math.max(1, Math.min(shape.most + more, MANY + 1)) });
  }
  /** What one that's tried waits for, and what it will probably ask for after that. */
  missing(call: object): Missing[] {
    const all = [...native.awaited(call).map((id) => ({ sql: LOAD_DOCUMENT, params: [id] })), ...this.missed];
    this.missed = [];
    return all.length === 1 ? [...all, ...this.rest(all[0]!)] : all;
  }
  private rest(one: Missing): Missing[] {
    const asked = this.asked ?? [], often = unclear.get(one.sql) ?? 0;
    if (often >= UNCLEAR && often % TRY_AGAIN) return unclear.set(one.sql, often + 1), [];
    const rest = restOf(one, asked, this.first);
    if (rest.length) unclear.delete(one.sql);
    // With the first two it may not be clear yet.
    else if (often >= UNCLEAR || asked.filter((a) => a.sql === one.sql).length >= 2) {
      if (unclear.size >= MOST_UNCLEAR) unclear.clear();
      unclear.set(one.sql, often + 1);
    }
    return rest;
  }
  /** What the one that's tried has searched for, and what isn't known here. */
  missed: Missing[] = [];
  /** Asks for all that. Whatever was written before is sent first, if it could change the answers. */
  async get(all: Missing[], tell: Tell, seconds: number) {
    const ids = new Set<string>(), asked: Asking = new Map();
    for (const { sql, params, more } of all) {
      if (sql !== LOAD_DOCUMENT) this.toAsk(asked, sql, params, () => {}, more);
      else if (!this.base.kept.has(params[0] as string)) ids.add(params[0] as string);
    }
    this.layers = [this.base];
    if ([...asked.values()].some(({ shape }) => this.isTouched(shape.table)) || [...ids].some(this.isHeld)) this.ready(tell, true);
    if (ids.size || asked.size) await this.ask([...ids].slice(0, MOST_EARLY), asked, seconds);
  }
  /** The first document that one of them has found, or the one with this id. */
  first = (of: Search | string) => {
    let id: string | undefined;
    if (typeof of === "string") id = of;
    else if (of.params) {
      const { sql } = of.kind, search = sql === LOAD_DOCUMENT ? null : searchOf(sql, of.params);
      id = search ? this.windows.find(search.key, search.shape, of.params, 1)?.[0] : (of.params[0] as string);
    }
    const row = id === undefined ? undefined : this.find(id);
    return row ? { id: id!, text: row.text } : undefined;
  };
  private async ask(all: string[], asked: Asking, seconds: number) {
    const documents = all.length ? this.on.query(LOAD_ALL, [JSON.stringify(all)], seconds) : [];
    const answers = [...asked].map(async ([key, { sql, params, over, shape, most }]) => {
      const rows = (await this.on.query(early(sql, most), params, seconds)) as unknown as { id: string; ct: number; doc: string }[];
      if ((rows.length === most && most < shape.most) || rows.reduce((n, r) => n + r.doc.length, 0) > MOST_SEARCHED) return over();
      for (const { id, ct, doc } of rows) this.keep(this.base, id, { tbl: shape.table, ct, text: doc, own: false });
      this.windows.add(key, shape, params, rows.map((r) => ({ ...r, doc: JSON.parse(r.doc) })), most);
    });
    const [rows] = await Promise.all([documents, ...answers]);
    for (const id of all) this.base.kept.set(id, null);
    for (const { id, tbl, ct, doc } of rows as Row[]) {
      if (doc === null) this.base.kept.delete(id); // too large to come early
      else this.keep(this.base, id, { tbl, ct, text: doc, own: false });
    }
  }

  /** What a search finds, if that's known. `own`: what the one that asks has written there, as native.own() has it. null: only the database knows what it finds then. */
  answer(sql: string, params: unknown[]): Row[] | undefined;
  answer(sql: string, params: unknown[], own: unknown[] | undefined): Row[] | undefined | null;
  answer(sql: string, params: unknown[], own?: unknown[]): Row[] | undefined | null {
    const search = searchOf(sql, params);
    if (!search) return;
    let mine: Map<string, Kept | null> | undefined;
    if (own) {
      mine = new Map();
      for (let i = 0; i < own.length; i += 3) mine.set(own[i] as string, own[i + 2] === null ? null : { tbl: search.shape.table, ct: own[i + 1] as number, text: own[i + 2] as string, own: true });
    }
    const found = mine ? this.windows.with(mine, (id) => this.find(id)?.text, search.key, search.shape, params) : this.windows.find(search.key, search.shape, params);
    if (!found) return found;
    const rows: Row[] = [];
    for (const id of found) {
      const row = mine?.get(id) ?? this.find(id);
      if (!row) return;
      const one: Row = { id, ct: row.ct, doc: JSON.parse(whole(id, row.ct, inStoredOrder(row))) };
      for (const [name, of] of search.shape.also) one[name] = of === "ct" ? row.ct : id;
      rows.push(one);
    }
    return rows;
  }

  // ---------- One write after another ----------

  begin(solo: boolean, useful?: (id: string) => void) {
    this.solo = solo;
    this.useful = useful;
    this.layers = [this.base, new Layer("one")];
  }
  /** The write is over. Returns false if the transaction has to be undone. */
  end(well: boolean): boolean {
    if (well) {
      while (this.layers.length > 1) this.release();
      return true;
    }
    this.epoch++;
    this.windows.clear();
    const { point } = this.layers[1]!;
    for (const layer of this.layers.slice(1).reverse()) this.restore(layer, this.base);
    this.layers = [this.base];
    if (this.solo) return false;
    if (point) this.tellPoint("ROLLBACK TO", "one"), this.tellPoint("RELEASE", "one");
    return true;
  }
  /** The documents that are here, by their ids: for a mutation that the engine tries. It needs no layer, as it changes nothing here until it's done. */
  get there(): Map<string, unknown> {
    return this.base.kept;
  }
  /** What that has done. `notices`: how it's told to other servers. */
  took(changes: any[], notices: string[], seconds: number) {
    this.layers = [this.base];
    const tell: Tell = (sql, params) => this.on.tell(sql, params, seconds);
    for (let i = 0; i < changes.length; i += 5) {
      const how = CHANGES[changes[i]], id = changes[i + 1], table = changes[i + 2], ct = changes[i + 3], text = changes[i + 4];
      if (how) this.change(tell, how, id, text ?? "", table, ct);
      else this.later(tell, SCHEDULE, [id, table, ct, text]);
    }
    this.base.notices.push(...notices);
  }
  /** Sends all that's left, right before the transaction is saved. */
  last(seconds: number) {
    this.send(this.base, (sql, params) => this.on.tell(sql, params, seconds), true);
  }

  // ---------- What a write asks ----------

  exec(tx: Transaction, asks: Exec): Exec {
    const tell = (sql: string, params: unknown[]) => tx.tell(sql, params);
    const get = async (sql: string, params: unknown[] = []): Promise<Row | null> => {
      if (sql !== LOAD_DOCUMENT || typeof params[0] !== "string") return (await all(sql, params))[0] ?? null;
      const id = params[0], note = this.note(sql, params);
      let row = this.find(id);
      if (row === undefined) {
        this.ready(tell, this.isHeld(id));
        const { epoch } = this, layer = this.top;
        const [found] = await asks.all(LOAD_DOCUMENT_TEXT, [id]);
        row = found ? { tbl: found.tbl, ct: found.ct, text: found.doc, own: false } : null;
        if (epoch === this.epoch) this.keep(layer, id, row);
      }
      if (this.useful && (!row || comesEarly({ doc: row.text }))) this.useful(id);
      if (!row) return null;
      if (note) note.first = { id, text: row.text };
      return { id, tbl: row.tbl, ct: row.ct, doc: JSON.parse(whole(id, row.ct, inStoredOrder(row))) };
    };
    const all = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
      if (!/^SELECT\s/.test(sql)) return this.unknown(tell), asks.all(sql, params);
      const { documents, scheduled, found } = readsOf(sql);
      let note: Asked | undefined;
      const noted = (rows: Row[]) => {
        const row = note && rows.length ? this.find(rows[0]!.id) : null;
        if (row) note!.first = { id: rows[0]!.id, text: row.text };
        return rows;
      };
      if (found && searchOf(sql, params)) {
        note = this.note(sql, params);
        const here = this.answer(sql, params);
        if (here) return noted(here);
      }
      this.ready(tell, (scheduled && this.layers.some((l) => l.others.length > 0)) || (documents !== false && this.isTouched(documents)));
      const { epoch } = this, layer = this.top;
      const rows = await asks.all(sql, params);
      // Mostly to be changed next, and then it's loaded again.
      if (found && rows.length <= MOST_FOUND && epoch === this.epoch) {
        for (const { id, ct, doc } of rows) {
          if (this.find(id) === undefined) this.keep(layer, id, { tbl: documents as string, ct, text: fieldsOf(id, ct, doc), own: false });
        }
      }
      return noted(rows);
    };
    const run = async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      if (sql === UPDATE) this.change(tell, "update", params[1] as string, params[0] as string);
      else if (sql === INSERT) this.change(tell, "insert", params[0] as string, params[3] as string, params[1] as string, params[2] as number);
      else if (sql === DELETE) this.change(tell, "delete", params[0] as string, "");
      else if (LATER.test(sql)) this.later(tell, sql, params);
      else {
        const verb = POINT.exec(sql)?.[1];
        if (verb === "SAVEPOINT") this.layers.push(new Layer(`in_${this.layers.length}`));
        else if (verb === "RELEASE SAVEPOINT") this.release();
        else if (verb) this.back(tell);
        else {
          if (/\bdocuments\b/.test(sql)) this.unknown(tell);
          else this.ready(tell, sql.includes("_scheduled") && this.layers.some((l) => l.others.length > 0));
          return asks.run(sql, params);
        }
      }
      return ONE;
    };
    return { all, get, run };
  }

  /** What the write that runs has asked for, if somebody wants to know. */
  asked: Asked[] | null = null;
  note(sql: string, params: unknown[]): Asked | undefined {
    if (!this.asked || this.asked.length >= MOST_NOTED) return;
    const one: Asked = { sql, params, at: Date.now() };
    this.asked.push(one);
    return one;
  }

  /** What tells other servers of the change. */
  notify(sql: string, params: unknown[]) {
    if (sql !== NOTIFY) throw new Error(`Not a notice: ${sql}`);
    this.channel = params[0] as string;
    this.top.notices.push(params[1] as string);
  }
  private channel = CHANNEL;

  private get top() {
    return this.layers[this.layers.length - 1]!;
  }
  /** undefined: it has to be loaded. */
  private find(id: string): Kept | null | undefined {
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const row = this.layers[i]!.kept.get(id);
      if (row !== undefined) return row;
    }
  }
  private keep(layer: Layer, id: string, row: Kept | null) {
    this.keptChars += row?.text.length ?? 0;
    if (this.keptChars > MOST_KEPT) this.forget();
    layer.kept.set(id, row);
  }
  private forget() {
    this.epoch++;
    this.keptChars = 0;
    this.windows.clear();
    for (const layer of this.layers) layer.kept.clear();
  }
  private isHeld = (id: string) => this.layers.some((l) => l.changes.has(id));
  private isTouched(table: string | true) {
    for (const { changes } of this.layers) {
      if (!changes.size) continue;
      if (table === true) return true;
      for (const c of changes.values()) if (c.tbl === table || c.tbl === null) return true;
    }
    return false;
  }

  private change(tell: Tell, how: Change["how"], id: string, text: string, tbl?: string, ct?: number) {
    this.epoch++;
    if (how === "insert" && this.isHeld(id)) this.ready(tell, true);
    const before = how === "insert" ? null : this.find(id);
    this.windows.change(tbl ?? before?.tbl ?? null, id, ct ?? before?.ct ?? 0, how === "delete" ? null : text, before?.text);
    const c: Change = { how, id, tbl: tbl ?? before?.tbl ?? null, ct: ct ?? before?.ct ?? 0, text };
    merge(this.top.changes, c);
    if (how === "delete") this.top.kept.set(id, null);
    else if (c.tbl !== null) this.keep(this.top, id, { tbl: c.tbl, ct: c.ct, text, own: true });
    this.count(tell, text.length);
  }
  private later(tell: Tell, sql: string, params: unknown[]) {
    this.top.others.push([sql, params]);
    let chars = 0;
    for (const p of params) if (typeof p === "string") chars += p.length;
    this.count(tell, chars);
  }
  private count(tell: Tell, chars: number) {
    if ((this.heldChars += chars + 100) > MOST_HELD) this.ready(tell, true);
  }

  /** Before a statement is sent: whatever is undone with what runs now gets its savepoint. `all`: so that it sees every change. */
  private ready(tell: Tell, all: boolean) {
    for (let i = 1; i < this.layers.length; i++) {
      const layer = this.layers[i]!;
      if (layer.point || (i === 1 && this.solo)) continue;
      tell(`SAVEPOINT ${layer.name}`, []);
      layer.point = true;
      this.points++;
    }
    if (!all) return;
    for (const layer of this.layers) {
      if (!layer.changes.size && !layer.others.length && !layer.notices.length) continue;
      if (layer !== this.top) this.top.sent.push({ of: layer, changes: layer.changes, others: layer.others, notices: layer.notices });
      this.send(layer, tell, false);
    }
    this.heldChars = 0;
  }
  /** Before a statement of which nobody here knows what it does. */
  private unknown(tell: Tell) {
    this.ready(tell, true);
    this.forget();
  }

  private send(layer: Layer, tell: Tell, last: boolean) {
    const { changes, others, notices } = layer;
    layer.changes = new Map();
    layer.others = [];
    layer.notices = [];
    const inserts: Change[] = [], updates: Change[] = [];
    for (const c of changes.values()) {
      if (c.how === "insert") inserts.push(c);
      else if (c.how === "update") updates.push(c);
      else tell(numbered(DELETE), [c.id]);
    }
    if (inserts.length >= FEW) tell(INSERT_ALL, [`[${inserts.map((c) => `[${JSON.stringify(c.id)},${JSON.stringify(c.tbl)},${c.ct},${c.text}]`).join()}]`]);
    else for (const c of inserts) tell(numbered(INSERT), [c.id, c.tbl, c.ct, c.text]);
    if (last && updates.length >= FEW) {
      tell(ONE_BY_ONE, []);
      tell(UPDATE_ALL, [`[${updates.map((c) => `[${JSON.stringify(c.id)},${c.text}]`).join()}]`]);
    } else for (const c of updates) tell(numbered(UPDATE), [c.text, c.id]);
    for (const [sql, params] of others) tell(numbered(sql), params);
    const messages = together(notices);
    if (messages.length >= FEW) tell(NOTIFY_ALL, [this.channel, JSON.stringify(messages)]);
    else for (const message of messages) tell(numbered(NOTIFY), [this.channel, message]);
  }

  // ---------- Layers ----------

  private tellPoint(verb: string, name: string) {
    this.on.tell(`${verb} ${name}`);
  }
  /** What the innermost did belongs to the one around it now. */
  private release() {
    const layer = this.layers.pop()!, outer = this.top;
    for (const [id, row] of layer.kept) outer.kept.set(id, row);
    for (const c of layer.changes.values()) merge(outer.changes, c);
    if (layer.others.length) outer.others.push(...layer.others);
    if (layer.notices.length) outer.notices.push(...layer.notices);
    if (outer !== this.base) for (const s of layer.sent) if (s.of !== outer) outer.sent.push(s);
    if (layer.point) this.tellPoint("RELEASE", layer.name);
  }
  /** Undoes what the innermost did. It's still there. */
  private back(tell: Tell) {
    this.epoch++;
    this.windows.clear();
    const layer = this.top;
    this.restore(layer);
    layer.kept = new Map();
    layer.changes = new Map();
    layer.others = [];
    layer.notices = [];
    if (layer.point) tell(`ROLLBACK TO ${layer.name}`, []);
  }
  /** What was sent for outer ones since its savepoint wasn't, after all. Nothing can have been added to them meanwhile. */
  private restore(layer: Layer, only?: Layer) {
    for (const { of, changes, others, notices } of layer.sent.reverse()) {
      if (only && of !== only) continue;
      for (const c of of.changes.values()) merge(changes, c);
      of.changes = changes;
      of.others = [...others, ...of.others];
      of.notices = [...notices, ...of.notices];
    }
    layer.sent = [];
  }
}

/** As many bytes as onebase puts in one: MAX_BROADCAST in runtime.ts. */
export const MOST_TOLD = 7000;
/** At the end of each: this server waits for the turns of others (see writes.ts). Without it, onebase would take it for an older one, and not
 * wait for this one's either: PG_TAKES_TURNS in driver.ts. */
export const TAKES_TURNS = " ";
/** One that only says what was written, `{"o":"...","w":[{...},{...}]}`, and maybe that there's something to do for later. */
const WROTE = /^\{"o":"[^"]*","w":\[/;
const ENDS = [`}]}${TAKES_TURNS}`, `}],"s":true}${TAKES_TURNS}`];

/** Notices of several writes in one, as if one mutation had done it all. Each costs every server a turn. */
function together(notices: string[]): string[] {
  if (notices.length < 2) return notices;
  const all: string[] = [];
  let head = "", parts: string[] = [], size = 0, later = false;
  const over = () => {
    if (parts.length) all.push(`${head}${parts.join()}${ENDS[+later]!.slice(1)}`);
    parts = [], size = 0, later = false;
  };
  for (const notice of notices) {
    const start = WROTE.exec(notice)?.[0], end = start && ENDS.find((e) => notice.endsWith(e)), n = Buffer.byteLength(notice);
    if (!end || start !== head || size + n > MOST_TOLD) over();
    if (!end) all.push(notice);
    else head = start, size += n, later ||= end === ENDS[1], parts.push(notice.slice(start.length, 1 - end.length));
  }
  over();
  return all;
}

type Tell = (sql: string, params: unknown[]) => void;
const ONE = { changes: 1 };

/** Two changes of a document are one. */
function merge(changes: Map<string, Change>, c: Change) {
  const before = changes.get(c.id);
  if (before?.how !== "insert" || c.how === "insert") changes.set(c.id, c);
  else if (c.how === "delete") changes.delete(c.id);
  else changes.set(c.id, { ...before, text: c.text });
}

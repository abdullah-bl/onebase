// The documents a mutation on Postgres has loaded. `db.get(id)` and then `db.patch(id)` each load the
// document, one trip to the database apart, though nothing can have changed it in between: a
// transaction reads one snapshot, and only its own statements change what that shows. So the second
// one gets what the first one did. The same goes for a query that finds the document to change.
//
// A document is forgotten as soon as a statement is sent that may change it. The three statements the
// engine writes documents with say which one that is. Any other that isn't known to leave documents
// alone makes everything forgotten, so one nobody thought of here costs a trip, not a wrong answer.

import type { Row } from "./driver";

/** How db.get() and the methods that change a document load it. */
export const LOAD_DOCUMENT = "SELECT id, tbl, ct, doc FROM documents WHERE id = ?";
/** The same, with `doc` as text, so everybody who gets it can have a copy. */
export const LOAD_DOCUMENT_TEXT = "SELECT id, tbl, ct, doc::text AS doc FROM documents WHERE id = ?";
/** Which parameter is the id of the document that a statement changes. */
const CHANGES = new Map([
  ["INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", 0],
  ["UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", 1],
  ["DELETE FROM documents WHERE id = ?", 0],
]);
/** Other statements sent as writes that leave documents alone. */
const ELSEWHERE = /^(SELECT pg_notify\(\?, \?\)$|INSERT INTO _scheduled \([\w, ]+\) VALUES \([^()]*\)$|UPDATE _scheduled SET state = 'done', error = NULL(, run_at = \?)? WHERE id = \? AND state = '(running|pending)'$|(RELEASE )?SAVEPOINT \w+$)/;
/** What was changed since a savepoint is as it was before it. */
const UNDO = /^ROLLBACK TO SAVEPOINT \w+$/;
/** A document of more characters than this isn't loaded ahead: it may not be needed, and there may be many. */
const SMALL = 1 << 15;
/** As LOAD_DOCUMENT, with `doc` as text, and null if it's too large. OFFSET 0 keeps Postgres from writing it as text twice. */
export const LOAD_SMALL_DOCUMENT =
  `SELECT id, tbl, ct, CASE WHEN length(doc) <= ${SMALL} THEN doc END AS doc FROM ` +
  `(SELECT id, tbl, ct, CASE WHEN pg_column_size(doc) <= ${SMALL * 4} THEN doc::text END AS doc FROM documents WHERE id = ? OFFSET 0) AS one`;
/** Whether LOAD_SMALL_DOCUMENT gives all of this document, so that loading it ahead makes sense. */
export const comesEarly = (row: Row | null) => !row || row.doc.length <= SMALL;
/** So many of a query's documents are loaded at once when a mutation goes through them one by one. */
const NEXT = 64;
/** The documents themselves are kept of a query that found no more than this: one looked up by an index, mostly. */
const FEW = 4;
/** The table that a query reads whole documents from. */
const FROM_TABLE = /^SELECT id, ct, doc, .*? FROM documents WHERE tbl = '([^']+)'/;
/** So many ids are remembered of what a query found, and of so many queries. */
const LISTED = 1000;
const LISTS = 4;
/** So many documents are loaded before a transaction's first write. */
const MOST_EARLY = 256;
/** This much is kept, in characters and documents. After more than that it starts over. */
const MOST_CHARS = 1 << 22;
const MOST = 1000;

export class LoadedDocuments {
  /** Loaded by the write that runs now. As text: whoever loads one gets a copy of its own, which it may change. */
  private rows = new Map<string, Promise<Row | null>>();
  private chars = 0;
  /** Loaded before the transaction's first write, and not changed since. So undoing a write changes nothing about these. */
  private early = new Map<string, Promise<Row | null>>();
  /** The ids that this write's queries found, and how far it has gone through them. */
  private lists: { ids: string[]; at: number }[] = [];
  /** Goes up with everything that may change a document, or what is kept of them. */
  private changes = 0;

  /**
   * `ask` loads a document's row, with `doc` as text. `askEarly` does the same for one that may not
   * be needed, and leaves out the text of a large one. Without it nothing is loaded ahead.
   */
  constructor(
    private readonly ask: (id: string) => Promise<Row | null>,
    private readonly askEarly?: (id: string) => Promise<Row | null>,
  ) {}

  async load(id: string): Promise<Row | null> {
    const known = this.rows.get(id) ?? this.early.get(id);
    const asked = known ?? this.keep(id, this.ask(id));
    if (!known) this.loadNext(id);
    const row = await asked;
    if (row?.doc === null) {
      // Too large to come early. Whoever else waited for it finds what is asked for now.
      if (this.rows.get(id) === asked) this.rows.delete(id);
      this.early.delete(id);
      return this.load(id);
    }
    return row && { ...row };
  }

  /** Before the transaction's first write: asks for documents that its writes will probably load. */
  loadEarly(ids: Iterable<string>) {
    if (!this.askEarly) return;
    for (const id of ids) {
      if (this.early.size >= MOST_EARLY) return;
      if (this.early.has(id)) continue;
      const row = this.askEarly(id);
      row.catch(() => {}); // whoever loads it hears of it
      this.early.set(id, row);
    }
  }

  /** Call this before a query is sent, and what it returns with the rows it found. */
  finding(sql: string): (rows: Row[]) => void {
    const { changes } = this;
    return (rows) => {
      this.listed(rows);
      const table = this.askEarly && rows.length && rows.length <= FEW ? FROM_TABLE.exec(sql)?.[1] : undefined;
      // Something was sent since that may have changed them.
      if (!table || changes !== this.changes) return;
      for (const { id, ct, doc } of rows) {
        if (this.rows.has(id) || this.early.has(id)) continue;
        const text = JSON.stringify(doc);
        if (text.length <= SMALL) void this.keep(id, Promise.resolve({ id, tbl: table, ct, doc: text }));
      }
    };
  }

  /** A query found these. Only their ids are kept here. */
  listed(rows: Row[]) {
    if (!this.askEarly || rows.length < 3 || typeof rows[0]!.id !== "string") return;
    this.lists.unshift({ ids: rows.slice(0, LISTED).map((row) => row.id), at: -1 });
    this.lists.length = Math.min(this.lists.length, LISTS);
  }

  /** `id` had to be asked for. If it's the second in a row that a query found, the others come next. */
  private loadNext(id: string) {
    const list = this.lists.find(({ ids, at }) => ids[at + 1] === id);
    if (!list || !++list.at) return;
    const next = list.ids.slice(list.at + 1, list.at + 1 + NEXT);
    for (const other of next) if (!this.rows.has(other) && !this.early.has(other)) this.keep(other, this.askEarly!(other));
    list.at += next.length;
  }

  private keep(id: string, row: Promise<Row | null>) {
    if (this.rows.size >= MOST) this.drop();
    const { rows } = this;
    rows.set(id, row);
    row.then(
      (r) => {
        if (rows !== this.rows) return;
        this.chars += r?.doc?.length ?? 0;
        if (this.chars > MOST_CHARS) this.drop();
      },
      () => rows.delete(id), // the next one asks again
    );
    return row;
  }

  /** Called before a statement is sent: with run(), which may change anything, or as a read. */
  sending(sql: string, params: unknown[], write: boolean) {
    const changes = CHANGES.get(sql);
    if (write) this.changes++;
    if (changes !== undefined) {
      this.rows.delete(params[changes] as string);
      this.early.delete(params[changes] as string);
    } else if (UNDO.test(sql)) this.drop();
    else if (!(write ? ELSEWHERE : /^SELECT\s/).test(sql)) {
      this.drop();
      this.early.clear();
    }
  }

  /** Another write begins. */
  begin() {
    this.changes++;
    this.drop();
    this.lists = [];
  }

  private drop() {
    this.rows = new Map();
    this.chars = 0;
  }
}

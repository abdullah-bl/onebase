// The documents a mutation on Postgres has loaded. `db.get(id)` and then `db.patch(id)` each load the
// document, one trip to the database apart, though nothing can have changed it in between: a
// transaction reads one snapshot, and only its own statements change what that shows. So the second
// one gets what the first one did.
//
// A document is forgotten as soon as a statement is sent that may change it. The three statements the
// engine writes documents with say which one that is. Any other that isn't known to leave documents
// alone makes everything forgotten, so one nobody thought of here costs a trip, not a wrong answer.

import type { Row } from "./driver";

/** How db.get() and the methods that change a document load it. */
export const LOAD_DOCUMENT = "SELECT id, tbl, ct, doc FROM documents WHERE id = ?";
/** Which parameter is the id of the document that a statement changes. */
const CHANGES = new Map([
  ["INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb)", 0],
  ["UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", 1],
  ["DELETE FROM documents WHERE id = ?", 0],
]);
/** Other statements sent as writes that leave documents alone. */
const ELSEWHERE = /^(SELECT pg_notify\(\?, \?\)$|INSERT INTO _scheduled \([\w, ]+\) VALUES \([^()]*\)$|(RELEASE )?SAVEPOINT \w+$)/;
/** This much is kept, in characters and documents. After more than that it starts over. */
const MOST_CHARS = 1 << 22;
const MOST = 1000;

export class LoadedDocuments {
  /** As text: whoever loads one gets a copy of its own, which it may change. */
  private rows = new Map<string, Promise<Row | null>>();
  private chars = 0;

  /** `ask` loads a document's row, with `doc` as text. */
  constructor(private readonly ask: (id: string) => Promise<Row | null>) {}

  async load(id: string): Promise<Row | null> {
    let row = this.rows.get(id);
    if (!row) {
      if (this.rows.size >= MOST) this.forget();
      const { rows } = this;
      rows.set(id, (row = this.ask(id)));
      row.then(
        (r) => {
          this.chars += r?.doc.length ?? 0;
          if (this.chars > MOST_CHARS) this.forget();
        },
        () => rows.delete(id), // the next one asks again
      );
    }
    const found = await row;
    return found && { ...found };
  }

  /** Called before a statement is sent: with run(), which may change anything, or as a read. */
  sending(sql: string, params: unknown[], write: boolean) {
    const changes = CHANGES.get(sql);
    if (changes !== undefined) this.rows.delete(params[changes] as string);
    else if (!(write ? ELSEWHERE : /^SELECT\s/).test(sql)) this.forget();
  }

  forget() {
    this.rows = new Map();
    this.chars = 0;
  }
}

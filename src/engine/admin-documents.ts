// A page of a table for the dashboard's Data view. On its own so that a query worker can read one too
// (see Runtime.adminDocuments).

import { isPlainObject } from "../values";
import { OnebaseError, type DatabaseImpl } from "./database";

// Searching a table reads its documents one by one: this many per request, then the caller may ask to go on.
const SEARCH_BATCH = 250;
const MAX_SEARCHED = 5_000;

export type DocumentsArgs = {
  table: string;
  cursor?: string | null;
  numItems?: number;
  order?: string;
  /** Any field (creation time without it). */
  sort?: string;
  filter?: Record<string, unknown> | null;
  search?: string;
  searchField?: string;
  id?: string;
};

/** Whether a value, or anything inside it, contains `text` (lowercase). */
function contains(value: unknown, text: string): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "object") return Object.values(value).some((v) => contains(v, text));
  return String(value).toLowerCase().includes(text);
}

/** Whether a page may read the whole table: sorted by a field or filtered, rather than by creation time. */
export const readsWholeTable = ({ id, sort, filter }: DocumentsArgs) => !id && Boolean(filter || (sort && sort !== "_creationTime"));

/**
 * One page of a table. `search`: only documents with that text in some value, or in `searchField`; a
 * document's whole id finds just that one. A search reads up to MAX_SEARCHED documents, so a page
 * can come back short, or empty, before the end: `isDone` says whether there's more to search.
 */
export async function documentsPage(db: DatabaseImpl, { table, cursor = null, numItems = 50, order = "desc", sort, filter, search, searchField, id }: DocumentsArgs) {
  if (id) {
    const doc = await db.get(String(id));
    return { page: doc ? [doc] : [], isDone: true, continueCursor: "" };
  }
  const text = typeof search === "string" ? search.trim() : "";
  if (text && !searchField && db.normalizeId(table, text)) {
    const doc = await db.get(text);
    if (doc) return { page: [doc], isDone: true, continueCursor: "" };
  }
  if (filter !== undefined && filter !== null && !isPlainObject(filter)) throw new OnebaseError('Filter must be a JSON object, e.g. {"author": "ali"}.');
  const from = (at: string | null, n: number) => {
    const q = (sort && sort !== "_creationTime" ? db.queryBy(table, String(sort)) : db.query(table)).order(order === "asc" ? "asc" : "desc");
    return (filter ? q.filter(filter) : q).paginate({ numItems: n, cursor: at });
  };
  const wanted = Math.min(Math.max(1, Number(numItems) || 50), 500);
  if (!text) return from(cursor, wanted);

  const needle = text.toLowerCase();
  const page: Record<string, unknown>[] = [];
  let searched = 0;
  let at = cursor;
  for (;;) {
    const batch = await from(at, SEARCH_BATCH);
    searched += batch.page.length;
    at = batch.continueCursor;
    for (const { _creationTime, ...doc } of batch.page) {
      if (contains(searchField ? doc[String(searchField)] : doc, needle)) page.push({ ...doc, _creationTime });
    }
    if (batch.isDone || page.length >= wanted || searched >= MAX_SEARCHED) return { page, isDone: batch.isDone, continueCursor: at, searched };
  }
}

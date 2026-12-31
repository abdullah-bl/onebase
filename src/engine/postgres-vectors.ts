// Vector searches with a filter, on Postgres. Left to itself, Postgres gets these wrong in two ways:
//
// - It doesn't know that reading a document with a long vector takes 0.1 ms and more, so it would rather compare the
//   vectors of a whole table than use the vector index: seconds, where the index takes milliseconds.
// - When it does use the vector index, that goes through the documents nearest first and leaves out those that don't
//   match. If few match, it gives up (after hnsw.max_scan_tuples) before it has found them, and results are missing.
//
// So the documents that match are counted first, with an index of the filter's field and only up to a limit. That says
// which way to go, instead of statistics, which may be old or missing. Few are compared one by one, which is exact. For
// many the vector index is used, and if it comes back short, they are compared one by one after all.

import type { TableDefinition, VectorIndexDef } from "../schema";
import { indexIdent } from "./catalog";
import { vectorIndexName } from "./database";
import { checkPath, PG_HNSW_MAX_DIMENSIONS, postgresDialect, systemKind, tableLiteral } from "./dialect";
import type { Exec } from "./driver";

type Table = TableDefinition<any, any, any, any> | undefined;

/** Comparing one by one is affordable up to this many numbers: about 0.1 s of work, or 650 vectors of 1536. */
const FEW_NUMBERS = 1_000_000;
const MAX_FEW = 1000;
/** The matching documents are counted no further than this, and no more than this are compared one by one by choice. */
const MAX_COUNTED = 5000;
/** Comparing a document takes about as long as the vector index takes to pass this many that don't match. */
const PASSED = 4;
/** The vector index gives up after passing this many for each that matches, so that a vain scan costs little more than comparing those. */
const GIVE_UP = 8;
/** How thoroughly the vector index is searched: pgvector's most, for a few milliseconds more than its default of 40. */
const EF_SEARCH = 1000;
/** The index finds this many times the limit, to keep the nearest: with a filter it doesn't find them in order. */
const FOUND = 2;

// A search is alone in its transaction, so the settings end with it. Sorting and reading the whole table still happen where
// there's no other way, and with them off, compiling the query would always seem worth it to Postgres. Every column has a name
// of its own: Blood takes no answer with the same one twice.
const SETTINGS = "SELECT set_config('enable_sort', 'off', true) AS sort, set_config('enable_seqscan', 'off', true) AS seqscan, set_config('jit', 'off', true) AS jit, ";
/** How many vectors the vector index has, as far as Postgres knows: 0 or less if it doesn't. */
const VECTORS = "(SELECT reltuples::float8 FROM pg_class WHERE oid = to_regclass(?))";
/** pgvector 0.8 and newer can continue a scan until enough is found. The older ones don't know these settings. */
const SCAN_SETTINGS =
  `SELECT found.n, set_config('hnsw.ef_search', '${EF_SEARCH}', true), CASE WHEN (SELECT extversion !~ '^0[.][0-7]([.]|$)' FROM pg_extension WHERE extname = 'vector') ` +
  `THEN set_config('hnsw.iterative_scan', 'relaxed_order', true) || set_config('hnsw.max_scan_tuples', greatest(1, found.n * ${GIVE_UP})::text, true) END`;

const field = (path: string) => postgresDialect.field(path);
/** An index can't hold values over 2.7 KB, and a filter field may have any, so this is what's indexed. */
const hash = (value: string) => `jsonb_hash(${value})`;

/** Whether one of the app's own indexes already finds the documents by this field. */
const hasOwnIndex = (table: Table, path: string) => ((table as any)?.indexes ?? []).some((index: { fields: string[] }) => index.fields[0] === path);

/** The indexes that find the documents a filter matches: one for each filter field that has none. Not for `_id` and `_creationTime`, which are no JSON. */
export function vectorFilterIndexes(name: string, table: TableDefinition<any, any, any, any>, index: VectorIndexDef): { name: string; field: string; sql: string }[] {
  return [...new Set(index.filterFields)]
    .filter((path) => !hasOwnIndex(table, path) && !systemKind(path))
    .map((path) => {
      const ident = indexIdent("vf", name, `${index.name}.${path}`);
      return { name: ident, field: path, sql: `CREATE INDEX "${ident}" ON documents(${hash(field(path))}) WHERE tbl = ${tableLiteral(name)}` };
    });
}

export type FilteredSearch = {
  name: string;
  table: Table;
  index: VectorIndexDef;
  vector: number[];
  limit: number;
  /** Documents match with any one of these. */
  any: { field: string; value: unknown }[];
  /** The same as a condition. */
  filter: { sql: string; params: unknown[] };
};

export async function searchFiltered(tx: Exec, search: FilteredSearch): Promise<{ id: string; distance: number }[]> {
  const { name, index, limit, filter } = search;
  if (!search.any.length) return [];
  const vector = postgresDialect.encodeVector(search.vector);
  const inTable = `tbl = ${tableLiteral(name)}`;
  const matching = conditions(search);
  // Each value is looked up by itself (OFFSET 0), or Postgres may go through the whole table instead of the condition's index
  // where its statistics say that's small, as they do right after documents were added.
  const from = ({ sql, values }: Condition) => {
    const docs = `(SELECT id FROM documents WHERE ${inTable} AND ${sql} OFFSET 0) AS docs`;
    return values ? `FROM (SELECT DISTINCT ${values} AS key FROM jsonb_array_elements(?::text::jsonb)) AS keys, LATERAL ${docs}` : `FROM ${docs}`;
  };
  const indexes = vectorFilterIndexes(name, search.table!, index).filter((i) => search.any.some((m) => m.field === i.field));
  const missing = [`${search.any.some((m) => systemKind(m.field))}`, ...indexes.map(() => "to_regclass(?) IS NULL")].join(" OR ");
  const settings = await tx.get(`${SETTINGS}${missing} AS missing`, indexes.map((i) => `"${i.name}"`));

  // Without its index, counting would read every document. An older version drops the ones it doesn't know when it starts next to this one.
  if (index.dimensions <= PG_HNSW_MAX_DIMENSIONS && !settings!.missing) {
    const few = Math.max(Math.min(MAX_FEW, Math.floor(FEW_NUMBERS / index.dimensions)), limit * 5);
    const counts = matching.map((cond) => `(SELECT count(*) FROM (SELECT 1 ${from(cond)} LIMIT ${MAX_COUNTED}) AS some_docs)`);
    const found = await tx.get(`${SCAN_SETTINGS}, ${VECTORS} AS vectors FROM (SELECT ${counts.join(" + ")} AS n OFFSET 0) AS found`, [
      `"${vectorIndexName(name, index.name)}"`,
      ...matching.flatMap((c) => c.params),
    ]);
    const n = Number(found!.n);
    if (n === 0) return [];
    const passed = (limit * FOUND * Number(found!.vectors ?? 0)) / n;
    if (n > few && (n >= MAX_COUNTED || passed <= n * PASSED)) {
      const { where, distance } = postgresDialect.vectorSql(name, index) as { where: string[]; distance: string };
      // A scan that continues finds them only roughly in order, but Postgres takes it to be sorted by distance. It isn't by `distance + 0`.
      const rows = await tx.all(
        `SELECT id, distance FROM (SELECT id, ${distance} AS distance FROM documents WHERE ${[inTable, ...where, filter.sql].join(" AND ")} ` +
          `ORDER BY distance LIMIT ${limit * FOUND}) AS near ORDER BY distance + 0, id LIMIT ${limit}`,
        [vector, ...filter.params],
      );
      if (rows.length === limit) return rows as { id: string; distance: number }[];
    }
  }

  // One by one. OFFSET 0 keeps the steps apart: a document is read once, and its vector is only taken from it if it matches.
  const ids = matching.map((cond) => `ARRAY(SELECT id ${from(cond)})`).join(" || ");
  const some = settings!.missing ? { sql: inTable, params: [] } : { sql: `id = ANY(${ids})`, params: matching.flatMap((c) => c.params) };
  const n = index.dimensions;
  const vec = `doc #> '{${checkPath(index.vectorField).split(".").join(",")}}'`;
  const rows = await tx.all(
    `SELECT id, distance FROM (SELECT id, (CASE WHEN jsonb_typeof(vec) <> 'array' THEN NULL WHEN jsonb_array_length(vec) <> ${n} THEN NULL ` +
      `ELSE vec::text END)::vector(${n}) <=> ?::text::vector(${n}) AS distance ` +
      `FROM (SELECT id, ${vec} AS vec FROM documents WHERE ${some.sql} AND ${filter.sql} OFFSET 0) AS docs OFFSET 0) AS compared ` +
      `WHERE distance IS NOT NULL ORDER BY distance, id LIMIT ${limit}`,
    [vector, ...some.params, ...filter.params],
  );
  return rows as { id: string; distance: number }[];
}

/** `values`: what `keys.key` is for each of the values asked for, which are its parameter. */
type Condition = { sql: string; values?: string; params: unknown[] };

/** The filter as conditions that each have an index. By a hash, so they may let another document through. */
function conditions({ table, any }: FilteredSearch): Condition[] {
  const conds: Condition[] = [];
  for (const [path, matches] of Map.groupBy(any, (m) => m.field)) {
    const indexed = hasOwnIndex(table, path) ? (value: string) => value : hash;
    const values = matches.map((m) => m.value ?? null);
    conds.push({ sql: `${indexed(field(path))} = keys.key`, values: indexed("value"), params: [JSON.stringify(values)] });
    if (values.includes(null)) conds.push({ sql: `${indexed(field(path))} IS NULL`, params: [] }); // no such field
  }
  return conds;
}

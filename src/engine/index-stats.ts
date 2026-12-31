// What Postgres knows about the values in onebase's indexes. ANALYZE collects it, which autovacuum runs, but the planner
// makes no use of it: these indexes are of expressions, and hold one table each (WHERE tbl = ...). For those it guesses, 0.5%
// of the documents for any `=` and a third for any `>`. So with conditions on two indexes it can't tell which leaves few
// documents, and may go through hundreds of thousands. This reads the numbers, for QueryImpl to do that where they're clear.
//
// They may be old, or wrong about a value, so they only ever decide how a query is written, never what it finds. And when a
// query that was to find few documents takes long, those are counted, and the numbers no longer believed if there are many.

import type { Exec } from "./driver";
import { unguardedNow } from "./guard";

type Condition = { op: "eq" | "gt" | "gte" | "lt" | "lte"; value: unknown };
/** `common`: the part of the index each of the commonest values has. `bounds`: the others, cut into parts of equal size. */
type Column = { rows: number; nulls: number; distinct: number; common: Map<string, number>; bounds: number[] | null };

const EVERY_MS = 60_000;
/** An index with fewer documents is quick to read, whichever it is. */
const MIN_ROWS = 1000;
/** Autovacuum runs ANALYZE after changes to a tenth of the documents. With this many, it doesn't, and nothing is certain. */
const MAX_CHANGED = 0.3;
const MAX_COUNTED = 1000;

const COLUMNS =
  "SELECT c.relname AS name, pg_get_indexdef(c.oid, a.attnum::int, true) AS field, c.reltuples::float8 AS rows, s.null_frac::float8 AS nulls, " +
  "s.n_distinct::float8 AS n, array_to_json(s.most_common_vals::text::text[])::text AS vals, array_to_json(s.most_common_freqs)::text AS freqs, " +
  "array_to_json(s.histogram_bounds::text::text[])::text AS bounds " +
  "FROM pg_class t JOIN pg_index i ON i.indrelid = t.oid AND i.indisvalid JOIN pg_class c ON c.oid = i.indexrelid " +
  "JOIN pg_namespace ns ON ns.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid " +
  "JOIN pg_stats s ON s.schemaname = ns.nspname AND s.tablename = c.relname AND s.attname = a.attname " +
  `WHERE t.oid = 'documents'::regclass AND c.relname LIKE 'cl\\_%' AND c.reltuples >= ${MIN_ROWS} ` +
  `AND pg_stat_get_mod_since_analyze(t.oid) <= t.reltuples * ${MAX_CHANGED} ORDER BY c.relname, a.attnum`;

export class IndexStats {
  private columns = new Map<string, Column>();
  private next = 0;
  /** A hash of what the columns were made from: the same until ANALYZE runs again. */
  private from = "";
  /** For conditions that check() counted for: how many documents they found, up to one more than `most`. */
  private counted = new Map<string, { found: number; most: number }>();
  private counting = false;

  constructor(private readonly read: (fn: (tx: Exec) => Promise<void>) => Promise<void>) {}

  /**
   * Which part of an index's documents meets these conditions on one of its fields, from 0 to 1. Null if that isn't known.
   * Nobody waits for the numbers: they're read in the background, when something asks and the last ones are a minute old.
   */
  part(index: string, field: string, conds: Condition[]): number | null {
    if (unguardedNow() >= this.next) void this.load();
    const column = this.columns.get(`${index} ${field}`);
    if (!column || conds.some(({ value }) => value === undefined || value === null || typeof value === "object")) return null;
    const { rows, nulls, distinct, common, bounds } = column;
    let rest = 1 - nulls;
    for (const part of common.values()) rest -= part;
    rest = Math.max(0, rest);
    const eq = conds.find((c) => c.op === "eq");
    if (eq) {
      const others = (distinct < 0 ? -distinct * rows : distinct) - common.size;
      return common.get(JSON.stringify(eq.value)) ?? Math.max(rest / Math.max(1, others), 1 / rows);
    }
    // Only for numbers: Postgres orders strings by its own rules.
    if (!bounds || conds.some((c) => typeof c.value !== "number")) return null;
    const is = conds as { op: string; value: number }[];
    const from = Math.max(-Infinity, ...is.filter((c) => c.op.startsWith("g")).map((c) => c.value));
    const to = Math.min(Infinity, ...is.filter((c) => c.op.startsWith("l")).map((c) => c.value));
    let sum = rest * Math.max(0, below(bounds, to) - below(bounds, from));
    for (const [text, part] of common) {
      const x = Number(text);
      if (is.every(({ op, value }) => (op === "gt" ? x > value : op === "gte" ? x >= value : op === "lt" ? x < value : x <= value))) sum += part;
    }
    return Math.max(sum, 1 / rows);
  }

  /** How many documents an index has that part() knows this field of. */
  rows(index: string, field: string): number {
    return this.columns.get(`${index} ${field}`)?.rows ?? 0;
  }

  /** Whether these conditions were found to meet more than `most` documents, although the numbers say they don't. */
  wrong(index: string, conds: Condition[], most: number): boolean {
    return (this.counted.get(countedAs(index, conds))?.found ?? 0) > most;
  }

  /**
   * Has `count` find that out, in the background and one at a time. If it's so, that holds until ANALYZE has run again.
   * If not, it can change with every write, and is asked again after a while.
   */
  check(index: string, conds: Condition[], most: number, count: (tx: Exec) => Promise<number>) {
    const key = countedAs(index, conds);
    const before = this.counted.get(key);
    if (this.counting || (before && before.most >= most)) return;
    this.counting = true;
    const from = this.from;
    void this.read(async (tx) => {
      const found = await count(tx);
      if (this.counted.size >= MAX_COUNTED) this.counted.clear();
      if (from === this.from) this.counted.set(key, { found, most });
    })
      .catch(() => {})
      .finally(() => (this.counting = false));
  }

  /** Never throws. Without numbers, Postgres decides alone. */
  async load(): Promise<void> {
    this.next = unguardedNow() + EVERY_MS;
    const columns = new Map<string, Column>();
    let from = "";
    try {
      await this.read(async (tx) => {
        const rows = await tx.all(COLUMNS);
        from = String(Bun.hash(JSON.stringify(rows)));
        for (const row of rows) {
          // (doc -> 'address'::text) -> 'city'::text
          const field = [...(row.field as string).matchAll(/'([^']*)'::text/g)].map((m) => m[1]).join(".");
          if (field) columns.set(`${row.name} ${field}`, toColumn(row));
        }
      });
    } catch {
      columns.clear();
    }
    this.columns = columns;
    if (from !== this.from) this.counted.clear();
    else for (const [key, { found, most }] of this.counted) if (found <= most) this.counted.delete(key);
    this.from = from;
  }
}

/** Ranges of an index count as one: what they start from is often the time, and never the same. */
const countedAs = (index: string, conds: Condition[]) => JSON.stringify([index, ...conds.map(({ op, value }) => (op === "eq" ? value : op))]);

/** The part of the values below `x`, as if those between two bounds were spread evenly. */
function below(bounds: number[], x: number): number {
  const i = bounds.findIndex((bound) => bound > x);
  if (i < 0) return 1;
  return i === 0 ? 0 : (i - 1 + (x - bounds[i - 1]!) / (bounds[i]! - bounds[i - 1]!)) / (bounds.length - 1);
}

function toColumn(row: Record<string, any>): Column {
  const values = (json: string | null) => ((JSON.parse(json ?? "[]") ?? []) as string[]).map((text) => JSON.parse(text) as unknown);
  const parts = JSON.parse(row.freqs ?? "[]") as number[];
  const common = values(row.vals);
  const bounds = values(row.bounds);
  // A field with values of several kinds has no order that's known here.
  const numbers = common.length + bounds.length > 0 && [...common, ...bounds].every((value) => typeof value === "number");
  return {
    rows: row.rows,
    nulls: row.nulls,
    distinct: row.n,
    common: new Map(common.map((value, i) => [JSON.stringify(value), parts[i]!])),
    bounds: numbers ? (bounds as number[]) : null,
  };
}

// Builds the search and vector indexes a deploy adds to a SQLite database, while the server goes on
// answering. In the deploy's transaction, on the server's one thread, nothing would be answered until
// every document was read: 13 seconds for 100,000 embeddings, and for more than the watchdog allows
// (watchdog.ts) the server was killed in the middle, again at each try.
//
// These indexes are tables of their own, so they can be filled a few documents at a time under
// another name. From the moment such a table exists, every write keeps it in step just like the
// indexes in use (DatabaseImpl.syncSearch and syncVectors), whether its document had its turn or not.
// So after the last batch it's complete, and the deploy's transaction only gives it its name.
// Nothing searches it before that. What a failed deploy or a killed server leaves is dropped, never
// continued: other code may have written documents since.

import type { SchemaDefinition, SearchIndexDef, VectorIndexDef } from "../schema";
import { OnebaseError, searchIndexName, vectorIndexName } from "./database";
import type { Exec, SqliteDriver } from "./driver";
import type { Logger } from "./runtime";

/** An index being filled in the table `building`, to become `name`. */
export type IndexBuild = {
  name: string;
  building: string;
  table: string;
  /** What _indexes will say about it: the same as if the deploy's transaction had made it. */
  def: string;
  /** Statements that make the table and fill it. All but the first end in the conditions a document must meet. */
  create: string[];
  /** Holds for a document (or its row in _search_ids, `s`) that isn't in the table yet. */
  absent: string;
} & ({ search: SearchIndexDef; vector?: undefined } | { vector: VectorIndexDef; search?: undefined });

/** Tables with this many documents or fewer are left to the deploy's transaction: that takes a few milliseconds. */
const SMALL_TABLE = 200;
/** How long one batch may take, more or less. Everything else on this thread waits for it. */
const BATCH_MS = 10;
const MAX_BATCH = 1000;

const PREFIX = "building_";

type Position = [ct: number, id: string];

export class IndexBuilds {
  /** The indexes that writes have to keep in step now, besides those of the running code. */
  current: readonly IndexBuild[] = [];

  constructor(
    private readonly driver: SqliteDriver,
    private readonly log: () => Logger,
    private readonly stopping: () => boolean,
  ) {}

  /**
   * Fills the search and vector indexes that `schema` has and the database doesn't, for applySchema()
   * to put in place. False if there was nothing to do. The caller must call finished() once they're
   * in place, or abandon().
   */
  async build(schema: SchemaDefinition<any> | null): Promise<boolean> {
    const missing = await this.driver.read((tx) => this.missing(tx, schema));
    if (!missing.length) return false;
    await this.driver.write(
      async (tx) => {
        for (const index of missing) {
          await tx.run(`DROP TABLE IF EXISTS "${index.building}"`);
          await tx.run(index.create[0]!);
        }
      },
      // Before the next write, so that none is missed.
      () => (this.current = missing),
    );
    for (const index of missing) await this.fill(index);
    return true;
  }

  private async missing(tx: Exec, schema: SchemaDefinition<any> | null): Promise<IndexBuild[]> {
    const { dialect } = this.driver;
    const existing = new Map((await tx.all("SELECT name, def FROM _indexes")).map((r) => [r.name as string, r.def as string]));
    const missing: IndexBuild[] = [];
    for (const [table, def] of Object.entries(schema?.tables ?? {}) as [string, { searchIndexes?: SearchIndexDef[]; vectorIndexes?: VectorIndexDef[] }][]) {
      const found: IndexBuild[] = [];
      for (const search of def.searchIndexes ?? []) {
        const name = searchIndexName(table, search.name);
        const building = PREFIX + name;
        const { create } = dialect.searchIndex(building, table, search.searchField);
        const absent = `NOT EXISTS (SELECT 1 FROM "${building}" WHERE rowid = s.rid)`;
        found.push({ name, building, table, def: dialect.searchIndex(name, table, search.searchField).def, create, absent, search });
      }
      for (const vector of def.vectorIndexes ?? []) {
        const name = vectorIndexName(table, vector.name);
        const building = PREFIX + name;
        const { create } = dialect.vectorIndex(building, table, vector);
        const absent = `NOT EXISTS (SELECT 1 FROM "${building}" WHERE doc_id = id)`;
        found.push({ name, building, table, def: dialect.vectorIndex(name, table, vector).def, create, absent, vector });
      }
      const wanted = found.filter((index) => existing.get(index.name) !== index.def);
      if (wanted.length && (await tx.get(`SELECT 1 FROM documents WHERE tbl = ? LIMIT 1 OFFSET ${SMALL_TABLE}`, [table]))) missing.push(...wanted);
    }
    return missing;
  }

  /** Puts every document that was there before the build into the index, oldest first, a batch per transaction. */
  private async fill(index: IndexBuild) {
    const { table } = index;
    const what = `${index.search ? "search" : "vector"} index "${(index.search ?? index.vector).name}" on "${table}"`;
    this.log().info(`Building ${what}. The running code stays live until it's done.`);
    const begun = performance.now();
    // Later documents are in it already.
    const newest = await this.driver.read((tx) => tx.get("SELECT ct, id FROM documents WHERE tbl = ? ORDER BY ct DESC, id DESC LIMIT 1", [table]));
    const end: Position | null = newest && [Number(newest.ct), newest.id];
    let after: Position | null = [-1, ""];
    let size = 10;
    while (end && after !== end) {
      if (this.stopping()) throw new OnebaseError("The server is shutting down, so this deploy was given up. Nothing changed.");
      const from: Position = after!;
      let started = 0;
      let took = 0;
      await this.driver.write(
        async (tx) => {
          started = performance.now();
          const last = await tx.get(
            `SELECT ct, id FROM documents WHERE tbl = ? AND (ct, id) > (?, ?) AND (ct, id) < (?, ?) ORDER BY ct, id LIMIT 1 OFFSET ?`,
            [table, ...from, ...end, size - 1],
          );
          after = last ? [Number(last.ct), last.id] : end;
          for (const sql of batchSql(index)) await tx.run(sql, [...from, ...after]);
        },
        () => (took = performance.now() - started), // with the commit, which can take longer than the rest
      );
      size = Math.min(MAX_BATCH, Math.max(1, Math.round(size * Math.min(2, BATCH_MS / took))));
      await Bun.sleep(took); // others get at least half the time
    }
    this.log().info(`Built ${what} in ${((performance.now() - begun) / 1000).toFixed(1)}s.`);
  }

  /** The indexes are in place, and the new code keeps them in step from here. */
  finished() {
    this.current = [];
  }

  /** The deploy failed: drops what was built for it. */
  async abandon() {
    const failed = this.current;
    if (!failed.length) return;
    try {
      await this.driver.write(
        (tx) => this.drop(tx, failed.map((index) => index.building)),
        () => this.finished(), // not sooner: writes need the tables until then
      );
    } catch {
      this.finished(); // a full disk, say. They're dropped by the next start, or the next try.
    }
  }

  /** At startup: drops what a killed server left. */
  async removeLeftovers() {
    // FTS5 has tables of its own behind each of its tables, and drops them itself.
    const left = await this.driver.read((tx) =>
      tx.all(`SELECT name FROM sqlite_master WHERE name GLOB '${PREFIX}vx_*' OR (name GLOB '${PREFIX}sx_*' AND sql LIKE 'CREATE VIRTUAL TABLE %')`),
    );
    if (left.length) await this.driver.write((tx) => this.drop(tx, left.map((r) => r.name)));
  }

  private async drop(tx: Exec, tables: string[]) {
    for (const table of tables) await tx.run(`DROP TABLE IF EXISTS "${table}"`);
    // As in applySchema(): the row ids are only for search indexes.
    if (!(await tx.get("SELECT 1 FROM _indexes WHERE name GLOB 'sx_*' LIMIT 1"))) await tx.run("DELETE FROM _search_ids");
  }
}

/** Fills an index with the documents after one position, up to another, that aren't in it yet. */
export function batchSql(index: IndexBuild): string[] {
  const range = "(ct, id) > (?, ?) AND (ct, id) <= (?, ?)";
  return index.create.slice(1).map((sql) => `${sql} AND ${range}${sql.startsWith(`INSERT INTO "${index.building}"`) ? ` AND ${index.absent}` : ""}`);
}

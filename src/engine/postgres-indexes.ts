// Changes of indexes on Postgres. CREATE INDEX in the transaction of a deploy (or a start) lets
// nobody write until that commits: 20 seconds for a search index on 500,000 documents. So the
// indexes of a database with many documents are built before it, with CREATE INDEX CONCURRENTLY,
// under a name of their own. Postgres keeps them in step with every write by itself, and the
// transaction then only gives them their real name.
//
// One instance changes indexes at a time, holding a lock (see lock()). An index that's being built
// and a transaction that wants to create or drop another would wait for each other, and everybody's
// writes behind them. It's also what lets several instances start at once with a new schema: the
// first one creates its indexes, and the others find them there.
//
// What a failed deploy or a killed instance leaves is dropped, never continued. Only Postgres
// itself would use such an index, and only if it's complete, but it makes writes slower.

import type { SchemaDefinition } from "../schema";
import { OnebaseError, wantedIndexes, type BuiltIndex } from "./database";
import type { Connection, Exec, PostgresDriver } from "./driver";
import type { Logger } from "./runtime";

const LOCK = 7302462; // PostgresDriver.init() has the number before
const PREFIX = "onebase_building_";
/** With this many documents or fewer, in all tables, the transaction does it: that takes a few milliseconds. */
const SMALL_DATABASE = 1000;
/** Before 14.4, CREATE INDEX CONCURRENTLY could miss rows (14.0 to 14.3) or go on after its instance was killed (13). */
const MIN_VERSION = 140004;

/** Another transaction was in the way for too long, or waited for this one. */
const inTheWay = (err: any) => err?.errno === "55P03" || err?.errno === "40P01";

/** `complete`: false while it's being built, and if that failed. */
type Build = BuiltIndex & { complete: boolean };

/** Held while indexes are changed, from before the build until the transaction is over. */
export type IndexChanges = {
  /** For applySchema() to put in place. */
  built: readonly BuiltIndex[];
  /** Another instance changed indexes first, so there may be a new deployment too. */
  waited: boolean;
  /** The transaction has committed or failed: drops what it didn't put in place, and lets others go on. Never throws. */
  done(): Promise<void>;
};

export class PostgresIndexes {
  /** A build waits for the transactions that were open before it. Those of onebase end sooner than this. */
  buildWaits = "30s";
  /** The same for dropping what was left, which can be tried again later. */
  dropWaits = "5s";
  private cleaning = false;

  constructor(
    private readonly driver: PostgresDriver,
    private readonly log: () => Logger,
    private readonly stopping: () => boolean,
  ) {}

  /** To be called before the transaction that brings the indexes in line with `schema`. Null if they are already. */
  async prepare(schema: SchemaDefinition<any> | null): Promise<IndexChanges | null> {
    const found = await this.driver.read((tx) => this.compare(tx, schema));
    if (!found.missing.length && !found.removed) {
      if (found.left.length) void this.cleanUp();
      return null;
    }
    const lock = await this.driver.connect!();
    let conn: Connection | null = null;
    const built: Build[] = [];
    const done = async () => {
      let left = false;
      try {
        if (conn && built.length) left = !(await this.dropLeft(conn));
      } catch {
        left = true; // the connection was lost, say
      }
      await conn?.close();
      await lock.close();
      if (left) void this.cleanUp();
    };
    try {
      conn = await this.driver.connect!();
      const waited = await this.lock(lock, conn);
      const { missing, left, large } = await this.driver.read((tx) => this.compare(tx, schema));
      if ((large || left.length) && (await this.canBuild(conn))) {
        await this.dropLeft(conn);
        if (large) await this.build(conn, missing, built);
      }
      return { built: built.filter((index) => index.complete), waited, done };
    } catch (err) {
      await done();
      throw err;
    }
  }

  private async compare(tx: Exec, schema: SchemaDefinition<any> | null) {
    const wanted = wantedIndexes(this.driver.dialect, schema);
    const existing = new Map((await tx.all("SELECT name, def FROM _indexes")).map((r) => [r.name as string, r.def as string]));
    const missing = [...wanted].filter(([name, { def }]) => existing.get(name) !== def);
    return {
      missing,
      removed: [...existing.keys()].some((name) => !wanted.has(name)),
      left: await leftBehind(tx),
      large: missing.length > 0 && !!(await tx.get(`SELECT 1 FROM documents LIMIT 1 OFFSET ${SMALL_DATABASE}`)),
    };
  }

  /** Waits until no other instance is changing indexes. True if it had to. */
  private async lock(lock: Connection, conn: Connection): Promise<boolean> {
    let waited = false;
    for (;;) {
      if (await this.tryLock(lock, conn)) return waited;
      if (this.stopping()) throw new OnebaseError("The server is shutting down, so the indexes weren't changed.");
      if (!waited) this.log().info("Another instance is changing indexes. This one waits until it's done.");
      waited = true;
      await Bun.sleep(200);
    }
  }

  /**
   * The lock belongs to a transaction on `lock` that stays open and does nothing else: a connection
   * pooler between here and Postgres can't mix that up, and it's gone with this process.
   *
   * A build waits for the end of every transaction that it finds able to see old rows. So one that
   * didn't get the lock ends at once, or the instance that has it would wait for this one. The one
   * that got it runs SET, which ends the statement before: until then it could see old rows itself.
   */
  private async tryLock(lock: Connection, conn: Connection): Promise<boolean> {
    await lock.run("BEGIN ISOLATION LEVEL READ COMMITTED");
    if ((await lock.get("SELECT pg_try_advisory_xact_lock(?) AS ok", [LOCK]))!.ok) {
      await lock.run("SET LOCAL idle_in_transaction_session_timeout = 0");
      if (!(await this.building(conn))) return true;
    }
    await lock.run("ROLLBACK");
    return false;
  }

  /** Whether an index of the documents is being built, by an instance that was just killed or by a person. */
  private async building(conn: Connection): Promise<boolean> {
    if ((await version(conn)) < 120000) return false; // no such view yet
    return !!(await conn.get("SELECT 1 FROM pg_stat_progress_create_index WHERE datname = current_database() AND relid = 'documents'::regclass LIMIT 1"));
  }

  /** Whether indexes can be built and dropped with CONCURRENTLY here, and sets the connection up for it. */
  private async canBuild(conn: Connection): Promise<boolean> {
    if ((await version(conn)) < MIN_VERSION) return false;
    try {
      // Or Postgres would finish an index although the instance that wanted it is gone.
      await conn.run("SET client_connection_check_interval = '1s'");
    } catch {
      return false; // not on every system Postgres runs on
    }
    await conn.run("SET statement_timeout = 0");
    return true;
  }

  /** Builds the indexes one after another. Those that something is in the way of are left to the transaction, which doesn't wait for others' reads. */
  private async build(conn: Connection, missing: [string, { def: string; create: string[] }][], built: Build[]) {
    await conn.run(`SET lock_timeout = '${this.buildWaits}'`);
    for (const [name, { def, create }] of missing) {
      const plain = `CREATE INDEX "${name}" `;
      if (!create.some((sql) => sql.startsWith(plain))) continue; // a vector too long for an index
      if (this.stopping()) throw new OnebaseError("The server is shutting down, so the indexes weren't changed.");
      const index: Build = { name, def, building: PREFIX + crypto.randomUUID().replaceAll("-", ""), complete: false };
      built.push(index);
      this.log().info(`Building index ${name}. Requests are served meanwhile.`);
      const begun = performance.now();
      try {
        for (const sql of create) await conn.run(sql.startsWith(plain) ? `CREATE INDEX CONCURRENTLY "${index.building}" ${sql.slice(plain.length)}` : sql);
      } catch (err) {
        if (!inTheWay(err)) throw err;
        this.log().warn(
          `Index ${name} couldn't be built next to other work, because a transaction on this database has been open for too long (a backup, say). ` +
            `Writes wait now until it's built.`,
        );
        return;
      }
      index.complete = true;
      this.log().info(`Built index ${name} in ${((performance.now() - begun) / 1000).toFixed(1)}s.`);
    }
  }

  /** Drops the indexes that were built but never put in place. The caller holds the lock. False if one is still there. */
  private async dropLeft(conn: Connection): Promise<boolean> {
    await conn.run(`SET lock_timeout = '${this.dropWaits}'`);
    try {
      for (const name of await leftBehind(conn)) await conn.run(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      return true;
    } catch (err) {
      if (inTheWay(err)) return false;
      throw err;
    }
  }

  /** Drops what a killed instance left, in the background: an instance that's still building may have to finish first. */
  private async cleanUp() {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      while (!this.stopping() && !(await this.tryCleanUp())) await new Promise<void>((resolve) => void setTimeout(resolve, 5000).unref());
    } catch {
      // The next start or deploy tries again.
    } finally {
      this.cleaning = false;
    }
  }

  private async tryCleanUp(): Promise<boolean> {
    const lock = await this.driver.connect!();
    try {
      const conn = await this.driver.connect!();
      try {
        if (!(await this.tryLock(lock, conn))) return false;
        return !(await this.canBuild(conn)) || (await this.dropLeft(conn));
      } finally {
        await conn.close();
      }
    } finally {
      await lock.close();
    }
  }
}

async function version(conn: Exec): Promise<number> {
  return Number((await conn.get("SELECT current_setting('server_version_num') AS v"))!.v);
}

async function leftBehind(tx: Exec): Promise<string[]> {
  const rows = await tx.all(
    `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = 'documents'::regclass AND starts_with(c.relname::text, '${PREFIX}')`,
  );
  return rows.map((r) => r.relname as string);
}

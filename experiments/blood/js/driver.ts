// onebase's database driver, over the SQLite that's compiled into the server. As in onebase, writes run one
// after another in savepoints of a transaction they share, and are answered once that is saved. Reads
// use a second connection, which sees only what has been.

import { diskRoom, describeFullDisk, StorageFullError } from "../../../src/engine/disk";
import { getPath } from "../../../src/engine/database";
import { sqliteDialect, tableLiteral, type Dialect } from "../../../src/engine/dialect";
import type { Driver, Exec, Row } from "../../../src/engine/driver";
import { alreadyFinished } from "../../../src/engine/guard";
import type { VectorIndexDef } from "../../../src/schema";
import { native } from "./native";
import { later } from "./tasks";

export const RUN = 0;
export const GET = 1;
const ALL = 2;
/** Added to a kind: on the connection for reading. */
export const READER = 4;
const NOTHING: unknown[] = [];

/** Statements the engine keeps prepared, by the number both sides know them by: the text crosses over once. */
const MAX_STATEMENTS = 256;
const numbers = [new Map<string, number>(), new Map<string, number>()];
const owners: { map: Map<string, number>; sql: string }[] = [];
let next = 0;

function perform(kind: number, sql: string, params: unknown[]): any {
  const map = numbers[kind >> 2]!;
  let number = map.get(sql);
  const known = number !== undefined;
  if (number === undefined) {
    number = next;
    next = (next + 1) % MAX_STATEMENTS;
    const owner = owners[number];
    if (owner && owner.map.get(owner.sql) === number) owner.map.delete(owner.sql);
    owners[number] = { map, sql };
    map.set(sql, number);
  }
  try {
    return native.sql(kind, number, known ? null : sql, params);
  } catch (err) {
    map.delete(sql); // it may have failed to prepare, and then the number stands for nothing
    throw (err as { code?: string }).code === "SQLITE_FULL" ? new StorageFullError(describeFullDisk(path)) : err;
  }
}
let path = "";

/** Stands for a statement of onebase's that fills a new vector index: see `fill` below. The index's name comes after it. */
const FILL = "FILL ";
let fill: (tx: Tx, index: string) => Promise<{ changes: number }>;

const ENDED = new Error("This transaction has ended.");

export class Tx implements Exec {
  /** Why what comes now is refused: the call this belongs to has ended, or went over a limit. */
  dead: Error | null = null;
  /**
   * After how many rounds of the queue of jobs an answer is there. onebase's Deadline adds two to those of a function under a time
   * limit, and which of two writes side by side comes first depends on it.
   */
  rounds: 0 | 2 = 0;
  /** Savepoints that are open. Their names would each be a new statement: they become numbers. */
  private points: string[] | null = null;
  constructor(private readonly on: 0 | typeof READER) {}

  /** Right away. */
  send(kind: number, sql: string, params: unknown[]) {
    if (this.dead) throw this.refusal();
    return perform(kind | this.on, sql, params);
  }
  private refusal() {
    return this.dead === ENDED ? alreadyFinished() : this.dead!;
  }
  end() {
    this.dead ??= ENDED;
  }
  private point(sql: string) {
    if (this.dead) throw this.refusal();
    const points = (this.points ??= []);
    const at = sql.lastIndexOf(" ") + 1;
    const name = sql.slice(at);
    if (sql.startsWith("SAVEPOINT")) points.push(name);
    const place = points.indexOf(name);
    points.length = sql.startsWith("RELEASE") ? place : place + 1;
    return perform(RUN, `${sql.slice(0, at)}s${place}`, NOTHING);
  }
  all(sql: string, params: unknown[] = []): Promise<Row[]> {
    try {
      return native.soon(this.rounds, this.send(ALL, sql, params));
    } catch (err) {
      return this.refuse(err);
    }
  }
  get(sql: string, params: unknown[] = []): Promise<Row | null> {
    try {
      return native.soon(this.rounds, this.send(GET, sql, params)[0] ?? null);
    } catch (err) {
      return this.refuse(err);
    }
  }
  run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    if (sql.startsWith(FILL)) return fill(this, sql.slice(FILL.length));
    try {
      return native.soon(this.rounds, { changes: sql.includes("SAVEPOINT sp_") ? this.point(sql) : this.send(RUN, sql, params) });
    } catch (err) {
      return this.refuse(err);
    }
  }
  private refuse(err: unknown): Promise<never> {
    if (!this.rounds) return Promise.reject(err);
    return native.after(this.rounds, () => { throw err; }, 0);
  }
}

/** Something that writes. It says how it went with keep() or undo(). */
export interface Write {
  /** What AsyncLocalStorage holds for it. */
  readonly context: unknown;
  readonly tx: Tx;
  /** A deploy's: it may take as long as it needs, as a new index reads every document, and holds up those after it. */
  readonly deploys?: boolean;
  run(): void;
  /** What it wrote is on the disk. */
  saved(): void;
  failed(err: unknown): void;
}


/** What the driver needs from the server around it. */
export type Host = {
  /** The transaction has something in it: call commit() soon. */
  opened(): void;
  /** Whether whoever began the write runs only onebase's code once it's answered, so it needn't get a turn of its own. */
  isPlain(context: unknown): boolean;
  isDeploy(context: unknown): boolean;
  /** Vectors that may have changed, after the commit, and indexes that are others now. */
  vectors(changed: [index: string, id: string][], made: string[]): void;
  search(index: string, select: string, dimensions: number, vector: Float32Array, limit: number, tag: string | null): Promise<{ _id: string; _score: number }[]>;
  tableOf(index: VectorIndexDef): string;
};

/** The field whose value the in-memory vector index keeps next to each vector. */
const tagField = (index: VectorIndexDef) => index.filterFields[0] as string | undefined;

export class HostDriver implements Driver {
  readonly kind = "sqlite";
  readonly shared = false;
  readonly pipelined = true;
  readonly dialect: Dialect;
  private readonly queue: Write[] = [];
  running: Write | null = null;
  /** Writes in the open transaction, answered once it's saved. */
  private group: Write[] = [];
  private open = false;
  /** Asked to commit while a write was waiting for something. */
  private wanted = false;
  private changed: [string, string][] = [];
  /** Vector indexes made in the open transaction. */
  private made: string[] = [];
  private readonly vectorIndexes = new Map<string, { table: string; index: VectorIndexDef }>();
  /** How long the turn could still go on when a deploy's write began. */
  private left = 0;
  /** A deploy has changed the indexes, and its code isn't in place yet. The old code doesn't know them: nothing writes until resume(). */
  private held = false;

  constructor(readonly path_: string, private readonly host: Host, private readonly readOnly: boolean) {
    path = path_;
    fill = (tx, name) => this.fill(tx, name);
    this.dialect = this.makeDialect();
  }

  get description() {
    return `SQLite (${this.path_})`;
  }
  async init() {
    for (const sql of sqliteDialect.ddl) perform(RUN, sql, []);
  }
  async close() {}
  storageFull() {
    return (diskRoom(this.path_)?.room ?? 1) <= 0 ? describeFullDisk(this.path_) : null;
  }
  async optimize() {
    const left = native.patience(0);
    try {
      perform(RUN, "PRAGMA optimize = 0x10002", []);
    } finally {
      native.patience(left);
    }
  }

  async read<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    const tx = new Tx(READER);
    try {
      return await fn(tx);
    } finally {
      tx.end();
    }
  }

  write<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    if (this.readOnly) return Promise.reject(new Error("This engine only answers queries."));
    return new Promise<T>((resolve, reject) => {
      let value: T;
      const w: Write = {
        context: native.context(),
        tx: new Tx(0),
        deploys: this.host.isDeploy(native.context()),
        run: () => void fn(w.tx).then((result) => ((value = result), this.keep(w)), (err) => this.undo(w, err)),
        saved: () => this.answer(w, () => resolve(value)),
        failed: reject,
      };
      this.add(w);
    });
  }

  add(w: Write) {
    if (this.running || (this.held && !w.deploys)) this.queue.push(w);
    else this.start(w);
  }

  private next() {
    const w = this.held ? undefined : this.queue.shift();
    if (w) return this.start(w);
    if (this.wanted) this.host.opened();
    this.wanted = false;
  }

  resume() {
    if (!this.held) return;
    this.held = false;
    if (!this.running) this.next();
  }

  private start(w: Write) {
    this.running = w;
    if (w.deploys) this.left = native.patience(0);
    const before = native.context(w.context);
    try {
      if (!this.open) {
        perform(RUN, "BEGIN IMMEDIATE", NOTHING);
        this.open = true;
      }
      perform(RUN, "SAVEPOINT one", NOTHING);
      w.run();
    } catch (err) {
      this.undo(w, err);
    } finally {
      native.context(before);
    }
  }

  /** The next one gets no more time than it would have. */
  private over(w: Write) {
    if (w.deploys) native.patience(this.left);
  }

  keep(w: Write) {
    if (this.running !== w) return;
    try {
      perform(RUN, "RELEASE one", NOTHING);
    } catch (err) {
      return this.undo(w, err);
    }
    w.tx.end();
    if (!this.group.length) this.host.opened();
    this.group.push(w);
    this.over(w);
    if (w.deploys) this.held = true;
    this.running = null;
    this.next();
  }

  undo(w: Write, err: unknown) {
    if (this.running !== w) return;
    w.tx.end();
    this.over(w);
    this.running = null;
    if (this.open) {
      try {
        perform(RUN, "ROLLBACK TO one", NOTHING);
        perform(RUN, "RELEASE one", NOTHING);
      } catch {
        this.lose(err); // SQLite gave up on all of it, as when the disk is full
      }
    }
    w.failed(err);
    this.next();
  }

  /** Nothing in the open transaction was saved. */
  private lose(err: unknown) {
    this.open = false;
    try {
      perform(RUN, "ROLLBACK", []);
    } catch {}
    this.changed = [];
    this.made = [];
    for (const w of this.group.splice(0)) this.answer(w, () => w.failed(err));
  }

  private answer(w: Write, fn: () => void) {
    const before = native.context(w.context);
    if (this.host.isPlain(w.context)) fn();
    else later(fn);
    native.context(before);
  }

  /** Ends a write whose function will never finish. */
  stop(which: (context: unknown) => boolean, err: Error) {
    if (this.running && which(this.running.context)) this.undo(this.running, err);
  }

  /** Saves what has been written, and answers those who wrote it. */
  commit() {
    if (!this.open) return;
    if (this.running) return void (this.wanted = true);
    try {
      perform(RUN, "COMMIT", []);
    } catch (err) {
      return this.lose(err);
    }
    this.open = false;
    if (this.changed.length || this.made.length) this.host.vectors(this.changed.splice(0), this.made.splice(0));
    for (const w of this.group.splice(0)) w.saved();
  }

  // ---------- Documents and vectors ----------

  private makeDialect(): Dialect {
    const { host } = this;
    const plain = ({ _id, _creationTime, ...fields }: any) => fields;
    const dialect: Dialect & { wholeDoc(row: Row): unknown; wholeDocs(rows: Row[]): unknown[] } = {
      ...sqliteDialect,
      // A document is an object when it gets here, with its id and creation time in it.
      parseDoc: (doc) => plain(doc),
      /** build.ts puts these two where database.ts adds them itself. The document is still text until somebody looks inside. */
      wholeDoc: (row) => row.doc,
      wholeDocs: native.documents,
      // onebase fills a new index with an SQL function that isn't here.
      vectorIndex: (name, table, index) => {
        this.vectorIndexes.set(name, { table, index });
        const { def, create } = sqliteDialect.vectorIndex(name, table, index);
        return { def, create: [create[0]!, FILL + name] };
      },
      syncVector: async (tx, docId, entries) => {
        for (const { name, vector } of entries) {
          const { changes } = await tx.run(`DELETE FROM "${name}" WHERE doc_id = ?`, [docId]);
          if (vector) await tx.run(`INSERT INTO "${name}" (doc_id, vec) VALUES (?, ?)`, [docId, Float32Array.from(vector)]);
          if (vector || changes) this.changed.push([name, docId]);
        }
      },
      // For searches the index in memory can't do: every matching document's vector is compared here instead.
      vectorSql: (name, index) => ({
        from: `"${name}" JOIN documents ON documents.id = "${name}".doc_id`,
        where: [],
        vector: sqliteDialect.field(index.vectorField),
      }),
      async rankVectors(_tx, name, index, vector, limit, filter) {
        const field = tagField(index);
        if (filter && (filter.op !== "eq" || filter.field !== field)) return null;
        const tag = field ? `coalesce(d.doc -> '$.${field}', 'null')` : "''";
        const select = `SELECT d.id, v.vec, ${tag} FROM documents d CROSS JOIN "${name}" v ON v.doc_id = d.id WHERE d.tbl = ${tableLiteral(host.tableOf(index))}`;
        const wanted = filter ? JSON.stringify((filter as { value: unknown }).value ?? null) : null;
        return { results: host.search(name, select, index.dimensions, Float32Array.from(vector), limit, wanted) };
      },
    };
    return dialect;
  }

  /** Indexes the vectors of documents that were there before the index. */
  private async fill(tx: Tx, name: string) {
    const { table, index } = this.vectorIndexes.get(name)!;
    let changes = 0;
    for (let last = ""; ; ) {
      const rows = await tx.all(`SELECT id, ct, doc FROM documents WHERE tbl = ? AND id > ? ORDER BY id LIMIT 100`, [table, last]);
      for (const { id, doc } of rows) {
        const vector = getPath(doc, index.vectorField);
        if (!Array.isArray(vector) || vector.length !== index.dimensions) continue;
        await tx.run(`INSERT INTO "${name}" (doc_id, vec) VALUES (?, ?)`, [id, Float32Array.from(vector as number[])]);
        changes++;
      }
      if (rows.length < 100) break;
      last = rows.at(-1)!.id;
    }
    this.made.push(name);
    return { changes };
  }
}

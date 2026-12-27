// onebase's database driver, over the SQLite that's compiled into the server. As in onebase, writes run one
// after another in a transaction they share, and are answered once that is saved. Reads use a second
// connection, which sees only what has been.
//
// In onebase each has a savepoint, so that one that fails undoes only itself. For that SQLite copies every page a
// write changes, and few ever need it. So here what the transaction has done is noted instead (`redo`). If one fails
// after it has written, all of it is rolled back and the statements before it run again. They're the same ones
// on the same data, so they do the same. After that there are savepoints for a while, in case more fail.

import { diskRoom, describeFullDisk, StorageFullError } from "../../src/engine/disk";
import { getPath } from "../../src/engine/database";
import { sqliteDialect, tableLiteral, type Dialect } from "../../src/engine/dialect";
import type { Driver, Exec, Row } from "../../src/engine/driver";
import { alreadyFinished } from "../../src/engine/guard";
import type { VectorIndexDef } from "../../src/schema";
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
    throw failure(err, kind);
  }
}
export function failure(err: unknown, kind: number) {
  if (kind < READER && (err as { undone?: boolean }).undone) gone = err;
  return (err as { code?: string }).code === "SQLITE_FULL" ? new StorageFullError(describeFullDisk(path)) : err;
}
/** Those that native.row() and native.put() run. */
const READ = "SELECT id, tbl, ct, doc FROM documents WHERE id = ?";
const PUTS = ["", "INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?)", "UPDATE documents SET doc = ? WHERE id = ?", "DELETE FROM documents WHERE id = ?"] as const;
export const [, INSERT, UPDATE, DELETE] = [0, 1, 2, 3] as const;
let path = "";

/** Stands for a statement of onebase's that fills a new vector index: see `fill` below. The index's name comes after it. */
const FILL = "FILL ";
let fill: (tx: Tx, index: string) => Promise<{ changes: number }>;

/** What the open transaction has done: a kind, a statement and its parameters, one after another. null: its writes have savepoints. */
let redo: unknown[] | null = null;
/** In `redo`, for statements the engine has noted itself: it's followed by the first of them and the one after the last. */
const ENGINE = -1;
/** How many of those are in `redo`. */
let gathered = 0;
function gather(until: number) {
  if (redo && until > gathered) redo.push(ENGINE, gathered, until);
  gathered = until;
}
/** How much more may be noted: characters, and 1000 for each statement. Once it's used up nothing more is noted, and the writes after the running one get savepoints. */
let room = 0;
const ROOM = 4_000_000;
/** So many writes have savepoints after one that failed. */
const CAREFUL = 1000;
/** Why there's no transaction any more: SQLite gave up on all of it, as when the disk is full. */
let gone: unknown = null;

const ENDED = new Error("This transaction has ended.");
const INTERRUPTED = "This write was undone because another one next to it failed. Try again.";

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
    if (this.on) return perform(kind | READER, sql, params);
    if (gone) throw gone;
    const result = perform(kind, sql, params);
    // Undoing the running write takes only what was noted before it, so it doesn't matter if its own don't fit.
    if (redo && room > 0 && (kind === RUN || !sql.startsWith("SELECT"))) {
      redo.push(kind, sql, params);
      room -= 1000;
      for (let i = 0; i < params.length; i++) {
        const value = params[i] as string | Uint8Array | number | null;
        if (typeof value === "string" || value instanceof Uint8Array) room -= value.length;
      }
    }
    return result;
  }
  private refusal() {
    return this.dead === ENDED ? alreadyFinished() : this.dead!;
  }
  /** A document's row. */
  row(id: string): Row | null {
    const on = this.on_;
    let row: Row | null | undefined;
    return on < 0 || (row = native.row(on, id)) === undefined ? (this.send(GET, READ, [id])[0] ?? null) : row;
  }
  /** Writes a document. `size`: about how much there is in the parameters. */
  put(which: 1 | 2 | 3, params: unknown[], size: number) {
    if (this.on_) return void this.send(RUN, PUTS[which], params); // that says why it can't
    try {
      native.put(which, params);
    } catch (err) {
      throw failure(err, RUN);
    }
    if (redo && room > 0) {
      redo.push(RUN, PUTS[which], params);
      room -= 1000 + size;
    }
  }
  /** native.rewrite(), noted like put(). undefined: it has to be done step by step. */
  rewrite(how: 1 | 2, table: number, id: string, before: object, value: unknown, validator: unknown, budget: object): string | undefined {
    if (this.on_) return undefined;
    let text: string | undefined;
    try {
      text = native.rewrite(how, table, id, before, value, validator, budget);
    } catch (err) {
      throw failure(err, RUN);
    }
    if (text !== undefined && redo && room > 0) {
      redo.push(RUN, PUTS[UPDATE], [text, id]);
      room -= 1000 + text.length;
    }
    return text;
  }
  /** Which connection a statement would go to now, 0 or READER. -1: neither, it's refused. */
  get on_() {
    return this.dead || (!this.on && gone) ? -1 : this.on;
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
    return this.send(RUN, `${sql.slice(0, at)}s${place}`, NOTHING);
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

/**
 * How long a write may compute while others wait, in ms. Then it's undone, and goes on when it's known that it ends: see
 * `rehearse` in runtime.ts.
 */
export const HURRY_MS = 100;
/** Why such a write is undone. */
export const PUT_OFF = Object.assign(new Error("put off"), { putOff: true });
/** Why one is undone that was only tried. */
const TRIED = new Error("tried");

/** Something that writes. It says how it went with keep() or undo(). */
export interface Write {
  /** What AsyncLocalStorage holds for it. */
  readonly context: unknown;
  readonly tx: Tx;
  /** A deploy's: it may take as long as it needs, as a new index reads every document, and holds up those after it. */
  readonly deploys?: boolean;
  /** It's one of the app's mutations, which only write documents: what it does can be done again. */
  readonly light?: boolean;
  /** It can run again later. */
  readonly canWait?: boolean;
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
  /** Whether what it writes can be undone and done later: it's a client's mutation. */
  canWait(context: unknown): boolean;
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
  /** Where in `redo` the running write begins; -1, it has a savepoint. */
  private mark = -1;
  private careful = 0;
  /** The transaction doesn't have all it should: again() didn't get to its end. */
  private partial = false;
  /** Mutations that the engine runs itself. Those one after another are one write here: see `ran` in fast.ts. */
  ran: Write | null = null;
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

  /** The next write in the queue starts in a turn of its own, soon. */
  private due = false;

  /** `readOnly`: it only answers queries. `rehearses`: it writes, but nothing is kept. */
  constructor(readonly path_: string, private readonly host: Host, private readonly readOnly: boolean, private readonly rehearses = false) {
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

  /** `committed`: a deploy puts its code in place with it. Those that wait to write go on after that, see `held`. */
  write<T>(fn: (tx: Exec) => Promise<T>, committed?: (result: T) => void): Promise<T> {
    if (this.readOnly) return Promise.reject(new Error("This engine only answers queries."));
    return new Promise<T>((resolve, reject) => {
      let value: T;
      const w: Write = {
        context: native.context(),
        tx: new Tx(0),
        deploys: this.host.isDeploy(native.context()),
        canWait: this.host.canWait(native.context()),
        run: () => void fn(w.tx).then((result) => ((value = result), this.keep(w)), (err) => this.undo(w, err)),
        saved: () =>
          this.answer(w, () => {
            try {
              committed?.(value);
            } catch (err) {
              return reject(err); // it stays saved
            }
            resolve(value);
          }),
        failed: reject,
      };
      this.add(w);
    });
  }

  add(w: Write) {
    if (this.running || this.due || (this.held && !w.deploys)) this.queue.push(w);
    else this.start(w);
  }

  /** In a turn of its own: if that goes over a limit, only what it does is lost, and not what the one before still had to do. */
  private next() {
    if (this.due) return;
    if (this.queue.length && !this.held) {
      this.due = true;
      const before = native.context(this.queue[0]!.context);
      later(() => {
        this.due = false;
        if (this.running) return;
        const w = this.held ? undefined : this.queue.shift();
        if (w) this.start(w);
        else this.next();
      });
      native.context(before);
    }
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
      if (this.partial) this.lose(new Error(INTERRUPTED));
      if (!this.open) this.begin();
      const left = native.yields();
      if (left >= 0) room = left;
      if (this.careful) this.careful--;
      native.hurry(w.canWait ? HURRY_MS : 0, this.group.length > 0);
      if (redo && w.light && room > 0) {
        gather(native.noted());
        this.mark = redo.length;
      } else {
        this.mark = -1;
        redo = null;
        perform(RUN, "SAVEPOINT one", NOTHING);
      }
      w.run();
    } catch (err) {
      this.undo(w, err);
    } finally {
      native.context(before);
    }
  }

  private begin() {
    gone = redo = null;
    perform(RUN, "BEGIN IMMEDIATE", NOTHING);
    this.open = true;
    if (this.careful) return;
    redo = [];
    room = ROOM;
  }

  // ---------- Mutations that the engine runs itself: see engines/call.c ----------

  /** It wants to: how much it may note, or 0 if one can't begin right now, or needs a savepoint. */
  ready(): number {
    if (this.running || this.due || this.held || this.queue.length || this.partial || this.careful || this.readOnly || this.rehearses) return 0;
    try {
      if (!this.open) this.begin();
    } catch {
      return 0; // the usual way says why
    }
    return gone || !redo ? 0 : Math.max(0, room);
  }
  /** It has kept one, and will keep others as part of the same write until native.cut(). */
  kept() {
    if (!this.group.length) this.host.opened();
    this.group.push(this.ran!);
  }
  /** One that it runs goes on as `w`. `from`: the first statement of it that's noted. Returns where in `redo` those from `others` on are, for back(). */
  take(w: Write, from: number, others: number[]): number[] {
    this.running = w;
    const left = native.yields();
    if (left >= 0) room = left;
    const at = (n: number) => (gather(n), redo!.length);
    this.mark = at(from);
    const marks = others.map(at);
    gather(native.noted());
    return marks;
  }
  /** Undoes what `w` did from this place in `redo` on, and `w` goes on. Returns why, if it can't. */
  back(w: Write, mark: number): unknown {
    if (this.running !== w) return undefined; // all of it is undone, or will be
    try {
      if (gone) throw gone;
      const all = redo!;
      if (all.length === mark) return undefined;
      this.again(all, mark);
      redo = all.slice(0, mark);
      gathered = native.noted();
    } catch (err) {
      return err;
    }
    return undefined;
  }

  /** The next one gets no more time than it would have. */
  private over(w: Write) {
    if (w.deploys) native.patience(this.left);
  }

  keep(w: Write) {
    if (this.running !== w) return;
    if (this.rehearses) return this.undo(w, TRIED);
    native.hurry(0, false);
    try {
      if (gone) throw gone;
      if (this.mark < 0) perform(RUN, "RELEASE one", NOTHING);
    } catch (err) {
      return this.undo(w, err);
    }
    w.tx.end();
    if (!this.group.length) this.host.opened();
    native.cut();
    this.group.push(w);
    this.over(w);
    if (w.deploys) this.held = true;
    this.running = null;
    this.next();
  }

  undo(w: Write, err: unknown) {
    if (this.running !== w) return;
    native.hurry(0, false);
    w.tx.end();
    this.over(w);
    this.running = null;
    if (this.open) {
      try {
        if (gone) throw gone;
        if (this.mark >= 0) {
          if (redo!.length > this.mark) this.again(redo!, this.mark);
        } else {
          perform(RUN, "ROLLBACK TO one", NOTHING);
          perform(RUN, "RELEASE one", NOTHING);
        }
      } catch {
        this.lose(err); // SQLite gave up on all of it, as when the disk is full
      }
    }
    w.failed(err);
    this.next();
  }

  /** Undoes what the open transaction did after the first `n` entries of `all`. */
  private again(all: unknown[], n: number) {
    const version = () => perform(GET, "PRAGMA data_version", NOTHING)[0].data_version;
    this.partial = true; // until all of it is there: a limit may stop this anywhere
    this.careful = CAREFUL;
    redo = null;
    const before = version();
    perform(RUN, "ROLLBACK", NOTHING);
    perform(RUN, "BEGIN IMMEDIATE", NOTHING);
    // Between the two, another program could have written to the file. What was read then may be wrong now.
    if (version() !== before) throw new Error(INTERRUPTED);
    for (let i = 0; i < n; i += 3) {
      if (all[i] !== ENGINE) perform(all[i] as number, all[i + 1] as string, all[i + 2] as unknown[]);
      else native.redo(all[i + 1] as number, all[i + 2] as number);
    }
    this.partial = false;
  }

  /** Nothing in the open transaction was saved. */
  private lose(err: unknown) {
    this.open = this.partial = false;
    this.forget();
    gone = null;
    try {
      perform(RUN, "ROLLBACK", []);
    } catch {}
    this.changed = [];
    this.made = [];
    for (const w of this.all()) this.answer(w, () => w.failed(err));
  }
  /** What has been noted. */
  private forget() {
    redo = null;
    gathered = 0;
    native.forget();
  }
  /** Those that are in the group, each by itself. */
  private all(): Write[] {
    return this.group.splice(0).flatMap((w) => (w === this.ran ? (native.kept() as Write[]) : [w]));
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

  /** Ends a rehearsal, whatever it still does. */
  drop() {
    this.queue.length = 0;
    if (this.running) this.undo(this.running, TRIED);
    this.lose(TRIED);
    this.careful = 0;
  }

  /** Saves what has been written, and answers those who wrote it. */
  commit() {
    if (!this.open) return;
    if (this.running) return void (this.wanted = true);
    try {
      if (this.partial) throw new Error(INTERRUPTED);
      perform(RUN, "COMMIT", []);
    } catch (err) {
      return this.lose(err);
    }
    this.open = false;
    this.forget();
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

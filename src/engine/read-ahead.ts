// On a Postgres that's on another machine, a mutation mostly waits for documents. Often its arguments
// name them, so they can be asked for before it runs, together with those of the other mutations in
// its transaction: one trip for all of them instead of one for each.
//
// Only an argument that the function has loaded documents by before is taken, and only as long as it
// goes on doing that. Any other document would be read for nothing, and make conflicts with other
// servers that change it more likely.

import { ID_PATTERN } from "../ids";
import type { Ahead, Choose, Exec, Row } from "./driver";
import { unguardedNow as now } from "./guard";
import { LOAD_DOCUMENT, LOAD_DOCUMENT_TEXT, LOAD_SMALL_DOCUMENT, LoadedDocuments } from "./loaded-documents";

/** At most this many documents are asked for ahead of one call. */
const MOST_IDS = 16;
/** Arguments are searched this deep, and no more than this many values of them. */
const DEPTH = 3;
const MOST_VALUES = 200;
/** After this many calls in a row that didn't load it, an argument's document is left alone until one does again. */
const MISSES = 3;
/** Arguments remembered for a function. Those of v.any() may have any name. */
const MOST_PATHS = 50;

/** The ids in some arguments, each with the place where it was found: `.message.id` or `.ids[]`. */
function idsIn(args: unknown): Map<string, string> {
  const found = new Map<string, string>();
  let left = MOST_VALUES;
  const search = (value: unknown, path: string, depth: number) => {
    if (found.size >= MOST_IDS || left-- <= 0) return;
    if (typeof value === "string") {
      if (ID_PATTERN.test(value) && !found.has(value)) found.set(value, path);
    } else if (value && typeof value === "object" && depth < DEPTH) {
      if (Array.isArray(value)) for (let i = 0; i < Math.min(value.length, MOST_IDS); i++) search(value[i], `${path}[]`, depth + 1);
      else {
        for (const key in value) {
          if (left <= 0) break;
          search((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
        }
      }
    }
  };
  search(args, "", 0);
  return found;
}

export class ReadAhead {
  /** By function: the arguments it has loaded documents by, and how many calls in a row since didn't. */
  private readonly functions = new Map<string, Map<string, number>>();

  /** What to ask for before `name` runs with `args`, and who to tell what it loaded. */
  for(name: string, args: unknown): Ahead | undefined {
    const found = idsIn(args);
    if (!found.size) return;
    const known = this.functions.get(name) ?? new Map<string, number>();
    this.functions.set(name, known);
    const used = new Set<string>();
    return {
      ids: [...found].filter(([, path]) => (known.get(path) ?? MISSES) < MISSES).map(([id]) => id),
      loaded: (id) => {
        const path = found.get(id);
        if (path !== undefined) used.add(path);
      },
      done: () => {
        for (const path of new Set(found.values())) {
          const misses = known.get(path);
          if (used.has(path)) {
            if (misses !== undefined || known.size < MOST_PATHS) known.set(path, 0);
          } else if (misses !== undefined && misses < MISSES) known.set(path, misses + 1);
        }
      },
    };
  }
}

// ---------- Queries ----------
//
// Most of what a query asks the database doesn't depend on what it was told before: who is this, are
// they a member of that channel, its latest messages. But it asks one after the other, each a trip to
// the database. So what it asked the last times, with the arguments of this call in it, goes out with
// the first thing it asks, all in one trip, and it finds the answers on their way.
//
// Only what was asked is remembered, never an answer. A run gets an early answer if it asks exactly
// that, the same statement with the same parameters, in the same transaction, which reads one
// snapshot: so it's the answer it would have got. What it doesn't ask for is thrown away unseen.

/** So many statements are remembered of a function, and of so many functions. */
const MOST_STATEMENTS = 16;
const MOST_FUNCTIONS = 1000;
/** So many of the documents that a live query loaded are asked for before its next run. */
const MOST_AGAIN = 100;
/** A statement that finds more rows, or takes this much longer than the way to the database and back, isn't asked early: it might be for nothing. */
const MANY_ROWS = 200;
const SLOW_MS = 50;
/** Documents that may be more are asked for early up to one more than that. If it's fewer, a higher limit finds the same. */
const LIMIT = /^(SELECT id, ct, doc\b.*) LIMIT (\d+)$/s;
const limited = (sql: string) => sql.replace(LIMIT, (same, start, limit) => (Number(limit) > MANY_ROWS ? `${start} LIMIT ${MANY_ROWS + 1}` : same));
/** Being one counts as so many misses. */
const COSTLY = 8;
/** A function that asked one thing at most in as many runs in a row has nothing to gain. One run in LOOK_AGAIN still finds out whether that has changed. */
const SIMPLE_RUNS = 3;
const LOOK_AGAIN = 32;
/** Once something is asked early, and after as many runs, only one run in so many finds out what else there is. */
const LEARN_AGAIN = 16;
/** Longer texts in arguments aren't looked for in parameters, and longer statements aren't remembered. */
const MOST_TEXT = 300;
const MOST_SQL = 4000;

/** Where a parameter comes from: a place in the call, with a value of this type (`json`: as JSON), or it's always the same. */
type Source = { path: string; type: string; json: boolean } | { same: unknown };
type Statement = {
  sql: string;
  from: Source[];
  /** Up when it was asked early for nothing, down when it was of use. From MISSES on it isn't asked early, until runs that are learned from have asked it. */
  misses: number;
  /** It was asked by more than one call. By more than one user, if there's a text in it that's always the same: it may be about that user. */
  known: boolean;
  user: string | undefined;
};
type Remembered = {
  statements: Map<string, Statement>;
  /** Runs in a row that asked one thing at most. */
  simple: number;
  /** Runs in a row that loaded less than half of what the run before had loaded. */
  changing: number;
  runs: number;
};
type Asked = { sql: string; params: unknown[]; costly: boolean };
/** One that is asked early, or a document if that's what it is: those are in `ids`. */
type Early = { statement: Statement; sql: string; params: unknown[]; used: boolean };

/** Whether JSON tells this from every other one, as keyOf() needs. A statement with any other parameter is left alone. */
const plain = (value: unknown): value is string | number | boolean | null =>
  typeof value === "string" || typeof value === "boolean" || value === null || (typeof value === "number" && Number.isFinite(value));
const keyOf = (sql: string, params: unknown[]) => (params.length ? sql + "\0" + JSON.stringify(params) : sql);

/** What there is in a call that a parameter may come from, by its place. */
function valuesIn(args: unknown, user: string | undefined): Map<string, string | number | boolean> {
  const found = new Map<string, string | number | boolean>();
  if (user !== undefined) found.set("user", user);
  let left = MOST_VALUES;
  const search = (value: unknown, path: string, depth: number) => {
    if (left-- <= 0) return;
    if (value !== null && plain(value)) {
      if (typeof value !== "string" || value.length <= MOST_TEXT) found.set(path, value);
    } else if (value && typeof value === "object" && !Array.isArray(value) && depth < DEPTH) {
      for (const key in value) {
        if (left <= 0) break;
        search((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
      }
    }
  };
  search(args, "", 0);
  return found;
}

export class QueriesAhead {
  private readonly functions = new Map<string, Remembered>();
  /** The way to the database and back, about. */
  private wayMs = Infinity;

  /** Whether the next run of `name` may have something to gain. If not, it runs as if there were nothing of this. */
  worth(name: string): boolean {
    const fn = this.functions.get(name);
    return fn ? fn.simple < SIMPLE_RUNS || ++fn.simple % LOOK_AGAIN === 0 : this.functions.size < MOST_FUNCTIONS;
  }

  /**
   * One run of the query `name`, which reads through what this returns.
   * `before`: ids of documents that this query, with the same arguments and user, loaded the last time.
   */
  start(tx: Exec, name: string, args: unknown, user: string | undefined, before?: ReadonlySet<string>): EarlyReads | null {
    if (!tx.early) return null;
    let fn = this.functions.get(name);
    if (!fn) this.functions.set(name, (fn = { statements: new Map(), simple: 0, changing: 0, runs: 0 }));
    const values = valuesIn(args, user);
    const early: Early[] = [];
    const ids = new Set<string>();
    for (const statement of fn.statements.values()) {
      const { sql, from, misses, known } = statement;
      if (!known || misses >= MISSES || !from.every((s) => "same" in s || typeof values.get(s.path) === s.type)) continue;
      const params = from.map((s) => ("same" in s ? s.same : s.json ? JSON.stringify(values.get(s.path)) : values.get(s.path)));
      early.push({ statement, sql, params, used: false });
      if (sql === LOAD_DOCUMENT) ids.add(params[0] as string);
    }
    const again: string[] = [];
    if (before && (fn.changing < MISSES || ++fn.changing % LOOK_AGAIN === 0)) {
      for (const id of before) {
        if (again.length >= MOST_AGAIN) break;
        again.push(id);
        ids.add(id);
      }
    }
    // One alone wouldn't save a trip.
    if (early.length + again.length < 2) {
      early.length = again.length = 0;
      ids.clear();
    }
    const learning = !early.length || ++fn.runs < LEARN_AGAIN || fn.runs % LEARN_AGAIN === 0;
    const { wayMs } = this;
    return new EarlyReads(tx, early, ids, wayMs, learning, (run) => {
      this.wayMs = Math.min(run.quickest, wayMs * 1.01);
      if (run.failed) return void Object.assign(fn, { statements: new Map(), simple: SIMPLE_RUNS }); // nobody knows which one it was
      if (!run.count) return;
      if (again.length) fn.changing = again.filter((id) => run.loaded.has(id)).length * 2 >= again.length ? 0 : fn.changing + 1;
      for (const { statement: s, sql, params, used } of early) {
        if (used || (sql === LOAD_DOCUMENT && run.loaded.has(params[0] as string))) s.misses = Math.max(0, s.misses - 1);
        else s.misses++;
      }
      fn.simple = run.count > 1 ? 0 : fn.simple + 1;
      if (learning && run.count > 1) this.learn(fn.statements, run.asked, values, user);
    });
  }

  private learn(statements: Map<string, Statement>, asked: Asked[], values: Map<string, unknown>, user: string | undefined) {
    const places = new Map<unknown, Source>();
    for (const [path, value] of values) places.set(JSON.stringify(value), { path, type: typeof value, json: true });
    for (const [path, value] of values) places.set(value, { path, type: typeof value, json: false });
    const seen = new Set<string>();
    for (const { sql, params, costly } of asked) {
      if (sql.length > MOST_SQL || params.length > MOST_STATEMENTS) continue;
      const from = params.map((p): Source => places.get(p) ?? { same: p });
      const texts = from.flatMap((s) => ("same" in s && typeof s.same === "string" ? [s.same] : []));
      // An id that isn't in the call was in an earlier answer. It'll be another one the next time.
      if (texts.some((t) => t.length > MOST_TEXT || ID_PATTERN.test(t[0] === '"' ? t.slice(1, -1) : t))) continue;
      const key = keyOf(sql, from);
      if (seen.has(key)) continue;
      seen.add(key);
      let s = statements.get(key);
      if (s) {
        s.known ||= !texts.length || user === undefined || user !== s.user;
        // Those below that were asked early, and have been counted.
        if (s.misses >= MISSES) s.misses--;
      } else {
        if (statements.size >= MOST_STATEMENTS) {
          const [worst] = [...statements].sort((a, b) => b[1].misses - a[1].misses);
          if (!worst![1].misses) continue;
          statements.delete(worst![0]);
        }
        statements.set(key, (s = { sql, from, misses: 0, known: false, user }));
      }
      if (costly) s.misses = COSTLY;
    }
  }
}

/** One run's reads, some of them asked for before the run needs them. */
export class EarlyReads {
  /** One of the early ones failed, so every statement after it did too: the run doesn't count, and has to be repeated without. */
  failed = false;
  /** Early ones that the run hasn't asked for, and that have no answer yet: what it asks for has to wait for them. */
  readonly unasked = new Set<string>();
  /** How many statements the run asked for, and what the first ones were if it's to be learned from. */
  count = 0;
  readonly asked: Asked[] = [];
  /** The early documents that it asked for. */
  readonly loaded = new Set<string>();
  /** The least time an answer took. */
  quickest = Infinity;
  private began = 0;
  private answered = 0;
  private readonly answers = new Map<string, { early: Early; rows: Promise<Row[]> }>();
  private documents: LoadedDocuments | null = null;

  constructor(
    private readonly tx: Exec,
    private readonly early: Early[],
    private readonly ids: ReadonlySet<string>,
    private readonly wayMs: number,
    private readonly learning: boolean,
    /** Told when the run is over. */
    private readonly over: (run: EarlyReads) => void,
  ) {}

  done() {
    this.over(this);
  }

  /** With the first thing the run asks, so a call that is refused before that asks nothing. */
  private begin() {
    this.began = now();
    for (const early of this.early) {
      if (early.sql === LOAD_DOCUMENT) continue;
      const key = keyOf(early.sql, early.params);
      this.answers.set(key, { early, rows: this.send(key, early.sql, early.params) });
    }
    if (!this.ids.size) return;
    const load = (sql: string) => async (id: string) => (await this.send(id, sql, [id]))[0] ?? null;
    this.documents = new LoadedDocuments(load(LOAD_DOCUMENT_TEXT), load(LOAD_SMALL_DOCUMENT));
    this.documents.loadEarly(this.ids);
  }

  private send(key: string, sql: string, params: unknown[]): Promise<Row[]> {
    this.unasked.add(key);
    const rows = this.tx.early!(sql, params);
    rows.then(
      () => {
        this.unasked.delete(key);
        this.quickest = Math.min(this.quickest, now() - this.began);
      },
      () => {
        this.unasked.delete(key);
        this.failed = true;
      },
    );
    return rows;
  }

  /** `ask`, and whether what it finds is too much to ask for nothing. */
  private async timed<T>(ask: () => Promise<T>, costly: () => void): Promise<T> {
    const sent = now();
    const answer = await ask();
    const at = now();
    // They're answered in turn, so the time before the last answer went to that one.
    const ms = at - Math.max(sent, this.answered);
    if (!this.early.length && !this.ids.size && sent >= this.answered) this.quickest = Math.min(this.quickest, ms);
    this.answered = at;
    if ((Array.isArray(answer) && answer.length > MANY_ROWS) || ms > SLOW_MS + Math.min(this.wayMs, this.quickest)) costly();
    return answer;
  }

  private ask<T>(sql: string, params: unknown[], ask: () => Promise<T>): Promise<T> {
    if (!this.began) this.begin();
    this.count++;
    if (!this.learning || this.asked.length >= MOST_STATEMENTS * 4 || !params.every(plain)) return ask();
    const note: Asked = { sql: limited(sql), params, costly: false };
    this.asked.push(note);
    return this.timed(ask, () => (note.costly = true));
  }

  private async rows(sql: string, params: unknown[], choose?: Choose): Promise<Row[]> {
    if (this.answers.size && params.every(plain)) {
      const key = keyOf(limited(sql), params);
      const found = this.answers.get(key);
      if (found) {
        this.unasked.delete(key);
        this.answers.delete(key); // the rows are the caller's own: whoever asks once more gets others
        found.early.used = true;
        const rows = await this.timed(() => found.rows, () => (found.early.statement.misses = COSTLY));
        if (rows.length <= MANY_ROWS || !LIMIT.test(sql)) return rows;
      }
    }
    return this.tx.all(sql, params, choose);
  }

  private async document(id: string) {
    this.loaded.add(id);
    this.unasked.delete(id);
    return this.documents!.load(id);
  }

  readonly exec: Exec = {
    all: (sql, params = [], choose) => this.ask(sql, params, () => this.rows(sql, params, choose)),
    get: (sql, params = []) => {
      if (!this.learning && this.began && sql === LOAD_DOCUMENT && !this.ids.has(params[0] as string)) {
        this.count++;
        return this.tx.get(sql, params);
      }
      const id = sql === LOAD_DOCUMENT ? (params[0] as string) : null;
      return this.ask(sql, params, async () => (id === null ? ((await this.rows(sql, params))[0] ?? null) : this.ids.has(id) ? this.document(id) : this.tx.get(sql, params)));
    },
    run: (sql, params) => this.tx.run(sql, params),
  };
}

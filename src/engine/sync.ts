import type { FunctionLike } from "../api";
import type { UserIdentity } from "../server";
import type { CallSource } from "./calllog";
import { getPath, isCut, MAX_NESTING, NESTING_ERROR, OnebaseError, writeAffects, type ReadSet } from "./database";
import { LiveResult } from "./delta";
import { envNumber } from "./driver";
import type { CommitEvent, Runtime } from "./runtime";

export type QueryUpdate = { ok: true; value: unknown } | { ok: false; error: string; data?: unknown };
/** `result` is a successful update's value as JSON, already made, so each connection needn't make it again. */
type Listener = (update: QueryUpdate, result?: LiveResult) => void;
/** One subscription: who asked, on whose behalf (a connection, say), and the entry serving it now. */
type Sub = { identity: UserIdentity | null; owner: object | undefined; entry: Entry };

/**
 * Live queries re-run in the background this many at a time (or, with query workers, as many as
 * they take), giving way to other work every few milliseconds.
 */
const BACKGROUND_BATCH = 8;
const BACKGROUND_SLICE_MS = 8;
/**
 * After a deploy, when every live query re-runs, on a database reached over the network: that is
 * mostly waiting, so more of them overlap (as many as the most connections a driver opens by itself).
 */
const DEPLOY_BATCH_SHARED = 32;
/** With runs that wait together sharing a transaction (read-groups.ts), it takes more of them to fill those. */
const BACKGROUND_BATCH_GROUPED = 64;
/** A live query that reads no documents re-runs in the background this often at most (see SubscriptionManager.soon). */
const UNREAD_EVERY_MS = 1000;

const QUERY_CACHE_MB = 64;
/** Rough memory for a cached entry's bookkeeping (measured as process RSS), and each read it files, on top of its key and result. */
const ENTRY_OVERHEAD_BYTES = 4096;
const READ_OVERHEAD_BYTES = 128;

/** One execution of a query, with its value as JSON, and the code generation it ran (see Runtime.codeGeneration). */
type Run = { update: QueryUpdate; readSet: ReadSet; json: string; generation: number };

/** A successful update known as JSON: its value is parsed only if something asks for it. */
function jsonUpdate(json: string): QueryUpdate {
  let parsed = false;
  let value: unknown;
  return {
    ok: true,
    get value() {
      if (!parsed) {
        value = JSON.parse(json);
        parsed = true;
      }
      return value;
    },
  };
}

/** Results at least this long are kept once however many entries have the same one. For shorter ones the bookkeeping would cost more. */
const SHARE_CHARS = 1024;

/**
 * Results as JSON, each kept once while anything holds it. A query that checks who is asking runs
 * for each user, and often gives them all the same.
 */
export class SharedText {
  private texts = new Map<string, { text: string; holders: number }>();

  /** The text to keep in place of this equal one. Every take() needs a drop(). */
  take(text: string): string {
    if (text.length < SHARE_CHARS) return text;
    const known = this.texts.get(text);
    if (!known) this.texts.set(text, { text, holders: 1 });
    else known.holders++;
    return known ? known.text : text;
  }

  drop(text: string | null) {
    if (text === null || text.length < SHARE_CHARS) return;
    const known = this.texts.get(text);
    if (known && --known.holders === 0) this.texts.delete(text);
  }
}

/** A value as it goes to a client. Queries return null for undefined; anything else JSON leaves out is sent the same way. */
const valueJson = (value: unknown) => JSON.stringify(value) ?? "null";

type Entry = {
  key: string;
  name: string;
  args: unknown;
  /** The identity it runs as. A shared entry serves every identity, and runs as whoever asked first. */
  identity: UserIdentity | null;
  /** Keyed without the identity: the function hasn't been seen reading it, so everyone gets the same result. */
  shared: boolean;
  source: CallSource;
  listeners: Map<Listener, Sub>;
  /** How many listeners each owner has here, to find the entries a mutation's caller is waiting on. */
  owners: Map<object, number>;
  /** A commit affected it and it hasn't re-run yet: its result must not answer anyone new. */
  stale: boolean;
  /** When its latest run started. */
  ranAt: number;
  readSet: ReadSet | null;
  /**
   * The latest value as JSON, or the update as JSON when the latest run failed. The value itself
   * isn't kept: it takes several times the memory, and a listener could change it.
   */
  lastJson: string | null;
  /** The same as subscribers get it, while there are any and the latest run succeeded. */
  result: LiveResult | null;
  /** Whether the latest run succeeded. */
  ok: boolean;
  running: Promise<void> | null;
  dirty: boolean;
  /** Someone waits for the run in progress (or the next): it isn't queued behind re-runs on a query worker. */
  urgent: boolean;
  /** The execution in progress, and the commits made since it started. */
  execution: Promise<Run> | null;
  pending: CommitEvent[];
  /** Where rehome() put its subscriptions. */
  moved: Entry[];
  /** Index keys this entry is filed under (see SubscriptionIndex). */
  keys: string[];
  /** What this entry counts for in the cache. */
  bytes: number;
  /** Whether it is in the cache, and its neighbours there (see RecentEntries). */
  cached: boolean;
  older: Entry | null;
  newer: Entry | null;
};

/** Long values are filed under their start and length, so keys stay small. */
const VALUE_KEY_CHARS = 200;

/**
 * Hash key for an equality value: the same for any two values database.ts sameValue() calls equal
 * (null and undefined are, objects compare as JSON). Different values may share a key; that only costs a check.
 */
function valueKey(v: unknown): string {
  if (typeof v === "string" && v.length <= VALUE_KEY_CHARS) return `string:${v}`;
  const json = v === null || v === undefined || typeof v === "object";
  const text = json ? (JSON.stringify(v ?? null) ?? "") : String(v);
  return `${json ? "json" : typeof v}:${text.length > VALUE_KEY_CHARS ? `${text.length}:${text.slice(0, VALUE_KEY_CHARS)}` : text}`;
}

/**
 * Finds the subscriptions a commit could affect without scanning all of them. Each entry is filed
 * under the ids it read and, per range, under all its equality conditions together (or the whole
 * table when a range has none): thousands of subscriptions can share the first one, an organization
 * say. A commit looks up only those keys; affected() still makes the exact decision.
 */
class SubscriptionIndex {
  private byKey = new Map<string, Set<Entry>>();
  /** The sets of equality paths in use per table (by their names, "org,owner"), with reference counts. */
  private paths = new Map<string, Map<string, { paths: string[]; uses: number }>>();
  /** Entries that must be checked on every commit (no read set yet, or one that reads nothing). */
  readonly always = new Set<Entry>();

  add(entry: Entry) {
    this.remove(entry);
    const rs = entry.readSet;
    if (!rs || (rs.ranges.length === 0 && rs.ids.size === 0)) {
      this.always.add(entry);
      return;
    }
    const keys = new Set<string>();
    for (const id of rs.ids) keys.add(`id|${id}`);
    for (const r of rs.ranges) {
      if (!r.eq.length) {
        keys.add(`tbl|${r.table}`);
        continue;
      }
      const fields = r.eq.map(([path]) => path).join(",");
      let key = `eq|${r.table}|${fields}`;
      for (const [, value] of r.eq) key += `|${valueKey(value)}`;
      // Count each key once, as remove() does: a query can read the same range twice.
      if (keys.has(key)) continue;
      keys.add(key);
      const paths = this.paths.get(r.table) ?? this.paths.set(r.table, new Map()).get(r.table)!;
      const used = paths.get(fields);
      if (used) used.uses++;
      else paths.set(fields, { paths: r.eq.map(([path]) => path), uses: 1 });
    }
    entry.keys = [...keys];
    for (const k of entry.keys) (this.byKey.get(k) ?? this.byKey.set(k, new Set()).get(k)!).add(entry);
  }

  remove(entry: Entry) {
    this.always.delete(entry);
    for (const k of entry.keys) {
      const set = this.byKey.get(k);
      set?.delete(entry);
      if (set?.size === 0) this.byKey.delete(k);
      if (k.startsWith("eq|")) {
        const [, table, fields] = k.split("|", 3);
        const paths = this.paths.get(table!);
        const used = paths?.get(fields!);
        if (used && --used.uses === 0) paths!.delete(fields!);
      }
    }
    entry.keys = [];
  }

  candidates(writes: { table: string; id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; cut?: string[] }[]) {
    const out = new Set<Entry>(this.always);
    /** What the keys start with that a write may affect whatever value they are for. */
    const anyValue = new Set<string>();
    const take = (k: string) => this.byKey.get(k)?.forEach((e) => out.add(e));
    for (const w of writes) {
      take(`id|${w.id}`);
      take(`tbl|${w.table}`);
      const used = this.paths.get(w.table);
      if (!used) continue;
      if (w.cut) for (const [fields, { paths }] of used) if (paths.some((path) => isCut(w, path))) anyValue.add(`eq|${w.table}|${fields}|`);
      for (const doc of [w.before, w.after]) {
        if (!doc) continue;
        for (const [fields, { paths }] of used) {
          let key = `eq|${w.table}|${fields}`;
          for (const path of paths) key += `|${valueKey(getPath(doc, path))}`;
          take(key);
        }
      }
    }
    if (anyValue.size) for (const k of this.byKey.keys()) for (const start of anyValue) if (k.startsWith(start)) take(k);
    return out;
  }
}

export function stableStringify(value: unknown, depth = 0): string {
  // Said here rather than left to overflow the stack.
  if (depth > MAX_NESTING) throw new OnebaseError(`Arguments can't be ${NESTING_ERROR}.`);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, depth + 1)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v, depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The cached entries in order of use, as a linked list, so that using one or dropping the oldest
 * takes the same time however many there are. A Map keeps a hole for each key it deletes until it
 * next rebuilds itself: a key deleted and set again on every read has to get past all of its own.
 */
class RecentEntries {
  size = 0;
  /** The least recently used one. */
  oldest: Entry | null = null;
  private newest: Entry | null = null;

  add(entry: Entry) {
    if (entry.cached) return;
    entry.cached = true;
    entry.older = this.newest;
    if (this.newest) this.newest.newer = entry;
    else this.oldest = entry;
    this.newest = entry;
    this.size++;
  }

  delete(entry: Entry): boolean {
    if (!entry.cached) return false;
    entry.cached = false;
    if (entry.older) entry.older.newer = entry.newer;
    else this.oldest = entry.newer;
    if (entry.newer) entry.newer.older = entry.older;
    else this.newest = entry.older;
    entry.older = entry.newer = null;
    this.size--;
    return true;
  }

  /** Makes a cached entry the most recently used one. */
  touch(entry: Entry) {
    if (entry !== this.newest && this.delete(entry)) this.add(entry);
  }
}

/**
 * Shared, reactive query results. Identical subscriptions (same function, args and user)
 * share one execution; after each commit only queries whose reads overlap the writes re-run.
 * A function that never looks at who is asking is shared between users too.
 *
 * A commit waits only for the queries its own caller is subscribed to (so that client gets its
 * result and its updates together). Everyone else's re-run in the background.
 *
 * One-off reads share these results too. An entry nobody subscribes to stays as a cache entry until
 * a commit could affect it or room runs out; it's dropped rather than re-run, so nothing is
 * executed for a result nobody may ask for again.
 */
export class SubscriptionManager {
  private entries = new Map<string, Entry>();
  private index = new SubscriptionIndex();
  private cache = new RecentEntries();
  private cacheUsed = 0;
  private readonly cacheBytes: number;
  /** Entries executing right now, which see every commit whatever their index keys say. */
  private executing = new Set<Entry>();
  /** Queries seen reading the clock or a random source: every read of them runs. */
  private impure = new Set<string>();
  /** Queries whose runs so far never read the caller's identity, and ones seen reading it. Reset by a deploy. */
  private anonymous = new Set<string>();
  private personal = new Set<string>();
  private subscribed = 0;
  private texts = new SharedText();
  /**
   * Entries waiting for their first run: thousands of clients come back at once after a restart.
   * And the same ones by who asked for them.
   */
  private arrivals = new Set<Entry>();
  private inLine = new Map<object, Set<Entry>>();
  /** Whether those are being served. */
  welcoming = false;
  /** The turn of the event loop that began with a first run: when, and null once it's over. */
  private turn: { started: number } | null = null;
  /** The turn in which each owner first asked for a query that had to run. */
  private readonly cameIn = new WeakMap<object, { started: number }>();
  /** Entries waiting for a background re-run. */
  private backlog = new Set<Entry>();
  private pumping = false;
  /** Entries that read no documents, waiting for the re-run they share after a second's writes. */
  private unread = new Set<Entry>();
  /** Entries whose result is still the replaced code's, until they have run on the new code. */
  private outdated = new Set<Entry>();
  private onceUpToDate: (() => void)[] = [];
  /** The round of background re-runs in progress has run long enough to use the query workers. */
  private offloadingRound = false;
  /** Counters for /api/metrics. */
  readonly counts = { runs: 0, background: 0, shared: 0, split: 0 };

  constructor(
    private readonly runtime: Runtime,
    opts: { cacheBytes?: number } = {},
  ) {
    // Another instance's commits arrive late, so a cached read could miss a write that was already
    // acknowledged. A single SQLite server sees every commit before the writer gets its answer.
    this.cacheBytes = runtime.driver.shared ? 0 : (opts.cacheBytes ?? (envNumber("ONEBASE_QUERY_CACHE_MB") ?? QUERY_CACHE_MB) * 2 ** 20);
    runtime.onCommit(Object.assign((event: CommitEvent) => this.invalidate(event), { idle: () => this.idle }));
    runtime.stats.subscriptions = () => this.size;
    runtime.stats.sync = () => ({ ...this.counts, waiting: this.backlog.size });
  }

  get size() {
    return this.subscribed;
  }

  get cached() {
    return { entries: this.cache.size, bytes: this.cacheUsed };
  }

  /**
   * A function that hasn't been seen reading the identity gets one entry for everyone. Otherwise the
   * key holds the whole identity: a function can read any of its claims, not just who the user is.
   */
  private key(name: string, args: unknown, identity: UserIdentity | null) {
    return `${name}|${stableStringify(args ?? {})}|${this.anonymous.has(name) ? "*" : stableStringify(identity)}`;
  }

  /** `owner`: the subscriber it's for, who may have to wait in line. */
  private create(key: string, name: string, args: unknown, identity: UserIdentity | null, source: CallSource, owner?: object) {
    const entry: Entry = {
      cached: false, older: null, newer: null,
      key, name, args, identity, shared: this.anonymous.has(name), source, listeners: new Map(), owners: new Map(), stale: false, ranAt: 0,
      readSet: null, lastJson: null, result: null, ok: false, running: null, dirty: false, urgent: false, execution: null, pending: [], moved: [], keys: [], bytes: 0,
    };
    this.entries.set(key, entry);
    if (owner && this.mustWait(owner)) {
      this.arrivals.add(entry);
      if (!this.welcoming) void this.welcome();
      return entry; // no commit concerns it: it's in the index once it runs
    }
    this.index.add(entry);
    void this.refresh(entry);
    return entry;
  }

  /**
   * Whether a live query's first run waits in line: when this turn of the event loop has gone to first
   * runs for long enough, or others wait already. Only what someone asks for as they come: another page
   * that they open after that, even while the first one waits, is run at once.
   * On a shared database a run mostly waits for the database, and lets others go on meanwhile.
   */
  private mustWait(owner: object): boolean {
    if (this.runtime.driver.shared) return false;
    const now = performance.now();
    if (!this.turn) {
      this.turn = { started: now };
      setImmediate(() => (this.turn = null));
    }
    if (!this.cameIn.has(owner)) this.cameIn.set(owner, this.turn);
    return this.cameIn.get(owner) === this.turn && (this.arrivals.size > 0 || now - this.turn.started >= BACKGROUND_SLICE_MS);
  }

  /** Makes the first runs that wait, in the order they were asked for, giving way to other work every few milliseconds. */
  private async welcome() {
    this.welcoming = true;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      let since = performance.now();
      // One pass gets to entries added meanwhile. Starting over for each would get past all those deleted before.
      for (const waiting of this.arrivals) {
        // It may have turned out to be the same for everyone, and then most likely has a result.
        const entry = !waiting.shared && this.anonymous.has(waiting.name) ? this.rehome(waiting)! : waiting;
        const run = this.arrivals.has(entry) ? this.refresh(entry) : entry.running;
        if (run && !this.runtime.isSlow(entry.name)) await run; // one on a query worker holds nobody up
        if (performance.now() - since < BACKGROUND_SLICE_MS) continue;
        await new Promise((resolve) => setImmediate(resolve));
        since = performance.now();
      }
    } finally {
      this.welcoming = false;
      if (this.arrivals.size) void this.welcome();
    }
  }

  /** An entry no longer waits for its first run, or not for this owner. */
  private leaveLine(entry: Entry, owner: object) {
    const theirs = this.inLine.get(owner);
    if (theirs?.delete(entry) && !theirs.size) this.inLine.delete(owner);
  }

  /** `owner` groups a caller's subscriptions (a connection, say), so its mutations can wait for just those. */
  subscribe(name: string, args: unknown, identity: UserIdentity | null, listener: Listener, owner?: object): () => void {
    const sub: Sub = { identity, owner, entry: undefined as unknown as Entry };
    this.join(name, args, listener, sub);
    return () => {
      const e = sub.entry;
      if (!this.detach(listener, sub) || e.listeners.size > 0) return;
      // Still executing: the run decides what happens to the entry when it finishes.
      if (this.entries.get(e.key) === e && !e.running) this.park(e);
    };
  }

  /** Puts a subscription on the entry for its query, creating it if needed, and sends what is known so far. */
  private join(name: string, args: unknown, listener: Listener, sub: Sub): Entry {
    const key = this.key(name, args, sub.identity);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = this.create(key, name, args, sub.identity, "subscription", sub.owner);
    } else {
      this.uncache(entry);
      entry.source = "subscription";
      if (this.outdated.has(entry)) {
        // Someone new never gets the replaced code's result. The query runs now, and everyone here is sent what it returns.
        this.keep(entry, null);
        entry.ok = false;
        if (!entry.running) void this.refresh(entry);
      } else if (entry.stale) {
        this.later(entry); // someone new doesn't wait out the second (see soon)
      } else if (this.arrivals.has(entry) && !(sub.owner && this.mustWait(sub.owner))) {
        void this.refresh(entry); // whoever asked first waits in line, but this one needn't
      }
      const json = entry.lastJson;
      if (json !== null) entry.ok ? listener(jsonUpdate(json), (entry.result ??= new LiveResult(json))) : listener(JSON.parse(json));
    }
    if (entry.listeners.size === 0) this.subscribed++;
    entry.listeners.set(listener, sub);
    if (sub.owner) {
      entry.owners.set(sub.owner, (entry.owners.get(sub.owner) ?? 0) + 1);
      if (this.arrivals.has(entry)) (this.inLine.get(sub.owner) ?? this.inLine.set(sub.owner, new Set()).get(sub.owner)!).add(entry);
    }
    sub.entry = entry;
    return entry;
  }

  private detach(listener: Listener, sub: Sub): boolean {
    const e = sub.entry;
    if (!e.listeners.delete(listener)) return false;
    if (sub.owner) {
      const n = (e.owners.get(sub.owner) ?? 1) - 1;
      if (n <= 0) {
        e.owners.delete(sub.owner);
        this.leaveLine(e, sub.owner);
      } else e.owners.set(sub.owner, n);
    }
    if (e.listeners.size === 0) this.subscribed--;
    return true;
  }

  /** Takes every subscription off an entry and drops it; each one joins the entry its key now names. */
  private rehome(entry: Entry): Entry | null {
    const subs = [...entry.listeners];
    for (const [listener, sub] of subs) this.detach(listener, sub);
    this.discard(entry);
    let last: Entry | null = null;
    for (const [listener, sub] of subs) entry.moved.push((last = this.join(entry.name, entry.args, listener, sub)));
    return last;
  }

  /**
   * Answers a one-off read with its value as JSON: from a current result when there is one,
   * otherwise by running the query. Errors are thrown as runQuery() throws them.
   */
  async query(ref: FunctionLike, args: unknown, identity: UserIdentity | null, source: CallSource): Promise<string> {
    const { name } = this.runtime.resolve(ref, "query", false);
    const run = async (): Promise<string> => {
      const slow = this.runtime.runSlowQuery(name, args, { identity, source });
      if (!slow) return valueJson((await this.runtime.runQuery(name, args, { identity, source })).value);
      return (await slow)?.json ?? run(); // the code was replaced while it ran
    };
    if (!this.cacheBytes || this.impure.has(name)) return run();
    const key = this.key(name, args, identity);
    const entry = this.entries.get(key);
    if (!entry) {
      const first = await this.create(key, name, args, identity, source).execution!;
      // The code was replaced while it ran.
      return first.generation === this.runtime.codeGeneration ? first.json : run();
    }
    if (entry.execution) {
      // Its snapshot may predate a commit this caller already knows about.
      if (entry.pending.length) return run();
      const shared = await entry.execution;
      if (shared.generation !== this.runtime.codeGeneration) return run();
      // A run that read the identity answers only the one it ran as.
      if (shared.readSet.impure || (entry.shared && shared.readSet.identity)) return run();
      this.runtime.calls.record(name, "query", source);
      return shared.json;
    }
    if (!entry.ok || entry.stale) return run();
    this.cache.touch(entry);
    this.runtime.calls.record(name, "query", source);
    return entry.lastJson!;
  }

  /** An entry nobody subscribes to any more: keeps its result if it can be reused, otherwise drops it. */
  private park(entry: Entry) {
    const rs = entry.readSet;
    const reads = (rs?.ids.size ?? 0) + (rs?.ranges.length ?? 0);
    // Strings take up to 2 bytes per character (only Latin-1 text fits in 1), so this is a real upper bound.
    const bytes = ENTRY_OVERHEAD_BYTES + reads * READ_OVERHEAD_BYTES + 2 * (entry.key.length + (entry.lastJson?.length ?? 0));
    // Too big means pushing out most of the cache for one result.
    if (!entry.ok || entry.dirty || entry.stale || this.impure.has(entry.name) || bytes > this.cacheBytes / 4) return this.discard(entry);
    entry.result = null;
    entry.bytes = bytes;
    this.cache.add(entry);
    this.cacheUsed += bytes;
    while (this.cacheUsed > this.cacheBytes && this.cache.oldest) this.discard(this.cache.oldest);
  }

  private uncache(entry: Entry) {
    if (this.cache.delete(entry)) this.cacheUsed -= entry.bytes;
  }

  private discard(entry: Entry) {
    this.uncache(entry);
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    this.index.remove(entry);
    this.arrivals.delete(entry);
    this.keep(entry, null);
    this.upToDate(entry);
  }

  /** An entry has run on the new code after a deploy, or is gone: rerunAll() needn't wait for it any more. */
  private upToDate(entry: Entry) {
    if (this.outdated.delete(entry) && !this.outdated.size) for (const done of this.onceUpToDate.splice(0)) done();
  }

  /** Makes this the entry's latest result. One no longer in use holds none. */
  private keep(entry: Entry, json: string | null) {
    const before = entry.lastJson;
    entry.result = null; // it was made of the text before
    entry.lastJson = json !== null && this.entries.get(entry.key) === entry ? this.texts.take(json) : null;
    this.texts.drop(before);
  }

  /** `background`: nobody waits for this run, so it may go to a query worker. */
  private refresh(entry: Entry, background = false): Promise<void> {
    if (this.arrivals.delete(entry)) {
      for (const owner of entry.owners.keys()) this.leaveLine(entry, owner);
      if (this.entries.get(entry.key) === entry) this.index.add(entry); // from now on commits concern it
    }
    if (!background) entry.urgent = true;
    if (entry.running) {
      entry.dirty = true;
      return entry.running;
    }
    entry.running = (async () => {
      try {
        do {
          entry.dirty = false;
          await this.execute(entry, !entry.urgent);
        } while (entry.dirty && entry.listeners.size > 0);
      } finally {
        // Not in a .finally(): that's a moment later, and a commit in between would only mark a run that's over as dirty.
        entry.running = null;
        entry.urgent = false;
        if (entry.listeners.size === 0 && this.entries.get(entry.key) === entry) this.park(entry);
      }
    })();
    return entry.running;
  }

  /**
   * `reads` is filled in as the query runs, so what it read is known even when it throws. A
   * background run goes to a query worker when there is one, and so does any run of a slow query.
   */
  private async run(entry: Entry, reads: ReadSet, background: boolean): Promise<Run> {
    const generation = this.runtime.codeGeneration;
    const opts = { identity: entry.identity, source: entry.source, readSet: reads };
    const onWorker = background && this.offloading ? this.runtime.runQueryOnWorker(entry.name, entry.args, opts) : this.runtime.runSlowQuery(entry.name, entry.args, opts);
    if (onWorker) {
      const json = (await onWorker)?.json ?? "null"; // stopped by a deploy: nobody gets a run of the old generation
      return { update: jsonUpdate(json), readSet: reads, json, generation };
    }
    // A copy, as on a worker: the next run, maybe for another user, mustn't see what this one changes in it.
    const { value, readSet } = await this.runtime.runQuery(entry.name, structuredClone(entry.args), { ...opts, before: entry.readSet });
    return { update: { ok: true, value }, readSet, json: valueJson(value), generation };
  }

  private async execute(entry: Entry, background = false) {
    entry.pending = [];
    entry.stale = false;
    entry.ranAt = performance.now();
    this.executing.add(entry);
    this.counts.runs++;
    const reads: ReadSet = { ids: new Set(), ranges: [] };
    const generation = this.runtime.codeGeneration;
    const execution = (entry.execution = this.run(entry, reads, background));
    let update: QueryUpdate;
    let json: string;
    try {
      await execution;
    } catch {}
    if (this.runtime.codeGeneration !== generation) {
      // The code was replaced while it ran, so its result (or error) is the old code's. Nobody gets
      // it: the entry runs again, on the new code.
      this.executing.delete(entry);
      entry.execution = null;
      entry.pending = [];
      entry.dirty = true;
      return;
    }
    if (reads.identity) {
      this.personal.add(entry.name);
      this.anonymous.delete(entry.name);
      if (entry.shared) {
        // It looked at who was asking after all, so this result (or error) belongs to one identity
        // only. Nobody gets it: every subscriber moves to an entry of their own.
        this.executing.delete(entry);
        entry.execution = null;
        this.counts.split++;
        this.rehome(entry);
        return;
      }
    } else if (!this.personal.has(entry.name)) {
      this.anonymous.add(entry.name);
      // This entry becomes the one for everyone, unless there is one already (then its
      // subscribers move over the next time a commit affects it).
      const shared = this.key(entry.name, entry.args, entry.identity);
      if (!entry.shared && this.entries.get(entry.key) === entry && !this.entries.has(shared)) {
        this.entries.delete(entry.key);
        entry.key = shared;
        entry.shared = true;
        this.entries.set(shared, entry);
      }
    }
    try {
      const run = await execution;
      entry.readSet = run.readSet;
      if (run.readSet.impure) this.impure.add(entry.name);
      update = run.update;
      json = run.json;
    } catch (err) {
      const e = this.runtime.toClientError(err, entry.name);
      // A one-off read's caller gets the error and logs it.
      if (entry.listeners.size) this.runtime.log.error(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
      update = { ok: false, error: e.message, data: e.data };
      json = JSON.stringify(update);
      // Keep watching everything the query might depend on so it recovers once data is fixed.
      entry.readSet ??= { ids: new Set(), ranges: [] };
    }
    this.executing.delete(entry);
    entry.execution = null;
    // A commit during the run may have missed the index, which still held the previous run's reads.
    if (entry.pending.some((event) => this.affected(entry, event))) entry.dirty = true;
    entry.pending = [];
    const same = json === entry.lastJson && update.ok === entry.ok;
    entry.ok = update.ok;
    this.upToDate(entry);
    if (this.entries.get(entry.key) === entry) this.index.add(entry);
    if (same) return;
    this.keep(entry, json);
    // Made from the kept text, not this run's own: a client that is behind holds it until it has caught up.
    const result = (entry.result = update.ok ? new LiveResult(entry.lastJson ?? json) : null);
    for (const listener of entry.listeners.keys()) listener(update, result ?? undefined);
    result?.forget();
  }

  private affected(entry: Entry, event: CommitEvent): boolean {
    const rs = entry.readSet;
    if (!rs) return true;
    if (rs.ranges.length === 0 && rs.ids.size === 0) return true;
    // Only table names are known (a large commit from another instance): re-run anything that read them.
    if (event.tables) return event.missed || rs.ids.size > 0 || rs.ranges.some((r) => event.tables.includes(r.table));
    const dialect = this.runtime.driver.dialect;
    return event.writes.some((w) => rs.ids.has(w.id) || rs.ranges.some((r) => writeAffects(r, w, dialect)));
  }

  /**
   * Re-runs every query (after a deploy replaced the code); resolves once results are delivered. In
   * the background, like a large commit's: started all at once, they would hold up everything else
   * until the last one is done.
   */
  async rerunAll(): Promise<void> {
    this.impure.clear();
    this.anonymous.clear();
    this.personal.clear();
    const all = [...this.entries.values()];
    for (const e of all) if (e.listeners.size === 0) this.discard(e);
    const live = all.filter((e) => e.listeners.size > 0);
    for (const e of live) this.outdated.add(e);
    for (const e of live) this.later(e);
    if (this.outdated.size) await new Promise<void>((resolve) => this.onceUpToDate.push(resolve));
  }

  /** Nobody has asked for a query, so no commit concerns this. */
  private get idle() {
    return !this.entries.size && !this.executing.size;
  }

  /**
   * Re-runs affected queries. Resolves once the ones `event.settle` asks for have delivered their
   * new results: a caller's own, all of them, or (by default) none. The rest re-run in the background.
   */
  async invalidate(event: CommitEvent): Promise<void> {
    if (this.idle) return;
    for (const e of this.executing) e.pending.push(event);
    // Large commits from another instance only name tables: check everything, as before.
    const pool = event.tables ? [...this.entries.values()] : this.index.candidates(event.writes);
    const settle = event.settle;
    const waiting: Promise<void>[] = [];
    for (const e of pool) {
      if (e.listeners.size === 0) {
        // Dropped without the exact check, so a commit costs no more than the entries it removes.
        if (!e.running) this.discard(e);
        continue;
      }
      if (this.entries.get(e.key) !== e || !this.affected(e, event)) continue;
      let target = e;
      let started: Promise<void> | null = null;
      if (!e.shared && this.anonymous.has(e.name)) {
        // Learned since it was created: this query is the same for everyone. Its subscribers move to
        // the shared entry, which a run started now (or one that saw this commit) brings up to date.
        target = this.rehome(e)!;
        this.counts.shared++;
        started = target.running;
      }
      if (settle === "all" || (settle && target.owners.has(settle))) waiting.push(this.delivered(target, settle, started ?? this.refresh(target)));
      else if (!started) this.soon(target);
    }
    // What the old code read doesn't tell what the new code reads: a caller waits for all of its
    // queries that haven't run on the new code yet, whatever it wrote.
    // The same goes for its queries that wait for their first run.
    const first = settle === "all" ? this.arrivals : settle && this.inLine.get(settle);
    if (first) for (const e of [...first]) waiting.push(this.delivered(e, settle!, this.refresh(e)));
    if (settle) for (const e of this.outdated) if (settle === "all" || e.owners.has(settle)) waiting.push(this.delivered(e, settle, e.running ?? this.refresh(e)));
    await Promise.all(waiting);
  }

  /** Resolves once `run`, a run of `entry`, has told those it's for, also where its subscriptions have moved meanwhile. */
  private async delivered(entry: Entry, settle: object | "all", run: Promise<void> | null): Promise<void> {
    await run;
    for (const to of new Set(entry.moved)) {
      if (settle !== "all" && !to.owners.has(settle)) continue;
      const due = to.stale || this.arrivals.has(to) || this.outdated.has(to);
      await this.delivered(to, settle, to.running ?? (due ? this.refresh(to) : null));
    }
  }

  /**
   * later(), but an entry that read no documents and ran less than a second ago waits, and one
   * re-run serves all the writes until then. No write changes its answer: it re-runs for what
   * onebase can't see, a module-level variable say. When a query only looks at who is asking, that
   * is a run for every user online after every write. One that failed never waits: what it read
   * before failing isn't always known.
   */
  private soon(entry: Entry) {
    const rs = entry.readSet;
    const waits = entry.ok && rs?.ids.size === 0 && rs.ranges.length === 0 && !entry.running && performance.now() - entry.ranAt < UNREAD_EVERY_MS;
    if (!waits) return this.later(entry);
    entry.stale = true;
    if (!this.unread.size) {
      const timer = setTimeout(() => {
        const due = [...this.unread];
        this.unread.clear();
        for (const e of due) if (e.stale) this.later(e); // not if it has run since
      }, UNREAD_EVERY_MS);
      (timer as any).unref?.();
    }
    this.unread.add(entry);
  }

  /** Marks an entry out of date and queues its re-run. */
  private later(entry: Entry) {
    if (this.arrivals.has(entry)) return; // its first run is still to come
    if (entry.running) return void this.refresh(entry, true); // re-runs as soon as the run in progress ends
    entry.stale = true;
    this.backlog.add(entry);
    if (!this.pumping) void this.pump();
  }

  /**
   * Works through the backlog a few entries at a time (as many as the query workers take, when
   * there are some), letting requests and timers run in between.
   */
  private async pump() {
    this.pumping = true;
    try {
      const started = performance.now();
      let since = started;
      const inFlight = new Set<Promise<void>>();
      while (this.backlog.size || inFlight.size) {
        // A round that is still going after a few milliseconds is a large fan-out: the rest of it
        // goes to the query workers. A small one is done before that, with no thread in between.
        if (!this.offloadingRound && this.backlog.size && performance.now() - started >= this.runtime.queryWorkersAfterMs) this.offloadingRound = true;
        const batch = this.runtime.readGroups ? BACKGROUND_BATCH_GROUPED : this.outdated.size && this.runtime.driver.shared ? DEPLOY_BATCH_SHARED : BACKGROUND_BATCH;
        const limit = (this.offloading && this.runtime.queryWorkerSlots) || batch;
        for (const e of this.backlog) {
          if (inFlight.size >= limit) break;
          this.backlog.delete(e);
          // Unsubscribed or replaced meanwhile: there is nobody to tell.
          if (e.listeners.size === 0 || this.entries.get(e.key) !== e) continue;
          this.counts.background++;
          const run: Promise<void> = this.refresh(e, true).finally(() => inFlight.delete(run));
          inFlight.add(run);
        }
        if (inFlight.size) await Promise.race(inFlight);
        if (performance.now() - since >= BACKGROUND_SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          since = performance.now();
        }
      }
    } finally {
      this.pumping = false;
      this.offloadingRound = false;
    }
  }

  /** Whether background re-runs go to the query workers now (when there are some). */
  private get offloading(): boolean {
    return this.offloadingRound || this.runtime.queryWorkersAfterMs === 0;
  }

  /** Subscriptions waiting for a background re-run. */
  get waiting() {
    return this.backlog.size;
  }
}

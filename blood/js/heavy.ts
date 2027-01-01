// Actions and queries that compute for long run in Bun, in a process of its own (src/engine/action-host.ts): QuickJS has no compiler. It's
// started when the first is needed, and stopped once none has come for a while. onebase's pools have the same Worker for both, and neither
// the function nor whoever called it can tell. `onebase serve --blood` says how to start it. Without that, they run here, in an engine of
// their own. What an action asks of ctx comes back here. A query reads from the database itself, as on onebase's query workers.

import { ActionPool } from "../../src/engine/action-pool";
import { pack, unpack } from "../../src/engine/action-codec";
import type { CallLimits } from "../../src/engine/limits";
import { type QueryCall, type QueryOutcome, QueryPool } from "../../src/engine/query-pool";
import type { Logger } from "../../src/engine/runtime";
import { native } from "./native";
import { env } from "./shims";
import { listen, setTimeout, unlisten } from "./tasks";
import { Blob, ReadableStream, Response, WebFile } from "./web";
import { turns } from "./workers";

export const BUN = "bun";
/** After so many ms without one the process is stopped. */
const IDLE_MS = 30_000;
/** If it didn't start, or couldn't run the app, it's tried again after so many. */
const AGAIN_MS = 60_000;

const read = new WeakMap<Blob, Uint8Array>();
const blobs = {
  is: (v: object) => v instanceof Blob,
  bytes: (b: Blob) => read.get(b)!,
  make: (bytes: Uint8Array<ArrayBuffer>, type: string, name: string | undefined) => (name === undefined ? new Blob([bytes], { type }) : new WebFile([bytes], name, { type })),
};
function held(v: unknown, found: Blob[] = [], depth = 0): Blob[] {
  if (typeof v !== "object" || v === null || depth > 64) return found;
  if (v instanceof Blob) found.push(v);
  else if (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) for (const x of Object.values(v)) held(x, found, depth + 1);
  return found;
}

const workers = new Map<number, BunWorker>();
/** How often that process has ended by itself. */
let deaths = 0;
/** `runs`: where the process that runs now is heard, by the number of listen(). 0: there's none. */
let command = "", runs = 0, count = 0;
/** The app's code, as text. */
let codeOf: (id: string) => Promise<string> = () => Promise.reject(new Error("There's no code."));

function start(): boolean {
  const id = listen((status, line) => {
    if (status) return workers.get(parseInt(line))?.hear(unpack(line.slice(line.indexOf(" ") + 1), blobs as any));
    over();
    deaths++;
    for (const w of [...workers.values()]) w.gone();
  });
  runs = id;
  if (native.helper(0, id, command)) return say(0, { t: "env", now: { ...env } }), true;
  over();
  return false;
}
/** Whatever that process still says is for nobody. */
function over() {
  unlisten(runs);
  runs = 0;
}
const say = (id: number, m: unknown) => void native.helper(1, 0, `${id} ${pack(m, blobs as any)}`);

const isInit = (m: { t: string }) => m.t === "init" || m.t === "init-query";

/** What onebase's pools use of Bun's Worker. */
export class BunWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  private onclose: (() => void) | null = null;
  private readonly id = ++count;
  private over = false;
  /** Messages go in the order they came in, also if one has to wait for its bytes. */
  private before: Promise<void> | null = null;

  constructor() {
    workers.set(this.id, this);
    runs || start();
  }
  hear(m: any) {
    if (this.over) return;
    const job = m.job as number | undefined;
    turns.begin("An action's call", (err) => job && this.onmessage?.({ data: { t: "done", job, ok: false, error: { kind: "onebase", message: err.message } } }));
    if (m.t === "gone") return this.gone();
    this.onmessage?.({ data: m });
  }
  gone() {
    if (!workers.delete(this.id) || this.over) return;
    this.over = true;
    this.onclose?.();
  }
  postMessage(m: any) {
    if (m.fn) m = { ...m, fn: undefined, gone: undefined };
    const wait = isInit(m) || m.body instanceof ReadableStream || held(m).length > 0;
    if (!wait && !this.before) return this.pass(m);
    const mine: Promise<void> = (this.before ?? Promise.resolve()).then(async () => {
      try {
        if (isInit(m)) m = { ...m, source: { bundle: await codeOf(m.source.id), id: m.source.id } };
        if (m.body instanceof ReadableStream) m = { ...m, body: await new Response(m.body).arrayBuffer() };
        for (const b of held(m)) read.set(b, new Uint8Array(await b.arrayBuffer()));
        this.pass(m);
      } catch (err) {
        if (isInit(m)) this.onmessage?.({ data: { t: "failed", error: (err as Error).message } });
        else if (m.job) this.onmessage?.({ data: { t: "done", job: m.job, ok: false, error: { kind: "error", message: (err as Error).message } } });
      }
      if (this.before === mine) this.before = null;
    });
    this.before = mine;
  }
  private pass(m: any) {
    if (this.over) return;
    if (!runs) return this.gone();
    say(this.id, m);
  }
  terminate() {
    if (this.over) return;
    this.over = true;
    workers.delete(this.id);
    if (runs) say(this.id, { t: "terminate" });
  }
  addEventListener(_close: "close", fn: () => void) { this.onclose = fn; }
  ref() {}
  unref() {}
}

/** The variables with these names have changed. */
export function tellBun(now: Record<string, string | null>) {
  if (runs) say(0, { t: "env", now });
}

type Bun = { command: string; id: string; size: number; log: Logger; functions: () => Iterable<string>; code: (id: string) => Promise<string> };
type How = Bun & { /** Where they run if Bun can't. */ other: ActionPool };
/** `path`: of the database. */
type HowToRead = Bun & { path: string; siteUrl: () => string; callLimits: CallLimits };
/** `of`: the app's code that `pool` and `queries` are for. `until`: when Bun may be tried again. */
let pool: ActionPool | null = null, queries: QueryPool | null = null, asked = 0, of = -1, until = 0, warned = false, log: Logger;
/** When the last one came, and whether a timer looks at that. */
let used = 0, looks = false;

/** Whether Bun can take one of `generation`, an app's code. */
function ready(generation: number): boolean {
  if (of !== generation) {
    pool?.retire();
    queries?.stop();
    pool = queries = null;
    (of = generation), (until = 0), (warned = false);
  }
  used = native.now();
  if (used < until) return false;
  if (!looks) {
    looks = true;
    const context = native.context();
    native.context(undefined); // it isn't this call's
    setTimeout(rest, IDLE_MS);
    native.context(context);
  }
  return true;
}
function failed() {
  until = native.now() + AGAIN_MS;
  if (!warned) log.warn("Bun couldn't run the app, so functions that compute for long stay in this server for now.");
  warned = true;
}

/** Where the heavy actions of `generation` run: `how` says with what. null: it didn't work lately. */
export const heavyPool = (generation: number, how: () => How): ActionPool | null => (ready(generation) ? (pool ??= make(how())) : null);

/** The latest of `deaths` that a query was there for, when that was, and whether another was shortly before it. */
let seen = 0, died = -Infinity, often = false;
/** Asked by each query that ran in a process that ended by itself. */
function diesOften(): boolean {
  if (seen === deaths) return often;
  const now = native.now();
  (often = now - died < AGAIN_MS), (seen = deaths), (died = now);
  return often;
}
/** Runs a query there. "cannot": it didn't work, and this server has to do it. "never": this query won't ever. */
export async function queryInBun(generation: number, how: () => HowToRead, call: QueryCall, limitMs: number): Promise<Exclude<QueryOutcome, { mainThread: string }> | "cannot" | "never"> {
  if (!ready(generation)) return "cannot";
  if (!queries) {
    const { command: c, code, id, ...rest } = how();
    (command = c), (codeOf = code), (log = rest.log);
    // What goes wrong is said here, or is the query's answer.
    queries = new QueryPool({ ...rest, entry: BUN, source: { bundle: "", id }, slowMs: 0, log: { ...log, warn: () => {}, error: () => {} } });
  }
  const at = queries, before = deaths;
  asked++;
  const outcome = await at.run(call, limitMs).finally(() => void asked--);
  const broken = (at as unknown as { broken: string | null }).broken !== null;
  if (!("mainThread" in outcome) && (outcome.ok || deaths === before)) return outcome;
  if (!broken && "mainThread" in outcome) return "never";
  // A query changes nothing, so it can run again: in another process, unless the one before ended like this a moment ago, too. Then it may
  // be this query that ends them, or there's too little memory for them.
  if (!broken && !diesOften()) return queryInBun(generation, how, call, limitMs);
  if (queries === at) {
    queries = null;
    at.stop();
    failed();
  }
  return "cannot";
}
function make(how: How): ActionPool {
  (command = how.command), (codeOf = how.code), (log = how.log);
  const bun: any = new ActionPool({ size: how.size, entry: BUN, source: { bundle: "", id: how.id }, log: { ...how.log, warn: () => {} }, functions: how.functions });
  const acquire = bun.acquire.bind(bun), others = new WeakSet<object>(), other = how.other as any;
  // If it doesn't start, or can't run the app, an engine of this server's does.
  bun.acquire = async () => {
    const thread = await acquire();
    if (thread) return thread;
    if (pool === bun) (pool = null), failed();
    const here = await other.acquire();
    if (here) others.add(here);
    return here;
  };
  for (const name of ["runAction", "runHttp"]) {
    const run = bun[name].bind(bun);
    bun[name] = (thread: object, ...with_: unknown[]) => (others.has(thread) ? other[name](thread, ...with_) : run(thread, ...with_));
  }
  return bun;
}
/** Gives the memory back. */
function rest() {
  const left = pool?.running || asked ? IDLE_MS : used + IDLE_MS - native.now();
  if (left > 0) return void setTimeout(rest, left);
  looks = false;
  pool?.retire();
  queries?.stop();
  pool = queries = null;
  if (!runs) return;
  over();
  native.helper(2);
}

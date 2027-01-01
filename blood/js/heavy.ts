// Actions that compute for long run in Bun, in a process of its own (src/engine/action-host.ts): QuickJS has no compiler. It's started when
// the first is needed, and stopped once none has come for a while. The action pool has the same Worker for both, and neither the action nor
// whoever called it can tell. `onebase serve --blood` says how to start it. Without that, they run here, in an engine of their own.

import { ActionPool } from "../../src/engine/action-pool";
import { pack, unpack } from "../../src/engine/action-codec";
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
/** `runs`: where the process that runs now is heard, by the number of listen(). 0: there's none. */
let command = "", runs = 0, count = 0;
/** The app's code, as text. */
let codeOf: (id: string) => Promise<string> = () => Promise.reject(new Error("There's no code."));

function start(): boolean {
  const id = listen((status, line) => {
    if (status) return workers.get(parseInt(line))?.hear(unpack(line.slice(line.indexOf(" ") + 1), blobs as any));
    over();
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

/** What the action pool uses of Bun's Worker. */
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
    const wait = m.t === "init" || m.body instanceof ReadableStream || held(m).length > 0;
    if (!wait && !this.before) return this.pass(m);
    const mine: Promise<void> = (this.before ?? Promise.resolve()).then(async () => {
      try {
        if (m.t === "init") m = { t: "init", source: { bundle: await codeOf(m.source.id), id: m.source.id } };
        if (m.body instanceof ReadableStream) m = { ...m, body: await new Response(m.body).arrayBuffer() };
        for (const b of held(m)) read.set(b, new Uint8Array(await b.arrayBuffer()));
        this.pass(m);
      } catch (err) {
        if (m.t === "init") this.onmessage?.({ data: { t: "failed", error: (err as Error).message } });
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

type How = { command: string; id: string; size: number; log: Logger; functions: () => Iterable<string>; code: (id: string) => Promise<string>; /** Where they run if Bun can't. */ other: ActionPool };
/** `of`: the app's code that `pool` is for. `until`: when Bun may be tried again. */
let pool: ActionPool | null = null, of: unknown, until = 0, warned = false;
/** When the last one came, and whether a timer looks at that. */
let used = 0, looks = false;

/** Where the heavy ones of `generation` run, an app's code: `how` says with what. null: there's no Bun here, or it didn't work. */
export function heavyPool(generation: unknown, how: () => How): ActionPool | null {
  if (of !== generation) {
    pool?.retire();
    pool = null;
    (of = generation), (until = 0), (warned = false);
  }
  used = native.now();
  if (used < until) return null;
  pool ??= make(how());
  if (!looks) {
    looks = true;
    const context = native.context();
    native.context(undefined); // it isn't this call's
    setTimeout(rest, IDLE_MS);
    native.context(context);
  }
  return pool;
}
function make(how: How): ActionPool {
  command = how.command;
  codeOf = how.code;
  const bun: any = new ActionPool({ size: how.size, entry: BUN, source: { bundle: "", id: how.id }, log: { ...how.log, warn: () => {} }, functions: how.functions });
  const acquire = bun.acquire.bind(bun), others = new WeakSet<object>(), other = how.other as any;
  // If it doesn't start, or can't run the app, an engine of this server's does.
  bun.acquire = async () => {
    const thread = await acquire();
    if (thread) return thread;
    if (pool === bun) (pool = null), (until = native.now() + AGAIN_MS);
    if (!warned) how.log.warn("Bun couldn't run the app's actions, so those that compute for long stay in this server for now.");
    warned = true;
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
  const left = pool?.running ? IDLE_MS : used + IDLE_MS - native.now();
  if (left > 0) return void setTimeout(rest, left);
  looks = false;
  pool?.retire();
  pool = null;
  if (!runs) return;
  over();
  native.helper(2);
}

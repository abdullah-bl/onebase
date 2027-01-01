// The threads that onebase runs actions on (src/engine/action-pool.ts and action-thread.ts), so that one that computes holds up
// nobody else. Here each is another engine: see acting.blood. The two talk as onebase's threads do, with messages that are copies.

import type { ProjectCode } from "../../src/engine/runtime";
import { serveActions } from "../../src/engine/action-thread";
import { native } from "./native";
import { S3File } from "./s3";
import { env, FileBlob } from "./shims";
import { here, later, listen, unlisten } from "./tasks";
import { AbortController, type AbortSignal, Blob, ReadableStream, type Request, Response, structuredClone, WebFile } from "./web";

/**
 * Called before a message is read: what goes on from here has to do with it. `lost`: what to do if this turn goes over a limit,
 * and nothing else answers for it.
 */
export const turns = { begin: (_name: string, _lost: (err: Error) => void, _job?: number) => {} };

// ---------- Messages ----------

/** What stands for something that can't go as it is. */
const KIND = "\0kind";
type Stands =
  | { [KIND]: "blob"; at: number; type: string; name?: string }
  | { [KIND]: "file"; name: string; type: string; from: number; to: number }
  | { [KIND]: "bytes"; at: number; view: string | null }
  | { [KIND]: "error"; name: string; message: string; stack?: string }
  | { [KIND]: "response"; status: number; statusText: string; headers: [string, string][]; body: Stands | null };

const LARGE = 65_536;
const views = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView } as Record<string, any>;

const errors = { TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError } as Record<string, any>;

/** `value` for number `id` in the engine `owner`. Throws if it holds something that can't be copied. */
function send(owner: number, id: number, about: string, value: unknown) {
  if (native.post(owner, id, about, value)) return;
  const large: Uint8Array[] = [];
  const beside = (bytes: Uint8Array) => large.push(bytes);
  const stands = (v: object): Stands | undefined => {
    if (v instanceof Response && v.whole !== undefined) return { [KIND]: "response", status: v.status, statusText: v.statusText, headers: [...v.headers.lines()], body: v.whole && stands(v.whole)! };
    if (v instanceof S3File) throw new DOMException("The object can not be cloned.", "DataCloneError"); // as with Bun's: see postableBlob()
    if (v instanceof FileBlob) return { [KIND]: "file", name: v.name, type: v.type, from: v.from, to: v.to };
    if (v instanceof Blob) return { [KIND]: "blob", at: beside(v.bytesNow()), type: v.type, name: v instanceof WebFile ? v.name : undefined };
    if (v instanceof Error) return { [KIND]: "error", name: v.name, message: v.message, stack: v.stack };
    if (v instanceof ArrayBuffer && v.byteLength > LARGE) return { [KIND]: "bytes", at: beside(new Uint8Array(v)), view: null };
    if (v instanceof Uint8Array) return { [KIND]: "bytes", at: beside(v), view: "Uint8Array" }; // also a Buffer
    if (ArrayBuffer.isView(v) && v.byteLength > LARGE) return { [KIND]: "bytes", at: beside(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)), view: v.constructor.name };
  };
  native.post(owner, id, `${about}!`, structuredClone(value, new Map(), stands), large);
}

/** The message that has just come. `about` is what was said with it. */
function read(about: string): any {
  const [value, ...large] = native.message();
  return about.endsWith("!") ? whole(value, large, new Set()) : value;
}
function whole(value: any, large: Uint8Array<ArrayBuffer>[], seen: Set<object>): any {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  const s = value as Stands;
  switch (s[KIND]) {
    case "blob": return s.name === undefined ? new Blob([large[s.at - 1]!], s) : new WebFile([large[s.at - 1]!], s.name, s);
    case "file": return new FileBlob(s.name, s.type, s.from, s.to);
    case "bytes": return s.view === "Uint8Array" ? large[s.at - 1] : s.view ? new views[s.view](large[s.at - 1]!.buffer) : large[s.at - 1]!.buffer;
    case "error": return Object.defineProperty(new (errors[s.name] ?? Error)(s.message), "stack", { value: s.stack, writable: true, configurable: true });
    case "response": return new Response(whole(s.body, large, seen), s);
  }
  seen.add(value);
  if (value instanceof Map) {
    const pairs = [...value];
    value.clear();
    for (const [k, v] of pairs) value.set(whole(k, large, seen), whole(v, large, seen));
  } else if (value instanceof Set) {
    const all = [...value];
    value.clear();
    for (const v of all) value.add(whole(v, large, seen));
  } else if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
    for (const k of Object.keys(value)) value[k] = whole(value[k], large, seen);
  }
  return value;
}

/** What comes from outside for one of these, besides messages. */
const FAILED = 0, GONE = 1; // 3: a message

// ---------- Which engine ----------

/**
 * Going to another engine and back costs a short action about as much again as it takes itself. So one that has always been quick
 * runs in the first engine, by its function: it has ended this often without computing for long in between. Whenever it does, more
 * are needed. If it was so long that it may as well never end, no number is enough, until the next deploy.
 */
const known = new WeakMap<object, { runs: number; need: number; /** How much it looks like one that always computes for long: see isHeavy(). */ long?: number }>();
const NEED = 20, MOST_NEEDED = 1000;
/** What's long, in ms, and what's endless. On a busy server a turn may take a while only because its thread waits for a core. */
export const LONG_MS = 50, ENDLESS_MS = 1000;
/** What may be worth another process, if it takes that long almost every time: see heavy.ts. */
export const HEAVY_MS = 20;

export function isQuick(fn: object) {
  const k = known.get(fn);
  if (!k || k.runs < k.need) return false;
  if (k.long) less(k);
  return true;
}
/**
 * Whether it's worth a process with a compiler: see heavy.ts. Each run that takes long counts one, and every run takes a half away. So it's
 * one that takes long three times in a row, and never one that had to wait for a core now and then. It stays one until the next deploy.
 */
export const isHeavy = (fn: object) => (known.get(fn)?.long ?? 0) >= HEAVY;
const HEAVY = 2;
const less = (k: { long?: number }) => void (k.long && k.long < HEAVY && (k.long = Math.max(0, k.long - 0.5)));
function ended(fn: object) {
  const k = known.get(fn);
  if (k) k.runs++, less(k);
  else known.set(fn, { runs: 1, need: NEED });
}
export function tookLong(fn: object, ms: number) {
  const { need, long = 0, runs = 0 } = known.get(fn) ?? { need: NEED };
  if (ms < LONG_MS) return void known.set(fn, { runs, need, long: long + 1 });
  known.set(fn, { runs: 0, long: long + 1, need: ms >= ENDLESS_MS || need === Infinity ? Infinity : Math.min(need * 4, MOST_NEEDED) });
}

// ---------- In the first engine ----------

const workers = new Set<Worker>();

/** What goes to the other engine of a request's body. If that comes bit by bit, it's fetched from there: see `body` below. */
export const bodyOf = (req: Request): Promise<ArrayBuffer> | ReadableStream<Uint8Array> => (req.streams ? req.body! : req.arrayBuffer());

/** What the action pool uses of Bun's Worker. */
export class Worker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  private onclose: (() => void) | null = null;
  /** Where the other engine listens, once it's there. */
  private to: [owner: number, id: number] | null = null;
  /** What it's told then. The pool itself waits with everything but the first message. */
  private first: object[] = [];
  private over = false;
  /** The functions of the calls under way. */
  private readonly calls = new Map<number, object>();
  /** The one that ended last. That it took long is only said after that, if it did everything in one go. */
  private last: { job: number; fn: object } | null = null;
  /** The bodies that they're still reading. */
  private readonly bodies = new Map<number, ReadableStreamDefaultReader<Uint8Array>>();
  private readonly id = listen((status, about) => this.hear(status, about));

  constructor(_entry: unknown, _options: unknown) { workers.add(this); }

  private hear(status: number, about: string) {
    if (status === FAILED) return this.onmessage?.({ data: { t: "failed", error: about } });
    if (status === GONE) {
      this.forget();
      return this.over || this.onclose?.();
    }
    const job = parseInt(about);
    turns.begin("An action's call", (err) => job && this.onmessage?.({ data: { t: "done", job, ok: false, error: { kind: "onebase", message: err.message } } }));
    const data = read(about);
    if (about !== "here") {
      if (data.t === "take") return void this.give(job);
      if (data.t === "done" || data.t === "end") this.drop(job);
      const fn = this.calls.get(job);
      if (data.t === "long") {
        const long = fn ?? (this.last?.job === job ? this.last.fn : null);
        return void (long && tookLong(long, data.ms));
      }
      if (fn && (data.t === "done" || data.t === "end")) {
        this.calls.delete(job);
        this.last = { job, fn };
        if (data.ok !== false) ended(fn);
      }
      return this.over || this.onmessage?.({ data });
    }
    this.to = data;
    for (const m of this.first) this.pass(m);
    this.first = [];
    if (this.over) this.stop();
  }
  /** Sends the next piece of a body. */
  private async give(job: number) {
    const reader = this.bodies.get(job);
    if (!reader) return;
    let piece: object;
    try {
      const { done, value } = await reader.read();
      if (done) this.bodies.delete(job);
      piece = { data: value };
    } catch (error) {
      this.bodies.delete(job);
      piece = { error };
    }
    if (!this.over) this.pass({ t: "piece", job, ...piece });
  }
  /** Nobody wants the rest of a body. */
  private drop(job: number) {
    this.bodies.get(job)?.cancel().catch(() => {});
    this.bodies.delete(job);
  }
  private forget() {
    for (const job of [...this.bodies.keys()]) this.drop(job);
    unlisten(this.id);
    workers.delete(this);
  }

  postMessage(m: any) {
    if (m.t === "init") {
      native.emit(JSON.stringify({ act: this.id, deployment: m.source.id ?? null }), null);
      m = { t: "init", source: { embedded: true } }; // it has the code by the time it listens
    } else if (m.fn) { // from build.ts
      const { fn, gone, ...rest } = m as { fn: object; gone?: AbortSignal; job: number };
      this.calls.set(m.job, fn);
      gone?.addEventListener("abort", () => !this.over && this.calls.has(rest.job) && this.pass({ t: "gone", job: rest.job }));
      m = rest;
      if (m.body instanceof ReadableStream) {
        this.bodies.set(m.job, m.body.getReader());
        m.body = "arrives";
      }
    } else if (m.t === "cancel") {
      this.calls.delete(m.job);
      this.drop(m.job);
    }
    this.pass(m);
  }
  private pass(m: any) {
    if (this.to) send(...this.to, String(m.job ?? ""), m);
    else this.first.push(m);
  }
  private stop() {
    send(...this.to!, "stop", null);
    this.forget();
  }
  terminate() {
    if (this.over) return;
    this.over = true;
    if (this.to) this.stop();
  }
  addEventListener(_close: "close", fn: () => void) { this.onclose = fn; }
  ref() {}
  unref() {}
}

/** The variables with these names have changed. */
export function tellVariables(names: string[]) {
  const now = Object.fromEntries(names.map((name) => [name, env[name] ?? null]));
  for (const w of workers) w.postMessage({ t: "env", now });
  return now;
}

// ---------- In the engine for actions ----------

/** Tells that a call has computed for long. */
export let tellLong = (_job: number, _ms: number) => {};

/** Runs actions of `code` for the Worker that listens at `to`. */
export function act(to: number, code: ProjectCode) {
  const self = globalThis as any;
  /** The calls under way. */
  const names = new Map<number, string>();
  /** To tell a route that its client has left. */
  const clients = new Map<number, AbortController>();
  /** Those that wait for a piece of their request's body. */
  const waiting = new Map<number, { resolve: (piece: any) => void; reject: (err: Error) => void }>();
  /** A request's body that comes bit by bit: the next piece is only asked for when somebody wants it. */
  const body = (job: number) =>
    new ReadableStream<Uint8Array>({
      async pull(c) {
        const piece = await new Promise<any>((resolve, reject) => {
          if (!names.has(job)) return reject(new Error("The request has been answered already."));
          waiting.set(job, { resolve: here(resolve), reject: here(reject) });
          send(0, to, String(job), { t: "take", job });
        });
        if (piece.error) throw piece.error;
        if (piece.data) c.enqueue(piece.data);
        else c.close();
      },
    });
  const forget = (job: number) => {
    names.delete(job);
    clients.delete(job);
    waiting.get(job)?.reject(new Error("The request has been answered already."));
    waiting.delete(job);
  };
  self.self = self;
  self.postMessage = (m: any) => {
    if (m.t === "done" || m.t === "end") forget(m.job);
    send(0, to, String(m.job ?? ""), m);
  };
  tellLong = (job, ms) => send(0, to, String(job), { t: "long", job, ms });
  serveActions(() => code);
  const id = listen((_status, about) => {
    if (about === "stop") return native.emit('{"over":1}', null);
    const job = parseInt(about);
    const lost = (err: Error) => {
      if (!job) return;
      self.postMessage({ t: "done", job, ok: false, error: { kind: "onebase", message: err.message } });
      later(() => self.onmessage({ data: { t: "cancel", job } })); // lets go of what it had
    };
    turns.begin(names.get(job) ?? "An action", lost, job);
    const m = read(about);
    if (m.t === "env") {
      for (const [name, value] of Object.entries(m.now as Record<string, string | null>)) value === null ? delete env[name] : (env[name] = value);
      return;
    }
    if (m.t === "piece") {
      const w = waiting.get(job);
      waiting.delete(job);
      return w?.resolve(m);
    }
    if (m.t === "gone") return clients.get(job)?.abort();
    if (m.t === "cancel") {
      clients.get(job)?.abort(); // it doesn't read the answer any more
      forget(job);
    }
    if (m.t === "run" || m.t === "http") {
      const name = m.t === "run" ? m.name : `${m.method} ${new URL(m.url).pathname}`;
      names.set(job, name);
      turns.begin(name, lost, job);
      if (m.t === "http") {
        const client = new AbortController();
        clients.set(job, client);
        m.gone = client.signal;
        if (m.body === "arrives") m.body = body(job);
      }
    }
    self.onmessage({ data: m });
  });
  native.post(0, to, "here", [native.owner(), id], []);
}

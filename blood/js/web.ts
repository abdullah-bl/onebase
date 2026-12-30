// The parts of the web platform that apps and onebase use and a bare engine lacks: URLs, requests and
// responses, streams. Bodies are kept whole in memory, but for streams, files on the disk (shims.ts) and uploads (runtime.ts).

import { native } from "./native";

const utf8 = native.encode;

// ---------- Text ----------

export class TextEncoder {
  readonly encoding = "utf-8";
  encode(text = "") {
    return utf8(String(text));
  }
}
export class TextDecoder {
  readonly encoding = "utf-8";
  private rest = new Uint8Array(0);
  constructor(label = "utf-8", private readonly options: { fatal?: boolean; ignoreBOM?: boolean } = {}) {
    if (!/^(utf-?8|unicode-1-1-utf-8)$/i.test(label)) throw new RangeError(`TextDecoder: "${label}" isn't supported here, only utf-8.`);
  }
  decode(data?: ArrayBuffer | ArrayBufferView, { stream = false } = {}) {
    let bytes = joined([this.rest, data ? toBytes(data) : new Uint8Array(0)]);
    this.rest = new Uint8Array(0);
    if (stream) {
      // Keep a character that isn't complete for next time.
      let at = bytes.length - 1;
      while (at >= 0 && at > bytes.length - 4 && (bytes[at]! & 0xc0) === 0x80) at--;
      const first = bytes[at] ?? 0;
      const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      if (at >= 0 && at + size > bytes.length) {
        this.rest = bytes.slice(at);
        bytes = bytes.subarray(0, at);
      }
    }
    let text = native.decode(bytes);
    if (this.options.fatal && text.includes("\ufffd") && !same(utf8(text), bytes)) throw new TypeError("The data isn't valid UTF-8.");
    if (!this.options.ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  }
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  return ArrayBuffer.isView(data) ? new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
}
export function joined(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  if (parts.length === 1) return parts[0] as Uint8Array<ArrayBuffer>;
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) all.set(p, at), (at += p.length);
  return all;
}

// ---------- URLs ----------

const PORTS: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443", "ftp:": "21", "file:": "" };
/** Percent-encodes what `keep` doesn't match, leaving what's encoded already. */
const encoded = (text: string, keep: RegExp) =>
  Array.from(text, (c) => (keep.test(c) ? c : Array.from(utf8(c), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))).join("");
const PATH = /[!$-;=@-_a-z|~]/;
const OPAQUE = /[ -~]/;
const QUERY = /[!$-&(-;=?-~]/;
const HASH = /[!#-;=?-_a-~]/;
const USER = /[!$-.0-9A-Z_a-z~%]/;
const plus = (text: string) => encoded(text, /[*\-.0-9A-Z_a-z ]/).replaceAll(" ", "+");
const unplus = (text: string) => {
  const spaced = text.includes("+") ? text.replaceAll("+", " ") : text;
  if (!spaced.includes("%")) return spaced;
  const bytes: Uint8Array[] = [];
  for (const [part, hex] of spaced.matchAll(/%([0-9a-fA-F]{2})|[^%]+|%/g)) bytes.push(hex ? Uint8Array.of(parseInt(hex, 16)) : utf8(part));
  return native.decode(joined(bytes));
};

export class URLSearchParams {
  private pairs: [string, string][] = [];
  /** @internal The URL these belong to. */
  changed: (() => void) | null = null;

  constructor(from: string | Iterable<Iterable<string>> | Record<string, string> = "") {
    if (typeof from === "string") this.read(from);
    else if (typeof (from as any)[Symbol.iterator] === "function") this.pairs = Array.from(from as Iterable<Iterable<string>>, (p) => Array.from(p, String) as [string, string]);
    else this.pairs = Object.entries(from).map(([k, v]) => [k, String(v)]);
  }
  /** @internal */
  read(text: string) {
    this.pairs = [];
    if (text[0] === "?") text = text.slice(1);
    if (!text) return;
    for (const part of text.split("&")) {
      if (!part) continue;
      const at = part.indexOf("=");
      this.pairs.push(at < 0 ? [unplus(part), ""] : [unplus(part.slice(0, at)), unplus(part.slice(at + 1))]);
    }
  }
  private set_(pairs: [string, string][]) {
    this.pairs = pairs;
    this.changed?.();
  }
  get size() { return this.pairs.length; }
  get(name: string) { return this.pairs.find(([k]) => k === name)?.[1] ?? null; }
  getAll(name: string) { return this.pairs.filter(([k]) => k === name).map(([, v]) => v); }
  has(name: string, value?: string) { return this.pairs.some(([k, v]) => k === name && (value === undefined || v === value)); }
  append(name: string, value: unknown) { this.set_([...this.pairs, [String(name), String(value)]]); }
  delete(name: string, value?: string) { this.set_(this.pairs.filter(([k, v]) => k !== name || (value !== undefined && v !== value))); }
  set(name: string, value: unknown) {
    const at = this.pairs.findIndex(([k]) => k === name);
    if (at < 0) return this.append(name, value);
    this.set_(this.pairs.filter(([k], i) => k !== name || i === at).map((p) => (p[0] === name ? [name, String(value)] : p)));
  }
  sort() { this.set_(this.pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))); }
  forEach(fn: (value: string, key: string, all: URLSearchParams) => void) { for (const [k, v] of this.pairs) fn(v, k, this); }
  *entries() { yield* this.pairs.map(([k, v]) => [k, v] as [string, string]); }
  *keys() { for (const [k] of this.pairs) yield k; }
  *values() { for (const [, v] of this.pairs) yield v; }
  [Symbol.iterator]() { return this.entries(); }
  toString() { return this.pairs.map(([k, v]) => `${plus(k)}=${plus(v)}`).join("&"); }
}

function hostOf(host: string, special: boolean): string {
  if (host.startsWith("[")) {
    if (!/^\[[0-9a-fA-F:.]+\]$/.test(host)) throw 0;
    return host.toLowerCase();
  }
  if (!special) return encoded(host, OPAQUE);
  const plain = unplus(host.replaceAll("+", "%2B")).toLowerCase();
  // Names outside ASCII would need the tables of IDNA.
  if (!plain || /[^!-~]|[\s#%/:<>?@[\\\]^|]/.test(plain)) throw 0;
  const parts = plain.replace(/\.$/, "").split(".");
  if (!/^(0x[0-9a-f]*|\d+)$/.test(parts.at(-1)!)) return plain;
  // An IPv4 address, in any of the ways to write one: 127.1 is 127.0.0.1.
  const numbers = parts.map((p) => (/^0x[0-9a-f]*$/.test(p) ? parseInt(p.slice(2) || "0", 16) : /^0[0-7]+$/.test(p) ? parseInt(p, 8) : /^\d+$/.test(p) ? Number(p) : NaN));
  const last = numbers.pop()!;
  if (numbers.length > 3 || numbers.some((n) => !(n <= 255)) || !(last < 256 ** (4 - numbers.length))) throw 0;
  const all = numbers.reduce((sum, n, i) => sum + n * 256 ** (3 - i), last);
  return [24, 16, 8, 0].map((bits) => Math.floor(all / 2 ** bits) % 256).join(".");
}

function pathOf(path: string, special: boolean): string {
  const out: string[] = [];
  const parts = (special ? path.replaceAll("\\", "/") : path).replace(/^\//, "").split("/");
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    const dots = part.replace(/%2e/gi, ".");
    if (dots === "..") {
      out.pop();
      if (last) out.push("");
    } else if (dots === ".") {
      if (last) out.push("");
    } else out.push(encoded(part, /%/.test(part) ? /[!$-;=@-_a-z|~%]/ : PATH));
  });
  return `/${out.join("/")}`;
}

const URL_PARTS = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?([^?#]*)(\?[^#]*)?(#[^]*)?$/;

export class URL {
  declare protocol: string;
  declare username: string;
  declare password: string;
  declare hostname: string;
  declare private port_: string;
  declare private path: string;
  declare private query: string;
  declare private fragment: string;
  /** Whether it has a host, as `mailto:a@b` doesn't. */
  declare private hasHost: boolean;
  /** Only made when somebody asks for them. */
  declare private params: URLSearchParams | null;

  constructor(input: string | URL, base?: string | URL) {
    this.username = this.password = this.fragment = "";
    this.params = null;
    const usual = typeof input === "string" ? native.url(input) : undefined;
    if (usual && base === undefined) {
      this.protocol = usual[0];
      this.hostname = usual[1];
      this.port_ = usual[2];
      this.path = usual[3];
      this.query = usual[4];
      this.hasHost = true;
      return;
    }
    this.protocol = this.hostname = this.port_ = this.path = this.query = "";
    this.hasHost = false;
    try {
      this.parse(String(input).replace(/^[\0- ]+|[\0- ]+$/g, "").replace(/[\t\n\r]/g, ""), base === undefined ? null : new URL(base));
    } catch {
      const err: any = new TypeError(`"${input}" cannot be parsed as a URL.`);
      err.code = "ERR_INVALID_URL";
      throw err;
    }
  }

  get searchParams(): URLSearchParams {
    if (this.params) return this.params;
    const params = (this.params = new URLSearchParams(this.query));
    params.changed = () => {
      const text = params.toString();
      this.query = text && `?${text}`;
    };
    return params;
  }

  static canParse(input: string, base?: string) { return URL.parse(input, base) !== null; }
  static parse(input: string, base?: string) {
    try {
      return new URL(input, base);
    } catch {
      return null;
    }
  }

  private parse(text: string, base: URL | null) {
    const [, scheme, rest, query, hash] = URL_PARTS.exec(text)!;
    this.protocol = scheme?.toLowerCase() ?? base!.protocol; // throws if there's no base
    const special = this.protocol in PORTS;
    const slashes = special ? rest!.replaceAll("\\", "/") : rest!;
    const relative = base && (!scheme || (special && scheme.toLowerCase() === base.protocol && !slashes.startsWith("/")));
    let path = slashes;
    if (relative && !slashes.startsWith("//")) {
      if (!base.path.startsWith("/") && slashes) throw 0;
      Object.assign(this, { username: base.username, password: base.password, hostname: base.hostname, port_: base.port_, hasHost: base.hasHost });
      if (!slashes) {
        this.path = base.path;
        this.search = query ?? base.query;
        this.hash = hash ?? "";
        return;
      }
      if (!slashes.startsWith("/")) path = base.path.replace(/[^/]*$/, "") + slashes;
    } else if (special ? this.protocol !== "file:" || slashes.startsWith("//") : slashes.startsWith("//")) {
      const [, authority, after] = /^\/*([^/]*)([^]*)$/.exec(special && this.protocol !== "file:" ? slashes : slashes.slice(2))!;
      const at = authority!.lastIndexOf("@");
      if (at >= 0) {
        const [user, ...password] = authority!.slice(0, at).split(":");
        this.username = encoded(user!, USER);
        this.password = encoded(password.join(":"), USER);
      }
      const [, host, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority!.slice(at + 1))!;
      if (Number(port ?? 0) > 65535) throw 0;
      this.hostname = host || this.protocol !== "file:" ? hostOf(host!, special) : "";
      this.port_ = !port || String(Number(port)) === PORTS[this.protocol] ? "" : String(Number(port));
      this.hasHost = true;
      path = after!;
      if (!path && !special) {
        this.search = query ?? "";
        this.hash = hash ?? "";
        return;
      }
    } else if (!special && !slashes.startsWith("/")) {
      this.path = encoded(slashes, OPAQUE);
      this.search = query ?? "";
      this.hash = hash ?? "";
      return;
    } else if (special) this.hasHost = true;
    this.path = pathOf(path, special);
    this.search = query ?? "";
    this.hash = hash ?? "";
  }

  get port() { return this.port_; }
  set port(value: string) {
    const [digits] = /^\d*/.exec(String(value))!;
    if (Number(digits) <= 65535) this.port_ = !digits || String(Number(digits)) === PORTS[this.protocol] ? "" : String(Number(digits));
  }
  get host() { return this.hostname + (this.port_ && `:${this.port_}`); }
  set host(value: string) {
    const [, host, port] = /^(\[[^\]]*\]|[^:/?#]*)(?::(\d*))?/.exec(String(value))!;
    try {
      this.hostname = hostOf(host!, this.protocol in PORTS);
      if (port !== undefined) this.port = port;
    } catch {}
  }
  get origin() { return this.protocol in PORTS && this.protocol !== "file:" ? `${this.protocol}//${this.host}` : "null"; }
  get pathname() { return this.path; }
  set pathname(value: string) { this.path = pathOf(String(value).replace(/[?#]/g, encodeURIComponent), this.protocol in PORTS); }
  get search() { return this.query === "?" ? "" : this.query; }
  set search(value: string) {
    const text = String(value).replace(/^\?/, "").replaceAll("#", "%23");
    this.query = value ? `?${encoded(text, this.protocol in PORTS ? QUERY : /[!$-;=?-~]/)}` : "";
    this.params?.read(this.query);
  }
  get hash() { return this.fragment === "#" ? "" : this.fragment; }
  set hash(value: string) { this.fragment = value ? `#${encoded(String(value).replace(/^#/, ""), HASH)}` : ""; }
  get href() {
    const user = this.username || this.password ? `${this.username}${this.password && `:${this.password}`}@` : "";
    return `${this.protocol}${this.hasHost ? `//${user}${this.host}` : ""}${this.path}${this.query}${this.fragment}`;
  }
  toString() { return this.href; }
  toJSON() { return this.href; }
}

// ---------- Events and aborting ----------

export class Event {
  target: unknown = null;
  constructor(readonly type: string) {}
}
type Listener = ((event: any) => void) | { handleEvent(event: any): void };

export class EventTarget {
  private listeners: { type: string; fn: Listener; once: boolean }[] = [];
  addEventListener(type: string, fn: Listener, options?: boolean | { once?: boolean }) {
    if (fn && !this.listeners.some((l) => l.type === type && l.fn === fn)) this.listeners.push({ type, fn, once: typeof options === "object" && !!options.once });
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn);
  }
  dispatchEvent(event: Event) {
    event.target = this;
    (this as any)[`on${event.type}`]?.(event);
    for (const l of this.listeners.filter((l) => l.type === event.type)) {
      if (l.once) this.removeEventListener(l.type, l.fn);
      typeof l.fn === "function" ? l.fn.call(this, event) : l.fn.handleEvent(event);
    }
    return true;
  }
}

export class AbortSignal extends EventTarget {
  aborted = false;
  reason: unknown = undefined;
  onabort: Listener | null = null;
  throwIfAborted() {
    if (this.aborted) throw this.reason;
  }
  static abort(reason?: unknown) {
    const c = new AbortController();
    c.abort(reason);
    return c.signal;
  }
  static timeout(ms: number) {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
    return c.signal;
  }
  static any(signals: AbortSignal[]) {
    const c = new AbortController();
    for (const s of signals) s.aborted ? c.abort(s.reason) : s.addEventListener("abort", () => c.abort(s.reason), { once: true });
    return c.signal;
  }
}
export class AbortController {
  readonly signal = new AbortSignal();
  abort(reason: unknown = new DOMException("The operation was aborted.", "AbortError")) {
    if (this.signal.aborted) return;
    this.signal.aborted = true;
    this.signal.reason = reason;
    this.signal.dispatchEvent(new Event("abort"));
  }
}

// ---------- Streams ----------

type Source<T> = { start?(c: Controller<T>): unknown; pull?(c: Controller<T>): unknown; cancel?(reason: unknown): unknown };
type Controller<T> = { enqueue(chunk: T): void; close(): void; error(err: unknown): void; readonly desiredSize: number | null };

export class ReadableStream<T = Uint8Array> {
  private queue: T[] = [];
  private waiting: { resolve(r: { done: boolean; value: T | undefined }): void; reject(err: unknown): void }[] = [];
  private state: "open" | "closed" | "failed" = "open";
  private error: unknown;
  private pulling = false;
  private started: Promise<unknown>;
  private readonly controller: Controller<T>;
  locked = false;

  constructor(private readonly source: Source<T> = {}) {
    const s = this;
    this.controller = {
      enqueue(chunk) {
        if (s.state !== "open") throw new TypeError("The stream is closed.");
        const next = s.waiting.shift();
        next ? next.resolve({ done: false, value: chunk }) : s.queue.push(chunk);
      },
      close() {
        s.state = "closed";
        for (const w of s.waiting.splice(0)) w.resolve({ done: true, value: undefined });
      },
      error(err) {
        s.state = "failed";
        s.error = err;
        s.queue = [];
        for (const w of s.waiting.splice(0)) w.reject(err);
      },
      get desiredSize() { return s.state === "open" ? 1 - s.queue.length : s.state === "closed" ? 0 : null; },
    };
    this.started = Promise.resolve(source.start?.(this.controller)).catch((err) => this.controller.error(err));
  }

  static from<T>(items: Iterable<T> | AsyncIterable<T>) {
    const it = (items as any)[Symbol.asyncIterator]?.() ?? (items as any)[Symbol.iterator]();
    return new ReadableStream<T>({ pull: async (c) => { const { done, value } = await it.next(); done ? c.close() : c.enqueue(value); } });
  }

  private async next(): Promise<{ done: boolean; value: T | undefined }> {
    if (this.queue.length) return { done: false, value: this.queue.shift() };
    if (this.state === "failed") throw this.error;
    if (this.state === "closed") return { done: true, value: undefined };
    const result = new Promise<{ done: boolean; value: T | undefined }>((resolve, reject) => this.waiting.push({ resolve, reject }));
    void this.pull();
    return result;
  }
  private async pull() {
    if (this.pulling || !this.source.pull) return;
    this.pulling = true;
    try {
      await this.started; // what it gives meanwhile can be read already
      while (this.waiting.length && this.state === "open") {
        const before = this.waiting.length;
        await this.source.pull(this.controller);
        if (this.waiting.length === before) break; // it will enqueue later
      }
    } catch (err) {
      this.controller.error(err);
    } finally {
      this.pulling = false;
    }
  }

  getReader() {
    if (this.locked) throw new TypeError("The stream is locked to a reader.");
    this.locked = true;
    return {
      read: () => this.next(),
      cancel: (reason?: unknown) => this.stop(reason),
      releaseLock: () => void (this.locked = false),
      closed: Promise.resolve(undefined),
    };
  }
  private async stop(reason?: unknown) {
    if (this.state === "open") this.controller.close();
    this.queue = [];
    await this.source.cancel?.(reason);
  }
  cancel(reason?: unknown) { return this.stop(reason); }
  tee(): [ReadableStream<T>, ReadableStream<T>] {
    const reader = this.getReader();
    const sides: Controller<T>[] = [];
    const pull = async () => {
      const { done, value } = await reader.read();
      for (const side of sides) done ? side.close() : side.enqueue(value!);
    };
    const side = () => new ReadableStream<T>({ start: (c) => void sides.push(c), pull });
    return [side(), side()];
  }
  pipeThrough<O>(through: { readable: ReadableStream<O>; writable: WritableStream<T> }) {
    void this.pipeTo(through.writable).catch(() => {});
    return through.readable;
  }
  async pipeTo(to: WritableStream<T>) {
    const writer = to.getWriter();
    const reader = this.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writer.write(value!);
      }
    } catch (err) {
      await reader.cancel(err);
      await writer.abort(err);
      throw err;
    }
    await writer.close();
  }
  async *[Symbol.asyncIterator]() {
    const reader = this.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value!;
    }
  }
}

type Sink<T> = { write?(chunk: T): unknown; close?(): unknown; abort?(reason: unknown): unknown };
export class WritableStream<T = Uint8Array> {
  constructor(private readonly sink: Sink<T> = {}) {}
  getWriter() {
    return {
      write: async (chunk: T) => void (await this.sink.write?.(chunk)),
      close: async () => void (await this.sink.close?.()),
      abort: async (reason?: unknown) => void (await this.sink.abort?.(reason)),
      releaseLock() {},
      ready: Promise.resolve(),
    };
  }
}

type Transformer<I, O> = { start?(c: Controller<O>): unknown; transform?(chunk: I, c: Controller<O>): unknown; flush?(c: Controller<O>): unknown };
export class TransformStream<I = Uint8Array, O = I> {
  readonly readable: ReadableStream<O>;
  readonly writable: WritableStream<I>;
  constructor(t: Transformer<I, O> = {}) {
    let out!: Controller<O>;
    let failed: { err: unknown } | null = null;
    let wanted: (() => void) | null = null;
    this.readable = new ReadableStream<O>({
      start: (c) => {
        out = { enqueue: c.enqueue, close: c.close, error: (err) => ((failed = { err }), c.error(err)), get desiredSize() { return c.desiredSize; } };
        return t.start?.(out);
      },
      pull: () => wanted?.(),
    });
    this.writable = new WritableStream<I>({
      write: async (chunk) => {
        // Not faster than it's read.
        while (!failed && (out.desiredSize ?? 1) <= 0) await new Promise<void>((resolve) => (wanted = resolve));
        if (failed) throw failed.err;
        try {
          t.transform ? await t.transform(chunk, out) : out.enqueue(chunk as unknown as O);
        } catch (err) {
          out.error(err);
        }
        if (failed) throw (failed as { err: unknown }).err;
      },
      close: async () => {
        await t.flush?.(out);
        if (!failed) out.close();
      },
      abort: (err) => out.error(err),
    });
  }
}

// ---------- Blobs, headers, requests, responses ----------

type Part = string | ArrayBuffer | ArrayBufferView | Blob;

export class Blob {
  readonly type: string;
  private readonly all: Uint8Array<ArrayBuffer>;
  constructor(parts: Part[] = [], { type = "" }: { type?: string } = {}) {
    this.type = type.toLowerCase();
    this.all = joined([new Uint8Array(0), ...parts.map((p) => (typeof p === "string" ? utf8(p) : p instanceof Blob ? p.bytesNow() : toBytes(p)))]);
  }
  /** @internal */
  bytesNow(): Uint8Array<ArrayBuffer> { return this.all; }
  get size() { return this.bytesNow().length; }
  async arrayBuffer() { return this.bytesNow().slice().buffer; }
  async bytes() { return this.bytesNow().slice(); }
  async text() { return native.decode(this.bytesNow()); }
  async json() { return JSON.parse(await this.text()); }
  stream() { return oneChunk(() => this.bytesNow()); }
  slice(start?: number, end?: number, type = "") { return new Blob([this.bytesNow().slice(start, end)], { type }); }
}
/** Called `File` for the web. */
export class WebFile extends Blob {
  readonly lastModified = Date.now();
  constructor(parts: Part[], readonly name: string, options?: { type?: string }) { super(parts, options); }
}
Object.defineProperty(WebFile, "name", { value: "File" });

const oneChunk = (bytes: () => Uint8Array) =>
  new ReadableStream<Uint8Array>({
    pull(c) {
      const all = bytes();
      if (all.length) c.enqueue(all);
      c.close();
    },
  });

type HeadersFrom = Headers | Iterable<[string, string]> | Record<string, string> | undefined | null;
const together = (name: string, values: string[]) => (values.length === 1 ? values[0]! : values.join(name === "cookie" ? "; " : ", "));

export class Headers {
  /** As they came with a request, until somebody changes them or goes through them all: see received(). */
  declare private came: string | null;
  declare private made: Map<string, string[]> | null;

  constructor(from?: HeadersFrom) {
    this.came = this.made = null;
    if (!from) return;
    if (from instanceof Headers) {
      this.came = from.came;
      if (from.made) {
        this.made = new Map();
        for (const [name, values] of from.made) this.made.set(name, values.slice());
      }
    } else if (typeof (from as any)[Symbol.iterator] === "function") {
      for (const [name, value] of from as Iterable<[string, string]>) this.append(name, value);
    } else {
      for (const name of Object.keys(from)) this.append(name, (from as Record<string, string>)[name]);
    }
  }
  /** @internal Those of a request, each as `\nname:value` with the name in small letters. The Blood half has looked at them. */
  static received(text: string): Headers {
    const headers = new Headers();
    headers.came = text;
    return headers;
  }
  private get all(): Map<string, string[]> {
    if (this.made) return this.made;
    const all = (this.made = new Map<string, string[]>());
    if (this.came) {
      for (const line of this.came.slice(1).split("\n")) {
        const at = line.indexOf(":");
        const name = line.slice(0, at), before = all.get(name);
        before ? before.push(line.slice(at + 1)) : all.set(name, [line.slice(at + 1)]);
      }
    }
    this.came = null;
    return all;
  }
  private static checked(name: string, value: unknown): [string, string] {
    const text = String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new TypeError(`Invalid header name: "${name}"`);
    if (/[\0\n\r]/.test(text)) throw new TypeError(`Header "${name}" has an invalid value.`);
    return [name.toLowerCase(), text];
  }
  append(name: string, value: unknown) {
    let key = native.header(name, value as string), text = value as string;
    if (key === undefined) [key, text] = Headers.checked(name, value);
    const { all } = this;
    const before = all.get(key);
    all.set(key, before ? [...before, text] : [text]);
  }
  set(name: string, value: unknown) {
    let key = native.header(name, value as string), text = value as string;
    if (key === undefined) [key, text] = Headers.checked(name, value);
    this.all.set(key, [text]);
  }
  get(name: string): string | null {
    const key = name.toLowerCase(), { came } = this;
    if (came !== null && !key.includes(":") && !key.includes("\n")) {
      const line = `\n${key}:`;
      const at = came.indexOf(line);
      if (at < 0) return null;
      const from = at + line.length, end = came.indexOf("\n", from);
      if (end < 0) return came.slice(from);
      if (came.indexOf(line, end) < 0) return came.slice(from, end);
    }
    const values = this.all.get(key);
    return values ? together(key, values) : null;
  }
  has(name: string) { return this.get(name) !== null; }
  delete(name: string) { this.all.delete(name.toLowerCase()); }
  getSetCookie() { return this.all.get("set-cookie") ?? []; }
  forEach(fn: (value: string, name: string, all: Headers) => void) { for (const [k, v] of this) fn(v, k, this); }
  /** @internal One for each line: cookies can't share one. */
  lines(): [string, string][] {
    const { all } = this;
    const names = [...all.keys()];
    if (names.length > 1) names.sort();
    const lines: [string, string][] = [];
    for (const name of names) {
      const values = all.get(name)!;
      if (name === "set-cookie") for (const value of values) lines.push([name, value]);
      else lines.push([name, together(name, values)]);
    }
    return lines;
  }
  *entries() { yield* this.lines(); }
  *keys() { for (const [k] of this.lines()) yield k; }
  *values() { for (const [, v] of this.lines()) yield v; }
  [Symbol.iterator]() { return this.entries(); }
  toJSON() { return Object.fromEntries(this.lines()); }
}

export class FormData {
  private pairs: [string, string | WebFile][] = [];
  append(name: string, value: unknown, filename?: string) {
    this.pairs.push([name, value instanceof Blob ? (value instanceof WebFile && !filename ? value : new WebFile([value], filename ?? "blob", { type: value.type })) : String(value)]);
  }
  set(name: string, value: unknown, filename?: string) {
    this.delete(name);
    this.append(name, value, filename);
  }
  delete(name: string) { this.pairs = this.pairs.filter(([k]) => k !== name); }
  get(name: string) { return this.pairs.find(([k]) => k === name)?.[1] ?? null; }
  getAll(name: string) { return this.pairs.filter(([k]) => k === name).map(([, v]) => v); }
  has(name: string) { return this.pairs.some(([k]) => k === name); }
  *entries() { yield* this.pairs; }
  *keys() { for (const [k] of this.pairs) yield k; }
  *values() { for (const [, v] of this.pairs) yield v; }
  forEach(fn: (value: string | WebFile, name: string) => void) { for (const [k, v] of this.pairs) fn(v, k); }
  [Symbol.iterator]() { return this.entries(); }

  /** @internal */
  encode(): [bytes: Uint8Array, type: string] {
    const boundary = `----onebase${Array.from(native.random(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    const quoted = (s: string) => s.replace(/\r?\n|\r/g, "%0D%0A").replaceAll('"', "%22");
    const parts = this.pairs.flatMap(([name, value]) => {
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"`;
      return typeof value === "string"
        ? [utf8(`${head}\r\n\r\n${value}\r\n`)]
        : [utf8(`${head}; filename="${quoted(value.name)}"\r\nContent-Type: ${value.type || "application/octet-stream"}\r\n\r\n`), value.bytesNow(), utf8("\r\n")];
    });
    return [joined([...parts, utf8(`--${boundary}--\r\n`)]), `multipart/form-data; boundary=${boundary}`];
  }

  /** @internal */
  static decode(bytes: Uint8Array<ArrayBuffer>, type: string): FormData {
    const form = new FormData();
    if (/^application\/x-www-form-urlencoded/i.test(type)) {
      for (const [k, v] of new URLSearchParams(native.decode(bytes))) form.append(k, v);
      return form;
    }
    const boundary = /^multipart\/form-data;.*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    if (!boundary) throw new TypeError("The body isn't a form.");
    const mark = utf8(`--${boundary[1] ?? boundary[2]}`);
    const find = (what: Uint8Array, from: number) => {
      for (let i = from; (i = bytes.indexOf(what[0]!, i)) >= 0; i++) {
        let n = 1;
        while (n < what.length && bytes[i + n] === what[n]) n++;
        if (n === what.length) return i;
      }
      return -1;
    };
    const gap = utf8("\r\n\r\n");
    for (let at = find(mark, 0); at >= 0; ) {
      const next = find(mark, at + mark.length);
      const body = find(gap, at);
      if (next < 0 || body < 0 || body > next) break;
      const head = native.decode(bytes.slice(at + mark.length, body));
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      const filename = /filename="([^"]*)"/i.exec(head)?.[1];
      const data = bytes.slice(body + 4, next - 2);
      const plain = (s: string) => s.replaceAll("%22", '"').replaceAll("%0D%0A", "\r\n");
      if (name !== undefined) {
        if (filename === undefined) form.append(plain(name), native.decode(data));
        else form.append(plain(name), new WebFile([data], plain(filename), { type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? "" }));
      }
      at = next;
    }
    return form;
  }
}

export type BodyFrom = string | ArrayBuffer | ArrayBufferView | Blob | URLSearchParams | FormData | ReadableStream<Uint8Array> | null | undefined;

/** What Bun makes of a file's type. */
const WRITTEN: Record<string, string> = Object.fromEntries(["text/plain", "text/html", "text/css", "text/javascript", "application/json"].map((type) => [type, `${type};charset=utf-8`]));
WRITTEN["application/javascript"] = WRITTEN["text/javascript"]!;

/** What requests and responses share. */
class Body {
  declare bodyUsed: boolean;
  /** Bytes, a file that hasn't been read, or a stream. */
  declare protected held: Uint8Array<ArrayBuffer> | Blob | ReadableStream<Uint8Array> | null;
  declare readonly headers: Headers;

  /** `written`: the type of a text. */
  constructor(body: BodyFrom, headers: HeadersFrom, written = "text/plain;charset=utf-8") {
    this.bodyUsed = false;
    this.held = null;
    (this as { headers: Headers }).headers = new Headers(headers);
    if (body === null || body === undefined) return;
    let type: string | null = null;
    if (typeof body === "string") {
      this.held = utf8(body);
      type = written;
    } else if (body instanceof ReadableStream || body instanceof Blob) {
      this.held = body;
      type = body instanceof Blob ? (WRITTEN[body.type] ?? body.type) : null;
    } else if (body instanceof FormData) {
      const [bytes, multipart] = body.encode();
      this.held = bytes as Uint8Array<ArrayBuffer>;
      type = multipart;
    } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) this.held = toBytes(body).slice();
    else {
      this.held = utf8(String(body));
      type = body instanceof URLSearchParams ? "application/x-www-form-urlencoded;charset=UTF-8" : written;
    }
    if (type && !this.headers.has("content-type")) this.headers.set("Content-Type", type);
  }
  /** The file it is, if nobody has read it. */
  get file(): Blob | null { return this.held instanceof Blob ? this.held : null; }
  /** @internal All of it, or null if there's nothing. undefined: it comes bit by bit, or somebody has read it. */
  get whole(): Uint8Array<ArrayBuffer> | Blob | null | undefined { return this.held instanceof ReadableStream || this.bodyUsed ? undefined : this.held; }
  /** Whether what's in it may come bit by bit. */
  get streams(): boolean { return this.held instanceof ReadableStream; }
  get body(): ReadableStream<Uint8Array> | null {
    const held = this.held;
    if (held === null || held instanceof ReadableStream) return held;
    return (this.held = held instanceof Blob ? held.stream() : oneChunk(() => held));
  }
  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.bodyUsed) throw new TypeError("Body already used");
    this.bodyUsed = this.held !== null;
    const held = this.held;
    if (held === null) return new Uint8Array(0);
    if (held instanceof Uint8Array) return held;
    if (held instanceof Blob) return held.bytes(); // one in S3 has to be fetched
    const parts: Uint8Array[] = [new Uint8Array(0)];
    for await (const chunk of held) parts.push(typeof chunk === "string" ? utf8(chunk) : toBytes(chunk));
    return joined(parts);
  }
  async arrayBuffer() {
    const { streams } = this;
    const bytes = await this.bytes();
    // What was put together here is nobody else's.
    return streams && bytes.length === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
  }
  async text() {
    const text = native.decode(await this.bytes());
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }
  async json() { return JSON.parse(await this.text()); }
  async blob() { return new Blob([await this.bytes()], { type: this.headers.get("content-type") ?? "" }); }
  async formData() { return FormData.decode(await this.bytes(), this.headers.get("content-type") ?? ""); }
  /** @internal Both may be read from now on. */
  protected split(): BodyFrom {
    if (this.bodyUsed) throw new TypeError("Body already used");
    if (!(this.held instanceof ReadableStream)) return this.held;
    const [mine, theirs] = this.held.tee();
    this.held = mine;
    return theirs;
  }
}

export type RequestOptions = { method?: string; headers?: HeadersFrom; body?: BodyFrom; signal?: AbortSignal | null; redirect?: "follow" | "manual" | "error" };

export class Request extends Body {
  declare readonly url: string;
  declare readonly method: string;
  declare readonly redirect: "follow" | "manual" | "error";
  /** Or what makes it, when somebody asks for it. */
  declare private signal_: AbortSignal | (() => AbortSignal) | null;
  constructor(input: string | URL | Request, options: RequestOptions = {}) {
    const from = input instanceof Request ? input : null;
    super(options.body !== undefined ? options.body : from?.split(), options.headers ?? from?.headers);
    const mine = this as { -readonly [K in "url" | "method" | "redirect"]: Request[K] };
    mine.url = from?.url ?? new URL(input as string).href;
    const method = options.method ?? from?.method ?? "GET";
    mine.method = /^(get|post|put|delete|head|options|patch)$/i.test(method) ? method.toUpperCase() : method;
    this.signal_ = options.signal ?? from?.signal_ ?? null;
    mine.redirect = options.redirect ?? from?.redirect ?? "follow";
    if (options.body != null && (this.method === "GET" || this.method === "HEAD")) throw new TypeError("A GET or HEAD request can't have a body.");
  }
  /** @internal One that a client sent, whose URL and method need no other look. */
  static received(url: string, method: string, headers: Headers, body: Uint8Array<ArrayBuffer> | null, signal: () => AbortSignal): Request {
    const req = Object.create(Request.prototype);
    req.bodyUsed = false;
    req.held = body;
    req.headers = headers;
    req.url = url;
    req.method = method;
    req.redirect = "follow";
    req.signal_ = signal;
    return req;
  }
  get signal(): AbortSignal {
    const signal = this.signal_;
    return typeof signal === "object" && signal ? signal : (this.signal_ = signal ? (signal as () => AbortSignal)() : new AbortSignal());
  }
  clone() { return new Request(this); }
}

const JSON_TYPE = "application/json;charset=utf-8";

export class Response extends Body {
  declare readonly status: number;
  declare readonly statusText: string;
  /** @internal */
  declare url_: string;
  declare redirected: boolean;
  declare readonly type: "default";
  constructor(body?: BodyFrom, { status = 200, statusText = "", headers }: { status?: number; statusText?: string; headers?: HeadersFrom } = {}, written?: string) {
    super(body, headers, written);
    if (status !== 0 && !(status >= 200 && status <= 599)) throw new RangeError(`Invalid status ${status}.`);
    const mine = this as { -readonly [K in keyof Response]: Response[K] };
    mine.status = status;
    mine.statusText = statusText;
    this.url_ = "";
    this.redirected = false;
    mine.type = "default";
  }
  get url() { return this.url_; }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() { return new Response(this.split(), this); }
  static json(value: unknown, options: { status?: number; statusText?: string; headers?: HeadersFrom } = {}) {
    const text = JSON.stringify(value) as string | undefined;
    if (text !== undefined) return new Response(text, options, JSON_TYPE);
    const headers = new Headers(options.headers);
    if (!headers.has("content-type")) headers.set("Content-Type", JSON_TYPE);
    return new Response(undefined, { ...options, headers });
  }
  static redirect(url: string, status: number | { status?: number; headers?: HeadersFrom } = 302) {
    const options = typeof status === "number" ? { status } : status;
    const headers = new Headers((options as { headers?: HeadersFrom }).headers);
    headers.set("Location", String(url));
    return new Response(null, { status: options.status ?? 302, headers });
  }
  static error() { return new Response(null, { status: 0 }); }
}

/** `other`: something to have in place of an object, for messages to another engine. */
export function structuredClone<T>(value: T, seen?: unknown, other?: (value: object) => unknown): T;
export function structuredClone(value: any, seen: any, other: any): any {
  return cloned(value, seen instanceof Map ? seen : new Map(), other);
}
function cloned<T>(value: T, seen: Map<unknown, unknown>, other?: (value: object) => unknown): T {
  if (typeof value === "function" || typeof value === "symbol") throw new DOMException("The object can not be cloned.", "DataCloneError");
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return seen.get(value) as T;
  const keep = <C>(copy: C) => (seen.set(value, copy), copy);
  const again = (v: unknown) => cloned(v, seen, other);
  const instead = other?.(value);
  if (instead) return keep(instead) as T;
  if (value instanceof Date) return keep(new Date(value)) as T;
  if (value instanceof RegExp) return keep(new RegExp(value.source, value.flags)) as T;
  if (value instanceof ArrayBuffer) return keep(value.slice(0)) as T;
  if (ArrayBuffer.isView(value)) return keep((value as any).slice()) as T;
  if (value instanceof Map) {
    const copy = keep(new Map());
    for (const [k, v] of value) copy.set(again(k), again(v));
    return copy as T;
  }
  if (value instanceof Set) {
    const copy = keep(new Set());
    for (const v of value) copy.add(again(v));
    return copy as T;
  }
  if (value instanceof Error) return keep(Object.assign(new Error(value.message), { name: value.name })) as T;
  const copy: any = keep(Array.isArray(value) ? new Array(value.length) : {});
  for (const k of Object.keys(value)) copy[k] = again((value as any)[k]);
  return copy;
}

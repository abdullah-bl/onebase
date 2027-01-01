// Gives a bare JavaScript engine what onebase's code and an app's functions expect of Bun. This file runs
// before any of theirs: see build.ts.

import { format } from "./node/util";
import { native } from "./native";
import { Buffer } from "./node/buffer";
import { CryptoHasher, password, subtle } from "./crypto";
import { Pool } from "./postgres";
import { S3Client } from "./s3";
import { enqueue, setImmediate, setInterval, setTimeout, clearTimeout, whenFinished } from "./tasks";
import * as web from "./web";
import "./intl";
import "./temporal";

// ---------- The process, with the variables stored in the database ----------

/** What the server was started with. It wins over what's stored. */
export const startupEnv = native.env();
export const env: Record<string, string | undefined> = { ...startupEnv };

/** Reads the stored ones here, so code that reads a variable while it loads sees it: Runtime.init() comes too late for that. */
function storedEnv() {
  let rows: { name: string; value: string }[];
  const all = "SELECT name, value FROM _env";
  try {
    const answer = native.postgresNow(all);
    rows = answer === null ? native.sql(2, 255, all, []) : JSON.parse(answer!).rows;
  } catch {
    return; // a new database
  }
  const secret = env.ONEBASE_SECRET_KEY?.trim();
  for (const { name, value } of rows) {
    if (name in startupEnv) continue;
    if (!value.startsWith("enc:v1:")) env[name] = value;
    else if (secret) {
      // As decryptValue() in src/engine/secrets.ts, without waiting.
      const bytes = Buffer.from(value.slice(7), "base64");
      const plain = native.aes(false, native.digest("SHA256", native.encode(`onebase-secret-v1|${secret}`)), bytes.subarray(0, 12), native.encode(name), bytes.subarray(12));
      if (plain) env[name] = native.decode(plain);
    }
  }
}
storedEnv();

// ---------- fetch ----------

export async function fetch(input: string | URL | web.Request, options?: web.RequestOptions): Promise<web.Response> {
  const req = new web.Request(input as string | web.URL | web.Request, options);
  if (!/^https?:/.test(req.url)) throw new TypeError(`fetch() can't open "${req.url}": only http and https.`);
  req.signal.throwIfAborted();
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.bytes();
  const headers = Array.from(req.headers.lines(), ([k, v]) => `${k}: ${v}`);
  if (!req.headers.has("user-agent")) headers.push("user-agent: onebase");
  if (!req.headers.has("accept")) headers.push("accept: */*");
  const [status, head, bytes] = await new Promise<[number, string, Uint8Array<ArrayBuffer>]>((resolve, reject) => {
    const onAbort = () => {
      native.fetch(id);
      whenFinished.delete(id);
      reject(req.signal.reason);
    };
    const id = enqueue((status, head, bytes) => {
      req.signal.removeEventListener("abort", onAbort);
      if (status < 0) reject(Object.assign(new TypeError(`Unable to connect. ${native.decode(bytes)}`), { code: "ConnectionRefused" }));
      else resolve([status, head, bytes]);
    });
    req.signal.addEventListener("abort", onAbort);
    native.fetch(id, req.method, req.url, headers.join("\n"), body && (body.length || req.method === "POST" || req.method === "PUT") ? body : null, req.redirect === "follow");
  });
  if (req.redirect === "error" && status >= 300 && status < 400) throw new TypeError("The request was redirected.");
  const [url, first, ...lines] = head.trim().split("\r\n");
  const answer = new web.Headers();
  for (const line of lines) {
    const at = line.indexOf(":");
    // libcurl has undone the encoding, so what these say about the body isn't so any more.
    if (at > 0 && (req.method === "HEAD" || !/^(content-encoding|content-length|transfer-encoding)$/i.test(line.slice(0, at)))) answer.append(line.slice(0, at), line.slice(at + 1));
  }
  const res = new web.Response(status === 204 || status === 304 ? null : bytes, { status, statusText: first!.split(" ").slice(2).join(" "), headers: answer });
  res.url_ = url!;
  res.redirected = url !== req.url;
  return res;
}

// ---------- Bun ----------

/** The types of files, by the end of their names. */
export const TYPES: Record<string, string> = {
  html: "text/html;charset=utf-8", js: "text/javascript;charset=utf-8", mjs: "text/javascript;charset=utf-8", css: "text/css;charset=utf-8", json: "application/json;charset=utf-8",
  txt: "text/plain;charset=utf-8", md: "text/markdown", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", wasm: "application/wasm", pdf: "application/pdf", mp4: "video/mp4", mp3: "audio/mpeg", xml: "application/xml", csv: "text/csv", zip: "application/zip",
};

/** How much of a file is read at once. */
const PIECE = 262_144;
/** Bun.file(): read when somebody wants what's in it, or a part of one. */
export class FileBlob extends web.Blob {
  constructor(readonly name: string, type?: string, readonly from = 0, readonly to = Infinity) {
    super([], { type: type ?? TYPES[/\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream" });
  }
  override bytesNow() { return native.readFile(this.name, this.from, Math.min(this.to, Number.MAX_SAFE_INTEGER)); }
  override async bytes() { return this.bytesNow(); }
  override async arrayBuffer() { return this.bytesNow().buffer; }
  override get size() { return Math.max(0, Math.min(this.to, native.file(this.name, 0)) - this.from); }
  override stream() {
    let at = this.from;
    return new web.ReadableStream<Uint8Array>({
      pull: (c) => {
        const bytes = native.readFile(this.name, at, Math.min(this.to, at + PIECE));
        at += bytes.length;
        if (bytes.length) c.enqueue(bytes);
        else c.close();
      },
    });
  }
  override slice(start = 0, end = Infinity, type = "") {
    const { size } = this;
    const at = (n: number) => this.from + (n < 0 ? Math.max(0, size + n) : Math.min(n, size));
    return new FileBlob(this.name, type, at(start), Math.max(at(start), at(end)));
  }
  async exists() { return native.file(this.name, 0) >= 0; }
}

/** Written on another thread: the disk may take its time. */
const append = (path: string, bytes: Uint8Array, first = false) =>
  new Promise<void>((resolve, reject) => {
    const id = enqueue((status, code, why) => (status < 0 ? reject(Object.assign(new Error(`${path}: ${native.decode(why)}`), { code })) : resolve()));
    native.append(id, path, bytes, first);
  });

/** Writes a file bit by bit. It's there only once all of it is. */
async function writePieces(path: string, body: web.ReadableStream<Uint8Array | string>) {
  const reader = body.getReader();
  let size = 0;
  try {
    await append(path, new Uint8Array(0), true);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = typeof value === "string" ? native.encode(value) : value!;
      await append(path, bytes);
      size += bytes.length;
    }
    native.file(path, 5);
  } catch (err) {
    native.file(path, 6);
    void reader.cancel(err).catch(() => {});
    throw err;
  }
  return size;
}

/** FNV-1a. Bun's is another one: only good for telling things apart. */
function hash(text: string) {
  let h = 0xcbf29ce484222325n;
  for (const b of native.encode(text)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h;
}

type ServeOptions = { fetch(req: web.Request, server: unknown): Promise<web.Response | undefined> };
/** What onebase's serve() would have listened with. */
export let served: ServeOptions;

const Bun = {
  CryptoHasher,
  S3Client,
  SQL: Pool,
  password,
  hash,
  file: (path: string, options?: { type?: string }) => new FileBlob(path, options?.type),
  async write(path: string | FileBlob, data: string | web.Response | web.Blob | Uint8Array) {
    const name = typeof path === "string" ? path : path.name;
    const from = data instanceof web.Response ? data : new web.Response(data);
    if (from.streams || from.file instanceof FileBlob) return writePieces(name, from.body!);
    const bytes = await from.bytes();
    native.writeFile(name, bytes);
    return bytes.length;
  },
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  serve(options: ServeOptions) {
    served = options;
    return { port: 0, stop() {} };
  },
};

// ---------- Everything else that's global ----------

const line = (isError: boolean) => (...args: unknown[]) => native.log(format(...args), isError);

const getRandomValues = <T extends ArrayBufferView>(into: T): T => native.random(into);

function randomUUID() {
  const b = native.random(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(b).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const started = native.now();
/** The whole server's memory, in bytes: the Blood half says. */
export const memory = { rss: 0, heapUsed: 0 };

const { WebFile, EventTarget, Event, AbortController, AbortSignal, ...rest } = web;
Object.assign(globalThis, {
  ...rest,
  File: WebFile, EventTarget, Event, AbortController, AbortSignal,
  Buffer,
  Bun,
  crypto: { getRandomValues, randomUUID, subtle },
  performance: { now: () => native.now() - started, timeOrigin: Date.now() },
  process: { env, platform: "linux", argv: [], pid: 0, stdout: { write: (text: string) => native.log(text.replace(/\n$/, ""), false) }, memoryUsage: () => memory },
  console: { log: line(false), info: line(false), debug: line(false), warn: line(true), error: line(true), trace: line(true) },
  fetch,
  setTimeout,
  setInterval,
  setImmediate,
  clearTimeout,
  clearInterval: clearTimeout,
  clearImmediate: clearTimeout,
  global: globalThis,
});

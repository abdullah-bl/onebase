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

/** Bun.file(): read when somebody wants what's in it. */
export class FileBlob extends web.Blob {
  constructor(readonly name: string) {
    super([], { type: TYPES[/\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream" });
  }
  override bytesNow() { return native.readFile(this.name); }
  override get size() { return Math.max(0, native.file(this.name, 0)); }
  async exists() { return native.file(this.name, 0) >= 0; }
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
  file: (path: string) => new FileBlob(path),
  async write(path: string | FileBlob, data: string | web.Response | web.Blob | Uint8Array) {
    const bytes = await new web.Response(data instanceof web.Response ? data.body : data).bytes();
    native.writeFile(typeof path === "string" ? path : path.name, bytes);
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

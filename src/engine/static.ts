// Static files over HTTP: the app's frontend, the browser client and the dashboard's own files.
// Text is sent gzipped, compressed once and kept, and a browser that has a file already gets a 304.
// Only for files that are the same for everyone: compressing an answer that holds someone's data next
// to text an attacker chose gives the data away by its length (BREACH).

/** Files up to this size are read to hash and compress them. Larger ones are streamed as they are. */
const MAX_READ = 8 * 1024 * 1024;
/** Smaller files fit in one packet anyway. */
const MIN_GZIP = 1024;
/** Most memory for compressed files, for the whole process. Those used longest ago go first. */
const MAX_KEPT = 16 * 1024 * 1024;
/** Most bytes of files being read and compressed at once; past it, files are streamed as they are. */
const MAX_READING = 8 * 1024 * 1024;
/** What an entry takes besides its compressed file, roughly. */
const ENTRY_BYTES = 512;

const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml|wasm|rtf)\b|image\/svg|font\/[ot]tf|[\w.]+\/[\w.-]+\+(json|xml|text)\b)/;

export type StaticFile = {
  /** What it's kept under: a path, say. */
  key: string;
  /** Changes whenever the contents might have, for the same key. */
  version: string;
  /** Changed so recently that another change could still leave `version` as it is: nothing is kept then. */
  fresh?: boolean;
  body: Blob;
  /** A file on disk, where Bun answers a Range header by itself. It doesn't for embedded files and for Blobs. */
  onDisk?: boolean;
  type: string;
  cacheControl: string;
};

/** Compresses on a thread of its own. Not imported, since blood/ runs this file too and has no zlib: it sends files as they are. */
const zlib = process.getBuiltinModule?.("node:zlib");

type Kept = { version: string; tag: string; gzip: Blob | null };

const kept = new Map<string, Kept>();
let keptBytes = 0;
const reading = new Map<string, Promise<Kept>>();
let readingBytes = 0;

const cost = (entry: Kept) => ENTRY_BYTES + (entry.gzip?.size ?? 0);
const digest = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data as string).digest("hex").slice(0, 32);

/** How much is kept, for tests. */
export const staticFilesKept = () => ({ files: kept.size, bytes: keptBytes, reading: readingBytes });

function drop(key: string) {
  const entry = kept.get(key);
  if (entry && kept.delete(key)) keptBytes -= cost(entry);
}

async function read(file: StaticFile): Promise<Kept> {
  const bytes = new Uint8Array(await file.body.arrayBuffer());
  let gzip: Blob | null = null;
  if (zlib && bytes.length >= MIN_GZIP && COMPRESSIBLE.test(file.type)) {
    const packed = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => zlib.gzip(bytes, (err, out) => (err ? reject(err) : resolve(out))));
    if (packed.length <= bytes.length * 0.9) gzip = new Blob([packed]);
  }
  const entry: Kept = { version: file.version, tag: digest(bytes), gzip };
  if (!file.fresh) {
    drop(file.key);
    kept.set(file.key, entry);
    keptBytes += cost(entry);
    for (const key of kept.keys()) {
      if (keptBytes <= MAX_KEPT) break;
      drop(key);
    }
  }
  return entry;
}

/** A file's hash and compressed form, made once however many ask at the same time. Null: too large, or too much at once. */
function look(file: StaticFile): Kept | Promise<Kept> | null {
  const entry = kept.get(file.key);
  if (entry?.version === file.version && !file.fresh) {
    kept.delete(file.key); // to the end: used last
    kept.set(file.key, entry);
    return entry;
  }
  const { size } = file.body;
  if (size > MAX_READ) return null;
  const id = `${file.key}\0${file.version}`;
  const running = reading.get(id);
  if (running) return running;
  if (readingBytes + size > MAX_READING) return null;
  readingBytes += size;
  const made = read(file).finally(() => {
    reading.delete(id);
    readingBytes -= size;
  });
  reading.set(id, made);
  return made;
}

/** Whether an Accept-Encoding header takes gzip ("gzip;q=0" refuses it, "*" stands for any not named). */
export function acceptsGzip(header: string | null): boolean {
  let any = false;
  for (const part of (header ?? "").toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    const accepted = !params.some((p) => /^q\s*=\s*0(\.0*)?$/.test(p));
    if (name === "gzip" || name === "x-gzip") return accepted;
    if (name === "*") any = accepted;
  }
  return any;
}

/** Whether an If-None-Match header names this ETag (lists, "*", and weak ones, as RFC 9110 compares them there). */
export function matchesTag(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const bare = etag.replace(/^W\//, "");
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === bare);
}

/**
 * How long a browser may use a file without asking. Always asking is the rule, so that a deploy shows
 * at once. Only scripts and styles that a bundler named after their contents are never asked for again:
 * webpack's `main.3f9a1c2e.js` and Vite's `/assets/index-B71cUw87.js`. It takes an unmistakable name, not
 * just any digit in it (`banner-july2024.js`, `/assets/frame-iPhone15.css`): the others cost one short question, a wrong guess a year.
 */
export function cacheControlFor(path: string): string {
  const hashed =
    /[.-](?=[a-f]*\d+[a-f]+\d)[0-9a-f]{8,64}\.(m?js|css)$/.test(path) ||
    /\/assets\/(.*\/)?[^/]*-(?=\w*\d[A-Za-z])(?=\w*[a-z])(?=\w*[A-Z])\w{8}\.(m?js|css)$/.test(path);
  return hashed ? "public, max-age=31536000, immutable" : "no-cache";
}

/** The part of a file that a Range header asks for, as Bun answers it for files on disk. */
function partOf(body: Blob, range: string, headers: Record<string, string>): Response | null {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range.trim()) ?? [];
  if (!from && !to) return null;
  const { size } = body;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to) + 1, size) : size;
  if (start >= size) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  if (start >= end) return null;
  return new Response(body.slice(start, end), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end - 1}/${size}` } });
}

/** All of a file on disk, for a request whose Range doesn't count: Bun would answer it with the part. */
function whole(body: Blob): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      const piece = new Uint8Array(await body.slice(at, at + 262_144).arrayBuffer());
      at += piece.length;
      if (piece.length) controller.enqueue(piece);
      else controller.close();
    },
  });
}

/** Answers a request for a static file. `extra` headers go on every answer, also on a 304. */
export async function serveStatic(req: Request, file: StaticFile, extra: Record<string, string> = {}): Promise<Response> {
  const { body, type } = file;
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(body, { headers: { "Content-Type": type, ...extra } });
  let entry: Kept | null;
  try {
    entry = await look(file);
  } catch {
    return new Response(body, { headers: { "Content-Type": type, ...extra } }); // gone or unreadable: Bun says so
  }
  const headers: Record<string, string> = { ...extra, "Cache-Control": file.cacheControl };
  if (COMPRESSIBLE.test(type)) headers.Vary = extra.Vary ? `${extra.Vary}, Accept-Encoding` : "Accept-Encoding";
  // Weak where there's a compressed form too: one tag then stands for both, and no parts are put together by it.
  const etag = entry ? `${entry.gzip ? "W/" : ""}"${entry.tag}"` : file.fresh ? null : `"${digest(file.version)}"`;
  if (etag) {
    headers.ETag = etag;
    if (matchesTag(req.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
  }
  headers["Content-Type"] = type;

  const range = req.headers.get("Range");
  if (range && req.method === "GET") {
    const condition = req.headers.get("If-Range");
    const counts = !condition || (!etag?.startsWith("W/") && condition.trim() === etag);
    if (!file.onDisk) {
      headers["Accept-Ranges"] = "bytes";
      return (counts ? partOf(body, range, headers) : null) ?? new Response(body, { headers });
    }
    return new Response(counts ? body : whole(body), { headers });
  }
  if (entry?.gzip && acceptsGzip(req.headers.get("Accept-Encoding"))) {
    return new Response(entry.gzip, { headers: { ...headers, "Content-Encoding": "gzip" } });
  }
  if (!range) headers["Accept-Ranges"] = "bytes"; // with one (HEAD), Bun adds it
  return new Response(body, { headers });
}

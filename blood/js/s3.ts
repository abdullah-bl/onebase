// Bun.S3Client for any S3-compatible store: signed requests (AWS Signature Version 4) sent with fetch(). What comes as a stream is
// stored in parts, and streams are read in parts, so that large files needn't fit in memory.

import { native } from "./native";
import { Buffer } from "./node/buffer";
import { fetch, TYPES } from "./shims"; // fetch: the app's is one that mutations may not use, but confirmUpload() asks the store
import { Blob, joined, ReadableStream, Response } from "./web";

type Options = { bucket?: string; endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string };
type Presign = { method?: string; expiresIn?: number; type?: string; contentDisposition?: string };

const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hmac = (key: Uint8Array, text: string) => native.hmac(key, native.encode(text));
const unescaped = (xml: string) => xml.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** Bun says which characters a type has, for these. */
const CHARSET = /^(text\/(plain|html|css|javascript)|application\/json)$/;
const typed = (type: string) => (type === "application/javascript" ? "text/javascript" : type).replace(CHARSET, "$&;charset=utf-8");
const typeOf = (key: string) => TYPES[/\.([^./]+)$/.exec(key)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
const EMPTY = hex(native.digest("SHA256", new Uint8Array(0)));

/** S3 takes no smaller ones, but for the last. */
const PART = 5 * 2 ** 20;
/** What a stream may keep here in any case, and how many may have more than that. The others wait, and so do their clients. */
const FREE = 2 ** 20;
const MANY = 8;
let full = 0;
const queue: (() => void)[] = [];
const enter = async () => void (full < MANY ? full++ : await new Promise<void>((resolve) => queue.push(resolve)));
const leave = () => void (queue.length ? queue.shift()!() : full--);

class S3Error extends Error {
  override name = "S3Error";
  constructor(message: string, readonly code: string) { super(message); }
}

export class S3Client {
  constructor(private readonly options: Options) {}

  private get region() {
    const { region, endpoint } = this.options;
    return region ?? /\.([a-z0-9-]+)\.amazonaws\.com/.exec(endpoint ?? "")?.[1] ?? (endpoint ? "auto" : "us-east-1");
  }
  /** Where an object is: http://host/bucket/key, which every store understands. */
  private place(key: string) {
    const url = new URL(this.options.endpoint ?? `https://s3.${this.region}.amazonaws.com`);
    const base = url.pathname.replace(/\/$/, "");
    const bucket = this.options.bucket ? `/${encode(this.options.bucket)}` : "";
    return { origin: url.origin, host: url.host, path: `${base}${bucket}/${key.replace(/^\//, "").split("/").map(encode).join("/")}` };
  }
  private keys() {
    const { accessKeyId, secretAccessKey } = this.options;
    if (!accessKeyId || !secretAccessKey) throw new S3Error("Missing S3 credentials: set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.", "ERR_S3_MISSING_CREDENTIALS");
    return { accessKeyId, secretAccessKey };
  }
  private signature(time: string, method: string, path: string, query: string, headers: [string, string][], bodyHash: string) {
    const names = headers.map(([k]) => k).join(";");
    const request = [method, path, query, ...headers.map(([k, v]) => `${k}:${v}`), "", names, bodyHash].join("\n");
    const scope = `${time.slice(0, 8)}/${this.region}/s3/aws4_request`;
    const text = ["AWS4-HMAC-SHA256", time, scope, hex(native.digest("SHA256", native.encode(request)))].join("\n");
    let key: Uint8Array = native.encode(`AWS4${this.keys().secretAccessKey}`);
    for (const part of scope.split("/")) key = hmac(key, part);
    return { names, scope, signature: hex(hmac(key, text)) };
  }
  private static time = () => new Date(Date.now()).toISOString().replace(/[-:]|\.\d+/g, "");

  /** @internal */
  async send(method: string, key: string, body: Uint8Array | null = null, more: Record<string, string> = {}, ask: Record<string, string> = {}) {
    const { origin, host, path } = this.place(key);
    const time = S3Client.time();
    const bodyHash = body ? hex(native.digest("SHA256", body)) : EMPTY;
    const session = this.options.sessionToken;
    const headers = Object.entries({ ...more, host, "x-amz-content-sha256": bodyHash, "x-amz-date": time, ...(session && { "x-amz-security-token": session }) }).sort(([a], [b]) => (a < b ? -1 : 1));
    const query = Object.entries(ask).map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join("&");
    const { names, scope, signature } = this.signature(time, method, path, query, headers, bodyHash);
    const { host: _, ...sent } = Object.fromEntries(headers);
    const res = await fetch(origin + path + (query && `?${query}`), {
      method,
      headers: { ...sent, Authorization: `AWS4-HMAC-SHA256 Credential=${this.keys().accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}` },
      body: body as Uint8Array<ArrayBuffer> | null,
    }).catch((err: Error) => {
      throw new S3Error(`The file store at ${origin} can't be reached: ${err.message.replace("Unable to connect. ", "")}`, "ConnectionRefused");
    });
    if (res.ok) return res;
    const answer = await res.text();
    const code = /<Code>([^<]+)<\/Code>/.exec(answer)?.[1] ?? (res.status === 404 ? "NoSuchKey" : `HTTP${res.status}`);
    throw new S3Error(/<Message>([^<]+)<\/Message>/.exec(answer)?.[1] ?? (code === "NoSuchKey" ? "The specified key does not exist." : `The store answered ${method} with ${res.status}.`), code);
  }

  presign(key: string, { method = "GET", expiresIn = 86400, type, contentDisposition }: Presign = {}) {
    const { origin, host, path } = this.place(key);
    const time = S3Client.time();
    const session = this.options.sessionToken;
    const asked = Object.entries({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.keys().accessKeyId}/${time.slice(0, 8)}/${this.region}/s3/aws4_request`,
      "X-Amz-Date": time,
      "X-Amz-Expires": String(expiresIn),
      "X-Amz-SignedHeaders": "host",
      ...(session && { "X-Amz-Security-Token": session }),
      ...(contentDisposition && { "response-content-disposition": contentDisposition }),
      ...(type && { "response-content-type": type }),
    }).map(([k, v]) => `${encode(k)}=${encode(v)}`).sort();
    const { signature } = this.signature(time, method, path, asked.join("&"), [["host", host]], "UNSIGNED-PAYLOAD");
    return `${origin}${path}?${[...asked, `X-Amz-Signature=${signature}`].sort().join("&")}`;
  }

  file(key: string) { return new S3File(this, key); }
  async write(key: string, data: string | Uint8Array | Blob | Response | S3File, { type }: { type?: string } = {}) {
    const headers = { "content-type": typed(type ?? typeOf(key)) };
    const from = data instanceof Response ? data : new Response(data as string);
    if (from.streams || from.file instanceof S3File) return this.writeParts(key, from.body!, headers);
    const bytes = await from.bytes();
    await this.send("PUT", key, bytes, headers);
    return bytes.length;
  }
  /** As one object if that's all there is, otherwise in parts. */
  private async writeParts(key: string, body: ReadableStream<Uint8Array | string>, headers: Record<string, string>) {
    const reader = body.getReader();
    const tags: string[] = [];
    let uploadId = "", total = 0, waiting: Uint8Array[] = [], size = 0, entered = false;
    const send = async (last: boolean) => {
      const bytes = joined([new Uint8Array(0), ...waiting]);
      waiting = [], size = 0;
      if (last && !uploadId) return void (await this.send("PUT", key, bytes, headers));
      uploadId ||= unescaped(/<UploadId>([^<]+)<\/UploadId>/.exec(await (await this.send("POST", key, null, headers, { uploads: "" })).text())?.[1] ?? "");
      if (!uploadId) throw new S3Error("The store doesn't take uploads in parts.", "InvalidResponse");
      if (bytes.length) tags.push((await this.send("PUT", key, bytes, {}, { partNumber: String(tags.length + 1), uploadId })).headers.get("etag") ?? "");
      if (!last) return;
      const list = tags.map((tag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</ETag></Part>`).join("");
      const answer = await (await this.send("POST", key, native.encode(`<CompleteMultipartUpload>${list}</CompleteMultipartUpload>`), {}, { uploadId })).text();
      // It may find out late that it can't, and has said it could by then.
      const code = /<Error>[^]*<Code>([^<]+)<\/Code>/.exec(answer)?.[1];
      if (code) throw new S3Error(/<Message>([^<]+)<\/Message>/.exec(answer)?.[1] ?? "The store couldn't put the parts together.", code);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = typeof value === "string" ? native.encode(value) : value!;
        waiting.push(bytes), (size += bytes.length), (total += bytes.length);
        if (size > FREE && !entered) await enter().then(() => (entered = true));
        if (size < PART) continue;
        await send(false);
        leave(), (entered = false);
      }
      await send(true);
    } catch (err) {
      void reader.cancel(err).catch(() => {});
      if (uploadId) await this.send("DELETE", key, null, {}, { uploadId }).catch(() => {});
      throw err;
    } finally {
      if (entered) leave();
    }
    return total;
  }
  async delete(key: string) {
    await this.send("DELETE", key);
    return true;
  }
  async exists(key: string) { return this.file(key).exists(); }
}

/** An object that's asked for when somebody wants what's in it, or a part of one. */
export class S3File extends Blob {
  constructor(private readonly client: S3Client, readonly name: string, private readonly from = 0, private readonly to = Infinity) { super(); }
  override get size() { return NaN; } // not known until it's asked for: see stat()
  override bytesNow(): never { throw new TypeError("A file in S3 has to be read first: await file.arrayBuffer()."); }
  override async bytes() {
    const { from, to } = this;
    if (from === 0 && to === Infinity) return (await this.client.send("GET", this.name)).bytes();
    if (to <= from) return new Uint8Array(0);
    return (await this.client.send("GET", this.name, null, { range: `bytes=${from}-${to === Infinity ? "" : to - 1}` })).bytes();
  }
  override async arrayBuffer() { return (await this.bytes()).slice().buffer; }
  override async text() { return native.decode(await this.bytes()); }
  override stream() {
    let at = this.from, etag = "", end = this.to;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async (c) => {
        if (at >= end) return c.close();
        // All parts have to be of the same object, should somebody replace it meanwhile.
        const res = await this.client.send("GET", this.name, null, { range: `bytes=${at}-${Math.min(end, at + PART) - 1}`, ...(etag && { "if-match": etag }) }).catch((err: S3Error) => {
          if (err.code === "InvalidRange" || err.code === "HTTP416") return null; // it's empty, or ends before that
          throw err;
        });
        if (!res) return c.close();
        const bytes = await res.bytes();
        const size = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? NaN);
        etag = res.headers.get("etag") ?? "";
        at += bytes.length;
        // Without a size, that was all of it.
        end = Number.isNaN(size) ? at : Math.min(end, size);
        if (bytes.length) c.enqueue(bytes);
        if (at >= end) c.close();
        else if (!bytes.length) throw new S3Error("The store sent less of the file than there is.", "InvalidResponse");
      },
    });
  }
  override slice(start = 0, end = Infinity) { return new S3File(this.client, this.name, this.from + start, Math.min(this.to, this.from + end)); }
  write(data: Parameters<S3Client["write"]>[1], options?: { type?: string }) { return this.client.write(this.name, data, options); }
  delete() { return this.client.delete(this.name); }
  presign(options?: Presign) { return this.client.presign(this.name, options); }
  async stat() {
    const { headers } = await this.client.send("HEAD", this.name);
    return { size: Number(headers.get("content-length") ?? 0), type: headers.get("content-type") ?? "", etag: headers.get("etag") ?? "", lastModified: new Date(headers.get("last-modified") ?? 0) };
  }
  async exists() {
    try {
      return Boolean(await this.stat());
    } catch (err) {
      if ((err as S3Error).code === "NoSuchKey") return false;
      throw err;
    }
  }
}

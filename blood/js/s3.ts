// Bun.S3Client for any S3-compatible store: signed requests (AWS Signature Version 4) sent with fetch().

import { native } from "./native";
import { Buffer } from "./node/buffer";
import { fetch, TYPES } from "./shims"; // fetch: the app's is one that mutations may not use, but confirmUpload() asks the store
import { Blob, ReadableStream, Response } from "./web";

type Options = { bucket?: string; endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string };
type Presign = { method?: string; expiresIn?: number; type?: string; contentDisposition?: string };

const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hmac = (key: Uint8Array, text: string) => native.hmac(key, native.encode(text));
/** Bun says which characters a type has, for these. */
const CHARSET = /^(text\/(plain|html|css|javascript)|application\/json)$/;
const typed = (type: string) => (type === "application/javascript" ? "text/javascript" : type).replace(CHARSET, "$&;charset=utf-8");
const typeOf = (key: string) => TYPES[/\.([^./]+)$/.exec(key)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
const EMPTY = hex(native.digest("SHA256", new Uint8Array(0)));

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
  async send(method: string, key: string, body: Uint8Array | null = null, more: Record<string, string> = {}) {
    const { origin, host, path } = this.place(key);
    const time = S3Client.time();
    const bodyHash = body ? hex(native.digest("SHA256", body)) : EMPTY;
    const session = this.options.sessionToken;
    const headers = Object.entries({ ...more, host, "x-amz-content-sha256": bodyHash, "x-amz-date": time, ...(session && { "x-amz-security-token": session }) }).sort(([a], [b]) => (a < b ? -1 : 1));
    const { names, scope, signature } = this.signature(time, method, path, "", headers, bodyHash);
    const { host: _, ...sent } = Object.fromEntries(headers);
    const res = await fetch(origin + path, {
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
    const bytes = data instanceof S3File ? await data.bytes() : await (data instanceof Response ? data : new Response(data as string)).bytes();
    await this.send("PUT", key, bytes, { "content-type": typed(type ?? typeOf(key)) });
    return bytes.length;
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
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async (c) => {
        const all = await this.bytes();
        if (all.length) c.enqueue(all);
        c.close();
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

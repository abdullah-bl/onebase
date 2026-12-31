// File storage: bytes in a blob backend (local disk or S3), metadata in the _storage table.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OnebaseError } from "./database";
import { newId } from "./dialect";
import { describeFullDisk, diskRoom, StorageFullError } from "./disk";
import { envNumber, type Exec } from "./driver";
import { resign } from "./s3-url";
import { unguardedFetch } from "./guard";

/** `sha256` is null for a file uploaded straight to the bucket (`generateUploadUrl({ direct: true })`): the server never saw its bytes. */
export type FileMetadata = { _id: string; _creationTime: number; sha256: string | null; size: number; contentType: string | null };

/** What the backend knows about stored bytes. */
export type BlobStat = { size: number; contentType: string | null };

export interface BlobBackend {
  readonly description: string;
  /** Its files are on another machine: deleting one takes a while, and may fail. */
  readonly remote?: boolean;
  /** `size`: how many bytes `body` has, when that's known beforehand. */
  put(id: string, body: ReadableStream<Uint8Array>, contentType: string | null, size?: number): Promise<void>;
  /**
   * The file as a Blob of its size and `contentType`. It has to survive postMessage: actions run on
   * worker threads (see action-pool.ts). Throws when the bytes can't be read.
   */
  get(id: string, contentType: string | null): Promise<Blob>;
  /** Response for GET /api/storage/<id>. */
  serve(id: string, meta: FileMetadata, request?: Request): Response;
  remove(id: string): Promise<void>;
  /** Size and type of the stored bytes, or null when there are none. */
  stat(id: string): Promise<BlobStat | null>;
  /** Uploads straight into storage. Absent when the backend can't take them (local disk). */
  direct?: DirectUploads;
}

/**
 * Direct uploads go to a staging object, never to the file's own key: a presigned URL can't be
 * revoked, so a URL for the file itself would let the client replace (or re-create) the file after
 * confirmUpload() checked it. Confirming copies the staged bytes to the file's key.
 */
export interface DirectUploads {
  /** A URL the client can PUT the bytes to (the staging object), valid for `expiresIn` seconds. */
  presign(id: string, expiresIn: number): string;
  /** Size and type of the staged bytes, or null when there are none. */
  stat(id: string): Promise<BlobStat | null>;
  /** Copies the staged bytes to the file's own key, stored with `contentType`. Throws when nothing is staged. */
  promote(id: string, contentType: string | null): Promise<void>;
  /** Deletes the staged bytes (nothing there is fine). */
  remove(id: string): Promise<void>;
}

/**
 * Types a browser shows inline without running script. Anything else (HTML, SVG, XML, unknown)
 * downloads instead, so an uploaded file can't run script on the app's (and dashboard's) origin.
 */
const INLINE_TYPE = /^(image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|video\/[\w.+-]+|audio\/[\w.+-]+|application\/pdf|text\/plain)(;|$)/i;

/**
 * The single type a browser will use for `contentType`, or null when it could read it as another
 * one: browsers take the last entry of a comma list, so "text/plain;,text/html" is HTML to them.
 */
function singleType(contentType: string | null): string | null {
  if (!contentType || /[,"\r\n]/.test(contentType)) return null;
  const type = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type) ? type : null;
}

/** Whether a browser may show this type inline (see INLINE_TYPE). */
function isInline(contentType: string | null): boolean {
  const type = singleType(contentType);
  return type !== null && INLINE_TYPE.test(type);
}

/** Whether `contentType` matches one of `allowed`: exact types ("image/png") or a family ("image/*"). */
export function typeAllowed(contentType: string | null, allowed: readonly string[]): boolean {
  const type = singleType(contentType);
  if (!type) return false;
  return allowed.some((a) => {
    const want = a.trim().toLowerCase();
    return want === "*/*" || want === type || (want.endsWith("/*") && type.startsWith(want.slice(0, -1)));
  });
}

/** Headers that keep an uploaded file from being treated as a page on this origin. */
function fileSafetyHeaders(contentType: string | null): Record<string, string> {
  const inline = isInline(contentType);
  return {
    "X-Content-Type-Options": "nosniff",
    ...(inline ? {} : { "Content-Disposition": "attachment", "Content-Security-Policy": "sandbox; default-src 'none'" }),
  };
}

const ID = /^[0-9a-z]+$/;
const checkId = (id: string) => {
  if (!ID.test(id)) throw new OnebaseError(`Invalid storage id "${id}".`);
  return id;
};

export class LocalBlobs implements BlobBackend {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  get description() {
    return this.dir;
  }
  path(id: string) {
    return join(this.dir, checkId(id));
  }
  async put(id: string, body: ReadableStream<Uint8Array>) {
    const { dir } = this;
    // Checked as it goes: other uploads and the database use the same disk.
    const checked = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if ((diskRoom(dir)?.room ?? Infinity) < chunk.byteLength) controller.error(new StorageFullError(describeFullDisk(dir)));
          else controller.enqueue(chunk);
        },
      }),
    );
    await Bun.write(this.path(id), new Response(checked));
  }
  async get(id: string, contentType: string | null) {
    return Bun.file(this.path(id), { type: contentType || "application/octet-stream" });
  }
  serve(id: string, meta: FileMetadata) {
    return new Response(Bun.file(this.path(id)), {
      headers: {
        "Content-Type": singleType(meta.contentType) ? meta.contentType! : "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
        ...(meta.sha256 ? { ETag: `"${meta.sha256}"` } : {}),
        ...fileSafetyHeaders(meta.contentType),
      },
    });
  }
  async remove(id: string) {
    rmSync(this.path(id), { force: true });
  }
  async stat(id: string) {
    const file = Bun.file(this.path(id));
    // A local file has no type of its own: the upload records it.
    return (await file.exists()) ? { size: file.size, contentType: null } : null;
  }
}

/** For this long everyone gets the same link to a file in S3, so that browsers find the file in their cache ($ONEBASE_FILE_LINK_HOURS). */
const LINK_HOURS = 12;
/** How long a link works at least: for this long after those hours. A redirect to it is cached for a little less. */
const LINK_SECONDS = 3600;
/** S3 takes no link that works for more than 7 days. */
const MAX_LINK_HOURS = 7 * 24 - 1;
/** What Bun's S3 client may keep of an upload: five parts of 5 MB. A smaller one it keeps whole, to send it again if S3 is busy. */
const S3_BUFFER = 25 * 1024 * 1024;
/** The largest object that S3 takes in one request. */
const S3_MAX_PUT = 5_000_000_000;

/** Reading a file from S3 fails once the store has sent nothing for this long. */
const S3_STALL_MS = 30_000;

/** The bytes of a Blob that lives in S3 (Bun's S3 file), as an ordinary Blob in memory. */
async function readS3File(file: Blob, contentType: string, stallMs = S3_STALL_MS): Promise<Blob> {
  const reader = file.stream().getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // A store that takes the connection and never answers would otherwise hold the action until its time limit.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`nothing arrived for ${stallMs / 1000}s`)), stallMs);
      });
      try {
        const { done, value } = await Promise.race([reader.read(), stalled]);
        if (done) controller.close();
        else controller.enqueue(value);
      } finally {
        clearTimeout(timer);
      }
    },
  });
  try {
    const blob = await new Response(body).blob();
    return new Blob([blob], { type: contentType }); // slice() would drop an empty file's type
  } catch (err) {
    void reader.cancel().catch(() => {});
    const { code, message } = err as { code?: string; message?: string };
    throw new Error(`${code ? `${code}: ` : ""}${message ?? String(err)}`);
  }
}

/**
 * `blob` as one that can be posted to another thread. A Blob that lives in S3 can't: posting it
 * doesn't throw, but the message never arrives (Bun 1.5.0). Its bytes are read into memory here.
 */
export async function postableBlob(blob: Blob): Promise<Blob> {
  try {
    // Fails for anything backed by S3, however it's wrapped or sliced. Empty, so nothing is copied.
    structuredClone(blob.slice(0, 0));
    return blob;
  } catch {}
  try {
    return await readS3File(blob, blob.type);
  } catch (err) {
    throw new OnebaseError(`Couldn't read the S3 file given to ctx.storage.store(): ${(err as Error).message}`, "A file couldn't be read.");
  }
}

export type S3Location = { client: InstanceType<typeof Bun.S3Client>; bucket: string; prefix: string; description: string; secretAccessKey?: string };

/**
 * Parses s3://bucket/prefix. Credentials and endpoint come from the usual env vars
 * (S3_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_REGION) or
 * from query params: s3://bucket/prefix?endpoint=https://...&region=auto
 */
export function parseS3Url(url: string): S3Location {
  const u = new URL(url);
  if (u.protocol !== "s3:" || !u.hostname) throw new Error(`Expected s3://bucket/prefix, got "${url}".`);
  const env = process.env;
  const q = (k: string) => u.searchParams.get(k) ?? undefined;
  const bucket = u.hostname;
  const path = u.pathname.replace(/^\/+|\/+$/g, "");
  const prefix = path ? `${path}/` : "";
  const secretAccessKey = q("secretAccessKey") ?? env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
  const client = new Bun.S3Client({
    bucket,
    endpoint: q("endpoint") ?? env.S3_ENDPOINT ?? env.AWS_ENDPOINT_URL_S3 ?? env.AWS_ENDPOINT_URL,
    region: q("region") ?? env.S3_REGION ?? env.AWS_REGION,
    accessKeyId: q("accessKeyId") ?? env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID,
    secretAccessKey,
  });
  return { client, bucket, prefix, description: `s3://${bucket}/${prefix}`, secretAccessKey };
}

/**
 * Files in any S3-compatible store (AWS S3, R2, MinIO, B2, Spaces, Wasabi…). Downloads redirect to
 * presigned URLs that work for some hours, and direct uploads PUT to presigned URLs, so bytes don't pass
 * through the server. Only plain S3 calls are used: PUT, GET, HEAD and DELETE of single objects.
 */
export class S3Blobs implements BlobBackend {
  readonly remote = true;
  /** 0: a new link each time. */
  private readonly sameLinkSeconds = Math.floor(Math.min(envNumber("ONEBASE_FILE_LINK_HOURS") ?? LINK_HOURS, MAX_LINK_HOURS) * 3600);
  /** What Bun's client may hold for the uploads going on. */
  private buffered = 0;
  /** Whether the store takes uploads as they come. */
  private streams = true;
  /** `memory`: how much of that there may be, in bytes. Uploads beyond it go to S3 as they come. */
  constructor(
    private readonly loc: S3Location,
    private readonly stallMs = S3_STALL_MS,
    private readonly memory = Infinity,
  ) {}
  get description() {
    return this.loc.description;
  }
  private key(id: string) {
    return this.loc.prefix + checkId(id);
  }
  async put(id: string, body: ReadableStream<Uint8Array>, contentType: string | null, size?: number) {
    const holds = Math.min(size ?? Infinity, S3_BUFFER);
    // S3 has to know the size beforehand. Without it, Bun's client collects parts.
    if (size && size <= S3_MAX_PUT && this.streams && this.buffered + holds > this.memory) return this.stream(id, body, contentType, size);
    this.buffered += holds;
    try {
      await this.loc.client.write(this.key(id), new Response(body), contentType ? { type: contentType } : undefined);
    } finally {
      this.buffered -= holds;
    }
  }
  /** Sends an upload on as it comes, in one request like a direct upload's, and keeps nothing of it. So it can't be sent again if S3 refuses it. */
  private async stream(id: string, body: ReadableStream<Uint8Array>, contentType: string | null, size: number) {
    const url = this.loc.client.presign(this.key(id), { method: "PUT", expiresIn: 24 * 3600 });
    const headers = { "Content-Length": String(size), ...(contentType ? { "Content-Type": contentType } : {}) };
    const res = await unguardedFetch(url, { method: "PUT", headers, body, duplex: "half", redirect: "manual" } as RequestInit);
    if (res.ok) return;
    const said = (await res.text()).slice(0, 300);
    // It may be busy, or the client was too slow for it. Anything else may mean that this store doesn't take uploads so: the next ones go through Bun's client again.
    const passes = [408, 429, 500, 502, 503, 504].includes(res.status) || /RequestTimeout|IncompleteBody/.test(said);
    if (!passes) this.streams = false;
    throw new Error(`${this.description} answered an upload with ${res.status}: ${said}`);
  }
  /**
   * Reads the whole file into memory. Bun's own S3 file would read it lazily, but it isn't a Blob
   * an action can use: posted to a worker thread the message is lost (Bun 1.5.0), its size is NaN,
   * and a FormData it's put in sends no bytes.
   */
  async get(id: string, contentType: string | null) {
    try {
      return await readS3File(this.loc.client.file(this.key(id)), contentType || "application/octet-stream", this.stallMs);
    } catch (err) {
      throw new OnebaseError(`Couldn't read file "${id}" from ${this.description}: ${(err as Error).message}`, "A stored file couldn't be read.");
    }
  }
  serve(id: string, meta: FileMetadata, request?: Request) {
    // The type and disposition the bucket answers with are pinned here (response-content-type /
    // response-content-disposition, plain S3 GET parameters), not taken from the stored object:
    // a client that uploaded directly chose the object's own Content-Type.
    const url = this.loc.client.presign(this.key(id), {
      expiresIn: LINK_SECONDS,
      type: singleType(meta.contentType) ? meta.contentType! : "application/octet-stream",
      ...(isInline(meta.contentType) ? {} : { contentDisposition: "attachment" }),
    });
    // Asked for with CORS (fetch, <img crossorigin>), a file has a link of its own: S3 only sends the CORS headers when it's asked
    // that way, and a browser would take the copy without them from its cache, and fail.
    const cors = request?.headers.get("Sec-Fetch-Mode") === "cors" || Boolean(request?.headers.has("Origin"));
    return new Response(null, {
      status: 302,
      headers: { Location: this.lasting(url, cors) ?? url, "Cache-Control": "private, max-age=3000", Vary: "Origin, Sec-Fetch-Mode" },
    });
  }
  /** `url` as everyone gets it for some hours: signed when they began, and valid for LINK_SECONDS after they end. */
  private lasting(url: string, cors: boolean): string | null {
    const { sameLinkSeconds } = this;
    if (!sameLinkSeconds || !this.loc.secretAccessKey) return null;
    const began = Math.floor(Date.now() / 1000 / sameLinkSeconds) * sameLinkSeconds;
    const seconds = sameLinkSeconds + LINK_SECONDS;
    // Signed a second earlier, it's another link.
    return resign(url, this.loc.secretAccessKey, (cors ? began - 1 : began) * 1000, seconds, `private, max-age=${seconds}, immutable`);
  }
  async remove(id: string) {
    await this.loc.client.delete(this.key(id));
  }
  stat(id: string) {
    return this.statKey(this.key(id));
  }
  private async statKey(key: string): Promise<BlobStat | null> {
    try {
      const stat = await this.loc.client.file(key).stat();
      return { size: stat.size, contentType: stat.type || null };
    } catch (err) {
      if ((err as { code?: string })?.code === "NoSuchKey" || (err as { code?: string })?.code === "NotFound") return null;
      throw err;
    }
  }
  /** Where direct uploads land until confirmUpload() copies them to the file's key. Ids have no "/", so this never names a file. */
  private stagingKey(id: string) {
    return `${this.loc.prefix}uploads/${checkId(id)}`;
  }
  readonly direct: DirectUploads = {
    // Content-Type isn't part of the signature (Bun signs only the host), so any type is accepted
    // here and checked by confirmUpload; serve() pins the type downloads are answered with.
    presign: (id, expiresIn) => this.loc.client.presign(this.stagingKey(id), { method: "PUT", expiresIn }),
    stat: (id) => this.statKey(this.stagingKey(id)),
    promote: async (id, contentType) => {
      const staged = this.loc.client.file(this.stagingKey(id));
      await this.loc.client.write(this.key(id), staged, contentType ? { type: contentType } : undefined);
    },
    remove: async (id) => {
      await this.loc.client.delete(this.stagingKey(id));
    },
  };
}

const UPLOAD_URL_TTL_MS = 60 * 60_000;

/** Direct-upload URLs last 15 minutes unless asked otherwise, and at most 7 days (S3's limit for presigned URLs). */
export const DIRECT_UPLOAD_DEFAULT_SECONDS = 15 * 60;
export const DIRECT_UPLOAD_MAX_SECONDS = 7 * 24 * 3600;
/**
 * After a reservation expires, an upload started just before then still has this long to finish
 * and be confirmed; the sweep removes what's left only after twice as long, so it never races a confirm.
 */
export const RESERVATION_GRACE_MS = 60 * 60_000;

export type Reservation = { id: string; token: string; expires: number; size: number | null; contentType: string | null; sha256: string | null };

/** size while a POST to a local reservation is still streaming. */
const UPLOADING = -1;
/**
 * size once confirmed, on a backend with staged direct uploads. The row stays until the URL (and
 * grace period) is past, so the sweep can delete anything PUT to the staging object after the confirm.
 */
export const CONFIRMED = -2;
/**
 * size once the file was deleted, until its bytes are gone too. Any id can have such a row, not only a direct
 * upload's. An older onebase's sweep takes it for an unconfirmed upload, and deletes the bytes as well.
 */
export const DELETED = -3;

/** Bytes that a committed write left to delete: a file's, or (`staged`) those of the staging object of an upload it confirmed. */
export type Leftover = {
  id: string;
  staged?: true;
  /** Whether noteDeleted() has it, so the sweep finds it if it can't be deleted now. A staging object's reservation does that. */
  noted?: boolean;
};

export class FileStore {
  constructor(
    readonly backend: BlobBackend,
    private readonly nextCreationTime: () => number,
  ) {}

  async createUploadToken(tx: Exec): Promise<string> {
    const token = newId() + newId();
    await tx.run("INSERT INTO _upload_tokens (token, expires) VALUES (?, ?)", [token, Date.now() + UPLOAD_URL_TTL_MS]);
    return token;
  }

  /** Upload URLs work once and expire after an hour. */
  async consumeToken(tx: Exec, token: string): Promise<boolean> {
    await tx.run("DELETE FROM _upload_tokens WHERE expires < ?", [Date.now()]);
    return (await tx.run("DELETE FROM _upload_tokens WHERE token = ?", [token])).changes > 0;
  }

  /** Streams the body to the backend, hashing it on the way (never buffers the whole file). `length`: its size, if known. */
  async write(body: ReadableStream<Uint8Array>, contentType: string | null, id: string = newId("_storage"), length?: number): Promise<FileMetadata> {
    const hasher = new Bun.CryptoHasher("sha256");
    let size = 0;
    const counted = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          hasher.update(chunk);
          size += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      await this.backend.put(id, counted, contentType || null, length);
    } catch (err) {
      // Say, the upload went over the size limit or the client went away: drop what was written.
      await this.backend.remove(id).catch(() => {});
      throw err;
    }
    return { _id: id, _creationTime: this.nextCreationTime(), sha256: hasher.digest("base64"), size, contentType: contentType || null };
  }

  async insert(tx: Exec, meta: FileMetadata) {
    await tx.run("INSERT INTO _storage (id, ct, sha256, size, content_type) VALUES (?, ?, ?, ?, ?)", [
      meta._id,
      meta._creationTime,
      meta.sha256 ?? "",
      meta.size,
      meta.contentType,
    ]);
  }

  metadata(tx: Exec, id: unknown): Promise<FileMetadata | null> {
    return fileMetadata(tx, id);
  }

  // ---- Direct uploads: reserve an id, the client sends the bytes, confirmUpload() makes it a file ----

  async reserve(tx: Exec, expiresInSeconds: number): Promise<Reservation> {
    const r: Reservation = { id: newId("_storage"), token: newId() + newId(), expires: Date.now() + expiresInSeconds * 1000, size: null, contentType: null, sha256: null };
    await tx.run("INSERT INTO _upload_reservations (id, token, expires) VALUES (?, ?, ?)", [r.id, r.token, r.expires]);
    return r;
  }

  async reservation(tx: Exec, id: string): Promise<Reservation | null> {
    const row = await tx.get("SELECT id, token, expires, size, content_type, sha256 FROM _upload_reservations WHERE id = ?", [id]);
    if (!row) return null;
    return {
      id: row.id,
      token: row.token,
      expires: Number(row.expires),
      size: row.size === null || row.size === undefined ? null : Number(row.size),
      contentType: row.content_type ?? null,
      sha256: row.sha256 ?? null,
    };
  }

  async dropReservation(tx: Exec, id: string) {
    await tx.run("DELETE FROM _upload_reservations WHERE id = ?", [id]);
  }

  /** Keeps a confirmed reservation until its URL is long expired, so the sweep clears its staging object. */
  async markConfirmed(tx: Exec, id: string) {
    await tx.run("UPDATE _upload_reservations SET size = ? WHERE id = ?", [CONFIRMED, id]);
  }

  /**
   * The upload endpoint's half of a reservation on a backend without presigned PUTs: claims it
   * (one upload at a time, before it expires), streams and hashes the bytes, and records what came.
   * Like a presigned PUT, the URL may be used again (replacing the bytes) until confirmUpload().
   */
  async writeReserved(
    writer: <T>(fn: (tx: Exec) => Promise<T>) => Promise<T>,
    id: string,
    token: string,
    body: ReadableStream<Uint8Array>,
    contentType: string | null,
  ): Promise<void> {
    checkId(id);
    const claimed = await writer(async (tx) => {
      const { changes } = await tx.run("UPDATE _upload_reservations SET size = ? WHERE id = ? AND token = ? AND (size IS NULL OR size >= 0) AND expires > ?", [
        UPLOADING,
        id,
        token,
        Date.now(),
      ]);
      return changes === 1;
    });
    if (!claimed) throw new OnebaseError("Upload URL is invalid or expired, its file was already confirmed, or another upload to it is in progress. Get a fresh one from ctx.storage.generateUploadUrl({ direct: true }).");
    let meta: FileMetadata;
    try {
      meta = await this.write(body, contentType, id);
    } catch (err) {
      await writer((tx) => tx.run("UPDATE _upload_reservations SET size = NULL WHERE id = ?", [id])).catch(() => {});
      throw err;
    }
    await writer((tx) =>
      tx.run("UPDATE _upload_reservations SET size = ?, content_type = ?, sha256 = ? WHERE id = ?", [meta.size, meta.contentType, meta.sha256, id]),
    );
  }

  /** Reservations whose time (plus twice the grace period) is up: their uploaded bytes can go. */
  async expiredReservations(tx: Exec, now = Date.now(), limit = 500): Promise<{ id: string; confirmed: boolean }[]> {
    const rows = await tx.all(
      `SELECT id, size FROM _upload_reservations WHERE expires < ? AND (size IS NULL OR size <> ${DELETED}) ORDER BY expires LIMIT ${limit}`,
      [now - 2 * RESERVATION_GRACE_MS],
    );
    return rows.map((r) => ({ id: r.id as string, confirmed: Number(r.size) === CONFIRMED }));
  }

  async dropExpiredReservations(tx: Exec, ids: string[], now = Date.now()) {
    for (const id of ids) await tx.run("DELETE FROM _upload_reservations WHERE id = ? AND expires < ?", [id, now - 2 * RESERVATION_GRACE_MS]);
  }

  /** Removes the metadata row; the caller deletes the bytes once the transaction commits. */
  async deleteMetadata(tx: Exec, id: unknown) {
    if (typeof id !== "string") throw new OnebaseError(`Expected a storage id (string), got ${typeof id}.`);
    const { changes } = await tx.run("DELETE FROM _storage WHERE id = ?", [id]);
    if (!changes) throw new OnebaseError(`storage.delete(): file "${id}" doesn't exist.`);
  }

  /** Until forgetDeleted(), the database says that this file's bytes have to go. */
  async noteDeleted(tx: Exec, id: string) {
    // A confirmed direct upload has a row already, which keeps its expiry: see markConfirmed().
    await tx.run(`INSERT INTO _upload_reservations (id, token, expires, size) VALUES (?, '', 0, ${DELETED}) ON CONFLICT(id) DO UPDATE SET size = excluded.size`, [id]);
  }

  /** Which of these files exist. */
  async existing(tx: Exec, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await tx.all(`SELECT id FROM _storage WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
    return new Set(rows.map((r) => r.id as string));
  }

  /** Deleted files whose bytes may still be there, by id. */
  async deletedFiles(tx: Exec, after: string, limit = 500): Promise<string[]> {
    // Usually there are none. That's faster to see without the order of the ids, when there are many reservations.
    if (!after && !(await tx.get(`SELECT 1 AS ok FROM _upload_reservations WHERE size = ${DELETED} LIMIT 1`))) return [];
    const rows = await tx.all(`SELECT id FROM _upload_reservations WHERE size = ${DELETED} AND id > ? ORDER BY id LIMIT ${limit}`, [after]);
    return rows.map((r) => r.id as string);
  }

  /**
   * The bytes of these deleted files are gone. A direct upload's row (it has an expiry) goes back to what it was, however
   * old it is: the sweep deletes what was PUT to its staging object first, and then the row. See markConfirmed().
   */
  async forgetDeleted(tx: Exec, ids: string[]) {
    const these = `id IN (${ids.map(() => "?").join(", ")}) AND size = ${DELETED}`;
    await tx.run(`UPDATE _upload_reservations SET size = ${CONFIRMED} WHERE ${these} AND expires > 0`, ids);
    await tx.run(`DELETE FROM _upload_reservations WHERE ${these}`, ids);
  }
}

/** A stored file's metadata, or null (query workers read it without a FileStore). */
export async function fileMetadata(tx: Exec, id: unknown): Promise<FileMetadata | null> {
  if (typeof id !== "string") throw new OnebaseError(`Expected a storage id (string), got ${typeof id}.`);
  const row = await tx.get("SELECT id, ct, sha256, size, content_type FROM _storage WHERE id = ?", [id]);
  // The column is NOT NULL (older onebases read it); a file with no known hash stores "".
  return row
    ? { _id: row.id, _creationTime: Number(row.ct), sha256: row.sha256 || null, size: Number(row.size), contentType: row.content_type }
    : null;
}

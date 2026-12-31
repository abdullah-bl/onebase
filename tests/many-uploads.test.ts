// Many uploads to S3 at once. Bun's client keeps up to 25 MB of each in memory. Once that's more than there is for it,
// the others go to S3 as they come, and nothing of them is kept.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver } from "../src/engine/driver";
import { parseS3Url, S3Blobs } from "../src/engine/files";
import { serve } from "../src/engine/http";
import { Runtime } from "../src/engine/runtime";
import { mutation, query } from "../src/server";
import { v } from "../src/values";
import { quiet, until } from "./helpers";

const MB = 1024 * 1024;
const MAX = 20 * MB;
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("base64");
const random = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 65_536) crypto.getRandomValues(bytes.subarray(i, i + 65_536));
  return bytes;
};

/** A bucket that tells apart what came as one streamed request (`streamed`) and what Bun's client sent (`whole`, or in parts). */
let objects: Map<string, { bytes: Uint8Array; type: string | null }>;
let requests: string[];
/** Answers instead of the bucket, before it has read anything. */
let answer: (kind: string) => Response | void | Promise<void>;
let s3: ReturnType<typeof bucket>;
let dir: string;
let runtime: Runtime;
let driver: SqliteDriver;
let server: ReturnType<typeof serve>;

function bucket() {
  const parts = new Map<string, Uint8Array[]>();
  const types = new Map<string, string | null>();
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const q = url.searchParams;
      const key = url.pathname.split("/").slice(2).join("/");
      const kind = req.method === "DELETE" ? "delete" : q.has("X-Amz-Signature") ? "streamed" : q.has("uploads") ? "start" : q.has("partNumber") ? "part" : q.has("uploadId") ? "end" : "whole";
      requests.push(kind);
      const said = await answer(kind);
      if (said) return said;
      if (kind === "delete") return (objects.delete(key), new Response(null, { status: 204 }));
      if (kind === "start") return (parts.set(key, []), types.set(key, req.headers.get("Content-Type")), new Response(`<InitiateMultipartUploadResult><UploadId>${key}</UploadId></InitiateMultipartUploadResult>`));
      if (kind === "streamed" && !req.headers.get("Content-Length")) return new Response("length required", { status: 411 });
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (kind === "part") return ((parts.get(key)![Number(q.get("partNumber")) - 1] = bytes), new Response(null, { headers: { ETag: `"${q.get("partNumber")}"` } }));
      if (kind === "streamed" && bytes.length !== Number(req.headers.get("Content-Length"))) return new Response("incomplete", { status: 400 });
      const all = kind === "end" ? new Uint8Array(await new Blob(parts.get(key)! as BlobPart[]).arrayBuffer()) : bytes;
      objects.set(key, { bytes: all, type: kind === "end" ? types.get(key)! : req.headers.get("Content-Type") });
      return new Response(kind === "end" ? "<CompleteMultipartUploadResult></CompleteMultipartUploadResult>" : null, { headers: { ETag: '"all"' } });
    },
  });
}

/** A server that lets Bun's client hold `memory` bytes of uploads. */
async function start(memory: number) {
  const url = `s3://b/f?endpoint=http://127.0.0.1:${s3.port}&accessKeyId=test&secretAccessKey=test&region=us-east-1`;
  driver = new SqliteDriver(join(dir, "db.sqlite"));
  const modules = {
    m: {
      url: mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() }),
      meta: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getMetadata(id) }),
    },
  };
  runtime = new Runtime({ driver, schema: null, modules, blobs: new S3Blobs(parseS3Url(url), undefined, memory), log: quiet, queryWorkers: 0, actionWorkers: 0 });
  await runtime.init();
  server = serve({ runtime, port: 0, hostname: "127.0.0.1", maxBodyBytes: MAX });
}
const uploadUrl = async () => {
  const url = new URL((await runtime.call("m:url", {})) as string);
  return `http://127.0.0.1:${server.port}${url.pathname}${url.search}`;
};
const upload = async (body: BodyInit, type = "image/png") => {
  const res = await fetch(await uploadUrl(), { method: "POST", headers: { "Content-Type": type }, body, duplex: "half" } as RequestInit);
  return { ...((await res.json()) as { storageId: string; error?: string }), status: res.status };
};
const inPieces = (bytes: Uint8Array) =>
  new ReadableStream({
    async start(controller) {
      for (let i = 0; i < bytes.length; i += 100_000) (controller.enqueue(bytes.slice(i, i + 100_000)), await Bun.sleep(0));
      controller.close();
    },
  });
const count = (kind: string) => requests.filter((r) => r === kind).length;
const held = () => (runtime.files.backend as any).buffered as number;

beforeEach(() => {
  [objects, requests, answer] = [new Map(), [], () => {}];
  dir = mkdtempSync(join(tmpdir(), "onebase-uploads-"));
  s3 = bucket();
});
afterEach(async () => {
  await server.stop(true);
  runtime.stop();
  await driver.close();
  s3.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("uploads beyond the memory for them are streamed, and every one is stored as it was sent", async () => {
  await start(20 * MB);
  // All have come before S3 answers the first.
  const go = Promise.withResolvers<void>();
  answer = (kind) => (kind === "delete" ? undefined : go.promise);
  const files = Array.from({ length: 30 }, (_, i) => random(i % 10 === 9 ? 7 * MB : MB + i * 1000));
  const sent = files.map((bytes, i) => upload(bytes, `image/x${i}`));
  await until(() => requests.length >= files.length);
  // 17 of 1 MB and one of 7 fit, or fewer: whichever came first.
  expect(held()).toBeLessThanOrEqual(20 * MB);
  expect(count("streamed")).toBeGreaterThanOrEqual(10);
  go.resolve();
  for (const [i, { status, storageId }] of (await Promise.all(sent)).entries()) {
    expect(status).toBe(200);
    expect(await runtime.call("m:meta", { id: storageId })).toMatchObject({ size: files[i]!.length, sha256: hash(files[i]!), contentType: `image/x${i}` });
    const stored = objects.get(`f/${storageId}`)!;
    expect(hash(stored.bytes)).toBe(hash(files[i]!));
    expect(stored.type).toBe(`image/x${i}`);
  }
  expect(held()).toBe(0);
  // With nothing else going on, it's Bun's client again.
  requests = [];
  await upload(random(1000));
  expect(requests).toEqual(["whole"]);
});

test("a server with memory enough never streams", async () => {
  await start(Infinity);
  await Promise.all(Array.from({ length: 30 }, () => upload(random(MB))));
  expect(count("streamed")).toBe(0);
});

test("one without a length can't be streamed", async () => {
  await start(0);
  const bytes = random(6 * MB);
  const { storageId } = await upload(inPieces(bytes));
  expect(hash(objects.get(`f/${storageId}`)!.bytes)).toBe(hash(bytes));
  expect(count("streamed")).toBe(0);
});

test("the size limit", async () => {
  await start(0);
  expect((await upload(new Uint8Array(MAX))).status).toBe(200);
  expect(count("streamed")).toBe(1);
  expect((await upload(new Uint8Array(MAX + 1))).status).toBe(413);
  expect((await upload(inPieces(new Uint8Array(MAX + 1)))).status).toBe(413);
  expect(objects.size).toBe(1);
});

test("a client that goes away leaves nothing behind", async () => {
  await start(0);
  for (let i = 0; i < 5; i++) {
    const url = new URL(await uploadUrl());
    const socket = net.connect(server.port!, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(`POST ${url.pathname}${url.search} HTTP/1.1\r\nHost: x\r\nContent-Type: image/png\r\nContent-Length: 1000000\r\n\r\n`);
    socket.write(Buffer.alloc(300_000, 97));
    await until(() => count("streamed") === i + 1);
    socket.destroy();
  }
  await until(() => count("delete") === 5); // as with Bun's client: what's there of it goes
  expect(objects.size).toBe(0);
  expect(await driver.read((tx) => tx.all("SELECT id FROM _storage"))).toEqual([]);
  expect((await upload(random(1000))).status).toBe(200);
});

test("S3 is busy, or finds the client too slow: that upload fails, while its client still sends, and the next one is streamed again", async () => {
  await start(0);
  const answers = [[503, "SlowDown"], [429, "TooManyRequests"], [400, "RequestTimeout"]] as const;
  for (const [status, code] of answers) {
    answer = (kind) => (kind === "streamed" ? new Response(`<Error><Code>${code}</Code></Error>`, { status }) : undefined);
    const failed = await upload(random(10 * MB));
    expect(failed.status).toBe(400);
    expect(failed.storageId).toBeUndefined();
  }
  expect(await driver.read((tx) => tx.all("SELECT id FROM _storage"))).toEqual([]);
  answer = () => {};
  expect((await upload(random(1000))).status).toBe(200);
  expect(count("streamed")).toBe(4);
});

test("a store that doesn't take them so gets the next ones from Bun's client", async () => {
  for (const status of [307, 403, 411, 501]) {
    await start(0);
    requests = [];
    answer = (kind) => (kind === "streamed" ? new Response(null, { status, headers: status === 307 ? { Location: "http://127.0.0.1:9/" } : {} }) : undefined);
    expect((await upload(random(1000))).status).toBe(400);
    const bytes = random(6 * MB);
    const { storageId } = await upload(bytes);
    expect(hash(objects.get(`f/${storageId}`)!.bytes)).toBe(hash(bytes));
    expect(count("streamed")).toBe(1);
    if (status === 501) break; // afterEach stops the last one
    await server.stop(true);
    runtime.stop();
    await driver.close();
  }
});

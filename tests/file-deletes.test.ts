// Deleting files: once the mutation commits, its caller, live queries, jobs and the query cache hear
// of it whatever S3 does. The bytes go in the background, and what couldn't be deleted goes later.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AfterCommit } from "../src/engine/after-commit";
import type { Driver } from "../src/engine/driver";
import { DELETED, LocalBlobs, parseS3Url, RESERVATION_GRACE_MS, S3Blobs, type BlobBackend } from "../src/engine/files";
import { Runtime } from "../src/engine/runtime";
import { SubscriptionManager } from "../src/engine/sync";
import { action, defineSchema, defineTable, internalMutation, mutation, query, type DirectUploadUrl } from "../src/server";
import { v } from "../src/values";
import { fakeS3 } from "./fake-s3";
import { DRIVERS, openRuntime, quiet, until } from "./helpers";

const schema = defineSchema({ posts: defineTable({ files: v.array(v.string()) }) });
let jobs = 0;
const modules = {
  posts: {
    store: action({ args: { n: v.number() }, handler: (ctx, { n }) => Promise.all(Array.from({ length: n }, (_, i) => ctx.storage.store(new Blob([`file ${i}`])))) }),
    add: mutation({ args: { files: v.array(v.string()) }, handler: (ctx, a) => ctx.db.insert("posts", a) }),
    count: query({ args: {}, handler: async (ctx) => (await ctx.db.query("posts").collect()).length }),
    url: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getUrl(id as any) }),
    read: action({ args: { id: v.string() }, handler: async (ctx, { id }) => (await ctx.storage.get(id as any))?.text() ?? null }),
    job: internalMutation({ args: {}, handler: async () => void jobs++ }),
    remove: mutation({
      args: { id: v.id("posts"), fail: v.optional(v.boolean()) },
      handler: async (ctx, { id, fail }) => {
        for (const f of (await ctx.db.get(id))!.files) await ctx.storage.delete(f as any);
        await ctx.db.delete(id);
        await ctx.scheduler.runAfter(0, "posts:job" as any, {});
        if (fail) throw new Error("changed my mind");
      },
    }),
    tryToRemove: mutation({ args: { id: v.id("posts") }, handler: (ctx, { id }) => ctx.runMutation("posts:remove" as any, { id, fail: true }).catch((e: Error) => e.message) }),
    drop: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.delete(id as any) }),
    uploadUrl: mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl({ direct: true }) }),
    confirm: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.confirmUpload(id) }),
  },
};
const down = () => new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });

for (const D of DRIVERS) describe(D.name, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let s3: ReturnType<typeof fakeS3>;
  let onDelete: (key: string) => Promise<Response | void> | Response | void;
  let deletes: string[];
  let warnings: string[];
  const log = { ...quiet, warn: (m: string) => void warnings.push(m) };
  const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runtime.call(`posts:${name}`, args);
  const notes = async () => (await driver.read((tx) => tx.all("SELECT id, size FROM _upload_reservations"))).map((r) => ({ id: r.id, size: Number(r.size) }));
  const post = async (n: number) => {
    const files: string[] = await run("store", { n });
    return { files, id: await run("add", { files }) };
  };

  beforeEach(async () => {
    [jobs, onDelete, deletes, warnings] = [0, () => {}, [], []];
    dir = mkdtempSync(join(tmpdir(), "onebase-deletes-"));
    s3 = fakeS3({ onDelete: (key) => (deletes.push(key), onDelete(key)) });
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, blobs: new S3Blobs(parseS3Url(s3.url("files"))), log }));
    await runtime.startScheduler();
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    s3.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("everyone hears of the commit before S3 has answered, and few deletes run at once", async () => {
    const { id, files } = await post(100);
    const sync = new SubscriptionManager(runtime);
    const seen: unknown[] = [];
    sync.subscribe("posts:count", {}, null, (u: any) => void seen.push(u.value));
    await until(() => seen.length === 1);
    expect(await sync.query("posts:count", {}, null, "http")).toBe("1");

    const answer = Promise.withResolvers<void>();
    onDelete = () => answer.promise;
    await run("remove", { id });
    expect(await sync.query("posts:count", {}, null, "http")).toBe("0");
    await until(() => seen.at(-1) === 0 && jobs === 1);
    // To the app the file is gone.
    expect(await run("url", { id: files[0]! })).toBeNull();
    expect(await run("read", { id: files[0]! })).toBeNull();
    expect(await runtime.serveFile(files[0]!, new Request("http://x"))).toBeNull();
    await expect(run("drop", { id: files[0]! })).rejects.toThrow("doesn't exist");

    await until(() => deletes.length === 64);
    await Bun.sleep(30);
    expect(deletes.length).toBe(64);
    expect(s3.objects.size).toBe(100);
    expect((await notes()).length).toBe(100);
    answer.resolve();
    await until(async () => s3.objects.size === 0 && (await notes()).length === 0);
    expect(deletes.length).toBe(100);
  });

  test("an S3 error is nobody's error, and the next sweep deletes the file", async () => {
    const { id } = await post(3);
    const sync = new SubscriptionManager(runtime);
    const seen: unknown[] = [];
    sync.subscribe("posts:count", {}, null, (u: any) => void seen.push(u.value));
    await until(() => seen.length === 1);
    const bad = [...s3.objects.keys()][1]!;
    onDelete = (key) => (key === bad ? down() : undefined);
    await run("remove", { id });
    await until(() => seen.at(-1) === 0 && jobs === 1 && warnings.length === 1);
    expect(warnings[0]).toContain("couldn't delete the bytes of 1 deleted file(s)");
    expect([...s3.objects.keys()]).toEqual([bad]);

    // It fails again, and doesn't keep the others from going.
    const more = await post(2);
    await run("remove", { id: more.id });
    await until(() => s3.objects.size === 1);
    await runtime.sweepDeleted();
    expect(s3.objects.size).toBe(1);
    onDelete = () => {};
    await runtime.sweepDeleted();
    expect(s3.objects.size).toBe(0);
    expect(await notes()).toEqual([]);
  });

  test("while S3 is down it isn't asked for every file; once it's back they all go", async () => {
    const { id } = await post(300);
    onDelete = down;
    await run("remove", { id });
    await until(() => warnings.length === 1);
    expect(warnings[0]).toContain("300 deleted file(s)");
    expect(deletes.length).toBeLessThanOrEqual(80);
    await runtime.sweepDeleted();
    expect(deletes.length).toBeLessThanOrEqual(160);
    // Every mutation that deletes a file still tries, and one line a minute says that it's down.
    for (let i = 0; i < 20; i++) await run("remove", { id: (await post(1)).id });
    await until(() => deletes.length >= 20);
    expect(warnings.length).toBe(1);
    onDelete = () => {};
    await runtime.sweepDeleted();
    expect(s3.objects.size).toBe(0);
    expect(await notes()).toEqual([]);
  }, 30_000); // hundreds of statements, on a database elsewhere

  test("what a server didn't get to, the next one deletes when it starts", async () => {
    const { id } = await post(80);
    onDelete = () => new Promise(() => {}); // S3 hangs
    await run("remove", { id });
    await until(() => deletes.length === 64);
    const stopping = Date.now();
    await runtime.drain(300);
    runtime.stop();
    expect(Date.now() - stopping).toBeLessThan(2_000);
    expect(s3.objects.size).toBe(80);

    onDelete = () => {};
    runtime = new Runtime({ driver, schema, modules, blobs: new S3Blobs(parseS3Url(s3.url("files"))), log });
    await runtime.init();
    await runtime.startScheduler();
    await until(async () => s3.objects.size === 0 && (await notes()).length === 0);
  });

  test("a stop lets deletes finish that take a moment", async () => {
    const { id } = await post(30);
    onDelete = () => Bun.sleep(20);
    await run("remove", { id });
    expect(await runtime.drain(10_000)).toBe(true);
    expect(s3.objects.size).toBe(0);
    expect(await notes()).toEqual([]);
  });

  test("a delete that's undone leaves the file, and no note of it", async () => {
    const { id } = await post(2);
    await expect(run("remove", { id, fail: true })).rejects.toThrow("changed my mind");
    expect(await run("tryToRemove", { id })).toContain("changed my mind");
    expect(await notes()).toEqual([]);
    await runtime.sweepDeleted();
    await Bun.sleep(20);
    expect(deletes).toEqual([]);
    expect(s3.objects.size).toBe(2);
  });

  test("a deleted direct upload stays deleted, and its staging object is still swept later", async () => {
    const u: DirectUploadUrl = await run("uploadUrl");
    await fetch(u.url, { method: "PUT", body: "first" });
    await run("confirm", { id: u.storageId });
    await until(() => s3.objects.size === 1);
    onDelete = down;
    await run("drop", { id: u.storageId });
    await until(() => warnings.length === 1);
    await fetch(u.url, { method: "PUT", body: "again" });
    // Deleted, though its bytes and a new upload are there.
    await expect(run("confirm", { id: u.storageId })).rejects.toThrow("no upload");
    expect(await notes()).toEqual([{ id: u.storageId, size: DELETED }]);

    onDelete = () => {};
    await runtime.sweepDeleted();
    expect([...s3.objects.keys()]).toEqual([`files/uploads/${u.storageId}`]);
    await expect(run("confirm", { id: u.storageId })).rejects.toThrow("no upload");
    expect(await runtime.sweepUploads(u.expiresAt + 2 * RESERVATION_GRACE_MS + 1)).toBe(1);
    expect(s3.objects.size).toBe(0);
    expect(await notes()).toEqual([]);
  });

  test("a staging object is swept even if S3 was down until long after its URL expired", async () => {
    const u: DirectUploadUrl = await run("uploadUrl");
    await fetch(u.url, { method: "PUT", body: "first" });
    await run("confirm", { id: u.storageId });
    await until(() => s3.objects.size === 1);
    await fetch(u.url, { method: "PUT", body: "again" });
    onDelete = down;
    await run("drop", { id: u.storageId });
    await until(() => warnings.length === 1);
    await runtime.withWriter((tx) => tx.run("UPDATE _upload_reservations SET expires = ?", [Date.now() - 100 * RESERVATION_GRACE_MS]));
    expect(await runtime.sweepUploads()).toBe(0);
    onDelete = () => {};
    await runtime.sweepDeleted();
    expect(await runtime.sweepUploads()).toBe(1);
    expect(s3.objects.size).toBe(0);
    expect(await notes()).toEqual([]);
  });

  test("a file that exists is never deleted, whatever a note says", async () => {
    const { files } = await post(2);
    await runtime.withWriter((tx) => runtime.files.noteDeleted(tx, files[0]!));
    await runtime.sweepDeleted();
    expect(deletes).toEqual([]);
    expect(await notes()).toEqual([]);

    // The commit of a delete that was lost afterwards: the row is there again when S3's turn comes.
    const existing = runtime.files.existing.bind(runtime.files);
    runtime.files.existing = async (tx, ids) => (await existing(tx, []), new Set(ids));
    await run("drop", { id: files[1]! });
    await Bun.sleep(30);
    expect(deletes).toEqual([]);
    // It was only out of date: the sweep deletes the file after all.
    runtime.files.existing = existing;
    await runtime.sweepDeleted();
    expect([...s3.objects.keys()]).toEqual([`files/${files[0]}`]);
    expect(await notes()).toEqual([]);
  });

  test("without an answer from the database nothing is deleted yet", async () => {
    const { id } = await post(2);
    const existing = runtime.files.existing;
    runtime.files.existing = () => Promise.reject(new Error("the database is away"));
    await run("remove", { id });
    await until(() => warnings.length === 1);
    expect(deletes).toEqual([]);
    runtime.files.existing = existing;
    await runtime.sweepDeleted();
    expect(s3.objects.size).toBe(0);
  });

  test("a commit that deletes no file does nothing for files", async () => {
    const seen: string[] = [];
    const write = driver.write.bind(driver);
    driver.write = ((fn: any, ...rest: any[]) =>
      (write as any)((tx: any) => fn({ ...tx, run: (sql: string, p: any) => (seen.push(sql), tx.run(sql, p)), all: (sql: string, p: any) => (seen.push(sql), tx.all(sql, p)), get: (sql: string, p: any) => (seen.push(sql), tx.get(sql, p)) }), ...rest)) as any;
    let finished = 0;
    const finish = (runtime as any).finish.bind(runtime);
    (runtime as any).finish = (...args: unknown[]) => (finished++, finish(...args));
    const id = await run("add", { files: [] });
    expect(seen.some((sql) => sql.includes("documents"))).toBe(true);
    await run("remove", { id });
    expect(seen.filter((sql) => /_storage|_upload_reservations/.test(sql))).toEqual([]);
    expect(finished).toBe(0);
  });

  test("on a full disk files can be deleted without a note", async () => {
    const { id } = await post(2);
    driver.storageFull = () => "full";
    const gate = Promise.withResolvers<void>();
    onDelete = () => gate.promise;
    await run("remove", { id });
    expect(await notes()).toEqual([]);
    gate.resolve();
    await until(() => s3.objects.size === 0);
  });
});

test("files on disk are gone when the mutation answers, without a note; one that can't be deleted gets one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-deletes-"));
  const blobs = new LocalBlobs(join(dir, "files"));
  const { driver, runtime } = await openRuntime(DRIVERS[0]!.make.bind(null, dir), { schema, modules, blobs });
  const notes = () => driver.read((tx) => tx.all("SELECT id, size FROM _upload_reservations"));
  const writes = () => runtime.stats.writes;
  const [a, b] = (await runtime.runAction("posts:store", { n: 2 })) as string[];
  const before = writes();
  await runtime.runMutation("posts:drop", { id: a });
  expect(existsSync(blobs.path(a!))).toBe(false);
  await Bun.sleep(20);
  expect(writes()).toBe(before + 1);

  rmSync(blobs.path(b!));
  mkdirSync(blobs.path(b!)); // a folder isn't deleted
  await runtime.runMutation("posts:drop", { id: b });
  await until(async () => (await notes()).length === 1);
  rmSync(blobs.path(b!), { recursive: true });
  await runtime.sweepDeleted();
  expect(await notes()).toEqual([]);
  expect(readdirSync(blobs.dir)).toEqual([]);
  runtime.stop();
  await driver.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a sweep goes through more deleted files than it reads at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-deletes-"));
  const removed = new Set<string>();
  const blobs = { description: "nowhere", remote: true, remove: async (id: string) => void removed.add(id) } as unknown as BlobBackend;
  const { driver, runtime } = await openRuntime(DRIVERS[0]!.make.bind(null, dir), { schema, modules, blobs });
  const ids = Array.from({ length: 1_234 }, (_, i) => `f${i}`);
  await runtime.withWriter(async (tx) => {
    for (const id of ids) await runtime.files.noteDeleted(tx, id);
  });
  await runtime.sweepDeleted();
  expect(removed.size).toBe(ids.length);
  expect(await driver.read((tx) => tx.all("SELECT id FROM _upload_reservations"))).toEqual([]);
  runtime.stop();
  await driver.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("AfterCommit", () => {
  test("each batch hears of its own, whatever happens to the others", async () => {
    const work = new AfterCommit();
    const oops = () => Promise.reject(new Error("oops"));
    const results = await Promise.all([work.run([() => {}, oops, () => {}]), work.run([() => {}]), work.run([]), work.run([() => Promise.reject(new Error("too"))])]);
    expect(results.map((r) => ({ left: r.left, error: (r.error as Error | undefined)?.message ?? null }))).toEqual([
      { left: 1, error: "oops" },
      { left: 0, error: null },
      { left: 0, error: null },
      { left: 1, error: "too" },
    ]);
  });

  test("after a stop, what hasn't started is dropped", async () => {
    const work = new AfterCommit();
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const wait = () => (started++, gate.promise);
    const all = work.run(Array.from({ length: 70 }, () => wait));
    const next = work.run([wait]);
    work.stop();
    expect(await next).toEqual({ left: 1, error: undefined });
    expect(await work.run([wait])).toEqual({ left: 1, error: undefined });
    gate.resolve();
    expect(await all).toEqual({ left: 6, error: undefined });
    expect(started).toBe(64);
  });

  test("while everything hangs, no more than so much is kept", async () => {
    const work = new AfterCommit();
    const hangs = Array.from({ length: 50_064 }, () => () => new Promise<void>(() => {}));
    void work.run(hangs); // 64 of the 50,000 it keeps have started
    void work.run(hangs.slice(0, 64));
    expect(await work.run([() => {}])).toEqual({ left: 1, error: undefined });
  });
});

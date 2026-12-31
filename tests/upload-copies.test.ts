// confirmUpload() with S3: the upload is copied before the mutation that confirms it takes the write lock, so the mutation
// runs twice. Nobody waits for S3 but the one who confirms, and everything else is as if it had run once.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver } from "../src/engine/driver";
import { parseS3Url, RESERVATION_GRACE_MS, S3Blobs, type BlobBackend, type BlobStat } from "../src/engine/files";
import type { Runtime } from "../src/engine/runtime";
import { UploadCopies } from "../src/engine/upload-copies";
import { action, defineSchema, defineTable, internalMutation, mutation, query, type DirectUploadUrl } from "../src/server";
import { v } from "../src/values";
import { fakeS3 } from "./fake-s3";
import { DRIVERS, openRuntime, until } from "./helpers";

/** A bucket in memory. `on` is called with every request, and may keep it waiting or make it fail. */
class Store implements BlobBackend {
  readonly description = "a bucket";
  readonly remote = true;
  readonly files = new Map<string, BlobStat>();
  readonly staged = new Map<string, BlobStat>();
  requests: string[] = [];
  on: (request: string, id: string) => unknown = () => {};
  private async ask(request: string, id: string) {
    this.requests.push(request);
    await this.on(request, id);
  }
  async put() {}
  async get() {
    return new Blob();
  }
  serve() {
    return new Response();
  }
  async stat(id: string) {
    await this.ask("stat", id);
    return this.files.get(id) ?? null;
  }
  async remove(id: string) {
    await this.ask("remove", id);
    this.files.delete(id);
  }
  readonly direct = {
    presign: (id: string) => `https://bucket/${id}`,
    stat: async (id: string) => {
      await this.ask("stat staged", id);
      return this.staged.get(id) ?? null;
    },
    promote: async (id: string, contentType: string | null) => {
      const from = this.staged.get(id)!; // S3 sends the object as it was when it was asked for
      await this.ask("copy", id);
      this.files.set(id, { size: from.size, contentType });
    },
    remove: async (id: string) => {
      await this.ask("remove staged", id);
      this.staged.delete(id);
    },
  };
}

let runs = 0;
const limits = { maxBytes: v.optional(v.number()) };
const modules = {
  m: {
    reserve: mutation({ args: { expiresIn: v.optional(v.number()) }, handler: (ctx, a) => ctx.storage.generateUploadUrl({ direct: true, ...a }) }),
    confirm: mutation({ args: { id: v.string(), ...limits }, handler: (ctx, { id, ...opts }) => (runs++, ctx.storage.confirmUpload(id, opts)) }),
    confirmInAction: action({ args: { id: v.string(), ...limits }, handler: (ctx, { id, ...opts }) => ctx.storage.confirmUpload(id, opts) }),
    pair: mutation({ args: { id: v.string(), ...limits }, handler: (ctx, { id, ...opts }) => Promise.all([ctx.storage.confirmUpload(id, opts), ctx.storage.confirmUpload("nosuchupload", opts)]) }),
    /** Writes, schedules and logs before and after it confirms. */
    post: mutation({
      args: { ids: v.array(v.string()), text: v.string(), together: v.optional(v.boolean()), fail: v.optional(v.boolean()) },
      handler: async (ctx, { ids, text, together, fail }) => {
        runs++;
        console.debug(`posting ${text}`);
        const post = await ctx.db.insert("posts", { text, at: Date.now(), random: Math.random() });
        await ctx.scheduler.runAfter(0, "m:job" as any, { text });
        if (together) await Promise.all(ids.map((id) => ctx.storage.confirmUpload(id)));
        else for (const id of ids) await ctx.storage.confirmUpload(id);
        if (fail) throw new Error("changed my mind");
        await ctx.db.patch(post, { text: `${text}, saved` });
        return post;
      },
    }),
    /** Never fails: says what went wrong. */
    attempt: mutation({
      args: { id: v.string(), ...limits },
      handler: async (ctx, { id, ...opts }) => {
        runs++;
        const said = await ctx.storage.confirmUpload(id, opts).then(() => "confirmed", (e: Error) => e.message);
        await ctx.db.insert("posts", { text: said, at: 0, random: 0 });
        return said;
      },
    }),
    /** In a mutation nested in another one, which goes on without it. */
    nested: mutation({
      args: { id: v.string(), ...limits },
      handler: async (ctx, a) => {
        await ctx.db.insert("posts", { text: "outer", at: 0, random: 0 });
        return ctx.runMutation("m:confirm" as any, a).then(() => "confirmed", (e: Error) => e.message);
      },
    }),
    forgotten: mutation({ args: { id: v.string() }, handler: async (ctx, { id }) => void (runs++, ctx.storage.confirmUpload(id).catch(() => {})) }),
    add: mutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("posts", { text, at: 0, random: 0 }) }),
    job: internalMutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("jobs", { text }) }),
    later: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.scheduler.runAfter(0, "m:confirm" as any, { id }) }),
    posts: query({ args: {}, handler: async (ctx) => (await ctx.db.query("posts").collect()).map((p) => p.text) }),
    jobs: query({ args: {}, handler: async (ctx) => (await ctx.db.query("jobs").collect()).map((p) => p.text) }),
    meta: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getMetadata(id) }),
  },
};
const schema = defineSchema({ posts: defineTable({ text: v.string(), at: v.number(), random: v.number() }), jobs: defineTable({ text: v.string() }) });

for (const D of DRIVERS) describe(D.name, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let store: Store;
  const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runtime.call(`m:${name}`, args);
  const put = (id: string, size: number, contentType = "image/png") => void store.staged.set(id, { size, contentType });
  const upload = async (size = 10) => {
    const { storageId } = (await run("reserve")) as DirectUploadUrl;
    put(storageId, size);
    return storageId as string;
  };
  const reservation = (id: string) => driver.read((tx) => runtime.files.reservation(tx, id));
  /** Keeps the first such request waiting. */
  const hold = (request: string) => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let held = false;
    store.on = (r) => {
      if (r !== request || held) return;
      held = true;
      reached.resolve();
      return go.promise;
    };
    return { reached: reached.promise, go: go.resolve };
  };

  beforeEach(async () => {
    runs = 0;
    dir = mkdtempSync(join(tmpdir(), "onebase-copies-"));
    store = new Store();
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, blobs: store, timeLimits: { mutationMs: 1_000 }, queryWorkers: 0, actionWorkers: 0 }));
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("S3 is never asked with the write lock held", async () => {
    const writesMeanwhile: string[] = [];
    store.on = async (request) => {
      // With the lock held this would wait for the request, and the request for this.
      const wrote = await Promise.race([run("add", { text: "beside" }).then(() => true), Bun.sleep(700)]);
      writesMeanwhile.push(`${request}: ${wrote ? "yes" : "no"}`);
    };
    const [a, b, c] = [await upload(), await upload(), await upload()];
    await run("confirm", { id: a });
    await run("post", { ids: [b], text: "b" });
    await run("confirmInAction", { id: c });
    const asked = ["stat staged: yes", "copy: yes", "stat: yes"];
    expect(writesMeanwhile.filter((w) => !w.startsWith("remove"))).toEqual([...asked, ...asked, ...asked]);
  });

  test("it's all saved once: what came before the confirm, jobs and log lines", async () => {
    await runtime.startScheduler();
    const id = await upload();
    const logged: string[] = [];
    runtime.calls.listen((call) => void logged.push(...call.lines.map((l) => l.text)));
    await run("post", { ids: [id], text: "hello" });
    expect(runs).toBe(2);
    expect(await run("posts")).toEqual(["hello, saved"]);
    await until(async () => (await run("jobs")).length > 0);
    await Bun.sleep(50);
    expect(await run("jobs")).toEqual(["hello"]);
    expect(await run("meta", { id })).toMatchObject({ size: 10, contentType: "image/png", sha256: null });
    expect(logged).toEqual(["posting hello"]);
  });

  test("a copy that takes longer than a mutation may", async () => {
    const id = await upload();
    store.on = (request) => (request === "copy" ? Bun.sleep(1_300) : undefined);
    expect(await run("confirm", { id })).toMatchObject({ _id: id, size: 10 });
  });

  test("one that throws after confirming leaves the reservation, and the client may send something else", async () => {
    const id = await upload(10);
    await expect(run("post", { ids: [id], text: "x", fail: true })).rejects.toThrow("changed my mind");
    expect(runs).toBe(2);
    expect(await run("posts")).toEqual([]);
    expect(await run("meta", { id })).toBeNull();
    expect(await reservation(id)).toMatchObject({ size: null });
    put(id, 20, "image/gif");
    expect(await run("confirm", { id })).toMatchObject({ size: 20, contentType: "image/gif" });
    expect(store.files.get(id)).toEqual({ size: 20, contentType: "image/gif" });
    // Nobody comes back for this one: the sweep has both objects.
    const other = await upload(10);
    await expect(run("post", { ids: [other], text: "x", fail: true })).rejects.toThrow("changed my mind");
    expect([store.files.has(other), store.staged.has(other)]).toEqual([true, true]);
    await runtime.sweepUploads(Date.now() + 15 * 60_000 + 2 * RESERVATION_GRACE_MS + 1);
    expect([store.files.has(other), store.staged.has(other), store.files.has(id)]).toEqual([false, false, true]);
  });

  test("two that confirm the same upload share one copy, and what the client sends meanwhile never gets into the file", async () => {
    for (const how of ["confirm", "confirmInAction"]) {
      const id = await upload(10);
      store.requests = [];
      const copy = hold("copy");
      const first = run("confirm", { id, maxBytes: 10 });
      await copy.reached;
      put(id, 5_000); // the URL still works
      const second = run(how, { id, maxBytes: 10 });
      await Bun.sleep(30);
      copy.go();
      const file = await first;
      expect(file).toMatchObject({ size: 10 });
      expect(await second).toEqual(file);
      put(id, 5_000);
      expect(await run(how, { id })).toEqual(file);
      expect(store.requests.filter((r) => r === "copy").length).toBe(1);
      expect(store.files.get(id)!.size).toBe(10);
    }
  });

  test("many at once, with the client sending other bytes all the time", async () => {
    store.on = () => Bun.sleep(Math.random() * 4);
    for (let round = 0; round < 15; round++) {
      const id = await upload(1);
      let on = true;
      const sending = (async () => {
        for (let size = 2; on; size++) (put(id, size), await Bun.sleep(1));
      })();
      const calls = Array.from({ length: 12 }, async (_, i) => {
        await Bun.sleep(Math.random() * 25);
        return run(i % 3 ? "confirm" : "confirmInAction", { id });
      });
      const found = await Promise.all(calls);
      on = false;
      await sending;
      const meta = await run("meta", { id });
      for (const f of found) expect(f).toEqual(meta);
      await Bun.sleep(5);
      expect(store.files.get(id)!.size).toBe(meta.size);
    }
  }, 30_000);

  test("one refuses it while another waits with the same copy: then nobody gets it", async () => {
    const id = await upload(10);
    const copy = hold("copy");
    const strict = run("confirm", { id, maxBytes: 5 });
    await copy.reached;
    const other = run("confirm", { id });
    await Bun.sleep(30);
    copy.go();
    await expect(strict).rejects.toThrow("more than the 5 allowed");
    await expect(other).rejects.toThrow("nothing was uploaded");
    expect([store.files.has(id), store.staged.has(id)]).toEqual([false, false]);
    expect(await run("meta", { id })).toBeNull();
    put(id, 3);
    expect(await run("confirm", { id, maxBytes: 5 })).toMatchObject({ size: 3 });
    expect(store.files.has(id)).toBe(true);
  });

  test("a refused upload whose deletion is still under way when the call is over: a file confirmed later keeps its bytes", async () => {
    // Either S3 fails to delete the staged object, or another confirmUpload() of the same mutation fails first.
    for (const how of ["confirm", "pair"]) {
      const id = await upload(500);
      const go = Promise.withResolvers<void>();
      store.on = (request) => (request === "remove" ? go.promise : request === "remove staged" ? Promise.reject(new Error("S3 is busy")) : undefined);
      await expect(run(how, { id, maxBytes: 100 })).rejects.toThrow(how === "pair" ? "no upload" : "more than the 100 allowed");
      await until(() => store.requests.at(-1) === "remove");
      store.on = (request) => (request === "remove" ? go.promise : undefined);
      put(id, 50);
      store.requests = [];
      await expect(run("confirm", { id, maxBytes: 100 })).rejects.toThrow("nothing was uploaded");
      expect(store.requests).not.toContain("copy");
      go.resolve();
      await Bun.sleep(10);
      expect(await run("confirm", { id, maxBytes: 100 })).toMatchObject({ size: 50 });
      await Bun.sleep(10);
      expect(store.files.get(id)).toMatchObject({ size: 50 });
      expect((runtime as any).copies.copies.size).toBe(0);
    }
  });

  test("a mutation that catches errors gets the same ones as ever, and never the one that makes it run again", async () => {
    const { storageId: empty } = (await run("reserve")) as DirectUploadUrl;
    expect(await run("attempt", { id: empty })).toContain("nothing was uploaded");
    expect(await run("attempt", { id: "nosuchupload" })).toContain("no upload");
    const [good, large] = [await upload(), await upload()];
    expect(await run("attempt", { id: good })).toBe("confirmed");
    expect(await run("attempt", { id: large, maxBytes: 5 })).toContain("more than the 5 allowed");
    expect(await run("nested", { id: await upload(), maxBytes: 5 })).toContain("more than the 5 allowed");
    expect(await run("nested", { id: await upload() })).toBe("confirmed");
    const failing = await upload();
    store.on = (request) => (request === "copy" ? Promise.reject(new Error("S3 is down")) : undefined);
    expect(await run("attempt", { id: failing })).toBe("S3 is down");
    await expect(run("confirm", { id: failing })).rejects.toThrow("S3 is down");
    store.on = () => {};
    expect(await run("attempt", { id: failing })).toBe("confirmed");
    const posts = await run("posts");
    expect(posts.length).toBe(8);
    expect(posts.filter((p: string) => p.includes("runs again"))).toEqual([]);
  });

  test("one that doesn't wait for confirmUpload()", async () => {
    const id = await upload();
    await run("forgotten", { id });
    expect(runs).toBe(2);
    expect(await run("meta", { id })).toMatchObject({ size: 10 });
  });

  test("many files: together in two runs, one after another in a limited number", async () => {
    const together = await Promise.all(Array.from({ length: 30 }, () => upload()));
    await run("post", { ids: together, text: "together", together: true });
    expect(runs).toBe(2);
    runs = 0;
    const inTurn = await Promise.all(Array.from({ length: 30 }, () => upload()));
    await run("post", { ids: inTurn, text: "in turn" });
    expect(runs).toBe(21);
    for (const id of [...together, ...inTurn]) expect(await run("meta", { id })).not.toBeNull();
    expect(await run("posts")).toEqual(["together, saved", "in turn, saved"]);
  });

  test("a mutation that reserves and confirms by itself ends", async () => {
    const reserveAndConfirm = (runtime as any).copies.run(undefined, (confirming: any) =>
      (runtime as any).transact(async (state: any) => {
        runs++;
        const { id } = await runtime.files.reserve(state.tx, 60);
        return (runtime as any).confirmUpload(state, id);
      }, { confirming }));
    await expect(reserveAndConfirm).rejects.toThrow("nothing was uploaded");
    expect(runs).toBe(21);
  });

  test("a write that isn't a mutation's own call waits for S3, as before", async () => {
    const id = await upload();
    const file = await (runtime as any).transact((state: any) => (runtime as any).confirmUpload(state, id));
    expect(file).toMatchObject({ size: 10 });
    expect((runtime as any).copies.copies.size).toBe(0);
  });

  test("a scheduled mutation confirms once", async () => {
    await runtime.startScheduler();
    const id = await upload();
    await run("later", { id });
    await until(async () => (await run("meta", { id })) !== null);
    await until(async () => (await driver.read((tx) => tx.all("SELECT state FROM _scheduled"))).every((r) => r.state === "done"));
    expect(runs).toBe(2);
  });

  test("mutations of one connection are saved in the order they came; others don't wait", async () => {
    const [me, you] = [{}, {}];
    const id = await upload();
    const copy = hold("copy");
    const mine = (name: string, args: Record<string, unknown>) => runtime.runMutation(`m:${name}`, args, { settle: me });
    const all = [mine("post", { ids: [id], text: "1" }), mine("add", { text: "2" }), mine("add", { text: "3" })];
    await copy.reached;
    all.push(mine("post", { ids: [await upload()], text: "4" }), mine("add", { text: "5" }), mine("add", { text: "6" }));
    await runtime.runMutation("m:add", { text: "yours" }, { settle: you });
    await run("add", { text: "nobody's" });
    expect(await run("posts")).toEqual(["yours", "nobody's"]);
    copy.go();
    await Promise.all(all);
    expect(await run("posts")).toEqual(["yours", "nobody's", "1, saved", "2", "3", "4, saved", "5", "6"]);
    // One that fails doesn't keep the others.
    const failing = mine("post", { ids: [await upload()], text: "7", fail: true });
    const after = mine("add", { text: "8" });
    await expect(failing).rejects.toThrow("changed my mind");
    await after;
    expect((await run("posts")).at(-1)).toBe("8");
  });

  test("the reservation expires while the file is copied", async () => {
    const id = await upload();
    store.on = (request) =>
      request === "copy" ? runtime.withWriter((tx) => tx.run("UPDATE _upload_reservations SET expires = ? WHERE id = ?", [Date.now() - RESERVATION_GRACE_MS - 1, id])) : undefined;
    await expect(run("confirm", { id })).rejects.toThrow("expired");
    expect([store.files.has(id), store.staged.has(id)]).toEqual([false, false]);
    expect(await run("meta", { id })).toBeNull();
  });

  test("a sweep while the file is copied", async () => {
    const id = await upload();
    const copy = hold("copy");
    const confirmed = run("confirm", { id });
    await copy.reached;
    await runtime.sweepUploads(Date.now() + 15 * 60_000 + RESERVATION_GRACE_MS); // the last moment it could have begun
    copy.go();
    expect(await confirmed).toMatchObject({ size: 10 });
    expect(store.files.has(id)).toBe(true);
  });

  test("killed at any step, it can be confirmed again", async () => {
    const s3 = fakeS3();
    try {
      for (const step of ["before the copy", "after the copy", "before the commit", "after the commit"]) {
        const id = await upload();
        s3.objects.set(`f/uploads/${id}`, new Uint8Array(12));
        const child = Bun.spawn(["bun", join(import.meta.dir, "upload-copies-child.ts"), D.name, dir, s3.url("f"), id, step], { stdout: "ignore", stderr: "inherit" });
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
        const saved = step === "after the commit";
        expect((await run("meta", { id })) !== null).toBe(saved);
        // The next server has the same bucket.
        const copies = new UploadCopies(new S3Blobs(parseS3Url(s3.url("f"))));
        const file = await copies.run(undefined, (confirming) => (runtime as any).transact((state: any) => (runtime as any).confirmUpload(state, id), { confirming }));
        expect(file).toMatchObject({ _id: id, size: 12 });
        expect(s3.objects.get(`f/${id}`)!.byteLength).toBe(12);
      }
    } finally {
      s3.stop();
    }
  }, 30_000);
});

test("files on disk: the mutation runs once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-copies-"));
  const { driver, runtime } = await openRuntime(DRIVERS[0]!.make.bind(null, dir), { schema, modules, queryWorkers: 0, actionWorkers: 0 });
  try {
    const u = (await runtime.call("m:reserve", {})) as DirectUploadUrl;
    const url = new URL(u.url);
    await runtime.upload(url.searchParams.get("token"), new Request("http://x", { method: "POST", body: "hello" }), u.storageId);
    runs = 0;
    expect(await runtime.call("m:confirm", { id: u.storageId })).toMatchObject({ size: 5 });
    expect(runs).toBe(1);
  } finally {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S3 that never answers: the call fails, and nobody copies the upload again while the first copy may still go on", async () => {
  const store = new Store();
  const copies = new UploadCopies(store, { statMs: 40, copyMs: 40 });
  store.staged.set("a", { size: 1, contentType: null });
  store.on = () => new Promise(() => {});
  await expect(copies.now("a")).rejects.toThrow("looking for the upload took longer");
  const late = Promise.withResolvers<void>();
  store.on = (request) => (request === "copy" ? late.promise : undefined);
  await expect(copies.now("a")).rejects.toThrow("copying the upload took longer");
  store.staged.set("a", { size: 2, contentType: null });
  store.on = () => {};
  await expect(copies.now("a")).rejects.toThrow("copying the upload took longer");
  late.resolve();
  await Bun.sleep(5);
  expect(await copies.now("a")).toEqual({ size: 2, contentType: null });
  expect(store.files.get("a")!.size).toBe(2);
});

test("few copies at once, and fewer of large files", async () => {
  const store = new Store();
  const copies = new UploadCopies(store);
  for (const [size, most] of [[5_000_000, 16], [50_000_000, 2]] as const) {
    let open = 0;
    let max = 0;
    store.on = async (request) => {
      if (request !== "copy") return;
      max = Math.max(max, ++open);
      await Bun.sleep(5);
      open--;
    };
    const ids = Array.from({ length: 40 }, (_, i) => `${size}x${i}`);
    for (const id of ids) store.staged.set(id, { size, contentType: null });
    await Promise.all(ids.map((id) => copies.now(id)));
    expect(max).toBe(most);
  }
});

test("deleted twice at once, and S3 answers one of them late: nobody copies the upload before both are over", async () => {
  const store = new Store();
  const copies = new UploadCopies(store);
  const late = Promise.withResolvers<void>();
  store.on = (request) => (request === "remove" ? late.promise : undefined);
  const first = copies.remove("a");
  store.on = () => {};
  await copies.remove("a");
  store.staged.set("a", { size: 1, contentType: null });
  expect(await copies.now("a")).toBeNull();
  late.resolve();
  await first;
  await Bun.sleep(1);
  expect(await copies.now("a")).toMatchObject({ size: 1 });
  expect(store.files.has("a")).toBe(true);
});

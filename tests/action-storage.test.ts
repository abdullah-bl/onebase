// ctx.storage.get() and store() in actions, on worker threads and on the main thread: the Blob get()
// gives has the file's bytes, size and type wherever files are kept, store() takes a Blob that lives
// in S3, and a store that fails gives an error.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver } from "../src/engine/driver";
import { LocalBlobs, parseS3Url, S3Blobs, type BlobBackend } from "../src/engine/files";
import type { Runtime } from "../src/engine/runtime";
import { loadProjectCode } from "../src/project";
import { fakeS3 } from "./fake-s3";
import { openRuntime } from "./helpers";

const FILES = `
  import { action } from "onebase/server";
  import { v } from "onebase/values";
  export const store = action({
    args: { size: v.number(), type: v.string() },
    handler: (ctx, { size, type }) => ctx.storage.store(new Blob([new Uint8Array(size).fill(7)], { type })),
  });
  export const read = action({
    args: { id: v.string() },
    handler: async (ctx, { id }) => {
      const blob = await ctx.storage.get(id);
      if (!blob) return null;
      const form = new FormData();
      form.set("file", blob, "a.png");
      const sent = (await new Response(form).formData()).get("file");
      const bytes = await blob.bytes();
      return { worker: !Bun.isMainThread, size: blob.size, type: blob.type, length: bytes.length, intact: bytes.every((b) => b === 7), sent: sent.size };
    },
  });
  /** Stores a file the action opened in S3 itself, in one of the forms such a Blob can take. */
  export const storeOwn = action({
    args: { port: v.number(), form: v.string() },
    handler: async (ctx, { port, form }) => {
      const client = new Bun.S3Client({ bucket: "bucket", endpoint: "http://127.0.0.1:" + port, accessKeyId: "test", secretAccessKey: "test" });
      const file = client.file("own", { type: "image/png" });
      return ctx.storage.store(form === "file" ? file : form === "slice" ? file.slice(0, 4, "image/png") : new Blob([file], { type: "image/png" }));
    },
  });
  export const copy = action({ args: { id: v.string() }, handler: async (ctx, { id }) => ctx.storage.store(await ctx.storage.get(id)) });
`;

const root = mkdtempSync(join(tmpdir(), "onebase-action-storage-"));
const s3 = fakeS3();
const opened: { runtime: Runtime; driver: SqliteDriver }[] = [];

/** A runtime running the functions above from disk, so that workers can load them too. */
async function start(name: string, blobs: BlobBackend, actionWorkers: number): Promise<Runtime> {
  const dir = join(root, name, "onebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "files.ts"), FILES);
  const code = await loadProjectCode(dir);
  const started = (await openRuntime(() => new SqliteDriver(join(root, name, "db.sqlite")), { ...code, blobs, actionWorkers, timeLimits: { actionMs: 3000 } })) as {
    runtime: Runtime;
    driver: SqliteDriver;
  };
  opened.push(started);
  return started.runtime;
}

afterAll(async () => {
  for (const { runtime, driver } of opened) {
    runtime.stop();
    await driver.close();
  }
  s3.stop();
  rmSync(root, { recursive: true, force: true });
});

const BACKENDS: [string, (name: string) => BlobBackend][] = [
  ["disk", (name) => new LocalBlobs(join(root, name, "files"))],
  ["s3", (name) => new S3Blobs(parseS3Url(s3.url(`${name}/`)))],
];

for (const [backend, make] of BACKENDS) {
  for (const workers of [2, 0]) {
    describe(`files in ${backend}, actions on ${workers ? "workers" : "the main thread"}`, () => {
      const name = `${backend}-${workers}`;
      let runtime: Runtime;
      beforeAll(async () => {
        runtime = await start(name, make(name), workers);
      });

      test("an action reads back what it stored", async () => {
        for (const size of [0, 5, 3 * 2 ** 20 + 1]) {
          const id = (await runtime.runAction("files:store", { size, type: "image/png" })) as string;
          expect(await runtime.runAction("files:read", { id })).toEqual({ worker: workers > 0, size, type: "image/png", length: size, intact: true, sent: size });
        }
      });

      test("the Blob can be stored again", async () => {
        const id = (await runtime.runAction("files:store", { size: 10, type: "image/png" })) as string;
        const copy = (await runtime.runAction("files:copy", { id })) as string;
        expect(copy).not.toBe(id);
        expect(await runtime.runAction("files:read", { id: copy })).toMatchObject({ size: 10, type: "image/png", intact: true });
      });

      test("an action can store an S3 file it opened itself", async () => {
        s3.objects.set("own", new Uint8Array(9).fill(7));
        for (const [form, size] of [["file", 9], ["slice", 4], ["wrapped", 9]] as const) {
          const id = (await runtime.runAction("files:storeOwn", { port: s3.port, form })) as string;
          expect(await runtime.runAction("files:read", { id })).toMatchObject({ size, type: "image/png", length: size, intact: true });
        }
      });

      test("a file that doesn't exist is null", async () => {
        expect(await runtime.runAction("files:read", { id: "nosuchfile" })).toBeNull();
      });
    });
  }
}

describe("an S3 store that fails gives the action an error", () => {
  /** Stores a file while the store works, then reads it once `fail` has broken it. */
  const readAfter = async (name: string, blobs: BlobBackend, fail: (id: string) => void) => {
    const runtime = await start(name, blobs, 1);
    const id = (await runtime.runAction("files:store", { size: 5, type: "image/png" })) as string;
    fail(id);
    return runtime.runAction("files:read", { id }).then(
      () => "no error",
      (err: Error) => err.message,
    );
  };

  test("when the bytes are gone", async () => {
    const message = await readAfter("gone", new S3Blobs(parseS3Url(s3.url("gone/"))), (id) => void s3.objects.delete(`gone/${id}`));
    expect(message).toMatch(/^Couldn't read file "\w+" from s3:\/\/bucket\/gone\/: NoSuchKey/);
  });

  test("when it can't be reached", async () => {
    const down = fakeS3();
    const message = await readAfter("down", new S3Blobs(parseS3Url(down.url("down/"))), () => void down.stop());
    expect(message).toMatch(/^Couldn't read file .*: ConnectionRefused/);
  });

  test("when an S3 file it stores can't be read", async () => {
    const runtime = await start("own", new LocalBlobs(join(root, "own", "files")), 1);
    s3.objects.delete("own");
    const message = await runtime.runAction("files:storeOwn", { port: s3.port, form: "file" }).then(
      () => "no error",
      (err: Error) => err.message,
    );
    expect(message).toMatch(/^Couldn't read the S3 file given to ctx\.storage\.store\(\): NoSuchKey/);
  });

  for (const [when, sent] of [["before", ""], ["partway through", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab"]] as const) {
    test(`when it stops answering ${when} the file`, async () => {
      let stuck = false;
      const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void (sent && socket.write(sent)) } });
      const real = parseS3Url(s3.url("stuck/"));
      const dead = parseS3Url(s3.url("stuck/").replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${silent.port}`));
      const loc = { ...real, get client() { return stuck ? dead.client : real.client; } };
      try {
        const message = await readAfter(`stuck-${sent.length}`, new S3Blobs(loc, 200), () => void (stuck = true));
        expect(message).toMatch(/^Couldn't read file .*: nothing arrived for 0\.2s/);
      } finally {
        silent.stop(true);
      }
    });
  }
});

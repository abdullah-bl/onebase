// A disk that is nearly full: nothing new is stored, while reads and deletes keep working, so
// space can be made without a bigger disk. The reserve is set to more than any disk has.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { diskRoom } from "../src/engine/disk";
import { defineSchema, defineTable, internalMutation, mutation, query } from "../src/server";
import { v } from "../src/values";

const schema = defineSchema({ notes: defineTable({ text: v.string() }) });
const text = "x".repeat(50_000);
const modules = {
  notes: {
    add: mutation({ args: {}, handler: (ctx) => ctx.db.insert("notes", { text }) }),
    count: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).length }),
    ids: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n) => n._id) }),
    remove: mutation({ args: { id: v.id("notes") }, handler: (ctx, { id }) => ctx.db.delete(id) }),
    /** Goes on after the error, with a write that would fit. */
    stubborn: mutation({
      args: { id: v.id("notes") },
      handler: async (ctx, { id }) => {
        try {
          for (let i = 0; i < 50; i++) await ctx.db.insert("notes", { text });
        } catch {}
        await ctx.db.delete(id);
      },
    }),
    fill: internalMutation({ args: {}, handler: async (ctx) => { for (let i = 0; i < 40; i++) await ctx.db.insert("notes", { text }); } }),
    uploadUrl: mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
const dataDir = mkdtempSync(join(tmpdir(), "onebase-full-"));
const errors: string[] = [];
const full = () => (process.env.ONEBASE_DISK_RESERVE_MB = String(2 ** 40));
const call = async (kind: string, path: string, args: unknown = {}) =>
  (await (await fetch(`http://127.0.0.1:${app.server.port}/api/${kind}`, { method: "POST", body: JSON.stringify({ path, args }) })).json()) as any;
const health = async () => {
  const res = await fetch(`http://127.0.0.1:${app.server.port}/api/health`);
  return { status: res.status, ...((await res.json()) as any) };
};
/** Until the free pages inside the file are used up. */
const fillUp = async () => {
  for (let i = 0; i < 200; i++) if ((await call("mutation", "notes:add")).status === "error") return;
  throw new Error("It never got full.");
};

beforeAll(async () => {
  app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
  app.runtime.log.error = (m: string) => void errors.push(m);
  await app.runtime.runMutation("notes:fill", {}, { allowInternal: true });
});
afterEach(() => {
  delete process.env.ONEBASE_DISK_RESERVE_MB;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("on a full disk writes fail with a reason, and reads and deletes work", async () => {
  expect(await health()).toMatchObject({ status: 200, ok: true });
  expect((await health()).warning).toBeUndefined();

  full();
  await fillUp();
  const before = (await call("query", "notes:count")).value;
  expect(before).toBeGreaterThanOrEqual(40);
  expect(await call("mutation", "notes:add")).toMatchObject({ status: "error", errorMessage: "The server is out of storage space, so it can't save new data right now." });
  expect(await health()).toMatchObject({ status: 200, ok: true, warning: expect.stringContaining("is nearly full") });
  expect((await health()).warning).not.toContain("db.sqlite"); // anyone can ask

  // Deleting makes room for new documents, in the space the file already has.
  const ids = (await call("query", "notes:ids")).value as string[];
  for (const id of ids.slice(0, 5)) expect((await call("mutation", "notes:remove", { id })).status).toBe("success");
  expect((await call("query", "notes:count")).value).toBe(before - 5);
  expect((await call("mutation", "notes:add")).status).toBe("success");

  // Many failed writes, one line in the log.
  await fillUp();
  for (let i = 0; i < 20; i++) await call("mutation", "notes:add");
  expect(errors.filter((e) => e.includes("nearly full"))).toHaveLength(1);
});

test("a write that doesn't fit doesn't take the ones next to it down with it", async () => {
  full();
  await fillUp();
  const ids = ((await call("query", "notes:ids")).value as string[]).slice(0, 10);
  const before = (await call("query", "notes:count")).value;
  const results = await Promise.all(ids.flatMap((id) => [app.runtime.runMutation("notes:stubborn", { id: ids[0] }).then(() => "ok", () => "failed"), app.runtime.runMutation("notes:remove", { id }).then(() => "ok", (e) => String(e))]));
  expect(results.filter((_, i) => i % 2)).toEqual(ids.map(() => "ok"));
  expect((await call("query", "notes:count")).value).toBeLessThanOrEqual(before - ids.length);
});

test("a mutation that carries on after the error is undone as a whole", async () => {
  full();
  await fillUp();
  const before = (await call("query", "notes:ids")).value as string[];
  await expect(app.runtime.runMutation("notes:stubborn", { id: before[0] })).rejects.toThrow("is nearly full");
  expect((await call("query", "notes:ids")).value).toEqual(before);
});

test("an upload that would use the reserve is refused and leaves nothing behind", async () => {
  const url = (await call("mutation", "notes:uploadUrl")).value as string;
  full();
  const res = await fetch(url, { method: "POST", body: new Uint8Array(100_000) });
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error).toContain("out of storage space");
  expect(readdirSync(join(dataDir, "files"))).toEqual([]);
});

test("once there is room again, writes work", async () => {
  full();
  await fillUp();
  delete process.env.ONEBASE_DISK_RESERVE_MB;
  for (let i = 0; i < 20; i++) expect((await call("mutation", "notes:add")).status).toBe("success");
});

test("the reserve is at most a tenth of the disk, and can be turned off", () => {
  const { free, room } = diskRoom(dataDir)!;
  expect(free - room).toBeGreaterThan(0);
  expect(free - room).toBeLessThanOrEqual(64 * 2 ** 20);
  process.env.ONEBASE_DISK_RESERVE_MB = "0";
  expect(diskRoom(dataDir)!.room).toBe(Infinity);
  expect(diskRoom(join(dataDir, "nowhere"))).toBeNull();
});

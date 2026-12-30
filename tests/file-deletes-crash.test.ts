// A server that dies at any step of deleting files, and several servers that delete at once: no file
// that exists loses its bytes, and in the end none that was deleted has any left.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver } from "../src/engine/driver";
import { parseS3Url, S3Blobs } from "../src/engine/files";
import { Runtime } from "../src/engine/runtime";
import { action, mutation } from "../src/server";
import { v } from "../src/values";
import { fakeS3 } from "./fake-s3";
import { DRIVERS, openRuntime, quiet, until } from "./helpers";

const modules = {
  files: {
    store: action({ args: { n: v.number() }, handler: (ctx, { n }) => Promise.all(Array.from({ length: n }, (_, i) => ctx.storage.store(new Blob([`file ${i}`])))) }),
    remove: mutation({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => {
      for (const id of ids) await ctx.storage.delete(id as any);
    } }),
  },
};
const FILES = 12;

for (const D of DRIVERS) describe(D.name, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let s3: ReturnType<typeof fakeS3>;
  let onDelete: (key: string) => Promise<Response | void> | Response | void;
  const blobs = () => new S3Blobs(parseS3Url(s3.url("f")));
  const opts = () => ({ schema: null, modules, blobs: blobs(), log: quiet, queryWorkers: 0, actionWorkers: 0 });
  const stored = () => [...s3.objects.keys()].map((k) => k.slice(2)).sort();
  const rows = async (table: string) => (await driver.read((tx) => tx.all(`SELECT id FROM ${table}`))).map((r) => r.id as string).sort();

  beforeEach(async () => {
    onDelete = () => {};
    dir = mkdtempSync(join(tmpdir(), "onebase-crash-"));
    s3 = fakeS3({ onDelete: (key) => onDelete(key) });
    ({ driver, runtime } = await openRuntime(() => D.make(dir), opts()));
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    s3.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the server that dies at the `n`-th `step`. Whether it did. */
  async function die(step: string, n: number, ids?: string[]): Promise<boolean> {
    const child = Bun.spawn(["bun", join(import.meta.dir, "file-deletes-child.ts"), D.name, dir, s3.url("f"), step, String(n), ...(ids ? [ids.join(",")] : [])], { stdout: "ignore", stderr: "inherit" });
    let asked = 0;
    // Here S3 is the one that sees it die: before the object is gone, or after that, with nobody left to hear the answer.
    onDelete = async (key) => {
      if (step === "S3 is asked" && ++asked === n) child.kill("SIGKILL");
      if (step === "S3 has deleted" && ++asked === n) (s3.objects.delete(key), child.kill("SIGKILL"));
    };
    await child.exited;
    onDelete = () => {};
    expect([0, null]).toContain(child.exitCode);
    return child.signalCode === "SIGKILL";
  }

  const STEPS: [string, number][] = [
    ["in the mutation", 5], ["committed", 1], ["looked", 1], ["before S3", 1], ["before S3", 9], ["S3 is asked", 4], ["S3 has deleted", 4],
    ["after S3", 1], ["after S3", FILES], ["answered", 1], ["before forgetting", 1], ["while forgetting", 1],
  ];
  test("killed at any step, and again while it catches up", async () => {
    for (const [i, [step, n]] of STEPS.entries()) {
      const [kept, gone] = (await Promise.all([runtime.runAction("files:store", { n: 3 }), runtime.runAction("files:store", { n: FILES })])) as [string[], string[]];
      expect(await die(step, n, gone)).toBe(true);
      const alive = await rows("_storage");
      // It was all or nothing, and what's there has its bytes.
      expect(gone.filter((id) => alive.includes(id)).length).toBe(step === "in the mutation" ? FILES : 0);
      for (const id of alive) expect(stored()).toContain(id);
      for (const id of kept) expect(alive).toContain(id);
      if (step === "in the mutation") await runtime.withWriter((tx) => runtime.files.noteDeleted(tx, gone[0]!)); // a wrong note, for the sweep to find

      // The next one dies as well, somewhere else. It may have nothing left to do, and then it doesn't.
      const [again, m] = STEPS.filter(([s]) => s !== "in the mutation" && s !== "answered")[(i * 5) % (STEPS.length - 2)]!;
      await die(again, m);
      for (const id of alive) expect(stored()).toContain(id);

      await runtime.sweepDeleted();
      expect(await rows("_storage")).toEqual(alive);
      expect(stored()).toEqual(alive);
      expect(await rows("_upload_reservations")).toEqual([]);
    }
  }, 120_000);

  test("several servers delete and sweep at once, while S3 fails now and then", async () => {
    // SQLite has one server; its sweeps and deletes still meet.
    const drivers = driver.shared ? [D.make(dir), D.make(dir)] : [];
    const others = drivers.map((d) => new Runtime({ driver: d, ...opts() }));
    for (const other of others) await other.init();
    try {
      const all = [runtime, ...others];
      const ids = (await runtime.runAction("files:store", { n: 90 })) as string[];
      const kept = ids.splice(0, 15).sort();
      let calls = 0;
      onDelete = async () => {
        await Bun.sleep(calls++ % 5);
        if (calls % 4 === 0) return new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 });
      };
      await Promise.all(
        Array.from({ length: 15 }, async (_, i) => {
          const on = all[i % all.length]!;
          await on.runMutation("files:remove", { ids: ids.slice(i * 5, i * 5 + 5) });
          await all[(i + 1) % all.length]!.sweepDeleted();
        }),
      );
      for (const id of kept) expect(stored()).toContain(id);
      onDelete = () => {};
      await until(async () => {
        await Promise.all(all.map((r) => r.sweepDeleted()));
        return stored().length === kept.length && (await rows("_upload_reservations")).length === 0;
      }, 20_000);
      expect(stored()).toEqual(kept);
      expect(await rows("_storage")).toEqual(kept);
    } finally {
      for (const other of others) other.stop();
      for (const d of drivers) await d.close();
    }
  }, 60_000);
});

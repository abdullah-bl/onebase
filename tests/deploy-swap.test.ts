// The moment a deploy changes the tables and swaps the code: no mutation may run in between, on the
// old code against the new tables. The mutations here are queued from inside the deploy's own
// transaction, which puts them in that window every time.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleProject } from "../src/deploy";
import { type Driver, Semaphore, SqliteDriver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { importBundle } from "../src/project";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-deploy-swap-"));
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let projects = 0;
/** A bundle whose notes:add says which version ran, with or without a search index on notes. */
async function bundle(version: string, opts: { index: boolean; add?: boolean; crons?: boolean }): Promise<string> {
  const dir = join(root, `project${projects++}`, "onebase");
  mkdirSync(dir, { recursive: true });
  const index = opts.index ? `.searchIndex("search_text", { searchField: "text" })` : "";
  writeFileSync(
    join(dir, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server";
     import { v } from "onebase/values";
     export default defineSchema({ notes: defineTable({ text: v.string() })${index} });`,
  );
  writeFileSync(
    join(dir, "notes.ts"),
    `import { mutation, query } from "onebase/server";
     import { v } from "onebase/values";
     export const ${opts.add === false ? "insert" : "add"} = mutation({ args: { text: v.string() }, handler: async (ctx, { text }) => { await ctx.db.insert("notes", { text }); return "${version}"; } });
     export const list = query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n) => n.text) });
     ${opts.index ? `export const search = query({ args: { q: v.string() }, handler: async (ctx, { q }) => (await ctx.db.query("notes").withSearchIndex("search_text", (s) => s.search("text", q)).collect()).map((n) => n.text) });` : ""}`,
  );
  if (opts.crons) {
    writeFileSync(join(dir, "crons.ts"), `import { cronJobs } from "onebase/server";\nconst c = cronJobs();\nc.interval("tick", { hours: 1 }, "notes:add" as any, { text: "tick" });\nexport default c;`);
  }
  return (await bundleProject(dir)).code;
}

/** Deploys `code`, calling `during` once from inside the deploy's transaction, after the tables changed. */
async function deployWith<T>(runtime: Runtime, driver: Driver, code: string, during: () => Promise<T>): Promise<T> {
  await runtime.hooksReady(); // nothing else is writing: the next write is the deploy's
  const write = driver.write;
  let queued: Promise<T> | null = null;
  driver.write = function (this: Driver, fn: any, ...rest: any[]) {
    return (write as any).call(
      driver,
      async (tx: any) => {
        const result = await fn(tx);
        if (!queued) {
          queued = during();
          queued.catch(() => {}); // checked by the caller, after the deploy
        }
        return result;
      },
      ...rest,
    );
  } as Driver["write"];
  try {
    await runtime.deploy({ code });
  } finally {
    driver.write = write;
  }
  return queued!;
}

let opened = 0;
const variants: { name: string; make: () => Driver; writers?: string }[] = DRIVERS.flatMap(({ name, make }) => {
  const dir = () => {
    const d = join(root, `db${opened++}`);
    mkdirSync(d);
    return d;
  };
  const all: { name: string; make: () => Driver; writers?: string }[] = [{ name, make: () => make(dir()) }];
  // The runtime's own queue, which every driver but SQLite's relies on.
  if (name === "sqlite") all.push({ name: "sqlite without its own queue", make: () => Object.assign(make(dir()), { pipelined: false }) });
  if (name === "postgres") all.push({ name: "postgres with concurrent writes", make: () => make(dir()), writers: "4" });
  return all;
});

for (const { name, make, writers } of variants) {
  describe(`${name}: a mutation queued while a deploy changes the tables`, () => {
    const start = async () => {
      if (writers) process.env.ONEBASE_WRITE_CONCURRENCY = writers;
      const { driver, runtime } = await openRuntime(make, { schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, queryWorkers: 0 }).finally(
        () => delete process.env.ONEBASE_WRITE_CONCURRENCY,
      );
      cleanup.push(() => driver.close(), () => runtime.stop());
      return { driver, runtime };
    };
    const add = (runtime: Runtime, text: string) => runtime.runMutation("notes:add", { text });

    test("works when the deploy drops a search index", async () => {
      const { driver, runtime } = await start();
      await runtime.deploy({ code: await bundle("v1", { index: true }) });
      expect(await add(runtime, "before")).toBe("v1");
      expect(await deployWith(runtime, driver, await bundle("v2", { index: false }), () => add(runtime, "during"))).toBe("v2");
      expect((await runtime.runQuery("notes:list", {})).value).toEqual(["before", "during"]);
    });

    test("is in the search index the deploy adds", async () => {
      const { driver, runtime } = await start();
      await runtime.deploy({ code: await bundle("v1", { index: false }) });
      await add(runtime, "hello before");
      await deployWith(runtime, driver, await bundle("v2", { index: true }), () => add(runtime, "hello during"));
      expect(((await runtime.runQuery("notes:search", { q: "hello" })).value as string[]).sort()).toEqual(["hello before", "hello during"]);
    });

    test("is refused when the new code no longer has it", async () => {
      const { driver, runtime } = await start();
      await runtime.deploy({ code: await bundle("v1", { index: true }) });
      const during = deployWith(runtime, driver, await bundle("v2", { index: false, add: false }), () => add(runtime, "during"));
      await expect(during).rejects.toThrow('"notes:add" not found');
      expect((await runtime.runQuery("notes:list", {})).value).toEqual([]);
    });

    test("doesn't hold up the crons and jobs the deploy starts", async () => {
      const { driver, runtime } = await start();
      await runtime.startScheduler();
      await runtime.deploy({ code: await bundle("v1", { index: true, crons: true }) });
      await deployWith(runtime, driver, await bundle("v2", { index: false, crons: true }), () => add(runtime, "during"));
      expect(runtime.cronJobs.map((j) => j.name)).toEqual(["tick"]);
      expect(await add(runtime, "after")).toBe("v2");
    });

    test("still runs when swapping the code fails", async () => {
      const { driver, runtime } = await start();
      await runtime.deploy({ code: await bundle("v1", { index: false }) });
      const swap = (runtime as any).setCode;
      (runtime as any).setCode = () => {
        (runtime as any).setCode = swap;
        throw new Error("no swap");
      };
      let queued: Promise<unknown> | undefined;
      const deploying = deployWith(runtime, driver, await bundle("v2", { index: false }), () => (queued = add(runtime, "during")));
      await expect(deploying).rejects.toThrow("no swap");
      expect(await queued).toBe("v1");
      // Neither the writer nor the deploy queue is stuck.
      await runtime.deploy({ code: await bundle("v3", { index: true }) });
      expect(await add(runtime, "after")).toBe("v3");
    });
  });
}

test("SQLite: what follows a write's commit runs before the next write, and not if the commit fails", async () => {
  const driver = new SqliteDriver(join(root, "after-commit.sqlite"));
  cleanup.push(() => driver.close());
  driver.writer.run("PRAGMA foreign_keys = ON");
  driver.writer.run("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
  driver.writer.run("CREATE TABLE child (parent INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)");
  const order: string[] = [];
  const committed = () => driver.reader.query("SELECT count(*) AS n FROM parent").get() as { n: number };
  await Promise.all([
    driver.write(async (tx) => void (await tx.run("INSERT INTO parent (id) VALUES (1)"))),
    driver.write(
      async (tx) => void (await tx.run("INSERT INTO parent (id) VALUES (2)")),
      () => order.push(`swap after ${committed().n}`),
    ),
    driver.write(async () => void order.push("next write")),
  ]);
  expect(order).toEqual(["swap after 2", "next write"]);

  const failing = driver.write(
    async (tx) => void (await tx.run("INSERT INTO child (parent) VALUES (99)")), // only checked by COMMIT
    () => order.push("must not run"),
  );
  await expect(failing).rejects.toThrow("FOREIGN KEY");
  expect(order).toHaveLength(2);
  await driver.write(async (tx) => void (await tx.run("INSERT INTO parent (id) VALUES (3)")));
  expect(committed().n).toBe(3);
});

test("Semaphore.runAlone waits for what is running and holds back what comes after", async () => {
  const slots = new Semaphore(3);
  const log: string[] = [];
  const task = (name: string) => async () => {
    log.push(`${name} starts`);
    await Bun.sleep(5);
    log.push(`${name} ends`);
  };
  await Promise.all([slots.run(task("a")), slots.run(task("b")), slots.runAlone(task("alone")), slots.run(task("c")), slots.run(task("d"))]);
  expect(log.slice(0, 4).sort()).toEqual(["a ends", "a starts", "b ends", "b starts"]);
  expect(log.slice(4, 6)).toEqual(["alone starts", "alone ends"]);
  expect(log.slice(6).sort()).toEqual(["c ends", "c starts", "d ends", "d starts"]);
  // A failure gives every slot back.
  await expect(slots.runAlone(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
  await Promise.all([slots.run(task("e")), slots.run(task("f")), slots.run(task("g"))]);
});

// A server that is stopped while it takes jobs from the queue.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable, internalMutation, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, until } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-claiming-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const app = {
  schema: defineSchema({ ran: defineTable({ n: v.number() }) }),
  modules: {
    m: {
      later: mutation({ args: { n: v.number() }, handler: (ctx, { n }) => ctx.scheduler.runAfter(0, "m:run" as any, { n }) }),
      // Not a quick one: those aren't taken from the queue on Postgres (see direct-jobs.test.ts).
      run: internalMutation({ args: { n: v.number() }, expectedMs: 1000, handler: (ctx, { n }) => ctx.db.insert("ran", { n }) }),
    },
  },
};

for (const D of DRIVERS) {
  describe(D.name, () => {
    test("runs what it has taken before it stops", async () => {
      const { runtime, driver } = await openRuntime(() => D.make(mkdtempSync(join(root, "d-"))), app);
      const { scheduler } = runtime as any;
      try {
        await runtime.startScheduler();
        // The claim is saved, but the server doesn't know yet.
        const write = driver.write.bind(driver);
        let hold = false;
        let held = false;
        driver.write = (async (fn: any, ...rest: any[]) => {
          const result = await (write as any)(fn, ...rest);
          if (hold && scheduler.claiming && !held) {
            held = true;
            await Bun.sleep(150);
          }
          return result;
        }) as typeof driver.write;
        hold = true;
        await runtime.runMutation("m:later", { n: 1 });
        await until(() => held);
        expect(await runtime.drain(5_000)).toBe(true);
        const jobs = await driver.read((tx) => tx.all("SELECT state FROM _scheduled"));
        expect(jobs.map((j) => j.state)).toEqual(["done"]);
      } finally {
        runtime.stop();
        await driver.close();
      }
    }, 30_000);
  });
}

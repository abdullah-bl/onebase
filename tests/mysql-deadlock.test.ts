// A mutation that sends several writes at once on MySQL and loses a deadlock. Runs when TEST_MYSQL_URL is set.

import { afterAll, expect, test } from "bun:test";
import { createDriver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet } from "./helpers";

const URL_ = process.env.TEST_MYSQL_URL;

if (URL_) {
  const open: Runtime[] = [];
  afterAll(async () => {
    for (const r of open) {
      r.stop();
      await r.driver.close();
    }
  });

  test("nothing of the try that lost it is saved", async () => {
    let runs = 0;
    /** Lets both mutations go on once each has locked its first document; those that run again pass. */
    let met: (() => void)[] | null = [];
    const meet = () =>
      new Promise<void>((resolve) => {
        if (!met) return resolve();
        met.push(resolve);
        if (met.length < 2) return;
        const both = met;
        met = null;
        for (const go of both) go();
      });
    const app = {
      schema: defineSchema({ spots: defineTable({ n: v.number() }), lines: defineTable({ from: v.string() }) }),
      modules: {
        m: {
          spot: mutation({ args: {}, handler: (ctx) => ctx.db.insert("spots", { n: 0 }) }),
          cross: mutation({
            args: { first: v.id("spots"), second: v.id("spots"), from: v.string() },
            handler: async (ctx, { first, second, from }) => {
              runs++;
              await ctx.db.patch(first, { n: runs });
              await meet();
              await Promise.all([ctx.db.patch(second, { n: runs }), ...[1, 2, 3].map(() => ctx.db.insert("lines", { from }))]);
            },
          }),
          lines: query({ args: {}, handler: async (ctx) => (await ctx.db.query("lines").collect()).map((l) => l.from).sort() }),
        },
      },
    };
    const here = (await openRuntime(() => createDriver(URL_), app)).runtime;
    const there = new Runtime({ driver: createDriver(URL_), log: quiet, ...app });
    await there.init();
    open.push(here, there);
    const [a, b] = [await here.runMutation("m:spot", {}), await here.runMutation("m:spot", {})].map((r: any) => r.value ?? r);
    await Promise.all([
      here.runMutation("m:cross", { first: a, second: b, from: "here" }),
      there.runMutation("m:cross", { first: b, second: a, from: "there" }),
    ]);
    expect(runs).toBe(3); // one of them lost and ran again
    const lines = await here.runQuery("m:lines", {});
    expect((lines as any).value ?? lines).toEqual(["here", "here", "here", "there", "there", "there"]);
  }, 30_000);
}

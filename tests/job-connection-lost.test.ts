// Scheduled jobs that lose the connection to the database while they run.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable, internalAction, internalMutation, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, until } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-cut-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lost = () => Object.assign(new Error("terminating connection due to administrator command"), { errno: "57P01" });
/** Called by each run, once a mutation has written something. */
let during: () => unknown = () => {};
let runs = 0;
const run = async () => {
  runs++;
  await during();
};
const app = {
  schema: defineSchema({ ran: defineTable({ n: v.number() }) }),
  modules: {
    m: {
      later: mutation({ args: { fn: v.string() }, handler: (ctx, { fn }) => ctx.scheduler.runAfter(0, fn as any, {}) }),
      write: internalMutation({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("ran", { n: runs });
          await run();
        },
      }),
      act: internalAction({ args: {}, handler: run }),
    },
  },
};

for (const D of DRIVERS) {
  describe(D.name, () => {
    /** Runs one job to its end, and returns how that looks in the database. */
    async function job(fn: string, before: (runtime: any, driver: any) => unknown = () => {}) {
      runs = 0;
      const { runtime, driver } = await openRuntime(() => D.make(mkdtempSync(join(root, "d-"))), app);
      try {
        await before(runtime, driver);
        await runtime.startScheduler();
        await runtime.runMutation("m:later", { fn });
        const jobs = () => driver.read((tx) => tx.all("SELECT state, error FROM _scheduled"));
        await until(async () => !(runtime as any).scheduler.busy && (await jobs()).every((j) => j.state === "done" || j.state === "failed"));
        const { n } = (await driver.read((tx) => tx.get("SELECT COUNT(*) AS n FROM documents")))!;
        return { state: (await jobs()).map((j) => j.state).join(), runs, saved: Number(n) };
      } finally {
        during = () => {};
        runtime.stop();
        await driver.close();
      }
    }

    test("a mutation that wasn't saved runs again", async () => {
      during = () => {
        if (runs < 3) throw lost();
      };
      expect(await job("m:write")).toEqual({ state: "done", runs: 3, saved: 1 });
    }, 30_000);

    test("but not forever", async () => {
      during = () => {
        throw lost();
      };
      expect(await job("m:write")).toEqual({ state: "failed", runs: 5, saved: 0 });
    }, 30_000);

    test("an action isn't run again", async () => {
      during = () => {
        throw lost();
      };
      expect(await job("m:act")).toEqual({ state: "failed", runs: 1, saved: 0 });
    }, 30_000);

    for (const [times, state] of [[1, "done"], [2, "failed"]] as const) {
      test(`nor when it had run, and that wasn't saved ${times === 1 ? "at first" : "at all"}`, async () => {
        const result = await job("m:act", ({ scheduler }) => {
          const end = scheduler.end.bind(scheduler);
          let cuts = 0;
          scheduler.end = async (id: string, error: string | null) => {
            if (error === null && cuts++ < times) throw lost();
            return end(id, error);
          };
        });
        expect(result).toEqual({ state, runs: 1, saved: 0 });
      }, 30_000);
    }

    for (const [what, error] of [["the connection was lost", lost()], ["something else went wrong", new Error("Later")]] as const) {
      test(`one that was saved stays done when ${what} after that`, async () => {
        const result = await job("m:write", (runtime) => {
          const runMutation = runtime.runMutation.bind(runtime);
          runtime.runMutation = async (path: string, ...rest: any[]) => {
            const value = await runMutation(path, ...rest);
            if (path === "m:write") throw error;
            return value;
          };
        });
        expect(result).toEqual({ state: "done", runs: 1, saved: 1 });
      }, 30_000);
    }

    if (D.name === "postgres") {
      test("a connection that is really cut", async () => {
        const result = await job("m:write", (_, driver) => {
          during = async () => {
            if (runs > 1) return;
            // Only transactions that are open: this one.
            await until(async () => (await driver.read((tx: any) => tx.get("SELECT COUNT(pg_terminate_backend(pid)) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'"))).n > 0);
          };
        });
        expect(result).toEqual({ state: "done", runs: 2, saved: 1 });
      }, 30_000);
    }
  });
}

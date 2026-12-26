import { anyApi, internalAction, internalMutation, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { jobs } = anyApi as any;

export const note = internalMutation({ args: { what: v.string(), n: v.optional(v.number()) }, handler: async (ctx: any, args: any) => void (await ctx.db.insert("log", args)) });
export const log = query({ args: { but: v.optional(v.string()) }, handler: async (ctx: any, { but }: any) => (await ctx.db.query("log").collect()).filter((d: any) => d.what !== but).map((d: any) => [d.what, d.n ?? null]) });

/** Three in order, one that's cancelled, and one from a mutation that fails. */
export const plan = mutation({
  args: {},
  handler: async (ctx: any) => {
    await ctx.scheduler.runAfter(60, jobs.note, { what: "later", n: 3 });
    await ctx.scheduler.runAfter(0, jobs.note, { what: "now", n: 1 });
    await ctx.scheduler.runAt(Date.now() + 30, jobs.chain, { left: 2 });
    const never = await ctx.scheduler.runAfter(40, jobs.note, { what: "never" });
    await ctx.scheduler.cancel(never);
  },
});
export const planAndFail = mutation({
  args: {},
  handler: async (ctx: any) => {
    await ctx.scheduler.runAfter(0, jobs.note, { what: "never" });
    throw new Error("no");
  },
});
/** An action that schedules the next one. */
export const chain = internalAction({
  args: { left: v.number() },
  handler: async (ctx: any, { left }: any) => {
    await ctx.runMutation(jobs.note, { what: "chain", n: left });
    if (left) await ctx.scheduler.runAfter(0, jobs.chain, { left: left - 1 });
  },
});
/** Fails for good: a job that does is logged, and the others go on. */
export const broken = internalMutation({ args: {}, handler: async () => { throw new Error("broken job"); } });
export const planBroken = mutation({ args: {}, handler: async (ctx: any) => void (await ctx.scheduler.runAfter(0, jobs.broken, {})) });

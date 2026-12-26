import { action, anyApi, internalAction, internalMutation, mutation, query } from "onebase/server";
import { defineWorkflow } from "onebase/components/workflow";
import { v } from "onebase/values";

const { parts, jobs } = anyApi as any;

export const post = mutation({ args: { who: v.string() }, handler: async (ctx: any, { who }: any) => (await ctx.components.limiter.limit({ name: "posts", key: who })).ok });
export const score = mutation({ args: { group: v.string(), points: v.array(v.number()) }, handler: async (ctx: any, { group, points }: any) => { for (const p of points) await ctx.db.insert("counted", { group, points: p }); } });
export const unscore = mutation({ args: { points: v.number() }, handler: async (ctx: any, { points }: any) => { for (const d of await ctx.db.query("counted").collect()) if (d.points === points) await ctx.db.delete(d._id); } });
export const stats = query({
  args: { group: v.string() },
  handler: async (ctx: any, { group }: any) => {
    const c = ctx.components.points;
    return [await c.count({ namespace: group }), await c.sum({ namespace: group }), (await c.max({ namespace: group }))?.key ?? null];
  },
});
export const hit = mutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => { for (let i = 0; i < n; i++) await ctx.components.hits.inc({ name: "page" }); } });
export const hits = query({ args: {}, handler: async (ctx: any) => await ctx.components.hits.count({ name: "page" }) });

export const work = internalAction({
  args: { n: v.number() },
  handler: async (ctx: any, { n }: any) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The first try of the second one fails.
    if (n === 2 && (await ctx.runMutation(parts.tries, {})) === 1) throw new Error("not yet");
    await ctx.runMutation(jobs.note, { what: "worked", n });
  },
});
export const tries = internalMutation({
  args: {},
  handler: async (ctx: any) => {
    await ctx.db.insert("log", { what: "try" });
    return (await ctx.db.query("log").collect()).filter((d: any) => d.what === "try").length;
  },
});
export const enqueue = mutation({ args: {}, handler: async (ctx: any) => { for (const n of [1, 2, 3]) await ctx.components.queue.enqueueAction({ fn: parts.work, args: { n } }); } });

export const double = internalMutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => { await ctx.db.insert("log", { what: "step", n }); return n * 2; } });
export const slowly = internalAction({ args: { n: v.number() }, handler: async (_ctx: any, { n }: any) => { await new Promise((resolve) => setTimeout(resolve, 5)); return n + 1; } });
export const flow = defineWorkflow({
  run: async (step: any, { n }: any) => {
    const twice = await step.runMutation(parts.double, { n });
    await step.sleep(20);
    return await step.runAction(parts.slowly, { n: twice });
  },
});
export const begin = mutation({ args: { n: v.number() }, handler: async (ctx: any, args: any) => await ctx.components.steps.start({ fn: parts.flow, args }) });
export const progress = query({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const s = await ctx.components.steps.status({ id }); return s && JSON.parse(JSON.stringify(s, (k, x) => (/At$|^id$|^_/.test(k) ? undefined : x))); } });

export const inside = action({ args: {}, handler: async (ctx: any) => [await ctx.runMutation(parts.double, { n: 4 }), await ctx.runQuery(parts.stats, { group: "a" })] });

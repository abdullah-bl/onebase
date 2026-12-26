// Runs what it's told, side by side: each chain is a list of steps, one after another.
import { action, anyApi, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { chains } = anyApi as any;
type Step = [what: string, ...more: any[]];

async function step(ctx: any, [what, ...more]: Step): Promise<unknown> {
  const { db } = ctx;
  switch (what) {
    case "insert": return typeof (await db.insert("docs", more[0]));
    case "get": { const d = await db.get(more[0]); return d && [d.n, d.a, d.b]; }
    case "patch": return await db.patch(more[0], more[1]);
    case "replace": return await db.replace(more[0], more[1]);
    case "delete": return await db.delete(more[0]);
    case "add": { const d = await db.get(more[0]); return await db.patch(more[0], { n: (d?.n ?? 0) + more[1] }); }
    case "list": return (await db.query("docs").collect()).map((d: any) => [d.name, d.n, d.a, d.b]);
    case "named": return (await db.query("docs").withIndex("by_name", (q: any) => q.eq("name", more[0])).collect()).length;
    case "tick": for (let i = 0; i < more[0]; i++) await null; return "ticked";
    case "fail": throw new Error(more[0]);
    case "within": return await ctx.runMutation(chains.run, { chains: more[0], fail: more[1] });
    case "asked": return (await ctx.runQuery(chains.count, {})) as number;
  }
}

async function follow(ctx: any, trace: unknown[], n: number, steps: Step[]) {
  for (const [i, s] of steps.entries()) {
    try {
      trace.push([n, i, s[0], (await step(ctx, s)) ?? null]);
    } catch (err: any) {
      trace.push([n, i, s[0], `threw ${err.message}`]);
    }
  }
}

/** `behind`: chains nobody waits for. */
export const run = mutation({
  args: { chains: v.any(), behind: v.optional(v.any()), fail: v.optional(v.boolean()) },
  handler: async (ctx: any, args: any) => {
    const trace: unknown[] = [];
    (args.behind ?? []).forEach((steps: Step[], i: number) => void follow(ctx, trace, -1 - i, steps));
    await Promise.all(args.chains.map((steps: Step[], i: number) => follow(ctx, trace, i, steps)));
    if (args.fail) throw new Error("told to");
    return trace;
  },
});
export const viaAction = action({ handler: async (ctx: any, args: any) => await ctx.runMutation(chains.run, args) });
export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("docs").collect()).length });
/** Everything there is, without what differs between servers. */
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("docs").collect()).map(({ _id, _creationTime, ...d }: any) => d) });
export const seed = mutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => await Promise.all(Array.from({ length: n }, (_, i) => ctx.db.insert("docs", { name: `d${i}`, n: 0 }))) });
export const one = query({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const d = await ctx.db.get(id); return d && [d.name, d.n, d.a, d.b]; } });
export const clear = mutation({ args: {}, handler: async (ctx: any) => { for (const table of ["docs", "loose"]) for (const d of await ctx.db.query(table).collect()) await ctx.db.delete(d._id); } });

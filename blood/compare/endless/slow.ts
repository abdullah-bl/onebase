// Mutations that compute for long, for compare/endless.ts.
import { action, anyApi, internalMutation, mutation, OneBaseError, query } from "onebase/server";
import { v } from "onebase/values";

const inside = (anyApi as any).slow;
const compute = (ms: number) => { for (const until = Date.now() + ms; Date.now() < until; ); };
const all = (ctx: any, kind: string) => ctx.db.query("notes").withIndex("by_kind", (q: any) => q.eq("kind", kind)).collect();

export const note = mutation({ args: { kind: v.string() }, handler: async (ctx: any, { kind }: any) => ctx.db.insert("notes", { kind, n: 0 }) });
export const count = query({ args: { kind: v.string() }, handler: async (ctx: any, { kind }: any) => (await all(ctx, kind)).length });

/** Never ends, unless `when` is something else. */
export const endless = mutation({
  args: { when: v.string() },
  handler: async (ctx: any, { when }: any) => {
    if (when === "first") for (;;);
    await ctx.db.insert("notes", { kind: "endless", n: 1 });
    if (when === "written") for (;;);
    if (when === "writing") for (;;) await ctx.db.insert("notes", { kind: "endless", n: 1 });
    if (when === "caught") for (;;) try { for (;;); } catch {}
    return "ended";
  },
});
/** Ends after a while. It needs to see what it writes, and what was written before. */
export const long = mutation({
  args: { kind: v.string(), ms: v.number() },
  handler: async (ctx: any, { kind, ms }: any) => {
    const before = (await all(ctx, kind)).length;
    while ((await all(ctx, kind)).length < before + 10) await ctx.db.insert("notes", { kind, n: before });
    compute(ms);
    for (const { _id, n } of await all(ctx, kind)) await ctx.db.patch(_id, { n: n + 1 });
    return (await all(ctx, kind)).length;
  },
});
export const refuses = mutation({
  args: { ms: v.number() },
  handler: async (ctx: any, { ms }: any) => {
    await ctx.db.insert("notes", { kind: "refused", n: 0 });
    compute(ms);
    throw new OneBaseError("No, thanks.");
  },
});

export const endlessInside = internalMutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("notes", { kind: "endless", n: 2 }); for (;;); } });
export const calls = action({ args: {}, handler: async (ctx: any) => ctx.runMutation(inside.endlessInside, {}).then(() => "ended", (err: Error) => err.message) });
export const plans = mutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => { for (let i = 0; i < n; i++) await ctx.scheduler.runAfter(0, inside.endlessInside, {}); } });

import { mutation, query } from "onebase/server";
import { v } from "onebase/values";

const find = (ctx: any, name: string) => ctx.db.query("docs").withIndex("by_name", (q: any) => q.eq("name", name)).unique();
export const add = mutation({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const doc = await find(ctx, name);
    if (doc) await ctx.db.patch(doc._id, { n: doc.n + 1 });
    else await ctx.db.insert("docs", { name, n: 1 });
    return (doc?.n ?? 0) + 1;
  },
});
export const get = query({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => (await find(ctx, name))?.n ?? 0 });
export const total = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("docs").collect()).reduce((n: number, d: any) => n + d.n, 0) });
export const random = query({ args: {}, handler: async () => Math.random() });
export const clock = query({ args: {}, handler: async () => Date.now() });
export const instant = query({ args: {}, handler: async () => Temporal.Now.instant().epochMilliseconds });
export const me = query({ args: {}, handler: async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null });
export const large = query({ args: { i: v.number() }, handler: async (_ctx: any, { i }: any) => `${i} ${"x".repeat(6000)}` });
export const fails = query({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => { if (!(await find(ctx, name))) throw new Error("not there"); return "there"; } });

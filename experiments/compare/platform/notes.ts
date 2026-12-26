import { getAuthUserId, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx: any, { text }: any) => {
    const owner = await getAuthUserId(ctx);
    if (!owner) throw new OneBaseError("Sign in first");
    return await ctx.db.insert("notes", { owner, text });
  },
});
export const mine = query({
  args: {},
  handler: async (ctx: any) => {
    const owner = await getAuthUserId(ctx);
    if (!owner) return "nobody";
    return (await ctx.db.query("notes").withIndex("by_owner", (q: any) => q.eq("owner", owner)).collect()).map((n: any) => n.text);
  },
});
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).length });
export const me = query({ args: {}, handler: async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); return who && [typeof who.subject, who.email ?? null]; } });

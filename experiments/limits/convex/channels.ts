// @ts-nocheck: the "convex" package is only installed where this is deployed.
import { mutationGeneric as mutation, queryGeneric as query } from "convex/server";
import { v } from "convex/values";

export const list = query({ args: {}, handler: async (ctx) => await ctx.db.query("channels").collect() });

export const getOrCreate = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const existing = await ctx.db.query("channels").withIndex("by_name", (q: any) => q.eq("name", name)).unique();
    return existing ? existing._id : await ctx.db.insert("channels", { name });
  },
});

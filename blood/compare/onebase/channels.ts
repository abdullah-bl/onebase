import { v } from "onebase/values";
import { mutation, query } from "./_generated/server";

export const list = query({ args: {}, handler: async (ctx) => await ctx.db.query("channels").collect() });

export const getOrCreate = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const existing = await ctx.db.query("channels").withIndex("by_name", (q) => q.eq("name", name)).unique();
    return existing ? existing._id : await ctx.db.insert("channels", { name });
  },
});

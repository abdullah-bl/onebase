// @ts-nocheck: the "convex" package is only installed where this is deployed.
import { mutationGeneric as mutation, queryGeneric as query } from "convex/server";
import { ConvexError, v } from "convex/values";

export const list = query({
  args: { channel: v.id("channels") },
  handler: async (ctx, { channel }) => {
    const newest = await ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).order("desc").take(50);
    return newest.reverse();
  },
});

export const send = mutation({
  args: { channel: v.id("channels"), author: v.string(), body: v.string() },
  handler: async (ctx, args) => {
    const body = args.body.trim();
    if (!body) throw new ConvexError("Message can't be empty");
    return await ctx.db.insert("messages", { ...args, body });
  },
});

export const like = mutation({
  args: { id: v.id("messages") },
  handler: async (ctx, { id }) => {
    const message = await ctx.db.get(id);
    if (!message) throw new ConvexError("Message not found");
    await ctx.db.patch(id, { likes: ((message.likes as number) ?? 0) + 1 });
  },
});

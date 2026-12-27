import { anyApi, getAuthUserId, internalMutation, internalQuery, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

// What an app's functions do besides reading and writing documents, for kinds.ts to measure.

const signedIn = async (ctx: any) => {
  const owner = await getAuthUserId(ctx);
  if (!owner) throw new OneBaseError("Sign in first.");
  return owner;
};

/** The caller's own documents. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const owner = await signedIn(ctx);
    return await ctx.db.query("items").withIndex("by_owner", (q) => q.eq("owner", owner)).take(10);
  },
});
/** One of them. */
export const seen = query({
  args: { id: v.id("items") },
  handler: async (ctx, { id }) => {
    const owner = await signedIn(ctx);
    const item = await ctx.db.get(id);
    return item?.owner === owner ? item : null;
  },
});
export const addMine = mutation({
  args: { title: v.string() },
  handler: async (ctx, { title }) => await ctx.db.insert("items", { owner: await signedIn(ctx), title, at: Date.now() }),
});
export const editMine = mutation({
  args: { id: v.id("items"), title: v.string() },
  handler: async (ctx, { id, title }) => {
    const owner = await signedIn(ctx);
    const item = await ctx.db.get(id);
    if (item?.owner !== owner) throw new OneBaseError("That isn't yours.");
    await ctx.db.patch(id, { title });
  },
});

/** Only the clock. */
export const touch = mutation({ args: { id: v.id("items") }, handler: async (ctx, { id }) => void (await ctx.db.patch(id, { at: Date.now() })) });
export const age = query({
  args: { id: v.id("items") },
  handler: async (ctx, { id }) => {
    const item = await ctx.db.get(id);
    return item && Date.now() - item.at;
  },
});

/** A document, and something to do for later. */
export const remind = mutation({
  args: { title: v.string() },
  handler: async (ctx, { title }) => {
    const id = await ctx.db.insert("reminders", { title });
    await ctx.scheduler.runAfter(3_600_000, anyApi.ctx.due, { id });
    return id;
  },
});
export const due = internalMutation({ args: { id: v.id("reminders") }, handler: async (ctx, { id }) => await ctx.db.delete(id) });

export const uploads = mutation({ args: {}, handler: async (ctx) => await ctx.storage.generateUploadUrl() });
export const illustrate = mutation({ args: { id: v.id("items"), image: v.id("_storage") }, handler: async (ctx, args) => await ctx.db.patch(args.id, { image: args.image }) });
/** A document with the address of its picture. */
export const picture = query({
  args: { id: v.id("items") },
  handler: async (ctx, { id }) => {
    const item = await ctx.db.get(id);
    return item && { ...item, url: item.image ? await ctx.storage.getUrl(item.image) : null };
  },
});

/** Functions that call another. */
export const one = internalQuery({ args: { id: v.id("items") }, handler: async (ctx, { id }) => await ctx.db.get(id) });
export const asks = query({ args: { id: v.id("items") }, handler: async (ctx, { id }) => await ctx.runQuery(anyApi.ctx.one, { id }) });
export const rename = internalMutation({ args: { id: v.id("items"), title: v.string() }, handler: async (ctx, { id, title }) => void (await ctx.db.patch(id, { title })) });
export const tells = mutation({ args: { id: v.id("items"), title: v.string() }, handler: async (ctx, args) => void (await ctx.runMutation(anyApi.ctx.rename, args)) });

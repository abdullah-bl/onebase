import { anyApi, action, internalMutation, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const VERSION = "STAMP-two";

export const version = query({ args: {}, handler: async () => VERSION });
/** Every result depends on the data and on the code. */
export const latest = query({
  args: {},
  handler: async (ctx: any) => `${VERSION}: ${(await ctx.db.query("notes").withIndex("by_n").order("desc").first())?.text}`,
});
export const count = query({ args: { group: v.string() }, handler: async (ctx: any, { group }: any) => (await ctx.db.query("notes").collect()).filter((d: any) => d.text.startsWith(group)).length });
export const texts = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((d: any) => d.text) });
/** Longer than a query may hold up the others. */
export const slow = query({
  args: { ms: v.number() },
  handler: async (ctx: any, { ms }: any) => {
    await ctx.db.query("notes").first();
    for (const end = Date.now() + ms; Date.now() < end; );
    return VERSION;
  },
});
export const add = mutation({
  args: { text: v.string(), n: v.number() },
  handler: async (ctx: any, doc: any) => {
    await ctx.db.insert("notes", doc);
    return VERSION;
  },
});
/** Goes on for a while, and calls others then. */
export const long = action({
  args: { ms: v.number(), text: v.string() },
  handler: async (ctx: any, { ms, text }: any) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await ctx.runMutation(anyApi.notes.add, { text, n: 0 });
    return `${VERSION}, then ${await ctx.runQuery(anyApi.notes.version, {})}`;
  },
});
/** A mutation here, a query in the other app. */
export const turns = mutation({ args: {}, handler: async () => "a mutation" });
export const search = query({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => (await ctx.db.query("notes").withSearchIndex("search_text", (q: any) => q.search("text", text)).collect()).map((d: any) => d.text) });
export const place = mutation({ args: { text: v.string(), vector: v.array(v.number()) }, handler: async (ctx: any, { text, vector }: any) => void (await ctx.db.insert("places", { text, vector })) });
export const near = action({
  args: { vector: v.array(v.number()) },
  handler: async (ctx: any, { vector }: any) => (await ctx.vectorSearch("places", "by_vector", { vector, limit: 3 })).map((h: any) => Math.round(h._score * 1000)),
});
export const limited = mutation({ args: {}, handler: async (ctx: any) => (await ctx.components.limiter.limit({ name: "posts", key: "a" })).ok });
export const later = mutation({ args: { ms: v.number() }, handler: async (ctx: any, { ms }: any) => void (await ctx.scheduler.runAfter(ms, anyApi.notes.tick, {})) });
export const tick = internalMutation({ args: {}, handler: async (ctx: any) => void (await ctx.db.insert("ticks", { by: VERSION })) });
export const ticked = query({ args: { by: v.string() }, handler: async (ctx: any, { by }: any) => !!(await ctx.db.query("ticks").withIndex("by_by", (q: any) => q.eq("by", by)).first()) });

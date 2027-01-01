import { mutation, query } from "onebase/server";
import { v } from "onebase/values";

const find = (ctx: any, name: string) => ctx.db.query("texts").withIndex("by_name", (q: any) => q.eq("name", name)).unique();
export const set = mutation({
  args: { name: v.string(), json: v.string() },
  handler: async (ctx: any, { name, json }: any) => {
    const doc = await find(ctx, name);
    if (doc) await ctx.db.patch(doc._id, { json });
    else await ctx.db.insert("texts", { name, json });
  },
});
/** Whatever was set: any result at all. "!" is an error. */
export const get = query({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const json = (await find(ctx, name))?.json ?? "null";
    if (json === "!") throw new Error("no result");
    return JSON.parse(json);
  },
});
/** The same for everyone, until who's asking matters. */
export const mine = query({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const value = JSON.parse((await find(ctx, name))?.json ?? "null");
    return value?.personal ? { ...value, me: (await ctx.auth.getUserIdentity())?.subject ?? null } : value;
  },
});
/** Ten lists in one, as a document has to be smaller than some results are. */
export const many = query({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const rows = [];
    for (let i = 0; i < 10; i++) rows.push(...JSON.parse((await find(ctx, `${name}${i}`))?.json ?? "[]"));
    return { rows };
  },
});

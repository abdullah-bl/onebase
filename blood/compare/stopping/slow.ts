import { action, anyApi, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const slow = (anyApi as any).slow, wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const args = { text: v.string(), ms: v.number() };

export const add = mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }) => void (await ctx.db.insert("notes", { text })) });
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((n: any) => n.text) });
export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).length });

export const writes = mutation({ args, handler: async (ctx: any, { text, ms }) => (await ctx.db.insert("notes", { text }), await wait(ms), text) });
export const acts = action({ args, handler: async (ctx: any, { text, ms }) => (await wait(ms), await ctx.runMutation(slow.add, { text }), text) });
/** Something for later: a mutation, or an action that takes `ms`. */
export const plans = mutation({
  args: { ...args, after: v.number(), action: v.boolean() },
  handler: async (ctx: any, a) => void (await ctx.scheduler.runAfter(a.after, a.action ? slow.starts : slow.add, a.action ? { text: a.text, ms: a.ms } : { text: a.text })),
});
export const starts = action({ args, handler: async (ctx: any, { text, ms }) => (await ctx.runMutation(slow.add, { text: `${text} began` }), await wait(ms), await ctx.runMutation(slow.add, { text: `${text} ended` })) });

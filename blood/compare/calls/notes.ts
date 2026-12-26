// For compare/calls.ts.
import { mutation, OneBaseError, query } from "onebase/server";
import { v } from "onebase/values";

export const add = mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => void (await ctx.db.insert("notes", { text })) });
export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).length });
export const says = query({ args: { n: v.number() }, handler: async (_ctx: any, { n }: any) => (console.log("said", n), console.warn({ n }), n) });
export const refuses = query({ args: { n: v.number() }, handler: async (_ctx: any, { n }: any) => { throw new OneBaseError(`No ${n}`); } });
export const breaks = query({ args: { n: v.number() }, handler: async (_ctx: any, { n }: any) => { throw new Error(`Broken ${n}`); } });
export const takesLong = query({ args: { n: v.number() }, handler: async () => { for (const until = Date.now() + 300; Date.now() < until; ); return "done"; } });
export const shouldBeQuick = query({ args: { n: v.number() }, expectedMs: 20, handler: async () => { for (const until = Date.now() + 40; Date.now() < until; ); return "done"; } });
export const who = query({ args: {}, handler: async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null });

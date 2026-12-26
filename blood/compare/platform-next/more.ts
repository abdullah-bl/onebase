import { query } from "onebase/server";
import { v } from "onebase/values";
export const byText = query({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => (await ctx.db.query("notes").withIndex("by_text", (q: any) => q.eq("text", text)).collect()).length });
export const search = query({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => (await ctx.db.query("notes").withSearchIndex("search_text", (q: any) => q.search("text", text)).collect()).map((n: any) => n.text) });

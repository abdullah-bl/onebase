import { action, anyApi, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const work = (anyApi as any).work, wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const args = { ms: v.number() };
function compute(ms: number) {
  for (const end = performance.now() + ms; performance.now() < end; );
  return `computed for ${ms} ms`;
}

export const add = mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }) => void (await ctx.db.insert("notes", { text })) });
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((n: any) => n.text) });

export const asks = query({ args, handler: async (ctx: any, { ms }) => (await ctx.db.query("notes").first(), compute(ms)) });
/** Asks the database over and over. */
export const reads = query({
  args,
  handler: async (ctx: any, { ms }) => {
    for (const end = performance.now() + ms; performance.now() < end; ) await ctx.db.query("notes").first();
    return `read for ${ms} ms`;
  },
});
export const writes = mutation({ args, handler: async (ctx: any, { ms }) => (await ctx.db.insert("notes", { text: `computes ${ms}` }), compute(ms)) });
export const waits = mutation({ args, handler: async (ctx: any, { ms }) => (await ctx.db.insert("notes", { text: `waits ${ms}` }), await wait(ms), `waited for ${ms} ms`) });
export const acts = action({ args, handler: async (_: any, { ms }) => compute(ms) });
export const rests = action({ args, handler: async (_: any, { ms }) => (await wait(ms), `waited for ${ms} ms`) });
/** Calls one of the others, and says how that went. */
export const calls = action({
  args: { name: v.string(), query: v.boolean(), ms: v.number() },
  handler: async (ctx: any, { name, query, ms }) => (query ? ctx.runQuery : ctx.runMutation)(work[name], { ms }).then((said: string) => `said: ${said}`, (err: Error) => `failed: ${err.message}`),
});

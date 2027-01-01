import { anyApi, internalMutation, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { counts } = anyApi as any;
export const make = mutation({ args: { many: v.number() }, handler: async (ctx: any, { many }) => Promise.all(Array.from({ length: many }, () => ctx.db.insert("counts", { n: 0 }))) });
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("counts").collect()).filter((d: any) => d.n >= 0).map((d: any) => d.n) });

/** Changes what others change too, and fails. `then`: what it asks after that, and whether it waits for the answer. */
export const inner = internalMutation({
  args: { shared: v.id("counts"), by: v.string(), then: v.string() },
  handler: async (ctx: any, { shared, by, then }) => {
    await ctx.db.patch(shared, { by });
    // More than the Blood server keeps to itself until the transaction is saved.
    if (then.startsWith("writes much")) for (let i = 0; i < 3; i++) await ctx.db.insert("counts", { n: -1, by: "x".repeat(400_000) });
    if (then === "reads") await ctx.db.query("counts").first();
    if (then === "asks") void ctx.db.query("counts").first().catch(() => {});
    // Until the database has answered, and nobody here has asked for that.
    if (then === "writes much and computes") for (const until = Date.now() + 25; Date.now() < until; );
    throw new Error("On purpose");
  },
});
/** Counts one up, whatever becomes of the other. */
export const bump = mutation({
  args: { id: v.id("counts"), shared: v.id("counts"), by: v.string(), then: v.string() },
  handler: async (ctx: any, { id, ...rest }) => {
    const doc = await ctx.db.get(id);
    await ctx.db.patch(id, { n: doc.n + 1 });
    await ctx.runMutation(counts.inner, rest).catch(() => {});
    return doc.n + 1;
  },
});
/** Counts one up, and leaves something to be done that never ends. */
export const leaves = mutation({
  args: { id: v.id("counts") },
  handler: async (ctx: any, { id }) => {
    await ctx.db.patch(id, { n: (await ctx.db.get(id)).n + 1 });
    void Promise.resolve().then(() => {}).then(() => { for (;;); });
  },
});
/** For good. */
export const touch = mutation({ args: { id: v.id("counts"), by: v.string() }, handler: async (ctx: any, { id, by }) => ctx.db.patch(id, { by }) });
/** What every server does to the same document. */
export const count = mutation({ args: { id: v.id("counts") }, handler: async (ctx: any, { id }) => ctx.db.patch(id, { n: (await ctx.db.get(id)).n + 1 }) });

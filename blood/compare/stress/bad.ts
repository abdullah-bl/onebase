import { action, mutation, query } from "onebase/server";
import { v } from "onebase/values";

/** Never ends. */
export const spin = query({ args: { n: v.number() }, handler: async () => { for (;;); } });
export const spinWriting = mutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("channels", { name: "never" }); for (;;); } });
/** Wants all the memory there is. */
export const eat = query({ args: { n: v.number() }, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(1000).fill(all.length)); } });
export const eatWaiting = action({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) { all.push(new Array(100_000).fill(1)); if (all.length % 50 === 0) await new Promise((r) => setTimeout(r, 1)); } } });
/** A result of `size` characters, another for every `n`. */
export const large = query({ args: { n: v.number(), size: v.number() }, handler: async (_ctx: any, { n, size }: any) => `${n}:`.padEnd(size, "x") });
export const never = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("channels").collect()).filter((c: any) => c.name === "never").length });
/** As spin and eat, but before the first `await`, in every kind of function. */
export const spinFirst = action({ args: {}, handler: async () => { for (;;); } });
export const spinWritingFirst = mutation({ args: {}, handler: async () => { for (;;); } });
export const eatFirst = action({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(100_000).fill(1)); } });
export const eatWritingFirst = mutation({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(100_000).fill(1)); } });

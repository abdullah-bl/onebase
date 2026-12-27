import { action, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

/** Never ends. */
export const spin = query({ args: { n: v.number() }, handler: async () => { for (;;); } });
export const spinWriting = mutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("channels", { name: "never" }); for (;;); } });
/** Wants all the memory there is. */
export const eat = query({ args: { n: v.number() }, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(1000).fill(all.length)); } });
export const eatWaiting = action({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) { all.push(new Array(100_000).fill(1)); if (all.length % 50 === 0) await new Promise((r) => setTimeout(r, 1)); } } });
/** A result of `size` characters, another for every `n`. */
export const large = query({ args: { n: v.number(), size: v.number() }, handler: async (_ctx: any, { n, size }: any) => `${n}:`.padEnd(size, "x") });
/** The same from the other kinds of functions, and as an error. */
export const largeWrite = mutation({ args: { size: v.number(), channel: v.string() }, handler: async (ctx: any, { size, channel }: any) => { await ctx.db.insert("channels", { name: channel }); return "ü".repeat(size); } });
export const largeAction = action({ args: { size: v.number() }, handler: async (_ctx: any, { size }: any) => ["\"\\\n", "x".repeat(size)] });
export const largeError = query({ args: { size: v.number() }, handler: async (_ctx: any, { size }: any) => { throw new OneBaseError({ why: "x".repeat(size) } as any); } });
/** Every channel's name, `times` over. */
export const names = query({ args: { times: v.number() }, handler: async (ctx: any, { times }: any) => (await ctx.db.query("channels").collect()).map((c: any) => c.name.repeat(times)) });
export const never = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("channels").collect()).filter((c: any) => c.name === "never").length });
/** As spin and eat, but before the first `await`, in every kind of function. */
export const spinFirst = action({ args: {}, handler: async () => { for (;;); } });
export const spinWritingFirst = mutation({ args: {}, handler: async () => { for (;;); } });
export const eatFirst = action({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(100_000).fill(1)); } });
export const eatWritingFirst = mutation({ args: {}, handler: async () => { const all: unknown[] = []; for (;;) all.push(new Array(100_000).fill(1)); } });

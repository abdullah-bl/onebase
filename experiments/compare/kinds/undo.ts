import { anyApi, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

// For undo.ts: mutations that go wrong in every way, among others that don't.

const writes = async (ctx: any, call: number, parts: number, from = 0) => {
  for (let part = from; part < from + parts; part++) await ctx.db.insert("entries", { call, part, text: `${call}:${part} `.repeat(5) });
};

/** Counts itself, writes `parts` documents, and ends as `how` says. Returns its number among those that were saved. */
export const some = mutation({
  args: { call: v.number(), parts: v.number(), how: v.string() },
  handler: async (ctx, { call, parts, how }) => {
    if (how === "refused") throw new OneBaseError("refused");
    const counter = (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", "calls")).unique())!;
    if (how === "read") throw new OneBaseError("read");
    const n = counter.n + 1;
    await ctx.db.patch(counter._id, { n });
    await writes(ctx, call, parts);
    if (how === "failed") throw new OneBaseError("failed");
    if (how === "broken") (null as any).x;
    if (how === "wrong") await ctx.db.insert("entries", { call, part: "none", text: "" } as any);
    if (how === "nested") await ctx.runMutation(anyApi.undo.inner, { call, fail: false });
    if (how === "inner") await ctx.runMutation(anyApi.undo.inner, { call, fail: true });
    if (how === "caught") await ctx.runMutation(anyApi.undo.inner, { call, fail: true }).catch(() => {});
    if (how === "unawaited") void ctx.db.insert("entries", { call, part: 200, text: "" });
    if (how === "deleted") {
      const mine = await ctx.db.query("entries").withIndex("by_call", (q) => q.eq("call", call)).collect();
      await ctx.db.delete(mine[0]!._id);
      await ctx.db.patch(mine[1]!._id, { text: "patched" });
      throw new OneBaseError("deleted");
    }
    if (how === "endless") for (;;);
    if (how === "greedy") for (const all: unknown[] = []; ; ) all.push(new Array(100_000).fill(0));
    return n;
  },
});

export const inner = mutation({
  args: { call: v.number(), fail: v.boolean() },
  handler: async (ctx, { call, fail }) => {
    await writes(ctx, call, 2, 100);
    if (fail) throw new OneBaseError("inner");
  },
});

export const start = mutation({ args: {}, handler: async (ctx) => void (await ctx.db.insert("counters", { name: "calls", n: 0 })) });
export const counted = query({ args: {}, handler: async (ctx) => (await ctx.db.query("counters").collect())[0]!.n });
export const parts = query({
  args: { from: v.number() },
  handler: async (ctx, { from }) => (await ctx.db.query("entries").withIndex("by_call", (q) => q.gte("call", from)).take(5000)).map(({ call, part }) => [call, part]),
});

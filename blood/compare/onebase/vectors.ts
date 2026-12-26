import { v } from "onebase/values";
import { action, mutation } from "./_generated/server";

/** A made-up vector that is the same every time for the same seed. */
export function makeVector(seed: number): number[] {
  let a = seed | 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const vector = Array.from({ length: 1536 }, () => Math.fround(next()));
  let norm = 0;
  for (const x of vector) norm += x * x;
  norm = Math.sqrt(norm);
  return vector.map((x) => Math.fround(x / norm));
}

export const add = mutation({
  args: { start: v.number(), n: v.number() },
  handler: async (ctx, { start, n }) => {
    const ids: string[] = [];
    for (let i = start; i < start + n; i++) ids.push(await ctx.db.insert("embeddings", { idx: i, kind: i % 2 === 0 ? "even" : "odd", embedding: makeVector(i) }));
    return ids;
  },
});

export const search = action({
  args: { seed: v.number(), limit: v.number(), kind: v.optional(v.string()) },
  handler: async (ctx, { seed, limit, kind }) =>
    await ctx.vectorSearch("embeddings", "by_embedding", { vector: makeVector(seed), limit, ...(kind !== undefined && { filter: (q) => q.eq("kind", kind) }) }),
});

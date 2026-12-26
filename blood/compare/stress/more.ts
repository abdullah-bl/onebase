import { mutation, query } from "onebase/server";
import { v } from "onebase/values";
import { makeVector } from "./vectors";

export const change = mutation({ args: { id: v.id("embeddings"), seed: v.number(), kind: v.string() }, handler: async (ctx: any, { id, seed, kind }: any) => void (await ctx.db.patch(id, { embedding: makeVector(seed), kind, idx: seed })) });
export const remove = mutation({ args: { id: v.id("embeddings") }, handler: async (ctx: any, { id }: any) => void (await ctx.db.delete(id)) });
/** Every document's id, seed and kind: what a search should be finding. */
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("embeddings").collect()).map((d: any) => [d._id, d.idx, d.kind]) });

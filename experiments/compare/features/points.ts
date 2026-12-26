import { action, mutation } from "onebase/server";
import { v } from "onebase/values";

export const put = mutation({ args: { points: v.array(v.any()) }, handler: async (ctx, { points }) => { const ids = []; for (const p of points) ids.push(await ctx.db.insert("points", p)); return ids; } });
export const move = mutation({ args: { id: v.string(), at: v.any() }, handler: async (ctx, { id, at }) => await ctx.db.patch(id as any, { at }) });
export const remove = mutation({ args: { id: v.string() }, handler: async (ctx, { id }) => await ctx.db.delete(id as any) });
export const near = action({
  args: { vector: v.array(v.number()), limit: v.optional(v.number()), filter: v.optional(v.array(v.any())) },
  handler: async (ctx, { vector, limit, filter }) =>
    await (ctx as any).vectorSearch("points", "by_at", {
      vector,
      ...(limit !== undefined && { limit }),
      ...(filter && { filter: (q: any) => { const build = (e: any): any => (e[0] === "or" ? q.or(...e.slice(1).map(build)) : q.eq(e[1], e[2])); return build(filter); } }),
    }),
});

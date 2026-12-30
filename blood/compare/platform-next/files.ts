import { action, mutation, query } from "onebase/server";
import { v } from "onebase/values";

export const uploadUrl = mutation({ args: {}, handler: async (ctx: any) => await ctx.storage.generateUploadUrl() });
export const url = query({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => await ctx.storage.getUrl(id) });
export const info = query({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const m = await ctx.db.system?.get?.(id).catch(() => null) ?? await ctx.storage.getMetadata(id); return m && [m.size, m.contentType, m.sha256]; } });
export const remove = mutation({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => void (await ctx.storage.delete(id)) });
export const store = action({
  args: { text: v.string() },
  handler: async (ctx: any, { text }: any) => {
    const id = await ctx.storage.store(new Blob([text], { type: "text/plain" }));
    return [id, await (await ctx.storage.get(id)).text()];
  },
});

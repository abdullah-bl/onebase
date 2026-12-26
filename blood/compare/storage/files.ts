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
export const directUrl = mutation({ args: { contentType: v.optional(v.string()) }, handler: async (ctx: any, { contentType }: any) => await ctx.storage.generateUploadUrl({ direct: true, contentType }) });
export const confirm = mutation({ args: { id: v.any(), options: v.optional(v.any()) }, handler: async (ctx: any, { id, options }: any) => { const m = await ctx.storage.confirmUpload(id, options); return [m.size, m.contentType, m.sha256]; } });
export const read = action({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const file = await ctx.storage.get(id); return file && [await file.text(), await file.slice(2, 5).text(), await new Response(file.stream()).text()]; } });
export const hash = action({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const file = await ctx.storage.get(id); return [file.size, file.type, new Bun.CryptoHasher("sha256").update(await file.arrayBuffer()).digest("hex")]; } });
export const ping = query({ args: {}, handler: async () => "pong" });
export const note = mutation({ args: { what: v.string() }, handler: async (ctx: any, { what }: any) => void (await ctx.db.insert("log", { what })) });

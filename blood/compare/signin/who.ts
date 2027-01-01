import { mutation, query } from "onebase/server";
import { v } from "onebase/values";

const who = async (ctx: any) => {
  const user = await ctx.auth.getUserIdentity();
  return user && { name: user.email ?? user.subject, role: user.role ?? null };
};
export const live = query({ args: {}, handler: who });
export const me = mutation({ args: {}, handler: who });
/** Whether the outside provider can't be reached. */
export const down = mutation({
  args: { on: v.boolean() },
  handler: async (ctx: any, { on }: any) => {
    for (const doc of await ctx.db.query("down").collect()) await ctx.db.delete(doc._id);
    if (on) await ctx.db.insert("down", { since: 0 });
  },
});

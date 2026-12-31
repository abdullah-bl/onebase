import { anyApi, internalMutation, internalQuery, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { docs } = anyApi as any;
/** JSON has none of these. */
const NAMED: Record<string, unknown> = { missing: undefined, nan: NaN, endless: Infinity, minus0: -0 };
const valueOf = (x: any) => (x && typeof x === "object" && "$" in x ? NAMED[x.$] : x);

function build(ctx: any, { table, index, range, order, filter }: any) {
  let q = ctx.db.query(table);
  if (index) q = q.withIndex(index, (r: any) => range.reduce((r: any, [op, field, value]: any) => r[op](field, valueOf(value)), r));
  if (order) q = q.order(order);
  if (filter) q = q.filter((f: any) => f.or(...filter.map(([op, field, value]: any) => f[op](f.field(field), value))));
  return q;
}
async function look(ctx: any, plan: any): Promise<unknown> {
  const q = build(ctx, plan);
  switch (plan.end) {
    case "first": return q.first();
    case "take": return q.take(plan.n);
    case "page": return q.paginate(plan.page);
    case "collect": return q.collect();
    case "each": {
      const found = [];
      for await (const doc of q) if (found.push(doc) === plan.n) break;
      return found;
    }
    // What the second one reads depends on what the first one finds.
    case "then": {
      const doc = await q.first();
      return [doc, doc && typeof doc.a !== "object" ? await ctx.db.query(plan.table).withIndex("by_a", (r: any) => r.eq("a", doc.a).gt("_creationTime", doc._creationTime)).take(2) : null, await ctx.db.query("plain").order("desc").first()];
    }
    // More parts of an index than are kept of one call.
    case "many": {
      const found = [];
      for (let i = 0; i < 250; i++) found.push(await ctx.db.query(plan.table).withIndex("by_a_b", (r: any) => r.eq("a", i % 5).gt("b", i / 50)).first());
      return found;
    }
    case "inside": return [await ctx.runQuery(docs.inside, { plan: { ...plan, end: "take" } }), await ctx.runQuery(docs.inside, { plan: { ...plan, end: "first", table: "plain" } })];
  }
}
export const inside = internalQuery({ args: { plan: v.any() }, handler: (ctx: any, { plan }: any) => look(ctx, plan) });

const args = { plan: v.any(), nonce: v.optional(v.number()) };
export const read = query({ args, handler: (ctx: any, { plan }: any) => look(ctx, plan) });
/** Answers something else each time it runs, so whoever follows it knows how often that was. */
export const counted = query({ args, handler: async (ctx: any, { plan }: any) => ({ run: Math.random(), value: await look(ctx, plan) }) });

// As most people write them.
const newest = { a: v.any(), page: v.any() };
export const older = query({ args: { ...newest, nonce: v.optional(v.number()) }, handler: async (ctx: any, { a, page }: any) => ({ run: Math.random(), value: await ctx.db.query("plain").withIndex("by_a", (q: any) => q.eq("a", a)).order("desc").paginate(page) }) });
export const between = query({ args: { a: v.any(), from: v.any(), to: v.any(), nonce: v.optional(v.number()) }, handler: async (ctx: any, { a, from, to }: any) => ({ run: Math.random(), value: await ctx.db.query("plain").withIndex("by_a_b", (q: any) => q.eq("a", a).gte("b", from).lt("b", to)).collect() }) });

export const ids = query({ args: { table: v.string() }, handler: async (ctx: any, { table }: any) => (await ctx.db.query(table).collect()).map((d: any) => d._id) });

async function change(ctx: any, { steps, way }: any) {
  for (const [what, ...rest] of steps) {
    if (what === "insert") await ctx.db.insert(rest[0], rest[1]);
    else if (what === "delete") await ctx.db.delete(rest[0]).catch(() => {}); // it may be gone
    else if (await ctx.db.get(rest[0])) await ctx.db[what](rest[0], rest[1]);
  }
  if (way === "fails") throw new Error("On purpose");
}
export const steps = internalMutation({ args: { steps: v.any(), way: v.optional(v.string()) }, handler: change });
export const write = mutation({
  args: { steps: v.any(), way: v.optional(v.string()) },
  handler: async (ctx: any, { steps, way }: any) => {
    const half = steps.length >> 1, [some, others] = [steps.slice(0, half), steps.slice(half)];
    if (way === "scheduled") return void (await ctx.scheduler.runAfter(0, docs.steps, { steps }));
    if (way !== "nested" && way !== "caught") return change(ctx, { steps });
    await change(ctx, { steps: some });
    await ctx.runMutation(docs.steps, { steps: others, ...(way === "caught" && { way: "fails" }) }).catch(() => {});
  },
});

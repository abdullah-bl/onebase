// Runs what it's told, side by side: each chain is a list of steps, one after another.
import { action, anyApi, internalMutation, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { chains } = anyApi as any;
type Step = [what: string, ...more: any[]];
/** The ctx of the last function that another one called: some of these go on with it. */
let left: any = null;
/** A function said in one of the ways there are. */
const named = (name: string, how = 0) => (how ? `chains:${name}` : chains[name]);

async function step(ctx: any, [what, ...more]: Step): Promise<unknown> {
  const { db } = ctx;
  switch (what) {
    case "insert": return typeof (await db.insert("docs", more[0]));
    case "get": { const d = await db.get(more[0]); return d && [d.n, d.a, d.b]; }
    case "patch": return await db.patch(more[0], more[1]);
    case "replace": return await db.replace(more[0], more[1]);
    case "delete": return await db.delete(more[0]);
    case "add": { const d = await db.get(more[0]); return await db.patch(more[0], { n: (d?.n ?? 0) + more[1] }); }
    case "list": return (await db.query("docs").collect()).map((d: any) => [d.name, d.n, d.a, d.b]);
    case "named": return (await db.query("docs").withIndex("by_name", (q: any) => q.eq("name", more[0])).collect()).length;
    case "tick": for (let i = 0; i < more[0]; i++) await null; return "ticked";
    case "fail": throw new Error(more[0]);
    case "within": return await ctx.runMutation(named("run", more[3]), { chains: more[0], fail: more[1], inside: true, ...(more[2] && { behind: more[2] }) });
    case "asked": return (await ctx.runQuery(chains.count, {})) as number;
    case "asks": return await ctx.runQuery(named("look", more[3]), { chains: more[0], fail: more[1], inside: true, ...(more[2] && { behind: more[2] }) });
    case "left": return left && (await step(left, more[0]));
    case "who": return (await ctx.auth.getUserIdentity())?.email ?? null;
    case "url": return (await ctx.storage.getUrl(more[0]))?.replace(/^http:..[^/]*/, "") ?? null;
    case "clock": return [typeof Date.now(), typeof Math.random()];
    case "later": return typeof (await ctx.scheduler.runAfter(1e9 + more[0], chains.later, { what: more[1] }));
    // What the engine leaves to onebase's own code.
    case "about": return await ctx.storage.getMetadata(more[0]);
    case "limit": return (await ctx.components.limiter.limit({ name: "posts", key: more[0] })).ok;
  }
}

async function follow(ctx: any, trace: unknown[], n: number, steps: Step[]) {
  for (const [i, s] of steps.entries()) {
    try {
      trace.push([n, i, s[0], (await step(ctx, s)) ?? null]);
    } catch (err: any) {
      trace.push([n, i, s[0], `threw ${err.message}`]);
    }
  }
}

/** `behind`: chains nobody waits for. */
const args = { chains: v.any(), behind: v.optional(v.any()), fail: v.optional(v.boolean()), inside: v.optional(v.boolean()) };
async function handler(ctx: any, args: any) {
  const trace: unknown[] = [];
  left = args.inside ? ctx : null;
  (args.behind ?? []).forEach((steps: Step[], i: number) => void follow(ctx, trace, -1 - i, steps));
  await Promise.all(args.chains.map((steps: Step[], i: number) => follow(ctx, trace, i, steps)));
  if (args.fail) throw new Error("told to");
  // What's done to a query's answer later on, onebase still sends for some rounds. Blood's server has written it down by then.
  return args.inside || ctx.runMutation ? trace : structuredClone(trace);
}
export const run = mutation({ args, handler });
/** The same for chains that only read. */
export const look = query({ args, handler });
export const later = internalMutation({ args: { what: v.string() }, handler: async () => {} });
export const upload = mutation({ args: {}, handler: async (ctx: any) => await ctx.storage.generateUploadUrl() });
export const viaAction = action({ handler: async (ctx: any, args: any) => await ctx.runMutation(chains.run, args) });
export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("docs").collect()).length });
/** Everything there is, without what differs between servers. */
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("docs").collect()).map(({ _id, _creationTime, ...d }: any) => d) });
export const seed = mutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => await Promise.all(Array.from({ length: n }, (_, i) => ctx.db.insert("docs", { name: `d${i}`, n: 0 }))) });
export const one = query({ args: { id: v.any() }, handler: async (ctx: any, { id }: any) => { const d = await ctx.db.get(id); return d && [d.name, d.n, d.a, d.b]; } });
export const clear = mutation({ args: {}, handler: async (ctx: any) => { for (const table of ["docs", "loose"]) for (const d of await ctx.db.query(table).collect()) await ctx.db.delete(d._id); } });

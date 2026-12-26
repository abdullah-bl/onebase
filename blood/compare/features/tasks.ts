import { action, anyApi, internalMutation, internalQuery, mutation, paginationOptsValidator, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

const api = anyApi;

/** Any query, built from steps in the arguments: [["withIndex", "by_project", [["eq", "project", "a"]]], ["order", "desc"], ["take", 3]]. */
export const read = query({
  args: { table: v.string(), steps: v.array(v.any()) },
  handler: async (ctx, { table, steps }) => {
    let q: any = ctx.db.query(table as any);
    for (const [method, ...args] of steps) {
      if (method === "withIndex" || method === "withSearchIndex") {
        q = q[method](args[0], (b: any) => (args[1] ?? []).reduce((b: any, [op, ...rest]: any) => b[op](...rest), b));
      } else if (method === "filter") {
        const build = (b: any, e: any): any => (Array.isArray(e) ? b[e[0]](...e.slice(1).map((x: any) => build(b, x))) : e);
        q = q.filter((b: any) => build(b, args[0]));
      } else q = q[method](...args);
    }
    return await q;
  },
});

export const add = mutation({ args: { tasks: v.array(v.any()) }, handler: async (ctx, { tasks }) => await Promise.all(tasks.map((t) => ctx.db.insert("tasks", t))) });
export const change = mutation({
  args: { how: v.string(), id: v.string(), value: v.optional(v.any()) },
  handler: async (ctx, { how, id, value }) => {
    await (ctx.db as any)[how](id, ...(value === undefined ? [] : [value]));
    return await ctx.db.get(id as any);
  },
});
export const get = query({ args: { id: v.string() }, handler: async (ctx, { id }) => [await ctx.db.get(id as any), ctx.db.normalizeId("tasks", id)] });
export const page = query({
  args: { paginationOpts: paginationOptsValidator, project: v.string() },
  handler: (ctx, { paginationOpts, project }) => ctx.db.query("tasks").withIndex("by_project", (q: any) => q.eq("project", project)).order("desc").paginate(paginationOpts),
});
export const iterate = query({
  args: {},
  handler: async (ctx) => {
    const titles: string[] = [];
    for await (const t of ctx.db.query("tasks")) titles.push((t as any).title);
    return titles;
  },
});

export const wrongReturn = query({ args: {}, returns: v.number(), handler: async () => "text" as any });
export const crashes = query({ args: {}, handler: async () => (null as any).x });
export const richError = mutation({ args: {}, handler: async () => { throw new OneBaseError({ code: 7, why: "said \"no\"" }); } });
export const strange = query({ args: {}, handler: async () => ({ a: undefined, b: null, c: "\u2028 \ud83e\ude78 \u0000", d: 1e21, e: -0, f: [undefined] }) });
export const nothing = query({ args: {}, handler: async () => {} });
export const date = mutation({ args: {}, handler: async (ctx) => await ctx.db.insert("tasks", { project: new Date() } as any) });
export const fetches = query({ args: {}, handler: async () => await fetch("http://localhost") });

export const hidden = internalQuery({ args: { project: v.string() }, handler: async (ctx, { project }) => (await ctx.db.query("tasks").withIndex("by_project", (q: any) => q.eq("project", project)).collect()).length });
export const hiddenAdd = internalMutation({
  args: { title: v.string(), fail: v.boolean() },
  handler: async (ctx, { title, fail }) => {
    await ctx.db.insert("tasks", { project: "nested", status: "open", title });
    if (fail) throw new OneBaseError("nested failure");
    return title;
  },
});
/** Of two nested mutations one fails: its write is undone, the rest stays. */
export const nested = mutation({
  args: {},
  handler: async (ctx) => {
    const before = await ctx.runQuery(api.tasks.hidden, { project: "nested" });
    const kept = await ctx.runMutation(api.tasks.hiddenAdd, { title: "kept", fail: false });
    const failed = await ctx.runMutation(api.tasks.hiddenAdd, { title: "undone", fail: true }).catch((e: any) => [e instanceof OneBaseError, e.message]);
    return { before, kept, failed, after: await ctx.runQuery(api.tasks.hidden, { project: "nested" }) };
  },
});
/** A mutation that fails after writing leaves nothing. */
export const halfway = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("tasks", { project: "halfway", status: "open", title: "x" }); throw new OneBaseError("changed my mind"); } });
/** Nobody waits for the write. */
export const careless = mutation({ args: {}, handler: async (ctx) => { void ctx.db.insert("tasks", { project: "careless", status: "open", title: "x" }); return "done"; } });

export const act = action({
  args: {},
  handler: async (ctx) => {
    const before = await ctx.runQuery(api.tasks.hidden, { project: "nested" });
    const [a, b] = await Promise.all([ctx.runMutation(api.tasks.hiddenAdd, { title: "from an action", fail: false }), ctx.runAction(api.tasks.inner, { n: 20 })]);
    const failed = await ctx.runMutation(api.tasks.hiddenAdd, { title: "undone", fail: true }).catch((e: any) => [e instanceof OneBaseError, e.message, e.data]);
    const bad = await ctx.runQuery(api.tasks.hidden, { project: 1 } as any).catch((e: any) => e.message);
    const db = (() => { try { return (ctx as any).db; } catch (e: any) { return e.message; } })();
    return { before, a, b, failed, bad, db, after: await ctx.runQuery(api.tasks.hidden, { project: "nested" }) };
  },
});
export const inner = action({ args: { n: v.number() }, handler: async (_ctx, { n }) => n + 1 });

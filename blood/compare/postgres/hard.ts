import { action, anyApi, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { hard } = anyApi as any;
const find = (ctx: any, name: string) => ctx.db.query("counts").withIndex("by_name", (q: any) => q.eq("name", name)).unique();
const never = () => new Promise(() => {});

export const bump = mutation({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const doc = await find(ctx, name);
    if (doc) await ctx.db.patch(doc._id, { n: doc.n + 1 });
    else await ctx.db.insert("counts", { name, n: 1 });
    return (doc?.n ?? 0) + 1;
  },
});
export const count = query({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => (await find(ctx, name))?.n ?? 0 });
export const put = mutation({ args: { x: v.any() }, handler: async (ctx: any, { x }: any) => (await ctx.db.get(await ctx.db.insert("any", { x }))).x });
/** Keeps its transaction open for a while. */
export const slowly = mutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("any", { x: 1 }); await new Promise((r) => setTimeout(r, 5)); } });
/** What a mutation sees. */
export const sees = mutation({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => (await find(ctx, name))?.n ?? 0 });
/** A document of so many bytes, larger than a request may be: up and back in one transaction, and then what's left of it. */
export const large = mutation({
  args: { bytes: v.number() },
  handler: async (ctx: any, { bytes }: any) => {
    const x = Array.from({ length: Math.ceil(bytes / 10) }, (_, i) => String(i).padStart(10, "0")).join("").slice(0, bytes);
    const doc = await ctx.db.get(await ctx.db.insert("any", { x }));
    return [doc.x.length, doc.x === x];
  },
});

// Several things at once.
export const many = action({
  args: { n: v.number() },
  handler: async (ctx: any, { n }: any) => {
    await Promise.all(Array.from({ length: n }, () => ctx.runMutation(hard.bump, { name: "many" })));
    return await Promise.all(Array.from({ length: n }, () => ctx.runQuery(hard.count, { name: "many" })));
  },
});
export const parallel = query({ args: {}, handler: async (ctx: any) => await Promise.all(["a", "b", "c"].map((name) => find(ctx, name).then((d: any) => d?.n ?? 0))) });
export const failsInParallel = mutation({ args: {}, handler: async (ctx: any) => void (await Promise.all([{ name: "par", n: 1 }, { name: "par" }, { name: "par", n: 2 }].map((d) => ctx.db.insert("counts", d)))) });

/** Postgres refuses a zero character. After that it would answer COMMIT by undoing everything. */
export const caught = mutation({
  args: {},
  handler: async (ctx: any) => {
    await ctx.db.insert("counts", { name: "caught", n: 1 });
    try {
      await ctx.db.insert("any", { x: "a\0b" });
    } catch {}
    return "done";
  },
});

/** The same in a nested mutation, which is undone by itself. What it says has to be what the database said. */
export const caughtNested = mutation({
  args: { name: v.string() },
  handler: async (ctx: any, { name }: any) => {
    const said = await ctx.runMutation(hard.zero, { name }).then(() => "saved", (err: Error) => err.message);
    await ctx.runMutation(hard.bump, { name });
    return said;
  },
});
export const zero = mutation({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => { await ctx.db.insert("counts", { name, n: 100 }); await ctx.db.insert("any", { x: "a\0b" }); } });

// Over the limits: nothing of these is kept.
export const spinInQuery = query({ args: {}, handler: async (ctx: any) => { await find(ctx, "a"); for (;;); } });
export const spinAfterWrite = mutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("counts", { name: "spinAfterWrite", n: 1 }); for (;;); } });
export const hangs = mutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("counts", { name: "hangs", n: 1 }); await never(); } });
export const waits = query({ args: {}, handler: async (ctx: any) => { await find(ctx, "a"); await never(); } });

// Documents as they are, looked into, changed and put in another order.
export const keep = mutation({ args: { docs: v.any() }, handler: async (ctx: any, { docs }: any) => { for (const doc of docs) await ctx.db.insert("odd", doc); } });
export const kept = query({
  args: { group: v.string(), how: v.string() },
  handler: async (ctx: any, { group, how }: any) => {
    const by = (index: string) => ctx.db.query("odd").withIndex(index, (q: any) => q.eq("group", group));
    if (how === "sorted") return await by("by_n").order("desc").collect();
    const docs = await by("by_group").collect();
    if (how === "as they are") return docs;
    if (how === "one") return [await ctx.db.get(docs[0]._id), await by("by_group").first(), Object.keys(docs[0]), "n" in docs[0]];
    return docs.map((d: any) => ({ ...d, more: 1, all: Object.entries(d), text: JSON.stringify(d.x) }));
  },
});

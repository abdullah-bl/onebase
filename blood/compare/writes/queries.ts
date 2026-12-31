// ctx.db.query() in every form, right and wrong.
import { action, anyApi, internalQuery, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { queries } = anyApi as any;
const tried = async (fn: () => unknown) => { try { return (await fn()) ?? null; } catch (err: any) { return `threw ${err.name}: ${err.message}`; } };
const said = (fn: () => unknown) => { try { return fn(); } catch (err: any) { return `threw ${err.name}: ${err.message}`; } };
const named = (d: any): any => (Array.isArray(d) ? d.map(named) : d && typeof d === "object" ? (d.name ?? Object.keys(d)) : d);

/** What a field may hold. Half a character and objects are only for onebase's own code. */
const values = [undefined, null, 0, 1, 2, -1, 1.5, 1e21, true, false, "", "a", "b", "1", "é", "🩸", "half \ud83e", "a".repeat(5000), [], [1], {}, { x: 1 }, { x: "a" }];
const wrong: Record<string, () => unknown> = { nan: () => NaN, infinite: () => Infinity, minusZero: () => -0, big: () => 5n, symbol: () => Symbol("s"), fn: () => () => 1, date: () => new Date(5), circle: () => { const x: any = {}; x.x = x; return x; }, joined: () => "a".repeat(2500) + "a".repeat(2500), whole: () => 9007199254740993 };

export const fill = mutation({ handler: async (ctx: any) => { let n = 0; for (const a of values) for (const b of [undefined, 1, "a"]) await ctx.db.insert("mixed", { name: `m${n++}`, a, b, c: n % 3 }); } });
/** Changes one of them. */
export const change = mutation({
  args: { n: v.number(), a: v.number(), b: v.number(), how: v.string() },
  handler: async (ctx: any, { n, a, b, how }: any) => {
    const all = await ctx.db.query("mixed").collect();
    const { _id } = all[n % all.length];
    const doc = { name: `c${n}`, a: values[a], b: values[b], c: n % 3 };
    if (how === "insert") await ctx.db.insert("mixed", doc);
    else if (how === "delete" && all.length > 40) await ctx.db.delete(_id);
    else await ctx.db[how === "replace" ? "replace" : "patch"](_id, doc);
  },
});

type Asked = { index?: string; range?: [op: string, field: string, value: number][]; order?: string; end: string; n?: number; filter?: number };
async function asked(db: any, { index, range, order, end, n, filter }: Asked) {
  let q = db.query("mixed");
  if (index) q = q.withIndex(index, range && ((b: any) => range.reduce((b, [op, field, value]) => b[op](field, values[value]), b)));
  if (order) q = q.order(order);
  if (filter !== undefined) q = q.filter((f: any) => f.eq(f.field("c"), filter));
  return named(end === "take" ? await q.take(n) : await q[end]());
}
const args = { q: v.any() };
export const ask = query({ args, handler: (ctx: any, { q }: any) => tried(() => asked(ctx.db, q)) as any });
export const askThere = mutation({ args, handler: (ctx: any, { q }: any) => tried(() => asked(ctx.db, q)) as any });
/** One document, for whoever follows it. */
export const one = query({ args: { id: v.id("mixed") }, handler: async (ctx: any, { id }: any) => { const d = await ctx.db.get(id); return d && [d.name, d.a ?? null, d.b ?? null, d.c]; } });
export const oneThere = mutation({ args: { id: v.id("mixed") }, handler: async (ctx: any, { id }: any) => { const d = await ctx.db.get(id); return d && [d.name, d.a ?? null, d.b ?? null, d.c]; } });
export const ids = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("mixed").collect()).map((d: any) => d._id) });
/** Two functions down. */
export const askInside = query({ args, handler: (ctx: any, { q }: any) => ctx.runQuery(queries.askAgain, { q }) as any });
export const askAgain = internalQuery({ args, handler: async (ctx: any, { q }: any) => await ctx.runQuery("queries:ask", { q }) });
export const askInsideThere = mutation({ args, handler: (ctx: any, { q }: any) => ctx.runQuery(queries.askAgain, { q }) as any });
export const askNested = action({ args, handler: (ctx: any, { q }: any) => ctx.runQuery(queries.ask, { q }) as any });

const all: Record<string, (db: any, ctx: any) => unknown> = {
  noTable: (db) => ["nope", "", undefined, null, 5, {}, "limiter.rateLimits", "_scheduled", "__proto__"].map((t) => said(() => typeof db.query(t))),
  noIndex: (db) => ["nope", "", undefined, null, 5, {}, "by_é"].map((i) => said(() => typeof db.query("mixed").withIndex(i))),
  noIndexThenOn: async (db) => { const q = db.query("mixed"); return [said(() => q.withIndex("nope")), (await q.collect()).length, said(() => typeof q.withIndex("by_a", (b: any) => b.eq("a", 1))), named(await q.collect())]; },
  twice: async (db) => { const q = db.query("mixed").withIndex("by_a"); return [said(() => q.withIndex("by_ab")), said(() => q.withSearchIndex("by_a", () => 1)), (await q.collect()).length]; },
  wrongRanges: (db) => [
    (b: any) => b.eq("b", 1), (b: any) => b.eq("a", 1).eq("a", 1), (b: any) => b.eq("a", 1).eq("b", 1).eq("_creationTime", 1).eq("x", 1), (b: any) => b.gt("b", 1), (b: any) => b.gt("a", 1).eq("a", 1), (b: any) => b.gt("a", 1).gte("a", 1), (b: any) => b.lt("a", 1).lte("a", 1),
    (b: any) => b.eq("a", 1).gt("b", 1).lt("a", 1), (b: any) => b.eq(), (b: any) => b.eq(undefined, 1), (b: any) => b.eq(5, 1), (b: any) => b.eq("é", 1), (b: any) => b.eq("a'", 1), (b: any) => b.neq("a", 1), () => { throw new Error("in the range"); }, (b: any) => b.eq("a", 1).eq("b", 1).eq("_creationTime", 1).gt("_creationTime", 1),
  ].map((range) => said(() => typeof db.query("mixed").withIndex("by_ab", range))),
  afterWrongRange: async (db) => { const q = db.query("mixed"); return [said(() => q.withIndex("by_ab", (b: any) => b.eq("b", 1))), said(() => q.withIndex("by_ab", (b: any) => b.eq("a", 1))), (await q.collect()).length]; },
  notRanges: (db) => [null, undefined, 0, "", "a", 5, {}, []].map((range) => said(() => typeof db.query("mixed").withIndex("by_a", range))),
  manyBounds: (db) => said(() => typeof db.query("mixed").withIndex("by_ab", (b: any) => { for (let i = 0; i < 30; i++) b = b.eq("a", i); return b; })),
  taken: async (db) => { const seen: any[] = []; for (const q of [db.query("mixed").withIndex("by_ab", ({ eq }: any) => eq("a", 1).gt("b", 0)), db.query("mixed").withIndex("by_ab", (b: any) => { b.eq("a", 1); b.eq("b", 1); }), db.query("mixed").withIndex("by_ab", (b: any) => void [["eq", "a", 1]].forEach(([op, ...x]: any) => b[op](...x)))]) seen.push(named(await q.collect())); return seen; },
  within: async (db) => { let inner: any; const q = db.query("mixed").withIndex("by_ab", (b: any) => { inner = db.query("mixed").withIndex("by_a", (c: any) => c.eq("a", "a")); return b.eq("a", "b"); }); return [named(await q.collect()), named(await inner.collect())]; },
  withinFails: async (db) => { let why; const q = db.query("mixed").withIndex("by_ab", (b: any) => { why = said(() => db.query("mixed").withIndex("by_a", (c: any) => c.eq("b", 1))); return b.eq("a", "b"); }); return [why, named(await q.collect())]; },
  orders: (db) => ["asc", "desc", "ASC", undefined, null, 5, ""].map((o) => said(() => typeof db.query("mixed").order(o))),
  orderAfter: async (db) => { const q = db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)); const first = q.collect(); q.order("desc"); const second = q.collect(); q.order("asc"); return [named(await first), named(await second), named(await q.collect())]; },
  same: (db) => { const q = db.query("mixed"); return [q.order("asc") === q, q.withIndex("by_a") === q, q.fullTableScan() === q, q.filter({ c: 1 }) === q, q.order("desc") === q]; },
  takes: async (db) => { const seen = []; for (const n of [0, 1, 2, 2.0, 1e9, 1e12, -1, 1.5, NaN, Infinity, "1", null, undefined, {}]) seen.push(named(await tried(() => db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).take(n)))); return seen; },
  uniques: async (db) => [await tried(() => db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).unique()), named(await tried(() => db.query("mixed").withIndex("by_ab", (b: any) => b.eq("a", 1).eq("b", "a")).unique())), await tried(() => db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", "none")).unique())].map((x) => (typeof x === "string" ? x : x)),
  counts: async (db) => { const q = db.query("mixed"); return [await q.count(), await db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).order("desc").count(), await db.query("mixed").withIndex("by_ab", (b: any) => b.eq("a", { x: 1 })).count(), await db.query("mixed").filter({ c: 1 }).count(), (await q.collect()).length]; },
  wrongValues: async (db) => { const seen = []; for (const [name, value] of Object.entries(wrong)) for (const op of ["eq", "gt"]) seen.push([name, op, named(await tried(() => db.query("mixed").withIndex("by_a", (b: any) => b[op]("a", value())).collect()))]); return seen; },
  byTime: async (db) => { const docs = await db.query("mixed").collect(); const t = docs[5]._creationTime; const q = (range: any, index = "by_creation_time") => db.query("mixed").withIndex(index, range).collect().then(named); return [await q((b: any) => b.eq("_creationTime", t)), await q((b: any) => b.lt("_creationTime", t)), await q((b: any) => b.lte("_creationTime", t)), (await q((b: any) => b.gt("_creationTime", t))).length, await q((b: any) => b.eq("a", undefined).lte("_creationTime", t), "by_a"), await q((b: any) => b.eq("a", undefined).eq("_creationTime", docs[1]._creationTime), "by_a"), await q((b: any) => b.eq("_creationTime", undefined))]; },
  iterates: async (db) => { const seen = []; for await (const d of db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).order("desc")) seen.push(d.name); return seen; },
  pages: async (db) => { const seen = []; let cursor = null; for (let i = 0; i < 4; i++) { const p: any = await db.query("mixed").withIndex("by_ab", (b: any) => b.gte("a", 0)).paginate({ numItems: 3, cursor }); seen.push(named(p.page), p.isDone); cursor = p.continueCursor; } return [seen, await tried(() => db.query("mixed").paginate())]; },
  filters: async (db) => [named(await db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).filter({ c: 1 }).collect()), named(await db.query("mixed").withIndex("by_a", (b: any) => b.gt("a", 1)).order("desc").filter((q: any) => q.neq(q.field("b"), 1)).take(3)), said(() => db.query("mixed").filter(5)), said(() => db.query("mixed").filter(() => 5))],
  searches: async (db) => [said(() => db.query("mixed").withSearchIndex("nope", () => 1)), said(() => typeof db.query("found").withIndex("by_creation_time")), said(() => db.query("mixed").withIndex("by_a").withSearchIndex("x", () => 1))],
  unwaited: (db) => { void db.query("mixed").collect(); void db.query("mixed").withIndex("by_a").first().then(() => {}); return "done"; },
  together: async (db) => { const seen: string[] = []; await Promise.all([db.query("mixed").withIndex("by_a").first().then(() => seen.push("first")), db.get("0".repeat(20)).then(() => seen.push("get")), db.query("mixed").collect().then(() => seen.push("collect")), tried(() => db.query("mixed").take(-1)).then(() => seen.push("wrong")), db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).unique().catch(() => seen.push("unique")), db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", { x: 1 })).collect().then(() => seen.push("object"))]); return seen; },
  documents: async (db) => { const [d] = await db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", 1)).take(1); d.more = 1; delete d.b; return [Object.keys(d), typeof d._id, typeof d._creationTime, JSON.stringify(d).length > 60, { ...d }.name]; },
  readsItsWrites: async (db) => { if (!db.insert) return; const id = await tried(() => db.insert("mixed", { name: "new", a: "new" })); const seen = [named(await db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", "new")).collect())]; await tried(() => db.patch(id, { a: "newer" })); seen.push(named(await db.query("mixed").withIndex("by_a", (b: any) => b.gte("a", "new")).collect())); return seen; },
};
export const names = query({ args: {}, handler: async () => Object.keys(all) });
const way = { way: v.string() };
export const see = query({ args: way, handler: (ctx: any, { way }: any) => tried(() => all[way]!(ctx.db, ctx)) as any });
export const seeThere = mutation({ args: way, handler: (ctx: any, { way }: any) => tried(() => all[way]!(ctx.db, ctx)) as any });
export const itself = query({ args: {}, handler: (ctx: any) => ctx.db.query("mixed") });
/** Asks and asks, and gets every answer at once. */
export const forever = query({ args: {}, handler: async (ctx: any) => { for (;;) { const from = Date.now(); while (Date.now() - from < 5); await ctx.db.query("mixed").withIndex("by_a", (b: any) => b.eq("a", "nobody")).first(); } } });
export const tooMany = query({ args: {}, handler: async (ctx: any) => { for (let i = 0; i < 100_000; i++) await ctx.db.query("mixed").collect(); } });
export const tooManyCaught = query({ args: {}, handler: async (ctx: any) => { const why = await tried(async () => { for (let i = 0; i < 100_000; i++) await ctx.db.query("mixed").collect(); }); return [why, await tried(() => ctx.db.query("mixed").first())]; } });
export const askForever = action({ args: {}, handler: async (ctx: any) => ctx.runQuery("queries:forever") });

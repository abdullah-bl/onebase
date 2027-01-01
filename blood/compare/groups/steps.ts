import { anyApi, internalMutation, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

// For groups.ts: mutations that search for something and change it, so that the next one finds something else.

const of = { list: v.string(), n: v.number() };
const ranked = (ctx: any, list: string) => ctx.db.query("tasks").withIndex("by_rank", (q: any) => q.eq("list", list));
const step = (handler: (ctx: any, args: { list: string; n: number }) => unknown) => mutation({ args: of, handler: handler as any });
const seen = (t: any) => t && [t.name, t.rank ?? null, t.word, t.done, Object.keys(t).join()];

export const put = step(async (ctx, { list, n }) => {
  await ctx.db.insert("tasks", { word: "abcdefgh"[n % 8]!.repeat(1 + (n % 3)), rank: (n * 7) % 50, name: n, list, done: n % 3 === 0, ...(n % 40 === 0 && { text: "long ".repeat(9000) }) });
});
/** Takes the first away. */
export const pop = step(async (ctx, { list }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.delete(t._id);
  return seen(t);
});
/** Moves the first further back. */
export const move = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { rank: (t.rank ?? 0) + (n % 11) });
  return seen(t);
});
/** The last, to the front. */
export const last = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).order("desc").first();
  if (t) await ctx.db.patch(t._id, { rank: -(n % 9) / 4 });
  return seen(t);
});
export const some = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(3);
  if (all[1]) await ctx.db.patch(all[1]._id, { done: !all[1].done, name: all[1].name + 0.5 });
  if (all[2] && n % 2) await ctx.db.replace(all[2]._id, { word: all[2].word, name: all[2].name, list: all[2].list, done: false, rank: all[2].rank });
  return all.map(seen);
});
/** To another list. */
export const give = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { list: `list ${n % 4}` });
  return seen(t);
});
/** Sorted by a text. */
export const word = step(async (ctx, { list, n }) => {
  const t = await ctx.db.query("tasks").withIndex("by_word", (q: any) => q.eq("list", list)).first();
  if (t) await ctx.db.patch(t._id, { word: "hgfedcba"[n % 8]!.repeat(1 + (n % 2)) });
  return seen(t);
});
export const open = step(async (ctx, { list, n }) => {
  const t = await ctx.db.query("tasks").withIndex("by_done", (q: any) => q.eq("list", list).eq("done", false)).first();
  if (t) await ctx.db.patch(t._id, n % 5 ? { done: true } : { rank: 60 });
  return seen(t);
});
/** Of those that are done or not. */
export const either = step(async (ctx, { list }) => {
  const t = await ctx.db.query("tasks").withIndex("by_done", (q: any) => q.eq("list", list)).first();
  if (t) await ctx.db.patch(t._id, { done: true });
  return seen(t);
});
/** Its rank becomes null, or there's none any more. */
export const none = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { rank: n % 2 ? null : undefined });
  return seen(t);
});
/** The newest or oldest of all. */
export const newest = step(async (ctx, { n }) => {
  const t = await ctx.db.query("tasks").order(n % 2 ? "desc" : "asc").first();
  if (t) await ctx.db.patch(t._id, { rank: 5 });
  return seen(t);
});
export const count = step(async (ctx, { list }) => {
  const c = await ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", list)).unique();
  if (c) await ctx.db.patch(c._id, { n: c.n + 1 });
  else await ctx.db.insert("counters", { key: list, n: 1 });
  return c?.n ?? 0;
});
/** Searches again after its own write. */
export const own = step(async (ctx, { list, n }) => {
  await ctx.db.insert("tasks", { list, rank: -1, word: "own", done: false, name: n });
  const t = await ranked(ctx, list).first();
  if (t.name === n) await ctx.db.patch(t._id, { rank: 20 + (n % 7) });
  return [seen(t), seen(await ranked(ctx, list).first())];
});
/** Two searches side by side, with a document of another table written meanwhile. */
export const both = step(async (ctx, { list, n }) => {
  const [a, , b] = await Promise.all([ranked(ctx, list).first(), ctx.db.insert("notes", { text: list, of: n }), ctx.db.query("tasks").withIndex("by_word", (q: any) => q.eq("list", list)).first()]);
  if (a) await ctx.db.patch(a._id, { rank: (a.rank ?? 0) + 3 });
  return [seen(a), seen(b)];
});
export const fail = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.delete(t._id);
  await ctx.db.insert("notes", { text: "never", of: n });
  throw new OneBaseError(`failed at ${JSON.stringify(seen(t))}`);
});
export const inner = internalMutation({ args: { ...of, fails: v.boolean() }, handler: async (ctx, { list, n, fails }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { rank: (t.rank ?? 0) + 13 });
  await ctx.db.insert("notes", { text: "inner", of: n });
  if (fails) throw new OneBaseError("inner");
  return seen(t);
} });
export const nested = step(async (ctx, { list, n }) => {
  const a = await ctx.runMutation(anyApi.steps.inner, { list, n, fails: n % 2 === 0 }).catch((e: any) => String(e.message));
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { word: "nested" });
  return [a, seen(t)];
});
export const later = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  await ctx.scheduler.runAfter(3_600_000, anyApi.steps.inner, { list, n, fails: false });
  if (t) await ctx.db.patch(t._id, { done: true });
  return seen(t);
});
/** Only looks. */
export const look = step(async (ctx, { list }) => (await ranked(ctx, list).take(4)).map(seen));
export const odd = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  if (t) await ctx.db.patch(t._id, { word: n % 2 ? "ünï — 🙂" : 'a "quote" \\ and\nmore', rank: 1e21 / (n + 1) });
  return seen(t);
});

// Within bounds.

const bounded = (ctx: any, index: string, list: string, by: (q: any) => any) => ctx.db.query("tasks").withIndex(index, (q: any) => by(q.eq("list", list)));
/** The next one from a number on. Each of these moves what it finds to a bound, or right beside it. */
export const above = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.gt("rank", 5)).first();
  if (t) await ctx.db.patch(t._id, n % 5 ? { rank: [5, 5.001, 4.999, 20, 11][n % 7] } : { done: !t.done });
  return seen(t);
});
export const between = step(async (ctx, { list, n }) => {
  const all = await bounded(ctx, "by_rank", list, (q) => q.gte("rank", 5).lte("rank", 30)).take(3);
  for (const [i, t] of all.entries()) await ctx.db.patch(t._id, { rank: [5, 30, 4.999, 30.5, 17, null, undefined][(n + i) % 7] });
  return all.map(seen);
});
export const under = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.lt("rank", 25)).order("desc").first();
  if (t && n % 3 === 0) await ctx.db.delete(t._id);
  else if (t) await ctx.db.patch(t._id, { rank: 23.5 + (n % 4) / 2 });
  return seen(t);
});
/** Null comes before every text, and numbers after them. Without a rank it's in none of these. */
export const filled = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.gt("rank", null)).first();
  if (t) await ctx.db.patch(t._id, { rank: [null, undefined, 3, 8][n % 4] });
  return seen(t);
});
export const before = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.lte("rank", "a text")).first();
  if (t) await ctx.db.patch(t._id, { rank: [undefined, 2, null, 7, undefined][n % 5] });
  return seen(t);
});
/** Only the database knows the order of texts. What's changed here often has nothing to do with it. */
export const text = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_word", list, (q) => q.gt("word", "bb")).first();
  if (t) await ctx.db.patch(t._id, n % 6 ? { name: t.name + 0.25 } : { word: ["bb", "bbb", "cc", "g", "Zz"][n % 5]! });
  return seen(t);
});
/** Mostly there's none. */
export const rare = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_word", list, (q) => q.gte("word", "x").lt("word", "z")).first();
  const u = t ?? (await ranked(ctx, list).first());
  if (u) await ctx.db.patch(u._id, { word: ["x", "z", "yy", "b", "X"][n % 5]! });
  return [seen(t), seen(u)];
});
export const since = step(async (ctx, { list, n }) => {
  const a = await bounded(ctx, "by_rank", list, (q) => q.eq("rank", 5).gt("_creationTime", 0)).first();
  const b = await ctx.db.query("tasks").withIndex("by_creation_time", (q: any) => q.gte("_creationTime", 1).lt("_creationTime", 1e15)).order("desc").first();
  if (a) await ctx.db.patch(a._id, { rank: 5 + (n % 2) });
  if (b && n % 3 === 0) await ctx.db.delete(b._id);
  return [seen(a), seen(b)];
});
/** From another document on, as when somebody reads on from where they were. */
export const next = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  const u = t && t.rank != null ? await bounded(ctx, "by_rank", list, (q) => q.gt("rank", t.rank)).first() : null;
  if (u) await ctx.db.patch(u._id, { rank: t.rank });
  return [seen(t), seen(u)];
});

export const list = query({ args: { list: v.string() }, handler: async (ctx, { list }) => (await ranked(ctx, list).collect()).map(seen) });
export const all = query({
  args: {},
  handler: async (ctx) => ({
    tasks: (await ctx.db.query("tasks").collect()).map((t) => [t.list, ...seen(t)]),
    counters: (await ctx.db.query("counters").collect()).map((c) => [c.key, c.n]),
    notes: (await ctx.db.query("notes").collect()).map((c) => [c.text, c.of]),
  }),
});

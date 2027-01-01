import { anyApi, internalMutation, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

// For groups.ts: mutations that search for something and change it, so that the next one finds something else.

/** `pin`: one of a few documents. `from`: when it all began. */
const of = { list: v.string(), n: v.number(), pin: v.optional(v.id("pins")), from: v.optional(v.number()) };
const ranked = (ctx: any, list: string) => ctx.db.query("tasks").withIndex("by_rank", (q: any) => q.eq("list", list));
const step = (handler: (ctx: any, args: { list: string; n: number; pin: any; from: number }) => unknown) => mutation({ args: of, handler: handler as any });
/** Some hours before or after the beginning. No two are the same. */
const HOUR = 3_600_000;
const hours = (from: number, n: number) => from + (((n * 5) % 9) - 4) * HOUR + n;
const seen = (t: any) => t && [t.name, t.rank ?? null, t.word, t.done, Object.keys(t).join()];

export const put = step(async (ctx, { list, n, from }) => {
  await ctx.db.insert("tasks", { word: "abcdefgh"[n % 8]!.repeat(1 + (n % 3)), rank: (n * 7) % 50, name: n, list, done: n % 3 === 0, ...(from && { at: hours(from, n) }), ...(n % 40 === 0 && { text: "long ".repeat(9000) }) });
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
/** Nobody knows the upper bound early. But what above() is asked for has most of this, all but those right at the lower one. */
export const atLeast = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.gte("rank", 5).lt("rank", 1000 + n / 7)).first();
  if (t) await ctx.db.patch(t._id, { rank: [5, 6, 5, 40][n % 4] });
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

// What's only known once something else is: see paramsOf() in js/searches.ts.

/** Four that the calls name. Others change them meanwhile, so what they say early may not be so any more. */
export const pins = mutation({ args: {}, handler: async (ctx) => {
  const ids: any[] = [];
  for (let i = 0; i < 4; i++) ids.push(await ctx.db.insert("pins", { list: `list ${i}`, rank: i * 10, word: "abcd"[i]! }));
  for (let i = 0; i < 4; i++) await ctx.db.patch(ids[i], { next: ids[(i + 1) % 4] });
  return ids;
} });
const at = (ctx: any, list: string, by: (q: any) => any) => bounded(ctx, "by_at", list, by);
/** Of the last hour and a half. */
export const recent = step(async (ctx, { list, n, from }) => {
  const all = await at(ctx, list, (q) => q.gt("at", Date.now() - 1.5 * HOUR)).take(2);
  if (all[0]) await ctx.db.patch(all[0]._id, { at: hours(from, n) });
  return all.map(seen);
});
/** The last that was due, or the first. */
export const due = step(async (ctx, { list, n, from }) => {
  const t = await at(ctx, list, (q) => q.lte("at", Date.now() + HOUR / 2)).order(n % 3 ? "desc" : "asc").first();
  if (t) await ctx.db.patch(t._id, { at: n % 7 ? hours(from, n) : undefined });
  return seen(t);
});
export const today = step(async (ctx, { list, n, from }) => {
  const now = Date.now(), t = await at(ctx, list, (q) => q.gte("at", now - 2.5 * HOUR).lt("at", now + 1.5 * HOUR)).first();
  if (t) await ctx.db.patch(t._id, { at: hours(from, n + 1) });
  return seen(t);
});
/** So close to now that a moment decides. It checks itself: what it finds has to be what it would have picked from all of them. */
export const beat = step(async (ctx, { list, n }) => {
  const now = Date.now(), down = n % 4 > 1;
  const up = n % 2 === 0, t = await ctx.db.query("beats").withIndex("by_at", (q: any) => (up ? q.eq("list", list).lte("at", now) : q.eq("list", list).gt("at", now - 5))).order(down ? "desc" : "asc").first();
  const all = (await ctx.db.query("beats").withIndex("by_at", (q: any) => q.eq("list", list)).collect()).filter((b: any) => (up ? b.at <= now : b.at > now - 5)), right = (down ? all.reverse() : all)[0];
  if (t?._id !== right?._id) throw new OneBaseError(`found ${t?.at}, not ${right?.at}, at ${now}`);
  return "right";
});
export const beats = step(async (ctx, { list, n }) => {
  await ctx.db.insert("beats", { list, at: Date.now() + [-2, 0, 1, 3, 30, 900][n % 6]! });
});
export const beatsGone = step(async (ctx, { list }) => {
  const now = Date.now(), t = await ctx.db.query("beats").withIndex("by_at", (q: any) => q.eq("list", list).lte("at", now)).first();
  if (t) await ctx.db.delete(t._id);
  return !t || t.at <= now;
});
/** From where a document says. Sometimes that's changed. */
export const after = step(async (ctx, { n, pin }) => {
  const p = await ctx.db.get(pin), t = await bounded(ctx, "by_rank", p.list, (q) => q.gt("rank", p.rank)).first();
  if (t) await ctx.db.patch(t._id, { rank: p.rank - (n % 3) });
  if (n % 5 === 0) await ctx.db.patch(pin, { rank: (n * 3) % 40, list: `list ${n % 4}` });
  return [p.rank, seen(t)];
});
/** One after another. */
export const far = step(async (ctx, { n, pin }) => {
  const a = await ctx.db.get(pin), b = await ctx.db.get(a.next), c = await ctx.db.get(b.next);
  if (n % 4 === 0) await ctx.db.patch(a._id, { next: b.next });
  if (n % 9 === 0) await ctx.db.patch(b._id, { next: pin });
  await ctx.db.patch(c._id, { rank: c.rank + 1 });
  return [a.word, b.word, c.word, c.rank];
});
/** What a search found says what to search for next. */
export const whose = step(async (ctx, { list, n }) => {
  const t = await ranked(ctx, list).first();
  const p = t && (await ctx.db.query("pins").withIndex("by_word", (q: any) => q.eq("word", t.word)).first());
  const next = p && (await ctx.db.get(p.next)), u = next && (await ranked(ctx, next.list).order("desc").first());
  if (t) await ctx.db.patch(t._id, { word: "abcdef"[n % 6]! });
  if (u) await ctx.db.patch(u._id, { rank: n % 30 });
  return [seen(t), p?.word, next?.word, seen(u)];
});
const counted = async (ctx: any, key: string) => {
  const c = await ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", key)).unique();
  if (c) await ctx.db.patch(c._id, { n: c.n + 1 });
  else await ctx.db.insert("counters", { key, n: 1 });
  return c?.n ?? 0;
};
/** By a key that's made of several things. */
export const made = step(async (ctx, { list, pin }) => {
  const p = await ctx.db.get(pin);
  return [await counted(ctx, `of ${p.list}|${list}`), p.list];
});
/** By who calls. */
export const mine = step(async (ctx, { n }) => {
  const who = await ctx.auth.getUserIdentity(), me = await ctx.db.get(who.subject);
  if (n % 2) await ctx.db.patch(me._id, { rank: me.rank + 1 });
  return [await counted(ctx, n % 3 ? who.tokenIdentifier : `${me.list} of mine`), me.rank];
});

// What nobody can know before it runs: see look() in js/writes.ts.

const mixed = (text: string, n: number) => [...text].reverse().join("") + (n * 31) % 7;
export const hashed = step(async (ctx, { list, n, pin }) => {
  const p = await ctx.db.get(pin);
  return [p.rank, await counted(ctx, mixed(list, n))];
});
/** Others may just have written there, and a moment later this does too. */
export const odds = step(async (ctx, { list, n }) => {
  const t = await bounded(ctx, "by_rank", list, (q) => q.gte("rank", ((n * 7) % 13) + 0.5)).first();
  if (t) await ctx.db.patch(t._id, { rank: (n * 11) % 29 });
  const u = n % 3 ? null : await bounded(ctx, "by_rank", list, (q) => q.lt("rank", ((n * 5) % 17) + 0.25)).order("desc").first();
  return [seen(t), seen(u)];
});
/** Something with each of a list: with the words in it, and with a key made of them. */
export const each = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(3 + (n % 4)), found: any[] = [];
  for (const t of all) {
    const p = await ctx.db.query("pins").withIndex("by_word", (q: any) => q.eq("word", t.word)).first();
    if (p && n % 2) await ctx.db.patch(p._id, { rank: p.rank + 1 });
    found.push([seen(t), p && p.rank]);
  }
  return found;
});
export const keyed = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(2 + (n % 5)), found: any[] = [];
  for (const t of all) found.push(await counted(ctx, `${n % 2 ? "one" : "other"} of ${t._id}`));
  return found;
});
/** With a key that's worked out from each: numbers and words in a text, and some left out. */
export const worded = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(3 + (n % 5)), found: any[] = [];
  for (const t of all) if (n % 4 || t.name % 3) found.push(await counted(ctx, n % 3 ? `${t.rank ?? "no"}:${t.word.toUpperCase()}:${list}` : `${t.word}${t.name % 5}|${t.done}`));
  return found;
});
/** With a number that's a little more than each one's. */
export const beside = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(3 + (n % 5)), found: any[] = [];
  for (const t of all) {
    const next = await bounded(ctx, "by_rank", list, (q) => (n % 2 ? q.eq("rank", (t.rank ?? 0) + 1) : q.gt("rank", (t.rank ?? 0) - 0.5))).first();
    if (next && n % 3 === 0) await ctx.db.patch(next._id, { done: !next.done });
    found.push(seen(next));
  }
  return found;
});
/** More than is asked for one after another here. */
export const many = step(async (ctx, { list, n, pin }) => {
  const found: any[] = [];
  let p = await ctx.db.get(pin);
  for (let i = 0; i < 2 + (n % 7); i++) found.push(await counted(ctx, mixed(list + p.word, n + i))), (p = await ctx.db.get(p.next));
  if (n % 5 === 0) throw new OneBaseError(`too many: ${found.join()}`);
  return found;
});
/** With each of a list, by a key that nobody can guess. It waits for each, and goes on. */
export const hashes = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(2 + (n % 6)), found: any[] = [];
  const key = (t: any) => mixed(`${t.word}${t.name % 9}`, n % 3);
  if (n % 3 === 0) for (const t of all) found.push(await counted(ctx, key(t)));
  // Or it writes once it has them all.
  else for (const t of all) found.push((await ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", key(t))).unique())?.n ?? null);
  if (n % 3 === 1 && all[0]) await ctx.db.patch(all[0]._id, { rank: n % 31 });
  return found;
});
/** It waits in a function that it calls, after it has written. What that has done is undone if it fails, and it goes on. */
export const waiter = internalMutation({ args: { ...of, fails: v.boolean() }, handler: async (ctx, { list, n, fails, pin }) => {
  if (n % 3 && pin) {
    const p = await ctx.db.get(pin), next = p && p.next && (await ctx.db.get(p.next));
    if (next) await ctx.db.patch(next._id, { rank: next.rank + 1 });
    if (fails) throw new OneBaseError(`waited for ${next?.rank}`);
    return [p!.rank, next?.word ?? null];
  }
  const found = [await counted(ctx, mixed(list, n)), await counted(ctx, mixed(list, n + 1))];
  if (fails) throw new OneBaseError(`waited for ${found.join()}`);
  return found;
} });
export const waits = step(async (ctx, { list, n, pin }) => {
  await ctx.db.insert("notes", { text: "waits", of: n });
  const a = await ctx.runMutation(anyApi.steps.waiter, { list, n, pin, fails: n % 2 === 0 }).catch((e: any) => String(e.message));
  const p = await ctx.db.get(pin), b = await counted(ctx, mixed(p.word + list, n));
  return [a, b];
});
/** Several ways at once, each with something to wait for, and one may fail while others still wait. */
export const ways = step(async (ctx, { list, n, pin }) => {
  const way = async (i: number) => {
    const p = await ctx.db.get(pin), q = await ctx.db.get(p.next);
    const c = await ctx.db.query("counters").withIndex("by_key", (x: any) => x.eq("key", mixed(list + (i % 2 ? q.word : ""), n + i))).unique();
    if (n % 4 === 0 && i === 1) throw new OneBaseError(`way ${i}: ${c?.n}`);
    return c && c.n;
  };
  const found = n % 8 === 0 ? await Promise.allSettled([0, 1, 2].map(way)).then((all) => all.map((r: any) => r.value ?? String(r.reason?.message))) : await Promise.all([0, 1, 2].map(way));
  return [found, await counted(ctx, mixed(list, n))];
});
/** What was asked for and never waited for, and what it found too late. */
export const early = step(async (ctx, { list, n, pin }) => {
  const late = ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", mixed(list, n + 2))).unique().then((c: any) => c && c.n);
  const p = await ctx.db.get(pin), b = n % 2 ? await counted(ctx, mixed(p.word, n)) : null;
  return [b, n % 3 ? await late : null];
});
/** It writes what it's just searching for. */
export const crossed = step(async (ctx, { list, n }) => {
  const from = ((n * 7) % 37) + 0.125, search = () => bounded(ctx, "by_rank", list, (q) => q.gte("rank", from)).first();
  const a = search();
  if (n % 5) for (let i = 0; i < 20; i++) await null; // so it has surely asked, and has no answer yet
  const id = n % 4 ? await ctx.db.insert("tasks", { list, rank: from, word: "crossed", done: false, name: n }) : null;
  const b = n % 3 ? null : search(), found = [seen(await a), seen(await b)];
  if (id && n % 5) await ctx.db.delete(id);
  return [...found, n % 7 ? null : seen(await search())];
});
// It searches where it has just written: see native.own().

/** Counts the words of a list. Some come more than once, so it finds what it has added a moment ago. */
export const tally = step(async (ctx, { list, n }) => {
  const all = await ranked(ctx, list).take(2 + (n % 7)), found: any[] = [];
  for (const t of all) found.push(await counted(ctx, `${n % 2 ? t.word : t.word[0]} tally`));
  return found;
});
/** Takes several away, one after another, or moves them back, or makes them as others are. */
export const drain = step(async (ctx, { list, n }) => {
  const found: any[] = [];
  for (let i = 0; i < 2 + (n % 3); i++) {
    const t = await ranked(ctx, list).order(n % 5 ? "asc" : "desc").first();
    found.push(seen(t));
    if (!t) break;
    if ((n + i) % 3 === 0) await ctx.db.delete(t._id);
    else if ((n + i) % 3 === 1) await ctx.db.patch(t._id, { rank: (t.rank ?? 0) + (n % 5 ? 17 : -17) });
    else await ctx.db.replace(t._id, { word: t.word, name: t.name, list: n % 4 ? `list ${n % 4}` : list, done: !t.done, rank: n % 13 });
  }
  return [...found, ...(await ranked(ctx, list).take(3)).map(seen)];
});
/** Adds some, and looks for them within bounds, in both directions. Then they're changed or gone, and it looks again. */
export const wander = step(async (ctx, { list, n }) => {
  const from = (n * 7) % 30, found: any[] = [], ids: any[] = [];
  for (const i of [3, 1, 2]) ids.push(await ctx.db.insert("tasks", { list, rank: from + i / 4, word: "wander", done: n % 2 === 0, name: n + i / 10 }));
  const search = async (most: number, down = false) => found.push((await bounded(ctx, "by_rank", list, (q) => (n % 3 ? q.gt("rank", from).lte("rank", from + 2) : q.gte("rank", from + 0.25))).order(down ? "desc" : "asc").take(most)).map(seen));
  await search(2);
  await ctx.db.patch(ids[n % 3], n % 4 ? { rank: from + 0.6 } : { rank: null });
  await search(1 + (n % 4), n % 2 === 0);
  await ctx.db.delete(ids[1]);
  if (n % 5) await ctx.db.delete(ids[2]);
  await search(3);
  found.push(seen(await ctx.db.query("tasks").withIndex("by_word", (q: any) => q.eq("list", list).eq("word", "wander")).first()));
  return found;
});
/** What it has written is there for a function that it calls, and the other way round. */
export const passed = step(async (ctx, { list, n }) => {
  const key = `${list} passed ${n % 3}`, a = await counted(ctx, key);
  const b = await ctx.runMutation(anyApi.steps.adds, { key, fails: n % 4 === 0 }).catch((e: any) => String(e.message));
  return [a, b, await counted(ctx, key)];
});
export const adds = internalMutation({ args: { key: v.string(), fails: v.boolean() }, handler: async (ctx, { key, fails }) => {
  const c = [await counted(ctx, key), await counted(ctx, `${key} too`)];
  if (fails) throw new OneBaseError(`had ${c.join()}`);
  return c;
} });
/** Two with the same key, which is one too many for some searches. */
export const double = step(async (ctx, { n }) => {
  const key = `double ${n}`, find = () => ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", key));
  const before = await find().unique(), a = await ctx.db.insert("counters", { key, n: 0 }), one = await find().unique();
  const b = await ctx.db.insert("counters", { key, n: 1 }), two = await find().unique().then(() => "one", () => "two");
  await ctx.db.delete(n % 2 ? a : b);
  return [before, one.n, two, (await find().unique()).n, (await find().collect()).length];
});
/** None, then some, then more of the same. */
export const more = step(async (ctx, { list, n }) => {
  const found: any[] = [];
  for (const most of [0, n % 3, 2 + (n % 5)]) found.push((await ranked(ctx, list).take(most)).map(seen));
  return found;
});
/** Side by side. */
export const abreast = step(async (ctx, { list, n }) => {
  const found = await Promise.all([0, 1, 2].map((i) => ctx.db.query("counters").withIndex("by_key", (q: any) => q.eq("key", mixed(list, n + i))).unique()));
  if (found[0]) await ctx.db.patch(found[0]._id, { n: found[0].n + 1 });
  return found.map((c) => c && c.n);
});

export const list = query({ args: { list: v.string() }, handler: async (ctx, { list }) => (await ranked(ctx, list).collect()).map(seen) });
export const all = query({
  args: {},
  handler: async (ctx) => ({
    tasks: (await ctx.db.query("tasks").collect()).map((t) => [t.list, ...seen(t)]),
    counters: (await ctx.db.query("counters").collect()).map((c) => [c.key.replace(/^(one|other) of .*/, "$1 of them").replace(/[0-9a-z]{20}$/, "me"), c.n]),
    pins: (await ctx.db.query("pins").collect()).map((p) => [p.list, p.rank, p.word]),
    notes: (await ctx.db.query("notes").collect()).map((c) => [c.text, c.of]),
  }),
});

import { action, anyApi, createFunctionHandle, httpAction, internalAction, internalMutation, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

const { work } = anyApi as any;

/** Takes long without a compiler, and not with one. */
export function spin() {
  let h = 7;
  for (let i = 0; i < 2_500_000; i++) h = ((h * 33) ^ i) >>> 0;
  return h;
}
const inBun = () => "Bun" in globalThis && !!process.versions?.bun;
/** One that computes for long and then does `body`. */
const heavy = (body: (ctx: any, a: any) => unknown) =>
  action({ args: { a: v.optional(v.any()) }, handler: async (ctx: any, { a }: any) => ({ h: spin(), bun: inBun(), is: (await body(ctx, a)) as any }) });

/** What each value is, for those that JSON doesn't have. */
const say = (y: any): any => {
  if (Array.isArray(y)) return y.map(say);
  if (y instanceof ArrayBuffer) return ["bytes", ...new Uint8Array(y)];
  if (y && typeof y === "object") return Object.entries(y).map(([k, z]) => [k, say(z)]);
  return [typeof y, Object.is(y, -0) ? "-0" : String(y)];
};
const ODD = [0, -0, NaN, -Infinity, 1e300, 123456789012345n, new Uint8Array([1, 2, 255]).buffer, null, "ü\u2028\n\"\\ 😀\0", { a: undefined, b: [[]], "ä b": "$" }];

export const values = heavy(async (ctx, a) => ({ a, odd: ODD, back: await ctx.runAction(work.types, { x: ODD }) }));
export const types = internalAction({ args: { x: v.any() }, handler: async (_, { x }) => say(x) });
export const fails = heavy((_, a) => {
  if (a === "data") throw new OneBaseError({ code: 7, more: [1.5] });
  if (a === "type") throw new TypeError("a plain one");
  if (a === "bug") return (undefined as any).x;
  return Promise.reject(new Error("rejected"));
});
export const files = heavy(async (ctx, a) => {
  const id = await ctx.storage.store(new Blob([a, new Uint8Array([0, 200])], { type: "text/x-odd" }));
  const b = await ctx.storage.get(id), is = [b.type, b.size, [...new Uint8Array(await b.arrayBuffer())].slice(-3)], m = await ctx.storage.getMetadata(id);
  await ctx.storage.delete(id);
  return [...is, m.size, m.contentType, await ctx.storage.get(id)];
});
export const asks = heavy(async (ctx, a) => {
  const all = await Promise.all([1, 2, 3].map((n) => ctx.runMutation(work.add, { key: a, n })));
  const error = await ctx.runMutation(work.refuses, {}).catch((e: any) => [e instanceof OneBaseError, e.data ?? null, e.message]);
  await ctx.scheduler.runAfter(0, work.add, { key: `${a} later`, n: 1 });
  return [all, error, await ctx.runQuery(work.sum, { key: a }), await ctx.auth.getUserIdentity()];
});
export const text = heavy(async (_, a) => {
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(a));
  return [Buffer.from(sha).toString("hex"), btoa("abc"), new URL("/x?y=1#z", "https://a.example/b").href, new Intl.NumberFormat("de-DE").format(1234567.891), process.env.FROM_OUTSIDE ?? null, process.env.STORED ?? null];
});
export const long = heavy((_, a) => "ü".repeat(a));
export const forgets = heavy((ctx, a) => (void ctx.runMutation(work.add, { key: a, n: 1 }), "returned"));
export const rests = heavy(async (ctx, a) => (await new Promise((r) => setTimeout(r, a)), ctx.runMutation(work.add, { key: "rests", n: 1 })));
export const endless = heavy((_, a) => {
  while (a === "endless") spin();
});
export const quits = heavy((_, a) => {
  if (a === "quit") process.exit(3);
});

// ---------- Queries ----------

/** As `heavy`. `n` is another one each time, or the answer would be known. */
const reads = (body: (ctx: any, a: any) => unknown) =>
  query({ args: { a: v.optional(v.any()), n: v.optional(v.number()) }, handler: async (ctx: any, { a }: any) => ({ h: spin(), bun: inBun(), is: (await body(ctx, a)) as any }) });
export const qValues = reads((_, a) => ({ a, odd: ODD.filter((x) => typeof x !== "bigint" && !(x instanceof ArrayBuffer)), types: say(ODD) }));
export const qFails = reads((_, a) => {
  if (a === "data") throw new OneBaseError({ code: 7, more: [1.5] });
  if (a === "type") throw new TypeError("a plain one");
  return Promise.reject(new Error("rejected"));
});
export const qDocs = reads(async (ctx, a) => {
  const all = await ctx.db.query("docs").withIndex("by_key", (q: any) => q.eq("key", a)).collect(), page = await ctx.db.query("docs").paginate({ numItems: 1, cursor: null });
  return [all.map((d: any) => [d.key, d.n, typeof d._id, (ctx.db.normalizeId("docs", d._id) === d._id)]), page.page.length, page.isDone, await ctx.db.query("docs").withIndex("by_key", (q: any) => q.gte("key", a)).order("desc").first().then((d: any) => d && d.key), await ctx.runQuery(work.sum, { key: a }), process.env.FROM_OUTSIDE ?? null];
});
export const qWho = reads(async (ctx) => { const who = await ctx.auth.getUserIdentity(); return who && [who.email, typeof who.subject]; });
export const qWrites = reads((ctx) => ctx.db.insert("docs", { key: "no", n: 1 }));
export const qWrong = query({ args: { a: v.string(), n: v.number() }, returns: v.number(), handler: async (_, { a }) => (a === "right" ? spin() : (String(spin()) as any)) });
export const qHandle = reads(async (ctx) => ctx.runQuery(await createFunctionHandle(work.sum), { key: "one" }));
export const qSays = reads((_, a) => void console.log("said", a));
export const qEndless = reads((_, a) => {
  while (a === "endless") spin();
});
/** Ends the process that Bun runs in, each time: process.exit() would only end its thread. */
export const qQuits = reads((_, a) => {
  if (a === "quit" && inBun()) process.kill(process.pid, "SIGKILL");
});
/** Too long for an engine without a compiler. */
export const qLong = query({ args: { n: v.number() }, handler: async (_, { n }) => { let h = n; for (let i = 0; i < 250_000_000; i++) h = ((h * 33) ^ i) >>> 0; return { h, bun: inBun() }; } });
/** Watched. */
export const qLive = query({ args: { key: v.string() }, handler: async (ctx, { key }) => ({ h: spin(), sum: (await ctx.db.query("docs").withIndex("by_key", (q) => q.eq("key", key)).collect()).reduce((n, d: any) => n + d.n, 0) }) });

export const light = action({ args: {}, handler: async (ctx) => [inBun(), await ctx.runQuery(work.sum, { key: "light" })] });
export const refuses = internalMutation({ args: {}, handler: async () => { throw new OneBaseError("no"); } });
export const sum = query({ args: { key: v.string() }, handler: async (ctx, { key }) => (await ctx.db.query("docs").withIndex("by_key", (q) => q.eq("key", key)).collect()).reduce((n, d: any) => n + d.n, 0) });
export const add = mutation({
  args: { key: v.string(), n: v.number() },
  handler: async (ctx, { key, n }) => {
    const doc = await ctx.db.query("docs").withIndex("by_key", (q) => q.eq("key", key)).first();
    if (doc) await ctx.db.patch(doc._id, { n: (doc as any).n + n });
    else await ctx.db.insert("docs", { key, n });
  },
});

export const echo = httpAction(async (_, req) => {
  const h = spin(), body = await req.text();
  return new Response(`${h} ${body.length} ${body.slice(-5)} ${req.headers.get("x-a")}`, { status: 201, headers: { "x-b": "b", "content-type": "text/x-odd" } });
});
export const parts = httpAction(async () => {
  spin();
  let n = 0;
  const body = new ReadableStream({ pull: async (c) => (await new Promise((r) => setTimeout(r, 2)), ++n > 20 ? c.close() : c.enqueue(new TextEncoder().encode(`part ${n};`))) });
  return new Response(body);
});
export const breaks = httpAction(async () => { spin(); throw new Error("inside"); });

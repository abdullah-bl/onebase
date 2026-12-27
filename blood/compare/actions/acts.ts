import { action, anyApi, createFunctionHandle, internalAction, internalMutation, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

const { acts } = anyApi as any;
const any = { args: v.any() } as any;

/** Every kind of value there is, and some that aren't a function's to return. */
const VALUES: Record<string, () => unknown> = {
  nothing: () => undefined,
  plain: () => ({ a: [1, -0, 1.5, 1e300, null, true, "ü€𝄞\0"], b: { c: {}, d: [] }, "7": "seven", z: "" }),
  numbers: () => [NaN, Infinity, -Infinity, 2 ** 53, -(2 ** 31)],
  big: () => [0n, -5n, 2n ** 62n],
  bytes: () => new Uint8Array([1, 2, 3, 255]).buffer,
  manyBytes: () => new Uint8Array(200_000).map((_, i) => i * 7).buffer,
  view: () => new Uint8Array([1, 2, 3, 4]).subarray(1, 3),
  holes: () => [1, undefined, 3],
  missing: () => ({ a: undefined, b: 1 }),
  twice: () => { const same = { x: 1 }; return [same, same]; },
  date: () => new Date(5),
  map: () => new Map([["a", 1]]),
  own: () => new (class Point { x = 1; get y() { return 2; } })(),
  fn: () => () => 1,
  symbol: () => Symbol("s"),
  circle: () => { const a: any = {}; a.a = a; return a; },
  text: () => "é".repeat(300_000),
  error: () => new Error("as a value"),
};
const say = (x: unknown): string => {
  if (typeof x === "bigint") return `${x}n`;
  if (typeof x === "number") return Object.is(x, -0) ? "-0" : String(x);
  if (x instanceof ArrayBuffer) return `bytes ${x.byteLength} ${new Uint8Array(x).reduce((a, b) => (a * 31 + b) | 0, 0)}`;
  if (Array.isArray(x)) return `[${Array.from(x, say)}]`;
  if (typeof x === "object" && x !== null) return `{${Object.entries(x).map(([k, y]) => `${k}:${say(y)}`)}}`;
  return typeof x === "string" && x.length > 100 ? `text ${x.length}` : JSON.stringify(x) ?? "undefined";
};

export const gives = action({ ...any, handler: async (_ctx: any, { what }: any) => VALUES[what]!() });
export const told = query({ ...any, handler: async (_ctx: any, args: any) => say(args) });
/** Takes what it's given, or a value of its own, to a query and back. */
export const passes = action({ ...any, handler: async (ctx: any, { what, value }: any) => [say(value), await ctx.runQuery(acts.told, { x: what ? VALUES[what]!() : value })] });
export const back = query({ ...any, handler: async (_ctx: any, { what }: any) => VALUES[what]!() });
export const gets = action({ ...any, handler: async (ctx: any, { what }: any) => { const x = await ctx.runQuery(acts.back, { what }); return [x === undefined ? "undefined" : x?.constructor?.name, say(x)]; } });

export const add = mutation({ ...any, handler: async (ctx: any, { text, fail }: any) => { const id = await ctx.db.insert("notes", { text }); if (fail) throw new OneBaseError({ text, n: 1n }); return id; } });
export const count = query({ ...any, handler: async (ctx: any, { text }: any) => (await ctx.db.query("notes").collect()).filter((n: any) => n.text === text).length });
export const all = query({ ...any, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map(({ text }: any) => text).sort() });

const message = (p: Promise<unknown>) => p.then((x) => ["fine", x], (err: any) => [err instanceof OneBaseError, err.message.replace(/.*(not a function|BigInt).*/, "$1").replace(/.*(copied to another thread|which can't be stored).*/, "can't go there"), err.data === undefined ? null : say(err.data)]);
export const writes = action({
  ...any,
  handler: async (ctx: any) => {
    console.log("about to write", { n: 1 });
    await ctx.runMutation(acts.add, { text: "one" });
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => message(ctx.runMutation(acts.add, { text: "many", fail: i % 4 === 0 }))));
    console.warn("written");
    const docs = await ctx.runQuery(acts.all, {});
    docs.push("changed here");
    return [many.map(([how, , data]) => [how === "fine", data]), docs.length, await ctx.runQuery(acts.count, { text: "many" })];
  },
});
export const inner = internalAction({ ...any, handler: async (_ctx: any, { n }: any) => { if (n < 0) throw new OneBaseError("below"); return n + 1; } });
export const secret = internalMutation({ ...any, handler: async (ctx: any, { text }: any) => void (await ctx.db.insert("notes", { text })) });
export const nested = action({
  ...any,
  handler: async (ctx: any) => [
    await Promise.all([1, 2, 3, 4, 5, 6].map((n) => ctx.runAction(acts.inner, { n }))),
    await message(ctx.runAction(acts.inner, { n: -1 })), await message(ctx.runQuery("acts:none", {})), await message(ctx.runQuery(acts.add, {})),
    await message(ctx.runMutation(acts.add, { text: () => 1 })), await message((async () => ctx.db.query("notes"))()),
    await message((async () => ctx.runQuery(told, {}))()),
  ],
});
export const later = action({ ...any, handler: async (ctx: any) => { await ctx.scheduler.runAfter(0, acts.secret, { text: "later" }); const id = await ctx.scheduler.runAfter(60_000, acts.secret, { text: "never" }); await ctx.scheduler.cancel(id); return typeof id; } });
export const handles = action({ ...any, handler: async (ctx: any) => { const h = await createFunctionHandle(acts.secret); await ctx.runMutation(h, { text: "by handle" }); return h.startsWith("function://"); } });
export const files = action({
  ...any,
  handler: async (ctx: any, { size }: any) => {
    const id = await ctx.storage.store(new Blob([new Uint8Array(size).fill(7), "end"], { type: "text/x-test" }));
    const file: Blob = await ctx.storage.get(id);
    const end = await file.slice(-5).text();
    const m = await ctx.storage.getMetadata(id);
    await ctx.storage.delete(id);
    return [file.size, file.type, end, m.size, m.contentType, await ctx.storage.get(id), await message(ctx.storage.store("text"))];
  },
});
export const fails = action({ ...any, handler: async (_ctx: any, { how }: any) => { if (how === "thrown") throw "a text"; if (how === "data") throw new OneBaseError({ code: 7, list: [1] }); if (how === "own") throw new TypeError("secret"); (null as any).x; } });
/** Forgets to wait. */
export const forgets = action({ ...any, handler: async (ctx: any) => { void ctx.runMutation(acts.add, { text: "forgotten" }); setTimeout(() => ctx.runMutation(acts.add, { text: "too late" }).catch(() => {}), 20); return "gone"; } });
export const who = action({ ...any, handler: async (ctx: any) => [await ctx.auth.getUserIdentity(), Object.keys(ctx).sort(), typeof process.env.ONEBASE_ADMIN_KEY, process.env.ADDED ?? null] });

/** Computes for `ms` without a pause; below 0, forever. */
const compute = (ms: number) => { const from = Date.now(); let n = 0; while (ms < 0 || Date.now() - from < ms) n++; return n > 0; };
export const computes = action({ ...any, handler: async (ctx: any, { ms, after }: any) => { if (after === "query") await ctx.runQuery(acts.count, {}); if (after === "timer") await new Promise((r) => setTimeout(r, 5)); return compute(ms); } });
export const waits = action({ ...any, handler: async (ctx: any, { ms }: any) => { await new Promise((r) => setTimeout(r, ms)); return ctx.runQuery(acts.ping, {}); } });
/** For measuring: nothing, one call, and one of each. */
export const nothing = action({ ...any, handler: async () => 1 });
export const reads = action({ ...any, handler: async (ctx: any) => ctx.runQuery(acts.count, { text: "none" }) });
export const ping = query({ ...any, handler: async () => 1 });
export const asks = action({ ...any, handler: async (ctx: any) => ctx.runQuery(acts.ping, {}) });
export const puts = action({ ...any, handler: async (ctx: any) => ctx.runMutation(acts.add, { text: "put" }) });
/** Takes all memory, at once or bit by bit. */
export const hungry = action({ ...any, handler: async (_ctx: any, { bits }: any) => { const all: unknown[] = []; for (;;) { all.push(new Array(100_000).fill(1)); if (bits && all.length % 50 === 0) await new Promise((r) => setTimeout(r, 1)); } } });
export const spins = query({ ...any, handler: async (_ctx: any, { ms }: any) => compute(ms) });
export const spinsWriting = mutation({ ...any, handler: async (ctx: any, { ms }: any) => { await ctx.db.insert("notes", { text: "spins" }); return compute(ms); } });
export const leads = action({ ...any, handler: async (ctx: any, { what, ms }: any) => { await (what === "query" ? ctx.runQuery(acts.spins, { ms }) : what === "mutation" ? ctx.runMutation(acts.spinsWriting, { ms }) : ctx.runAction(acts.computes, { ms })); return "done"; } });
let calls = 0;
export const counts = action({ ...any, handler: async () => ++calls });

/** Calls other functions in every way there is to name one, rightly and wrongly. */
export const every = action({
  ...any,
  handler: async (ctx: any) => {
    const tries: [string, () => Promise<unknown>][] = [
      ["reference", () => ctx.runQuery(acts.ping)], ["name", () => ctx.runQuery("acts:ping")], ["dots", () => ctx.runQuery("acts.ping", {})], ["file", () => ctx.runQuery("acts.ts:ping", {})],
      ["internal", () => ctx.runMutation(acts.secret, { text: "by calls" })], ["handle", async () => ctx.runQuery(await createFunctionHandle(acts.ping), {})],
      ["nowhere", () => ctx.runQuery("acts:nowhere", {})], ["no module", () => ctx.runMutation("nowhere:x", {})], ["wrong kind", () => ctx.runMutation(acts.ping, {})], ["an action as a query", () => ctx.runQuery(acts.inner, { n: 1 })],
      ["no name", () => ctx.runQuery(undefined)], ["a number", () => ctx.runQuery(5)], ["a module", () => ctx.runQuery((anyApi as any).acts)], ["itself", () => ctx.runQuery(ping, {})],
      ["wrong arguments", () => ctx.runQuery(acts.strict, { n: "one" })], ["right arguments", () => ctx.runQuery(acts.strict, { n: 2 })], ["more arguments", () => ctx.runQuery(acts.strict, { n: 2, m: 1 })], ["no object", () => ctx.runQuery(acts.strict, 7)], ["wrong result", () => ctx.runQuery(acts.strict, { n: -1 })],
      ["wrong arguments to an action", () => ctx.runAction(acts.strictly, {})], ["wrong result of an action", () => ctx.runAction(acts.strictly, { n: -1 })], ["right result of an action", () => ctx.runAction(acts.strictly, { n: 1 })],
      ["fails", () => ctx.runMutation(acts.add, { text: "undone", fail: true })], ["an action that fails", () => ctx.runAction(acts.fails, { how: "own" })],
      ["writes in a query", () => ctx.runQuery(acts.writesWrongly, {})], ["fetches in a mutation", () => ctx.runMutation(acts.fetchesWrongly, {})],
      ["a mutation in a mutation", () => ctx.runMutation(acts.within, { fail: false })], ["one that fails there", () => ctx.runMutation(acts.within, { fail: true })],
    ];
    const all: unknown[] = [];
    for (const [name, call] of tries) all.push([name, await message((async () => call())())]);
    all.push(["ctx.db", (() => { try { return String(ctx.db); } catch (err: any) { return err.message; } })()]);
    all.push(["ctx", Object.keys(ctx), Object.keys({ ...ctx }), Object.keys(ctx.auth).sort(), Object.keys(ctx.storage).sort(), Object.keys(ctx.scheduler).sort(), "db" in ctx]);
    console.info("all called");
    return all;
  },
});
export const strict = query({ args: { n: v.number() }, returns: v.number(), handler: async (_ctx: any, { n }: any) => (n < 0 ? "wrong" : n + 1) as any });
export const strictly = action({ args: { n: v.number() }, returns: v.number(), handler: async (_ctx: any, { n }: any) => (n < 0 ? "wrong" : n + 1) as any });
export const writesWrongly = query({ ...any, handler: async (ctx: any) => ctx.db.insert("notes", { text: "never" }) });
export const fetchesWrongly = mutation({ ...any, handler: async () => { await fetch("http://127.0.0.1:1/"); } });
export const within = mutation({ ...any, handler: async (ctx: any, { fail }: any) => { await ctx.runMutation(acts.add, { text: "within" }); const n = await ctx.runQuery(acts.count, { text: "within" }); if (fail) throw new OneBaseError({ n }); return n; } });
/** In turns, and one after another. */
export const inOrder = action({
  ...any,
  handler: async (ctx: any) => {
    const seen: string[] = [];
    await Promise.all(["a", "b", "c"].map(async (x) => { for (let i = 0; i < 3; i++) await ctx.runMutation(acts.add, { text: `${x}${i} in order` }), seen.push(x + i); }));
    const texts = (await ctx.runQuery(acts.all, {})).filter((t: string) => t.endsWith("in order"));
    await ctx.runMutation(acts.add, { text: "seen at once" });
    return [seen.length, texts, await ctx.runQuery(acts.count, { text: "seen at once" })];
  },
});
export const pauses = mutation({ ...any, handler: async (ctx: any, { text }: any) => { await ctx.db.insert("notes", { text }); await new Promise((r) => setTimeout(r, 3)); return (await ctx.db.query("notes").collect()).at(-1).text; } });
export const last = query({ ...any, handler: async (ctx: any, { n }: any) => (await ctx.db.query("notes").order("desc").take(n)).map((note: any) => note.text) });
export const strictAdd = mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => void (await ctx.db.insert("notes", { text })) });
/** Mutations and queries side by side: each has to see all that the mutations before it did. `seed`: which ones. */
export const together = action({
  ...any,
  handler: async (ctx: any, { seed }: any) => {
    const roll = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), Math.floor(seed / 2 ** 16) % n);
    const ended: number[] = [];
    const some = Array.from({ length: 2 + roll(6) }, (_, i) => {
      const text = `t${i}`;
      const one = [
        () => ctx.runMutation(acts.add, { text }), () => ctx.runMutation(acts.strictAdd, { text }), () => ctx.runMutation(acts.add, { text, fail: true }), () => ctx.runMutation(acts.within, { fail: !roll(2) }),
        () => ctx.runMutation(acts.pauses, { text }), () => ctx.runMutation(acts.strictAdd, { text: i }), () => ctx.runMutation(acts.fetchesWrongly, {}), () => ctx.runMutation("acts:none", {}), () => ctx.runQuery(acts.ping),
      ][roll(9)]!();
      return message(one.then((got: any) => (/^[0-9a-z]{20}$/.test(got) ? "an id" : got)).finally(() => ended.push(i)));
    });
    return [await Promise.all(some), await ctx.runQuery(acts.last, { n: 4 }), ended.length];
  },
});

/** What it had for this call only, once others run beside it. */
export const beside = action({ ...any, handler: async (ctx: any, { n }: any) => { console.log("begins", n); const got = await ctx.runQuery(acts.strict, { n }); await ctx.runMutation(acts.add, { text: `beside ${n}` }); console.log("ends", n); return got; } });

/** Goes over a limit after writing, unless `how` is "well". */
export const spoils = internalMutation({
  ...any,
  handler: async (ctx: any, { text, how }: any) => {
    await ctx.db.insert("notes", { text });
    if (how === "endless") for (;;);
    if (how === "hungry") for (const all: string[][] = []; ; ) all.push(new Array(100_000).fill(text));
  },
});
/** Four mutations side by side, the third of which goes over a limit. Returns which of them were done. */
export const spoilt = action({
  ...any,
  handler: async (ctx: any, { text, how }: any) => await Promise.all([0, 1, 2, 3].map((i) => ctx.runMutation(acts.spoils, { text: `${text} ${i}`, how: i === 2 ? how : "well" }).then(() => true, () => false))),
});

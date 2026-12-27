// What an app may do in a mutation or query apart from the usual, each by its name.
import { action, anyApi, internalMutation, internalQuery, mutation, query } from "onebase/server";
import { OneBaseError, v } from "onebase/values";

const { ways } = anyApi as any;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (fn: () => unknown) => { try { return fn(); } catch (err: any) { return `threw ${err.name}: ${err.message}`; } };
const tried = async (fn: () => unknown) => { try { return (await fn()) ?? null; } catch (err: any) { return `threw ${err.name}: ${err.message}`; } };
const add = (ctx: any, name: string, more = {}) => ctx.db.insert("docs", { name, ...more });

class Point { constructor(readonly x: number) {} }
const circle: any = { name: "circle" };
circle.a = circle;
const deep = (n: number) => { let d: any = 1; for (let i = 0; i < n; i++) d = i % 2 ? [d] : { d }; return d; };
const holes: any[] = [1];
holes[3] = 2;
const parent = { inherited: 1 };
/** Values a client can't send. */
const values: Record<string, () => any> = {
  undefinedField: () => ({ name: "v", n: undefined, a: 1 }), nestedUndefined: () => ({ name: "v", a: { x: undefined, y: [{ z: undefined }] } }), onlyUndefined: () => ({ name: undefined }),
  undefinedInList: () => ({ name: "v", a: [1, undefined] }), holes: () => ({ name: "v", a: holes }), minusZero: () => ({ name: "v", n: -0, a: [-0, { x: -0 }] }),
  nan: () => ({ name: "v", n: NaN }), infinity: () => ({ name: "v", a: [Infinity] }), date: () => ({ name: "v", a: new Date(5) }), nestedDate: () => ({ name: "v", a: { when: [new Date(5)] } }),
  point: () => ({ name: "v", a: new Point(1) }), pointItself: () => new Point(1), map: () => ({ name: "v", a: new Map([[1, 2]]) }), bytes: () => ({ name: "v", a: new Uint8Array(2) }), boxed: () => ({ name: "v", a: new String("s") }),
  fn: () => ({ name: "v", a: () => 1 }), symbol: () => ({ name: "v", a: Symbol("s") }), bigint: () => ({ name: "v", a: 1n }), error: () => ({ name: "v", a: new Error("e") }),
  toJSON: () => ({ name: "v", a: { toJSON: () => 5 } }), toJSONText: () => ({ name: "v", a: { toJSON: "text" } }), symbolKey: () => ({ name: "v", [Symbol("k")]: 1 }),
  getter: () => ({ name: "v", get a() { return 7; } }), nestedGetter: () => ({ name: "v", a: { get x() { return { y: undefined, z: 1 }; } } }), badGetter: () => ({ name: "v", get a() { throw new Error("no"); } }),
  hidden: () => Object.defineProperty({ name: "v" }, "a", { value: 1, enumerable: false }), noPrototype: () => ({ name: "v", a: Object.assign(Object.create(null), { x: 1 }) }), noPrototypeItself: () => Object.assign(Object.create(null), { name: "v" }),
  otherPrototype: () => ({ name: "v", a: Object.assign(Object.create(parent), { x: 1 }) }), frozen: () => Object.freeze({ name: "v", a: Object.freeze([1]) }), proxy: () => new Proxy({ name: "v", a: 1 }, {}), nestedProxy: () => ({ name: "v", a: new Proxy([1, 2], {}) }),
  protoKey: () => JSON.parse('{"name":"v","a":{"__proto__":{"x":1},"y":2}}'), numbers: () => ({ name: "v", a: { 10: 1, b: 2, 2: 3, "-1": 4, "01": 5 } }), half: () => ({ name: "half \ud83e", a: ["\udd84 a", "\\ud83e", { "\ud83e": 1 }] }), pair: () => ({ name: "🩸", a: "\u0000\u2028" }),
  joined: () => ({ name: "v".repeat(300) + "w".repeat(3000), a: "é" + "x".repeat(9000) }), circle: () => circle, deep150: () => ({ name: "v", a: deep(150) }), deep198: () => ({ name: "v", a: deep(198) }), deep199: () => ({ name: "v", a: deep(199) }), deep200: () => ({ name: "v", a: deep(200) }), deep500: () => ({ name: "v", a: deep(500) }), deep999: () => ({ name: "v", a: deep(999) }), deep1000: () => ({ name: "v", a: deep(1000) }), deep1200: () => ({ name: "v", a: deep(1200) }),
  same: () => { const x = { y: 1 }; return { name: "v", a: [x, x], b: x }; }, list: () => [1], text: () => "text", nothing: () => null, missing: () => undefined, number: () => 5, empty: () => ({}), unknown: () => ({ name: "v", z: 1 }), unknownUndefined: () => ({ name: "v", z: undefined }),
  wrong: () => ({ name: 5, n: "five" }), withId: () => ({ _id: "x", name: "v" }), withTime: () => ({ _creationTime: 5, name: "v" }), undefinedId: () => ({ _id: undefined, _creationTime: undefined, name: "v" }), extended: () => { const a: any = [1, 2]; a.more = 1; return { name: "v", a }; }, resized: () => { const a: any = [1, 2]; a.length = 4; return { name: "v", a }; },
};
export const valueNames = query({ args: {}, handler: async () => Object.keys(values) });
/** Writes one of those in every way, and says what's stored after each. */
export const write = mutation({
  args: { value: v.string(), table: v.string() },
  handler: async (ctx: any, { value, table }: any) => {
    const seen: unknown[] = [];
    const look = async (id: any) => { const d = typeof id === "string" && id.length === 20 ? await ctx.db.get(id) : id; return d && typeof d === "object" ? JSON.stringify(d, (k, x) => (k === "_id" || k === "_creationTime" ? undefined : x)) + Object.keys(d).join() : d; };
    seen.push(await look(await tried(() => ctx.db.insert(table, values[value]!()))));
    const id = await add(ctx, "before", { n: 5, a: { x: 1 }, b: "kept" });
    for (const how of ["patch", "replace"]) seen.push(await tried(() => ctx.db[how](id, values[value]!())), await look(id));
    return seen;
  },
});

const all: Record<string, (ctx: any) => unknown> = {
  // ctx itself.
  keys: (ctx) => [Object.keys(ctx), Object.keys(ctx.db), Object.keys(ctx.auth), Object.keys(ctx.storage), ctx.scheduler && Object.keys(ctx.scheduler)],
  forIn: (ctx) => { const seen = []; for (const k in ctx) seen.push([k, typeof ctx[k]]); for (const k in ctx.db) seen.push([k, typeof ctx.db[k]]); return seen; },
  json: (ctx) => [JSON.stringify(ctx), JSON.stringify(ctx.db), String(ctx), "db" in ctx, "nope" in ctx, ctx.nope, Object.hasOwn(ctx, "auth"), Object.hasOwn(ctx.db, "get"), ctx instanceof Object],
  same: (ctx) => [ctx.db === ctx.db, ctx.db.get === ctx.db.get, ctx.auth === ctx.auth, ctx.storage === ctx.storage, ctx.runQuery === ctx.runQuery, ctx.scheduler === ctx.scheduler, { ...ctx }.db === ctx.db, { ...ctx }.auth === ctx.auth],
  spread: async (ctx) => { const mine = { ...ctx, user: "ada" }; await tried(() => add(mine, "spread")); return [mine.user, Object.keys(mine), await mine.runQuery(ways.names, {}), (await mine.db.query("docs").collect()).length]; },
  taken: async ({ db: { insert, get, query, patch }, auth: { getUserIdentity }, runQuery }) => { const id = await tried(() => insert("docs", { name: "taken" })); await tried(() => patch(id, { n: 1 })); return [await getUserIdentity(), (await tried(() => get(id)) as any)?.n, (await query("docs").collect()).length, await runQuery(ways.names, {})]; },
  wrapped: async (ctx) => {
    const seen: string[] = [];
    const db = { ...ctx.db, insert: (table: string, doc: any) => (seen.push(table), ctx.db.insert(table, { ...doc, b: "wrapped" })) };
    const id = await tried(() => add({ ...ctx, db }, "wrapped"));
    return [seen, (await tried(() => db.get(id)) as any)?.b];
  },
  proxied: async (ctx) => { const seen: string[] = []; const p = new Proxy(ctx, { get: (t, k, r) => (seen.push(String(k)), Reflect.get(t, k, r)) }); await tried(() => add(p, "proxied")); return [typeof p.auth.getUserIdentity, seen.filter((k) => !k.startsWith("Symbol"))]; },
  derived: async (ctx) => { const mine = Object.create(ctx); mine.own = 1; const db = Object.create(ctx.db); return [Object.keys(mine), typeof mine.storage.getUrl, await tried(() => db.insert("docs", { name: "derived" })).then((x) => String(x).length === 20 || x), mine.auth === ctx.auth]; },
  changed: (ctx) => { ctx.db = 1; ctx.auth = 2; ctx.more = 3; delete ctx.storage; const db = ctx.db; return [db, ctx.auth, ctx.more, Object.keys(ctx), "storage" in ctx]; },
  changedDb: async (ctx) => { ctx.db.insert = async () => "mine"; ctx.db.extra = 1; delete ctx.db.patch; return [await ctx.db.insert("docs", {}), Object.keys(ctx.db), typeof ctx.db.patch]; },
  frozen: (ctx) => { Object.freeze(ctx); return [Object.isFrozen(ctx), said(() => { ctx.db = 1; }) !== undefined, typeof ctx.runQuery, Object.keys(ctx)]; },
  assigned: (ctx) => [Object.keys(Object.assign({}, ctx)), Object.entries(ctx).map(([k, x]) => [k, typeof x]), Object.values(ctx.db).map((x) => typeof x)],

  // Errors.
  throws: async (ctx) => { await add(ctx, "lost"); throw new OneBaseError({ code: "no", n: 1 } as any); },
  throwsAtOnce: () => { throw new Error("at once"); },
  throwsText: async () => { throw "text"; },
  throwsNothing: async () => { throw undefined; },
  rejects: () => Promise.reject(new OneBaseError("rejected")),
  plain: () => 5,
  nothing: () => {},
  thenable: () => ({ then: (ok: (x: unknown) => void) => ok("from a thenable") }),
  catches: async (ctx) => { await add(ctx, "kept 1"); const why = await tried(() => ctx.runMutation(ways.inner, { fail: true })); await add(ctx, "kept 2"); return why; },
  catchesDeeper: async (ctx) => [await tried(() => ctx.runMutation(ways.outer, { fail: false, inner: true })), await tried(() => ctx.runMutation(ways.outer, { fail: true, inner: false })), await tried(() => ctx.runMutation(ways.inner, { fail: "yes" }))],
  nested: async (ctx) => [await ctx.runMutation(ways.inner, { fail: false }), await ctx.runQuery(ways.innerQuery, { n: 2 }), await tried(() => ctx.runQuery(ways.innerQuery, { n: "x" })), await tried(() => ctx.runMutation(ways.innerQuery, { n: 1 })), await tried(() => ctx.runMutation("ways:none", {}))],
  nestedTogether: async (ctx) => await Promise.all([ctx.runMutation(ways.inner, { fail: false }), ctx.runQuery(ways.innerQuery, { n: 1 }), tried(() => add(ctx, "beside"))]).then((l) => l.length),
  badIds: async (ctx) => {
    const seen = [];
    const id = await add(ctx, "there");
    const other = await ctx.db.insert("loose", {});
    for (const how of ["get", "patch", "replace", "delete"]) {
      for (const args of [[], [undefined], [null], [""], [5], ["nope"], ["0".repeat(20)], ["docs", other], ["docs", "nope"], ["nope", id], ["docs", 5], [5, id], [id.toUpperCase()]]) {
        if (how === "patch" || how === "replace") args.push({ name: "x" } as any);
        seen.push(await tried(() => ctx.db[how](...args)));
      }
    }
    return [seen.map((x) => (x && typeof x === "object" ? "a document" : x)), await tried(() => ctx.db.patch("docs", id, { n: 3 })), await tried(() => ctx.db.replace("docs", id, { name: "y" })), (await ctx.db.get("docs", id)).name, await tried(() => ctx.db.delete("docs", id)), await ctx.db.get(id), await tried(() => ctx.db.delete(id))];
  },
  badTables: async (ctx) => { const seen = []; for (const t of [undefined, null, 5, "", "nope", "limiter.rateLimits", "_scheduled", "__proto__", "constructor", {}]) seen.push(await tried(() => ctx.db.insert(t, { name: "x" })), said(() => ctx.db.normalizeId(t, "x"))); return seen; },
  patches: async (ctx) => {
    const id = await add(ctx, "p", { n: 1, a: { x: 1, y: 2 }, b: 3 });
    const doc = await ctx.db.get(id);
    const seen = [];
    for (const value of [{ ...doc, n: 2 }, { _id: id, n: 3 }, { _id: "other" }, { _creationTime: 1 }, { b: undefined }, { name: undefined }, {}, { a: { z: 1 } }, { n: null }, 5, null, [1]]) seen.push(await tried(() => ctx.db.patch(id, value)), Object.entries(await ctx.db.get(id)).filter(([k]) => k[0] !== "_"));
    return seen;
  },
  wrongShape: async (ctx) => {
    const id = await add(ctx, "s");
    const good = { text: "t", count: 1, yes: true, nothing: null, any: [1], doc: id, file: "0".repeat(20), one: 1, list: [1, 2.5], object: { a: "a" }, record: { a: 1, 2: 3 }, either: { x: 1 } };
    const other: unknown[] = [undefined, null, 0, 1, NaN, "", "text", true, [], [1], ["1"], [undefined], {}, { a: "a" }, { a: "a", b: undefined }, { a: "a", c: 1 }, { a: 1 }, { x: 1 }, { x: "1" }, id, new Point(1)];
    const seen: unknown[] = [];
    for (const field of [...Object.keys(good), "maybe", "more"]) for (const x of other) { const r: any = await tried(() => ctx.db.insert("typed", { ...good, [field]: x })); seen.push(r.length === 20 ? 1 : r); }
    return seen;
  },

  // After the call has ended, or beside it.
  keepsCtx: async (ctx) => { kept = ctx; kept.taken = ctx.db.insert; await add(ctx, "kept"); },
  forgets: async (ctx) => { add(ctx, "not waited for"); const id = await add(ctx, "f"); ctx.db.patch(id, { n: 9 }); },
  forgetsMore: async (ctx) => { const ids = await Promise.all(["f1", "f2", "f3"].map((n) => add(ctx, n))); ids.forEach(async (id: string) => { const d = await ctx.db.get(id); await ctx.db.patch(id, { b: d.name }); }); },
  waits: async (ctx) => { await add(ctx, "before waiting"); await sleep(20); await add(ctx, "after waiting"); return "waited"; },

  // What few mutations use.
  schedules: async (ctx) => { const a = await ctx.scheduler.runAfter(0, ways.later, { name: "scheduled" }); const b = await ctx.scheduler.runAt(Date.now() + 5, ways.later, { name: "canceled" }); await ctx.scheduler.cancel(b); return [typeof a, await tried(() => ctx.scheduler.runAfter(0, "ways:none", {})), (await ctx.db.query("docs").collect()).filter((d: any) => d.name === "scheduled").length]; },
  schedulesAndFails: async (ctx) => { await ctx.scheduler.runAfter(0, ways.later, { name: "never" }); throw new OneBaseError("after scheduling"); },
  stores: async (ctx) => [typeof (await ctx.storage.generateUploadUrl()), await ctx.storage.getUrl("nope"), await ctx.storage.getMetadata("nope"), await tried(() => ctx.storage.confirmUpload("nope")), await tried(() => ctx.storage.delete("nope"))],
  whoIs: async (ctx) => [await ctx.auth.getUserIdentity(), await tried(() => ctx.auth.setPassword("x", "y")), await tried(() => ctx.auth.endSessions("nobody"))],
  limits: async (ctx) => { const seen = []; for (let i = 0; i < 3; i++) seen.push((await ctx.components.limiter.limit({ name: "posts", key: "k" })).ok); return [...seen, said(() => ctx.components.nope), said(() => ctx.components.limiter.nope)]; },
  fetches: async () => await fetch("http://127.0.0.1:1/"),
  logs: async (ctx) => { console.log("one", { two: 3 }); await add(ctx, "logs"); console.warn("three"); },
  ofUser: async (ctx) => { const id = await ctx.db.insert("users", { email: "x@example.com" }); await ctx.db.patch(id, { email: "y@example.com" }); await ctx.db.delete(id); return await ctx.db.get(id); },
  otherTables: async (ctx) => {
    const f = await ctx.db.insert("found", { name: "f", text: "some words" });
    await ctx.db.patch(f, { text: "other words" });
    const t = await ctx.db.insert("timed", { name: "t" });
    await ctx.db.replace(t, { name: "u" });
    const found = async (w: string) => (await ctx.db.query("found").withSearchIndex("by_text", (q: any) => q.search("text", w)).collect()).length;
    const before = [await found("some"), await found("other")];
    await ctx.db.delete(f);
    return [...before, await found("other"), (await ctx.db.query("timed").withIndex("by_time").first()).name];
  },

  // More than ctx.db, after it has been used, and it again.
  clock: async (ctx) => { const id = "0".repeat(20); const before = [await ctx.db.get(id), (await ctx.db.query("docs").collect()).length]; const at = [typeof Date.now(), typeof Math.random(), typeof new Date().getTime()]; return [before, at, await ctx.db.get(id), (await ctx.db.query("docs").first())?.name ?? null]; },
  asksLate: async (ctx) => { const all = await ctx.db.query("docs").collect(); const who = await ctx.auth.getUserIdentity(); return [all.length, who?.subject ?? null, all[0] && (await ctx.db.get(all[0]._id))?.name, (await ctx.db.query("loose").collect()).length]; },
  asksAtOnce: async (ctx) => await Promise.all([ctx.db.get("0".repeat(20)), ctx.auth.getUserIdentity(), ctx.db.query("docs").first().then((d: any) => d?.name ?? null), ctx.runQuery(ways.innerQuery, { n: 3 })]),
  refused: async (ctx) => { const seen = []; for (const fn of [() => ctx.db.get(5), () => ctx.db.get("nope", "x"), () => ctx.db.query("nope").first(), () => ctx.db.normalizeId("docs", "x")]) seen.push(await tried(fn), (await ctx.db.query("docs").collect()).length); return seen; },
  normal: async (ctx) => { const d = await ctx.db.query("docs").first(); const id = d?._id ?? "0".repeat(20); return [ctx.db.normalizeId("docs", id) === id, ctx.db.normalizeId("loose", id), ctx.db.normalizeId("docs", id.toUpperCase()) === id, said(() => ctx.db.normalizeId("nope", id)), said(() => ctx.db.normalizeId())]; },
  /** Goes on reading after its answer, once in each round. */
  readsOn: (ctx) => { void (async () => { for (let i = 0; i < 40; i++) { await null; void ctx.db.query("docs").collect(); void ctx.db.get("0".repeat(20)); } })(); return "read on"; },
  readsOnAndFails: (ctx) => { void (async () => { for (let i = 0; i < 40; i++) { await null; void ctx.db.get("0".repeat(20)); } })(); throw new Error("at once"); },
  hands: (ctx) => ctx.db.query("docs").collect().then((l: any[]) => l.length),
  settledBefore: (ctx) => { const p = ctx.db.query("docs").first(); return p.then(() => p).then((d: any) => d?.name ?? "none"); },
  bigAnswer: () => ({ list: Array.from({ length: 5000 }, (_, i) => ({ i, text: "é\"\\\n" })), none: undefined }),
  bytes: () => new Uint8Array([1, 2, 3]),
  buffer: () => new Uint8Array([1, 2, 3]).buffer,
  strange: () => ({ n: -0, big: 1e21, small: 1e-7, half: "\ud83e", nested: { a: undefined, b: [undefined, null] } }),

  // Functions that call others, and what they pass on.
  nestedAnswers: async (ctx) => { const seen = []; for (const x of [undefined, null, 5, { a: 1 }, { a: 1, b: "b" }, { a: "1" }, { a: 1, c: 1 }, { a: 1, b: undefined }]) seen.push(ctx.scheduler && (await tried(() => ctx.runMutation(ways.returns, { x }))), await tried(() => ctx.runQuery(ways.text, { x })), await tried(() => ctx.runQuery(ways.object, { x }))); return seen; },
  nestedArgs: async (ctx) => { const seen = []; for (const args of [undefined, null, {}, [], "text", 5, { n: 1, m: undefined }, { n: undefined }, new Point(1), Object.assign(Object.create(null), { n: 1 })]) for (const fn of [ways.innerQuery, ways.anything, ways.names]) seen.push(await tried(() => ctx.runQuery(fn, args))); return seen; },
  nestedNames: async (ctx) => { const seen = []; for (const fn of ["ways:innerQuery", "ways.innerQuery", "ways/innerQuery", ways.innerQuery, "ways:nope", "nope:nope", "ways:inner", "ways:viaAction", "", undefined, null, 5, {}, ways, ctx]) for (const how of ["runQuery", "runMutation"]) seen.push([how, await tried(() => ctx[how] && ctx[how](fn, { n: 1 }))]); return seen; },
  nestedThrows: async (ctx) => { const seen = []; for (const what of ["error", "data", "text", "nothing", "at once"]) for (const fn of [ways.throwing, ctx.scheduler && ways.throwingThere]) seen.push(fn && (await (fn === ways.throwing ? ctx.runQuery : ctx.runMutation)(fn, { what }).then(() => "didn't", (err: any) => [typeof err, String(err), err?.data ?? null]))); return seen; },
  nestedKeeps: async (ctx) => { await ctx.runQuery(ways.keeping, {}); const seen = [await tried(async () => (await held.db.query("docs").collect()).length), await tried(async () => await held.auth.getUserIdentity()), await tried(() => held.storage.getUrl("nope")), await tried(() => held.runQuery(ways.innerQuery, { n: 7 }))]; if (ctx.scheduler) { await ctx.runMutation(ways.keepingThere, {}); seen.push(await tried(() => add(held, "too late")), await tried(() => held.scheduler.runAfter(1e9, ways.later, { name: "too late" })), await tried(() => held.runMutation(ways.inner, { fail: false })), await tried(async () => (await held.db.query("docs").collect()).length), await tried(async () => await held.auth.getUserIdentity())); } return seen; },
  nestedCtx: async (ctx) => [await ctx.runQuery(ways.ofCtx, {}), ctx.scheduler && (await ctx.runMutation(ways.ofCtxThere, {}))],
  nestedChanges: async (ctx) => { const args = { n: 1, list: [1] }; const got = await ctx.runQuery(ways.changing, args); return [args, got === args]; },
  nestedDeep: async (ctx) => [await tried(() => ctx.runQuery(ways.down, { n: 12 })), ctx.scheduler && (await tried(() => ctx.runMutation(ways.downThere, { n: 12 })))],
  nestedMore: async (ctx) => { const out = []; if (!ctx.scheduler) return null; for (const how of ["storage", "limiter", "auth", "clock", "schedules"]) for (const fail of [false, true]) out.push(await tried(() => ctx.runMutation(ways.more, { how, fail })), (await ctx.db.query("docs").collect()).length); return out; },
  schedulesOdd: async (ctx) => {
    const seen = [], fn = ways.later;
    for (const ms of [undefined, null, NaN, Infinity, "5", "x", {}, true, 4e12, new Date(4e12)]) seen.push(await tried(async () => typeof (await ctx.scheduler.runAfter(ms, "ways:none", {}))));
    for (const at of [undefined, null, NaN, "x", {}, new Date(NaN)]) seen.push(await tried(async () => typeof (await ctx.scheduler.runAt(at, fn, { name: "never" }))));
    for (const at of [4e12, new Date(4e12 + 1), 4e12 + 2.5, "4000000000003", 4e12 + 4]) seen.push(await tried(async () => typeof (await ctx.scheduler.runAt(at, fn, { name: "far off" }))));
    for (const [i, args] of [undefined, null, [], [1], "text", 5, { a: undefined, b: 1 }, { toJSON: () => ({ c: 1 }) }, { a: 1n }, { a: circle }, { a: new Date(5) }, { a: "\ud83e é" }].entries()) seen.push(await tried(async () => typeof (await ctx.scheduler.runAt(41e11 + i, fn, args))));
    for (const to of ["ways:later", ways.innerQuery, ways.viaAction, "ways:nope", undefined, 5, {}]) seen.push(await tried(async () => typeof (await ctx.scheduler.runAt(42e11, to, { name: "x" }))));
    return seen;
  },
  urls: async (ctx) => { const seen = []; for (const id of [undefined, null, 5, {}, "", "nope", "é", "0".repeat(20), new String("nope")]) seen.push(await tried(() => ctx.storage.getUrl(id))); return seen; },

  // Too long.
  neverEnds: async (ctx) => { await add(ctx, "never saved"); await new Promise(() => {}); },
  loops: async (ctx) => { await add(ctx, "never saved"); for (;;); },
  loopsAtOnce: () => { for (;;); },
  loopsWithin: async (ctx) => { if (ctx.scheduler) await add(ctx, "never saved"); await tried(() => ctx.runQuery(ways.forever, {})); },
  loopsWithinThere: async (ctx) => { await tried(() => ctx.runMutation(ways.foreverThere, {})); await add(ctx, "never saved"); },

  // Too much.
  tooMany: async (ctx) => { for (let i = 0; i < 128_001; i++) await ctx.db.insert("loose", { i }); },
  tooManyCaught: async (ctx) => { try { for (let i = 0; i < 128_001; i++) await ctx.db.insert("loose", { i }); } catch (err: any) { await tried(() => add(ctx, "more")); return err.message; } },
  tooManyNested: async (ctx) => { const why = await tried(() => ctx.runMutation(ways.many, {})); return [why, await tried(() => add(ctx, "more"))]; },
  tooBig: async (ctx) => { const why = await tried(() => ctx.db.insert("loose", { text: "é".repeat(9 * 2 ** 20) })); await add(ctx, "small"); return why; },
};
let kept: any, held: any;
export const names = query({ args: {}, handler: async () => Object.keys(all).length });
export const allNames = query({ args: {}, handler: async () => Object.keys(all) });
const args = { way: v.string() };
export const change = mutation({ args, handler: (ctx: any, { way }: any) => all[way]!(ctx) as any });
export const ask = query({ args, handler: (ctx: any, { way }: any) => all[way]!(ctx) as any });
export const useKept = mutation({ args: {}, handler: async () => [await tried(() => kept.db.insert("docs", { name: "too late" })), await tried(() => kept.taken("docs", { name: 5 })), typeof kept.auth.getUserIdentity, Object.keys(kept).length] });

export const inner = internalMutation({ args: { fail: v.boolean() }, handler: async (ctx: any, { fail }: any) => { const id = await add(ctx, "inner"); await ctx.db.patch(id, { n: 1 }); if (fail) throw new Error("inner failed"); return (await ctx.db.get(id)).n; } });
export const outer = internalMutation({ args: { fail: v.boolean(), inner: v.boolean() }, handler: async (ctx: any, a: any) => { await add(ctx, "outer"); const why = await tried(() => ctx.runMutation(ways.inner, { fail: a.inner })); if (a.fail) throw new Error("outer failed"); return why; } });
export const innerQuery = internalQuery({ args: { n: v.number() }, handler: async (ctx: any, { n }: any) => [n, (await ctx.db.query("docs").collect()).length] });
export const later = internalMutation({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => void (await add(ctx, name)) });
export const forever = internalQuery({ args: {}, handler: async (ctx: any) => { await ctx.db.query("docs").first(); for (;;); } });
export const foreverThere = internalMutation({ args: {}, handler: async (ctx: any) => { await add(ctx, "never saved"); for (;;); } });
export const anything = internalQuery({ handler: async (_ctx: any, args: any) => args } as any);
const throwIt = (what: string) => { throw what === "data" ? new OneBaseError({ code: 5 } as any) : what === "text" ? "text" : what === "nothing" ? undefined : new Error(what); };
const throwing_ = { args: { what: v.string() }, handler: (_ctx: any, { what }: any) => (what === "at once" ? throwIt(what) : Promise.resolve().then(() => throwIt(what))) as any };
export const throwing = internalQuery(throwing_), throwingThere = internalMutation(throwing_);
const keeping_ = { args: {}, handler: async (ctx: any) => void (held = ctx) };
export const keeping = internalQuery(keeping_), keepingThere = internalMutation(keeping_);
const ofCtx_ = { args: {}, handler: async (ctx: any) => [Object.keys(ctx), Object.keys(ctx.db), Object.keys(ctx.auth), Object.keys(ctx.storage), Object.keys(ctx.scheduler ?? {}), JSON.stringify(ctx), ctx.auth === ctx.auth, { ...ctx }.runQuery === ctx.runQuery] };
export const ofCtx = internalQuery(ofCtx_), ofCtxThere = internalMutation(ofCtx_);
export const changing = internalQuery({ args: { n: v.number(), list: v.any() }, handler: async (_ctx: any, args: any) => ((args.n = 2), args.list.push(2), args) });
export const down = internalQuery({ args: { n: v.number() }, handler: async (ctx: any, { n }: any): Promise<unknown> => (n ? await ctx.runQuery(ways.down, { n: n - 1 }) : (await ctx.db.query("docs").collect()).length) });
export const downThere = internalMutation({ args: { n: v.number() }, handler: async (ctx: any, { n }: any): Promise<unknown> => { await add(ctx, `down ${n}`); if (n === 3) await tried(() => ctx.runMutation(ways.inner, { fail: true })); return n ? await ctx.runMutation(ways.downThere, { n: n - 1 }) : (await ctx.db.query("docs").collect()).length; } });
export const more = internalMutation({ args: { how: v.string(), fail: v.boolean() }, handler: async (ctx: any, { how, fail }: any) => {
  await add(ctx, `more ${how}`);
  const got = how === "storage" ? await ctx.storage.getMetadata("nope") : how === "limiter" ? (await ctx.components.limiter.limit({ name: "posts", key: "more" })).ok : how === "auth" ? await ctx.auth.getUserIdentity() : how === "clock" ? typeof Date.now() : typeof (await ctx.scheduler.runAfter(1e9, ways.later, { name: `more ${fail}` }));
  await add(ctx, `more after ${how}`);
  if (fail) throw new Error("no more");
  return got;
} });
export const many = internalMutation({ args: {}, handler: async (ctx: any) => { for (let i = 0; i < 128_001; i++) await ctx.db.insert("loose", { i }); } });
/** The caller's own document. */
export const me = query({ args: {}, handler: async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); return who && [Object.keys(who), who.email, who.name ?? null]; } });
export const meThere = mutation({ args: {}, handler: async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); return who && [Object.keys(who), who.email, who.name ?? null]; } });
export const callMe = mutation({ args: { name: v.string() }, handler: async (ctx: any, { name }: any) => { const who = await ctx.auth.getUserIdentity(); await ctx.db.patch(who.subject, { name }); return name; } });
export const removeMe = mutation({ args: {}, handler: async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); await ctx.db.delete(who.subject); } });
export const viaAction = action({ args, handler: async (ctx: any, { way }: any) => await tried(() => ctx.runMutation(ways.change, { way })) });

// Arguments and answers.
const kinds = {
  text: v.string(), count: v.number(), yes: v.boolean(), nothing: v.null(), any: v.any(), doc: v.id("docs"), file: v.id("_storage"), one: v.literal(1), word: v.literal("a"), list: v.array(v.number()),
  object: v.object({ a: v.string(), b: v.optional(v.number()), "1": v.optional(v.any()) }), record: v.record(v.string(), v.id("docs")), either: v.union(v.string(), v.null(), v.object({ x: v.union(v.literal(1), v.array(v.id("docs"))) })), maybe: v.optional(v.string()), none: v.union(),
};
export const kindNames = query({ args: {}, handler: async () => Object.keys(kinds) });
const taking = (kind: keyof typeof kinds) => query({ args: { x: kinds[kind] } as any, returns: v.object({ got: kinds[kind] }) as any, handler: async (_ctx: any, { x }: any) => ({ got: x }) });
export const text = taking("text"), count = taking("count"), yes = taking("yes"), nothing = taking("nothing"), any = taking("any"), doc = taking("doc"), file = taking("file"), one = taking("one"), word = taking("word"), list = taking("list"), object = taking("object"), record = taking("record"), either = taking("either"), maybe = taking("maybe"), none = taking("none");
export const free = mutation({ handler: async (_ctx: any, args: any) => args } as any);
export const returns = mutation({ args: { x: v.any() }, returns: v.object({ a: v.number(), b: v.optional(v.string()) }), handler: async (ctx: any, { x }: any) => { await add(ctx, "returned"); return x; } });
export const end = mutation({ args: {}, handler: async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); await ctx.auth.endSessions(who.subject); await add(ctx, "signed out"); } });

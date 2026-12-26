// What an app may do to a document it has read. The Blood server hands out documents that are still text until
// somebody looks inside, and nobody should be able to tell.
import { mutation, query } from "onebase/server";
import { v } from "onebase/values";

const odd = {
  "": "empty name", "10": "ten", "2": "two", "-1": 1, "a b": [1, [2, [3, {}]], []], __proto__x: null, toJSON: "not a function", length: 3, constructor: "c", "é": "ü", "日本": "語 🩸 \ud83e",
  escapes: "\"\\/\b\f\n\r\t\u0000\u001f\u007f\u0080\u2028", numbers: [0, -0, 1.5, -2.25, 1e21, 1e-7, 123456789012345680000, 0.1 + 0.2, 5e-324, 1.7976931348623157e308, 2 ** 53, -(2 ** 31), 2 ** 31, 1767225600000.123, 0.001, 1.005],
  deep: { a: { b: { c: [{ d: true }, { d: false }, { e: null }] } } }, same: [{ x: 1, y: { x: 2 } }, { x: 3, y: { x: 4, z: 5 } }, { y: 1, x: 2 }], long: "x".repeat(3000) + "é".repeat(20),
};
export const fill = mutation({
  args: {},
  handler: async (ctx) => {
    await ctx.db.insert("loose", { kind: "odd", ...odd } as any);
    await ctx.db.insert("loose", { kind: "empty" } as any);
    await ctx.db.insert("loose", { kind: "many", ...Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`f${i}`, i])) } as any);
    await ctx.db.insert("loose", { kind: "list", items: Array.from({ length: 30 }, (_, i) => ({ i, name: `n${i}`, ...(i % 3 && { extra: i }) })) } as any);
  },
});

const ways: Record<string, (doc: any, other: any) => unknown> = {
  untouched: (d) => d,
  twice: (d) => [d, d, { again: d }],
  nested: (d) => ({ rows: [{ d }], n: 1 }),
  get: (d) => [d.kind, d.missing, d.deep?.a.b.c[0].d, d["10"], d.toJSON, d.length, d.constructor === Object, typeof d.hasOwnProperty],
  getThenReturn: (d) => (d.kind, d),
  missingThenReturn: (d) => (d.nothing, d),
  keys: (d) => [Object.keys(d), d],
  entries: (d) => Object.entries(d),
  forIn: (d) => { const k = []; for (const x in d) k.push(x); return k; },
  has: (d) => ["kind" in d, "nope" in d, "toString" in d, Object.hasOwn(d, "kind"), Object.hasOwn(d, "toString"), Reflect.has(d, "_id")],
  spread: (d) => ({ ...d, more: 1 }),
  rest: ({ _id, kind, ...rest }) => rest,
  assignFrom: (d) => Object.assign({ first: 1 }, d),
  assignTo: (d) => Object.assign(d, { kind: "changed", added: [1] }),
  set: (d) => { d.kind = "set"; d.fresh = { a: 1 }; return d; },
  setMissing: (d) => { d.a1 = 1; d["7"] = "seven"; return d; },
  setNested: (d) => { if (d.deep) d.deep.a.b.c.push("new"); return d; },
  remove: (d) => { delete d.kind; delete d.nothing; return d; },
  describe: (d) => { const p = Object.getOwnPropertyDescriptor(d, "kind")!; return [p.value, p.writable, p.enumerable, p.configurable, Object.getOwnPropertyDescriptor(d, "zz") === undefined]; },
  describeThenChange: (d) => { const p = Object.getOwnPropertyDescriptor(d, "deep"); if (p) p.value.a = "changed"; return d; },
  valuesThenChange: (d) => { for (const v of Object.values(d) as any[]) if (Array.isArray(v)) v.length = 0; return d; },
  define: (d) => { Object.defineProperty(d, "hidden", { value: 1, enumerable: false }); Object.defineProperty(d, "shown", { get: () => 2, enumerable: true }); return d; },
  freeze: (d) => { Object.freeze(d); let threw = 0; try { "use strict"; d.kind = 1; } catch { threw = 1; } return [Object.isFrozen(d), threw, d]; },
  seal: (d) => { Object.preventExtensions(d); try { d.brandNew = 1; } catch {} return [Object.isExtensible(d), d]; },
  prototype: (d) => [Object.getPrototypeOf(d) === Object.prototype, d instanceof Object, String(d), Object.prototype.toString.call(d), Array.isArray(d), typeof d],
  inherits: (d) => { const o = Object.create(d); o.own = 1; return [o.kind, "kind" in o, Object.keys(o), o._id === d._id]; },
  setPrototype: (d) => { Object.setPrototypeOf(d, { inherited: 5 }); return [d.inherited, d.kind, d]; },
  json: (d) => [JSON.stringify(d), JSON.stringify([d], null, 1), JSON.stringify(d, ["kind", "_id"]), JSON.stringify({ d }, (_k, v) => (typeof v === "number" ? 0 : v))],
  roundTrip: (d) => JSON.parse(JSON.stringify(d)),
  reviver: (d) => JSON.parse(JSON.stringify(d), (k, v) => (k === "kind" ? "revived" : v)),
  withToJSON: (d) => { d.toJSON = function () { return { was: this.kind }; }; return JSON.stringify({ d }); },
  same: (d) => [d === d, Object.is(d, d), new Set([d, d]).size, new Map([[d, 1]]).get(d), [d].includes(d), [d].indexOf(d)],
  compare: (d, o) => [d === o, d == o, Object.keys(d).length > 0],
  proxy: (d) => { const p = new Proxy(d, {}); return [p.kind, Object.keys(p), JSON.stringify(p)]; },
  weak: (d) => { const w = new WeakMap([[d, "w"]]); d.kind; return [w.get(d), new WeakSet([d]).has(d)]; },
  classed: (d) => { class Row { kind!: string; constructor(x: any) { Object.assign(this, x); } } return new Row(d); },
  sort: (d) => (d.items ? [...d.items].sort((a: any, b: any) => b.i - a.i).slice(0, 3) : d),
  creation: (d) => [typeof d._creationTime, typeof d._id, Object.keys(d).indexOf("_id") <= Object.keys(d).indexOf("_creationTime"), Object.keys(d).at(-1)],
  template: (d) => `${d.kind} ${d}`,
};
export const names = query({ args: {}, handler: async () => Object.keys(ways) });

export const poke = query({
  args: { way: v.string(), how: v.string() },
  handler: async (ctx, { way, how }: { way: string; how: string }) => {
    const q = () => ctx.db.query("loose");
    let docs: any[] = await q().collect();
    if (how === "get") docs = await Promise.all(docs.map((d) => ctx.db.get(d._id)));
    if (how === "filtered") docs = await q().filter((f: any) => f.neq(f.field("kind"), "nope")).order("desc").take(10);
    const others = await q().collect();
    return docs.map((d, i) => ways[way]!(d, others[i]));
  },
});
/** Changes with what was read, by spreading, changing in place, or taking nested parts. */
export const rewrite = mutation({
  args: {},
  handler: async (ctx) => {
    for (const d of (await ctx.db.query("loose").collect()) as any[]) {
      const { _id, _creationTime, ...rest } = d;
      await ctx.db.replace(_id, { ...rest, seen: true });
      const again: any = await ctx.db.get(_id);
      again.local = "must not be saved";
      await ctx.db.patch(_id, { kind: again.kind + "!", copy: rest.deep ?? null } as any);
      await ctx.db.insert("loose", { kind: "copy", of: again.kind, items: rest.items ?? [] } as any);
    }
    return await ctx.db.query("loose").collect();
  },
});
export const circle = query({ args: {}, handler: async (ctx) => { const d: any = await ctx.db.query("loose").first(); d.self = d; return d; } });
export const big = query({ args: {}, handler: async () => ({ n: 10n }) });
export const special = query({
  args: {},
  handler: async () => ({ date: new Date(0), map: new Map([[1, 2]]), set: new Set([1]), re: /x/g, bytes: new Uint8Array([1, 2]), fn: () => 1, sym: Symbol("s"), undef: undefined, arr: [undefined, () => 1, Symbol("t"), NaN, Infinity, -Infinity], boxed: [new Number(1), new String("s"), new Boolean(false)], hole: [1, , 3], nul: Object.create(null, { a: { value: 1, enumerable: true } }), "3": 3, b: 1, "1": 1, long: ("ab".repeat(50) + "é") + "🩸".repeat(3) }),
});

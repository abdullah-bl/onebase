globalThis.done = 0;
{ const proto = { v: 1, get w() { return this.q; }, set w(x) { this.q = x; } }; function P(i) { this.a = i; this.b = i; if (i & 1) this.c = i; this.d = i; } P.prototype = proto;
const read = (o) => o.a + o.d + o.v, write = (o, x) => { o.b = x; o.w = x; o.fresh = x; return o; }; let s = 0;
for (let i = 0; i < 8; i++) { const o = new P(i); s += read(o); write(o, i); s += o.w; if (i === 4) { proto.v = 2; } if (i === 5) Object.defineProperty(proto, "v", { get() { return 3; }, configurable: true }); if (i === 6) { delete o.a; s += read(o) || 0; Object.freeze(o); try { "use strict"; o.zz = 1; } catch {} } if (i === 7) { Object.setPrototypeOf(o, { v: 10 }); s += read(o); } }
const m = new Map([[1, { a: 1 }], ["b", [1, 2]]]), t = [3, 1, 2].map((x) => ({ x })).sort((p, q) => p.x - q.x); if (s !== 121 || t[0].x !== 1 || m.get(1).a !== 1) throw new Error("wrong " + s); globalThis.done = 1; }

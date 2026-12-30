globalThis.done = 0;
{ class A { #p = 1; static s = 2; constructor(x) { this.x = x; } m() { return this.x + this.#p; } get g() { return this.x; } static t() { return A.s; } ["n" + 1]() { return 5; } }
class B extends A { constructor(x) { super(x); this.y = 1; } m() { return super.m() + this.y; } }
let sum = 0; for (let i = 0; i < 5; i++) { const f = (a, b) => a + b + i, g = function named(n) { return n ? named(n - 1) : i; }, h = { k: () => i, l: function () { return i; }, *gen() { yield i; yield* [i]; } };
  const b = f.bind(null, 1), c = b.bind({}, 2), d = g.bind(h, 2, 3, 4); sum += b(1) + c() + d() + h.k() + h.l() + [...h.gen()].length + new B(i).m() + new (A.bind(null, 4))().m() + A.t() + new A(1).n1(); if (f.name !== "f" || c.name !== "bound bound f" || g.length !== 1) throw new Error("wrong"); }
if (sum !== 165) throw new Error("wrong " + sum); globalThis.done = 1; }

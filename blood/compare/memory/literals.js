globalThis.done = 0;
{ function make(i) { return { a: i, b: "x" + i, c: { d: i, e: [i, { f: i }] }, g() { return this.a; }, get h() { return i; }, ["k" + (i & 1)]: 1 }; }
let all = []; for (let i = 0; i < 6; i++) { const o = make(i); const p = { ...o, z: 1 }; const q = { y: 2, ...p }; p.w = q.y; delete p.a; p.a = 3; q[Symbol.for("s")] = p; all.push(o, p, q); }
const big = {}; for (let i = 0; i < 40; i++) big["p" + i] = i; const copy = { ...big }; const again = Object.assign({}, big, { p1: 9 });
if (copy.p39 !== 39 || again.p1 !== 9 || all[3].g() !== 1 || all[2].h !== 0 || JSON.stringify(JSON.parse(JSON.stringify(big))) !== JSON.stringify(big)) throw new Error("wrong"); globalThis.done = 1; }

globalThis.done = 0;
{ let n = 0; const o = { a: 1, b: { c: [1, 2, 3] } };
const { a, b: { c: [x, , ...rest] }, d = 4, ...others } = o; const f = ({ p = 1, q: [r] = [2] } = {}, ...more) => p + r + more.length;
outer: for (const [k, { v = 3 } = {}] of [[1], [2, { v: 5 }]]) { for (let i = 0, j = 9; i < 4; i++, j--) { if (i === 1) continue; if (i === 3) continue outer; n += i + k + v; } }
for (const k in o) n += k.length; for ([n] of [[n]]) ; do { n++; } while (n < 3); while (n < 5) n++;
switch (x) { case 0: n = 100; default: n += 2; case 3: n += 3; break; case 4: n = 200; }
class K { static #s = 1; #m() { return this.#v ?? 7; } #v; get v() { return this.#m(); } static { this.t = K.#s; } static has(q) { return #v in q; } [`n${1}`] = 5; "quoted" = () => this.n1; }
const k = new K(); n += k.v + K.t + k.quoted() + (K.has(k) ? 1 : 0); const D = class extends K {}; const anon = { ["c" + 1]: class {}, fn: function () {} }; if (D.name !== "D" || anon.c1.name !== "c1" || new D().v !== 7) throw new Error("names");
function* g() { try { yield* [1, 2]; } catch { yield 3; } finally { n += 1; } } for (const q of g()) n += q; n += o?.b?.c?.[1] ?? 0; n += eval("var ev = 2; ev + a") + new Function("a", "b", "return a * b")(2, 3); n ||= 1; n &&= n; n **= 1;
const s = `a${n}b${`c${x}`}`, re = /(?<year>\d{2})-(a|b)+?[^x-z]/giu; if (!re.test("12-ab") || s.length < 5 || f() !== 3 || f({ q: [4] }, 1) !== 6 || rest[0] !== 3 || d !== 4 || Object.keys(others).length) throw new Error("wrong " + s);
if (n !== 63) throw new Error("wrong " + n); globalThis.done = 1; }

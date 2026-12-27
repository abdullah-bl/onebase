globalThis.done = 0;
{ const later = () => { let ok, bad; const p = new Promise((a, b) => ((ok = a), (bad = b))); return { p, ok, bad }; };
async function one(x) { await 1; const y = await Promise.resolve(x); await { then(ok) { ok(1); } }; return y + (await two(x)); }
async function two(x) { try { await Promise.reject(new Error("no")); } catch (e) { await null; return x; } finally { await undefined; } }
async function* gen() { yield 1; await 0; yield Promise.resolve(2); }
const arrow = async (p) => (await p) + 1;
(async () => { const d = later(), a = arrow(d.p), b = d.p.then((v) => v * 2), c = arrow(d.p); let s = 0; for await (const v of gen()) s += v; d.ok(5);
  const all = await Promise.all([a, b, c, one(3), one("a").then((x) => x), Promise.race([1, d.p]), Promise.allSettled([d.p, two(1)])]); const e = later(); const f = arrow(e.p).catch((x) => x); e.bad(7);
  if (s !== 3 || (await f) !== 7 || all[0] !== 6 || all[1] !== 10 || all[3] !== 6 || all[4] !== "aa") throw new Error("wrong"); globalThis.done = 1; })(); }

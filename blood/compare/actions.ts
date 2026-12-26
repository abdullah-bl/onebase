// Actions and the app's own HTTP routes against onebase's, whose threads do the same: bun compare/actions.ts
// Then how long others wait beside those that compute, which is only about this server.
// ONEBASE_SERVER and BLOOD_SERVER, and BLOOD_APP a bundle of compare/actions. COMPARE_DB as in servers.ts.
import { readFileSync } from "node:fs";
import { call, start, type Server, type Which } from "./servers";

process.env.ONEBASE_ADMIN_KEY = "an-admin-key-that-is-long-enough";
const port = Number(process.env.COMPARE_PORT ?? 3770);
const run = (s: Server, name: string, args: unknown = {}) => call(s.url, `acts:${name}`, args);
const hash = (x: string | Uint8Array) => Bun.hash(x).toString(16);
const admin = async (s: Server, path: string, body: unknown = {}) => {
  const r = (await (await fetch(`${s.url}/_admin/api/${path}`, { method: "POST", headers: { Authorization: `Bearer ${process.env.ONEBASE_ADMIN_KEY}` }, body: JSON.stringify(body) })).json()) as any;
  return r.value ?? r;
};

async function answers(which: Which, port: number) {
  const s = await start(which, port, undefined, "actions");
  const all: [string, unknown][] = [];
  const ask = async (name: string, args: unknown = {}) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: `acts:${name}`, args }) });
    const text = await res.text();
    all.push([`${name} ${JSON.stringify(args).slice(0, 60)}`, text.length > 2000 ? [text.length, hash(text)] : text]);
  };
  const kinds = ["nothing", "plain", "numbers", "big", "bytes", "manyBytes", "view", "holes", "missing", "twice", "date", "map", "own", "fn", "symbol", "circle", "text", "error"];
  for (const what of kinds) await ask("gives", { what }), await ask("passes", { what }), await ask("gets", { what });
  for (const value of [null, 1.5, "x", { a: [{ $integer: "BQAAAAAAAAA=" }] }, "y".repeat(100_000)]) await ask("passes", { value });
  for (const name of ["writes", "nested", "later", "handles", "forgets", "who"]) await ask(name);
  for (const size of [0, 10, 70_000, 3_000_000]) await ask("files", { size });
  for (const how of ["thrown", "data", "own", "bug"]) await ask("fails", { how });
  await Bun.sleep(300);
  for (const text of ["one", "many", "later", "never", "by handle", "forgotten", "too late"]) await ask("count", { text });
  await ask("inner", { n: 1 });
  await admin(s, "env/set", { name: "ADDED", value: "a value" });
  await Bun.sleep(100);
  await ask("who");

  for (const path of ["text", "none", "empty", "json", "cookies", "bytes", "blob", "form", "away", "ctx", "breaks", "wrong", "stored", "stream", "fails-late", "nowhere"]) {
    const res = await fetch(`${s.url}/${path}`, { redirect: "manual" });
    const body = await res.bytes().then((b) => (b.length > 200 ? [b.length, hash(b)] : new TextDecoder().decode(b)), () => "broke off");
    // Bun doesn't always say how long an answer is.
    all.push([`GET /${path}`, [res.status, [...res.headers].filter(([k]) => !["date", "content-length", "connection", "transfer-encoding", "keep-alive"].includes(k)), body]]);
  }
  for (const path of ["echo", "size", "reads?a=1", "ignores"]) {
    for (const size of [1, 60_000, 3_000_000]) {
      const res = await fetch(`${s.url}/${path}`, { method: "POST", body: JSON.stringify("b".repeat(size)), headers: { "Content-Type": "application/json" } });
      const text = await res.text();
      all.push([`POST /${path} ${size}`, [res.status, res.headers.get("x-type"), text.length > 200 ? [text.length, hash(text)] : text]]);
    }
  }
  const records = (await admin(s, "calls")) as any[];
  for (const name of ["acts:writes", "acts:fails", "GET /breaks", "acts:gives"]) all.push([`the log of ${name}`, records.filter((r) => r.name === name).map(({ type, source, ok, error, lines }) => ({ type, source, ok, error: error && !/BigInt|null|cyclic|circular/.test(error) ? error : typeof error, lines }))]);
  await s.stop();
  return all;
}

let bad = 0;
if (process.env.ONEBASE_SERVER) {
  const [want, got] = await Promise.all([answers("onebase", port), answers("blood", port + 1)]);
  for (let i = 0; i < Math.max(want.length, got.length); i++) {
    if (Bun.deepEquals(want[i], got[i])) continue;
    bad++;
    console.log(`DIFFERS ${want[i]?.[0]}\n  onebase: ${JSON.stringify(want[i]?.[1])}\n  blood:   ${JSON.stringify(got[i]?.[1])}`);
  }
  console.log(`${want.length} answers compared, ${bad} differ`);
}

// ---------- Beside others ----------

const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", ...what);
};
const s = await start("blood", port + 2);
const error = (p: Promise<unknown>) => p.then((value) => `no error: ${value}`, (err: Error) => err.message);
/** Calls from some clients until `over`. Returns the longest that one took, in ms, and how many there were. */
async function beside(over: Promise<unknown>, name = "add", args: unknown = { text: "beside" }, clients = 5) {
  let on = true, longest = 0, n = 0;
  over.finally(() => (on = false)).catch(() => {});
  await Promise.all(Array.from({ length: clients }, async () => {
    while (on) {
      const at = performance.now();
      await run(s, name, args);
      longest = Math.max(longest, performance.now() - at);
      n++;
      await Bun.sleep(1);
    }
  }));
  return `${n} others, the longest ${longest.toFixed(0)} ms${longest > 400 ? " LONG" : ""}`;
}
const LIMIT = /ran for more than 5s, the limit for one call/;
await run(s, "nothing");
for (const after of ["", "query", "timer"]) {
  const call = error(run(s, "computes", { ms: -1, after }));
  const others = await beside(call);
  say(LIMIT.test(await call) && !others.endsWith("LONG"), `an endless action (${after || "at once"}): ${others}`, await call);
}
{
  const route = fetch(`${s.url}/slow?ms=-1`).then(async (r) => `${r.status} ${await r.text()}`);
  const others = await beside(route);
  say(/^500/.test(await route) && !others.endsWith("LONG"), `an endless route: ${others}`, await route);
}
{
  const long = Promise.all([run(s, "computes", { ms: 1500 }), fetch(`${s.url}/slow?ms=1500`).then((r) => r.text())]);
  const others = await beside(long, "nothing", {}, 2);
  say((await long).join() === "true,done" && !others.endsWith("LONG"), `other actions beside two that compute: ${others}`);
}
{
  for (let i = 0; i < 40; i++) await run(s, "computes", { ms: 0 });
  await error(run(s, "computes", { ms: -1 }));
  const call = error(run(s, "computes", { ms: -1 }));
  const others = await beside(call);
  say(LIMIT.test(await call) && !others.endsWith("LONG"), `one that was quick 40 times, the second time it's endless: ${others}`, await call);
}
for (const bits of [false, true]) {
  const call = error(run(s, "hungry", { bits }));
  const others = await beside(call);
  say(/needed more than \d+ MB of memory/.test(await call) && !others.endsWith("LONG"), `an action that takes all memory${bits ? " bit by bit" : ""}: ${others}`, await call);
}
{
  const from = performance.now();
  await Promise.all(Array.from({ length: 200 }, () => run(s, "waits", { ms: 300 })));
  say(performance.now() - from < 1500, `200 actions that wait 300 ms, all at once: ${(performance.now() - from).toFixed(0)} ms`);
}
{
  // Each has a timer for its time limit, ten minutes away. It has to go when the call ends.
  const memory = () => Number(/RssAnon:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) / 1024;
  const many = (n: number) => Promise.all(Array.from({ length: 50 }, async () => { while (n-- > 0) await run(s, "nothing"); }));
  await many(20_000);
  const before = memory();
  await many(60_000);
  const more = memory() - before;
  say(more < 6, `60,000 actions leave ${more.toFixed(1)} MB behind`);
}
await s.stop();
process.exit(bad ? 1 : 0);

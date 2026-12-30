// Actions and the app's own HTTP routes against onebase's, whose threads do the same: bun compare/actions.ts
// Then how long others wait beside those that compute, which is only about this server.
// ONEBASE_SERVER and BLOOD_SERVER, and BLOOD_APP a bundle of compare/actions. COMPARE_DB as in servers.ts, and a third database for WHICH2.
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

/** `threads`: whether actions have their own. Without, they all run in the first engine, as those do that are always quick: see js/acts.ts. */
async function answers(which: Which, port: number, threads: boolean) {
  const s = await start(which, port, undefined, "actions", undefined, threads ? {} : { ONEBASE_ACTION_WORKERS: "0", ...(process.env.COMPARE_DB && { COMPARE_DB: process.env.COMPARE_DB.replace("WHICH", "WHICH2") }) });
  const all: [string, unknown][] = [];
  const ask = async (name: string, args: unknown = {}) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: `acts:${name}`, args }) });
    const text = await res.text();
    all.push([`${name} ${JSON.stringify(args).slice(0, 60)}`, text.length > 100_000 ? [text.length, hash(text)] : text]);
  };
  const kinds = ["nothing", "plain", "numbers", "big", "bytes", "manyBytes", "view", "holes", "missing", "twice", "date", "map", "own", "fn", "symbol", "circle", "text", "error"];
  for (const what of kinds) await ask("gives", { what }), await ask("passes", { what }), await ask("gets", { what });
  for (const value of [null, 1.5, "x", { a: [{ $integer: "BQAAAAAAAAA=" }] }, "y".repeat(100_000)]) await ask("passes", { value });
  for (const name of ["writes", "nested", "later", "handles", "forgets", "who", "every", "inOrder"]) await ask(name);
  await Promise.all(Array.from({ length: 30 }, (_, n) => run(s, "beside", { n })));
  for (const size of [0, 10, 70_000, 3_000_000]) await ask("files", { size });
  for (const how of ["thrown", "data", "own", "bug"]) await ask("fails", { how });
  await Bun.sleep(300);
  for (const text of ["one", "many", "later", "never", "by handle", "forgotten", "too late", "by calls", "undone", "never", "within"]) await ask("count", { text });
  await ask("inner", { n: 1 });
  await admin(s, "env/set", { name: "ADDED", value: "a value" });
  await Bun.sleep(100);
  await ask("who");

  for (const path of ["text", "none", "empty", "json", "cookies", "bytes", "blob", "form", "away", "ctx", "breaks", "wrong", "stored", "stream", "fails-late", "nowhere", "calls", "refuses", "throws", "later", ...LOOKS, ...HEADS.map((how) => `heads?how=${how}`)]) {
    const res = await fetch(`${s.url}/${path}`, { redirect: "manual", headers: { "X-A": "1", "x-b": " two ", Cookie: "c=1; d=2", "X-Colon": "a: b", "X-Latin": "ü" } });
    const body = await res.bytes().then((b) => (b.length > 20_000 ? [b.length, hash(b)] : new TextDecoder().decode(b)), () => "broke off");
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
  for (const token of ["Bearer nobody", "Basic YTpi"]) {
    const res = await fetch(`${s.url}/looks`, { headers: { Authorization: token } });
    all.push([`GET /looks as ${token}`, [res.status, (await res.text()).replaceAll(s.url, "")]]);
  }
  {
    const res = await fetch(`${s.url}/looks?a=1`, { method: "POST", body: "ü", headers: { "X-A": "1", "Content-Type": "text/plain" } });
    all.push(["POST /looks", [res.status, await res.text()]]);
    for (const method of ["HEAD", "OPTIONS", "PUT"]) all.push([`${method} /text`, await fetch(`${s.url}/text`, { method }).then((r) => r.status)]);
  }
  await Bun.sleep(300);
  for (const text of ["by a route", "forgotten by a route"]) await ask("count", { text });
  const records = (await admin(s, "calls")) as any[];
  for (const name of ["acts:writes", "acts:fails", "GET /breaks", "acts:gives", "acts:inner", "acts:strict", "acts:strictly", "acts:within", "GET /looks", "GET /refuses", "GET /under/x", "acts:every"]) all.push([`the log of ${name}`, records.filter((r) => r.name === name).map(({ type, source, ok, error, lines }) => ({ type, source, ok, error: error && !/BigInt|null|cyclic|circular/.test(error) ? error : typeof error, lines }))]);
  for (let seed = 1; seed <= 200; seed++) await ask("together", { seed });
  await s.stop();
  return all;
}

/** Paths that a URL may write in another way, and what follows them. */
const LOOKS = ["looks", "looks?a=1&a=2&b=%20+x&c", "looks?", "looks?a='q'&b=ü", "under/x", "under/a%20b/%C3%BC?x=/../", "under/a/../b", "under/%2e%2e/looks", "under/it's(1);b=[2]|3", "under/x?a=a&a=b#hash", "under//twice"];
const HEADS = ["own", "pairs", "copied", "later", "wrong", "clone", "buffer", "nothing"];

/** What a thread refuses to pass on, and the first engine needn't. */
const UNCOPIED = new Set(["own", "fn", "symbol"].flatMap((what) => ["gives", "passes", "gets"].map((name) => `${name} ${JSON.stringify({ what })}`)).concat("the log of acts:gives"));

let bad = 0;
if (process.env.ONEBASE_SERVER) {
  const [want, ...both] = await Promise.all([answers("onebase", port, true), answers("blood", port + 1, true), answers("blood", port + 3, false)]);
  for (const got of both) {
    const threads = got === both[0], before = bad;
    for (let i = 0; i < Math.max(want.length, got.length); i++) {
      if (Bun.deepEquals(want[i], got[i]) || (!threads && UNCOPIED.has(want[i]![0]))) continue;
      bad++;
      const [a, b] = [want[i], got[i]].map((x) => JSON.stringify(x?.[1]) ?? "nothing") as [string, string];
      let at = 0;
      while (a[at] === b[at]) at++;
      console.log(`DIFFERS ${want[i]?.[0]}, from character ${at}\n  onebase: ${a.slice(Math.max(0, at - 60), at + 200)}\n  blood:   ${b.slice(Math.max(0, at - 60), at + 200)}`);
    }
    console.log(`${want.length} answers compared with those of ${threads ? "threads for actions" : "the first engine"}, ${bad - before} differ`);
  }
}

// ---------- Beside others ----------

const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", ...what);
};
const s = await start("blood", port + 2);
// Some of these wait until their thread has started.
{
  await Promise.all(Array.from({ length: 10 }, (_, n) => run(s, "beside", { n })));
  const lines = ((await admin(s, "calls")) as any[]).filter((r) => r.name === "acts:beside").map((r) => r.lines.map((l: any) => l.text).join());
  say(lines.length === 10 && lines.every((l) => /^begins (\d+),ends \1$/.test(l)), "the first 10 actions, each with its own log", ...lines.filter((l) => !/^begins (\d+),ends \1$/.test(l)).slice(0, 3));
}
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
// Quick ones run in the first engine, and so does what they call. A limit still ends all of it, and nothing else.
for (const what of ["query", "mutation", "action"]) {
  for (let i = 0; i < 40; i++) await run(s, "leads", { what, ms: 0 }), await run(s, "computes", { ms: 0 });
  const got = await error(run(s, "leads", { what, ms: -1 }));
  const after = await error(run(s, "leads", { what, ms: 0 }));
  say(LIMIT.test(got) && after === "no error: done", `a quick action that calls an endless ${what}`, got, "|", after);
}
{
  const get = (path: string, signal?: AbortSignal) => fetch(`${s.url}${path}`, { signal }).then((r) => r.text());
  for (let i = 0; i < 40; i++) await get("/waits?ms=1");
  const left = new AbortController();
  const waits = get("/waits?ms=300", left.signal).catch(() => "left");
  await Bun.sleep(100);
  left.abort();
  await waits;
  await Bun.sleep(400);
  say((await get("/waits?ms=-1")) === "1 left", "a quick route is told that its client has left");
  const all = await Promise.all(Array.from({ length: 200 }, () => get("/waits?ms=300")));
  say(all.every((t) => t === "stayed"), "200 quick routes that wait, all at once");
}
{
  let n = 0;
  await Promise.all(Array.from({ length: 20 }, async (_, i) => { for (let j = 0; j < 20; j++) { const got = await run(s, "beside", { n: i * 100 + j }); if (got === i * 100 + j + 1) n++; } }));
  const lines = ((await admin(s, "calls")) as any[]).filter((r) => r.name === "acts:beside").map((r) => r.lines.map((l: any) => l.text).join());
  say(n === 400 && lines.length > 100 && lines.every((l) => /^begins (\d+),ends \1$/.test(l)), `400 beside each other, each with its own answer and log: ${n}, ${lines.length} in the log`, ...lines.filter((l) => !/^begins (\d+),ends \1$/.test(l)).slice(0, 3));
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
  for (const [what, one] of [["actions", () => run(s, "nothing")], ["actions with a query", () => run(s, "asks")], ["routes", () => fetch(`${s.url}/asks`).then((r) => r.text())]] as const) {
    const many = (n: number) => Promise.all(Array.from({ length: 50 }, async () => { while (n-- > 0) await one(); }));
    await many(20_000);
    const before = memory();
    await many(60_000);
    const more = memory() - before;
    say(more < 6, `60,000 ${what} leave ${more.toFixed(1)} MB behind`);
  }
}
await s.stop();
// ---------- Mutations that actions call side by side: they're saved together, with SQLite ----------

for (const how of process.env.COMPARE_DB ? [] : ["endless", "hungry"]) {
  const one = await start("blood", port + 4, undefined, "actions", undefined, { ONEBASE_ACTION_WORKERS: "0" });
  const many = Promise.all(Array.from({ length: 20 }, (_, n) => run(one, "spoilt", { text: `well ${n}`, how: "well" })));
  const got = await run(one, "spoilt", { text: "bad", how }).then((x) => JSON.stringify(x), (err: Error) => err.message);
  await many;
  const kept = ((await run(one, "all")) as string[]).filter((t) => t.startsWith("bad"));
  const well = ((await run(one, "all")) as string[]).filter((t) => t.startsWith("well")).length;
  say(kept.join() === "bad 0,bad 1,bad 3" && /^acts:spoils (ran for more than 5s|needed more than 256 MB of memory), the limit for one call/.test(got) && well === 80, `beside one that's ${how}, the others are saved, and the action says why it ended`, got, kept, well);
  await one.stop();
}
if (!process.env.COMPARE_DB) {
  // Killed at a random moment. What an action was told is saved has to be there.
  let s = await start("blood", port + 4);
  const told: string[] = [];
  let on = true;
  const clients = Array.from({ length: 30 }, async (_, c) => {
    for (let i = 0; on; i++) {
      const text = `kept ${c} ${i}`;
      const done = await run(s, "spoilt", { text, how: "well" }).catch(() => null);
      if (done) for (const j of [0, 1, 2, 3]) if (done[j]) told.push(`${text} ${j}`);
    }
  });
  await Bun.sleep(700 + Math.random() * 300);
  await s.crash();
  on = false;
  await Promise.all(clients);
  s = await start("blood", port + 4, s.data);
  const there = new Set((await run(s, "all")) as string[]);
  const lost = told.filter((t) => !there.has(t));
  say(told.length > 1000 && !lost.length, `after kill -9 all ${told.length} that actions were told of are there`, lost.slice(0, 5));
  await s.stop();
}
process.exit(bad ? 1 : 0);

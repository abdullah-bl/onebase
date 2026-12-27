// `onebase deploy` to a running server: the same pushes to both, by onebase's own CLI and as it sends them, and what each server
// then answers; then pushes while many clients read, write and watch. bun compare/deploy.ts [answers] [load] [waiting] [memory] [editing] [shared],
// with BLOOD_APP a bundle of compare/deploy/one. ONEBASE_SERVER is also the CLI. `shared` needs COMPARE_DB (an empty Postgres
// database, without WHICH): there, two servers use the same one.
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { bundleProject } from "../../src/deploy";
import { VERSION } from "../../src/version";
import { SERVERS, start, type Server, type Which } from "./servers";

const KEY = "a-key-only-for-this-test";
// At the end every note is read in one query, and a fast machine writes more of them than a query may read.
process.env.ONEBASE_MAX_READS ??= "10000000";
process.env.ONEBASE_ADMIN_KEY = KEY;
const PORT = Number(process.env.COMPARE_PORT ?? 3990);
const parts = process.argv.slice(2);
const wants = (part: string) => (parts.length ? parts.includes(part) : part !== "shared");

let bad = 0;
const say = (good: boolean, what: string) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", what);
};

// The CLI writes next to the functions, so it gets a copy. There, `onebase` is still found.
const work = join(import.meta.dir, ".onebase", `deploy-${process.pid}`);
process.once("exit", () => rmSync(work, { recursive: true, force: true }));
cpSync(join(import.meta.dir, "deploy"), work, { recursive: true });
const one = (await bundleProject(join(work, "one"))).code;
const two = (await bundleProject(join(work, "two"))).code;

/** What the CLI prints, without colors, and what's different each time. */
const plain = (text: string) =>
  text.replace(/\x1b\[\d+m/g, "").replace(/http:\/\/[\d.:]+/g, "URL").replace(/\b[a-z0-9]{20}\b/g, "ID").replace(/in \d+(\.\d+)?m?s/g, "in T").replace(/\(pushed [^)]*\)/g, "(pushed)");
async function cli(s: Server, ...args: string[]) {
  const proc = Bun.spawn([process.env.ONEBASE_SERVER!, "deploy", "--url", s.url, ...args], { cwd: work, env: { ...process.env, ONEBASE_DEPLOY_KEY: KEY }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return [await proc.exited, plain(out + err).trim().split("\n")];
}
async function admin(s: Server, name: string, body: unknown, key = KEY): Promise<any> {
  const res = await fetch(`${s.url}/_admin/api/${name}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, ...((await res.json()) as object) };
}
const push = (s: Server, code: unknown, more: object = {}) => admin(s, "deploy", { code, assets: null, dryRun: false, onebaseVersion: VERSION, ...more });
/** One that has to work. */
async function deployed(s: Server, code: string): Promise<string> {
  const r = await push(s, code);
  if (!r.ok) throw new Error(`${s.name} refused a deploy: ${r.error}`);
  return r.value.id;
}
async function run(s: Server, path: string, args: unknown = {}, at = "/api/run") {
  const res = await fetch(s.url + at, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, args }) });
  const { status, value, errorMessage, errorData } = (await res.json()) as any;
  return status === "success" ? value : { error: errorMessage, ...(errorData !== undefined && { errorData }) };
}
async function until<T>(get: () => T | Promise<T>, good: (value: T) => boolean, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(20)) {
    const value = await get();
    if (good(value) || Date.now() > end) return value;
  }
}

/** Another server on the database of the first. */
function startOn(which: Which, port: number, s: Server) {
  const all = process.env.COMPARE_DB;
  if (all) process.env.COMPARE_DB = all.replace("WHICH", s.name);
  const started = start(which, port, s.data, "deploy/one"); // looks at the variable at once
  if (all) process.env.COMPARE_DB = all;
  return started;
}

/** A client on a socket: what each of its live queries has been given, and calls. */
async function connect(s: Server) {
  const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`);
  const updates = new Map<number, unknown[]>();
  const waiting = new Map<number, (r: any) => void>();
  const client = { ws, updates, closed: false, onupdate: (_id: number, _value: unknown) => {}, last: (id: number) => updates.get(id)?.at(-1),
    sub(id: number, path: string, args: unknown = {}) { updates.set(id, []), ws.send(JSON.stringify({ type: "sub", id, path, args })); },
    call: (kind: string, path: string, args: unknown = {}) => new Promise<any>((resolve) => {
      const requestId = ++count;
      waiting.set(requestId, resolve);
      ws.send(JSON.stringify({ type: "call", kind, requestId, path, args }));
    }),
  };
  let count = 0;
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    const update = (u: any) => {
      const value = u.ok ? u.value : { error: u.error };
      updates.get(u.id)?.push(value);
      client.onupdate(u.id, value);
    };
    const result = (r: any) => (waiting.get(r.requestId)?.(r.ok ? r.value : { error: r.error }), waiting.delete(r.requestId));
    if (m.type === "transition") m.updates.forEach(update), m.results.forEach(result);
    else if (m.type === "update") update(m);
    else if (m.type === "result") result(m);
  };
  ws.onclose = () => void (client.closed = true);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  return client;
}

// ---------- The same pushes to both ----------

const before = (code: string) => `${code}\n`;
function changed(code: string, what: RegExp, to: string) {
  if (!what.test(code)) throw new Error(`The bundle has no ${what} to change.`);
  return code.replace(what, to);
}
/** Pushes that have to be refused: the code, or all that's sent. */
const REFUSED: [string, unknown, object?][] = [
  ["no code", ""],
  ["code that isn't text", 5],
  ["files that aren't text", one, { assets: { "/a": 5 } }],
  ["a dry run without its schema", one, { dryRun: true }],
  ["a dry run whose schema isn't JSON", one, { dryRun: true, schema: "{", functions: 1 }],
  ["a dry run whose schema doesn't fit", one, { dryRun: true, functions: 1, schema: JSON.stringify({ schemaValidation: true, tables: { notes: { validator: { kind: "object", fields: { text: { kind: "number" } } } } } }) }],
  ["a module without a default", "export const a = 1;"],
  ["a module that isn't a project", "export default 5;"],
  ["a schema that isn't one", "export default { schema: { a: 1 }, modules: {} };"],
  ["code that throws", before(`throw new Error("No luck");`) + one],
  ["code that throws no error", before(`throw "No luck";`) + one],
  ["code that rejects", before(`await Promise.reject(new TypeError("No luck later"));`) + one],
  ["code that calls what isn't there", before(`nothing.at.all();`) + one],
  ["an unknown module of onebase's", before(`import { a } from "onebase/nothing"; import b from "onebase/server/more";`) + one],
  ["an unknown name from onebase", before(`import { nothing } from "onebase/server";`) + one],
  ["a schema that doesn't fit the data", changed(one, /(defineTable\(\{ text: v\d*\.string\(\), n: v\d*)\.number/, "$1.string")],
  ["a cron that runs nothing", changed(one, /(crons\d*\.interval\(.*)\.notes\.tick/, "$1.notes.nothing")],
];
/** What a script engine says in its own words. */
const BROKEN: [string, string][] = [
  ["code that can't be read", "export default {{{"],
  ["code that isn't JavaScript", "\u0000\u0001"],
  ["a package that isn't there", before(`import a from "left-pad";`) + one],
];

async function answers(s: Server, port: number) {
  const said: [string, unknown][] = [];
  const note = (what: string, value: unknown) => void said.push([what, value]);
  const health = async () => (({ functions, deployment }) => [functions, typeof deployment])((await (await fetch(`${s.url}/api/health`)).json()) as any);
  const page = async (path: string) => {
    const res = await fetch(s.url + path);
    return [res.status, res.headers.get("content-type"), res.status === 500 ? "" : await res.text()];
  };
  /** Everything a client can see of the code that runs. */
  const look = async (when: string) => {
    note(`${when}: health`, await health());
    for (const path of ["notes:version", "notes:latest", "notes:turns", "notes:gone", "imports:all", "imports:variableNow", "notes:nothing"]) note(`${when}: ${path}`, await run(s, path));
    note(`${when}: a cached query`, await run(s, "notes:latest", {}, "/api/query"));
    note(`${when}: a slow query`, await run(s, "notes:slow", { ms: 80 }));
    note(`${when}: a mutation`, await run(s, "notes:add", { text: `written ${when}`, n: 1 }));
    note(`${when}: an action`, await run(s, "notes:long", { ms: 5, text: "by an action" }));
    note(`${when}: an error with data`, await run(s, "imports:refuses", { text: "a" }));
    note(`${when}: a wrong argument`, await run(s, "imports:refuses", { text: 5 }));
    for (const path of ["/version", "/one", "/two/a", "/", "/style.css", "/deep/link", "/nothing.txt", "/api/auth/methods"]) note(`${when}: GET ${path}`, await page(path));
  };
  const client = await connect(s);
  client.sub(1, "notes:version");
  client.sub(2, "notes:latest");
  client.sub(3, "notes:gone");
  client.sub(4, "notes:turns");
  client.sub(5, "notes:slow", { ms: 80 });
  const watched = async (when: string, version: string) => {
    await until(() => [1, 5].map(client.last), (all) => all.every((v) => v === version));
    await until(() => client.last(2), (v) => String(v).startsWith(version));
    await Bun.sleep(100);
    for (const id of [1, 2, 3, 4, 5]) note(`${when}: live query ${id}`, client.last(id));
  };

  await look("at first");
  note("a dry run by the CLI", await cli(s, "--dir", "two", "--public", "public", "--dry-run"));
  note("rolling back nothing", await cli(s, "--rollback"));
  note("...changes nothing", [await health(), await run(s, "notes:version")]);
  await watched("at first", "STAMP-one");

  note("the first deploy", await cli(s, "--dir", "two", "--public", "public"));
  await look("two");
  await watched("two", "STAMP-two");
  note("a cron", await until(() => run(s, "notes:ticked", { by: "STAMP-two" }), Boolean));
  note("a new index", await run(s, "notes:search", { text: "written" }));
  for (const [text, vector] of [["a", [1, 0, 0]], ["b", [0, 1, 0]], ["c", [1, 1, 0]], ["d", [0, 0, 1]]] as const) await run(s, "notes:place", { text, vector });
  note("a vector index", await run(s, "notes:near", { vector: [1, 0.1, 0] }));
  note("a component", [await run(s, "notes:limited"), await run(s, "notes:limited")]);
  const signUp = await fetch(`${s.url}/api/auth/signup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "a@example.com", password: "only-for-this-test" }) });
  note("signing up", [signUp.status, Object.keys((await signUp.json()) as object).sort()]);

  // What's under way goes on with the code it began with, and what it calls then is the new.
  const job = two.replace("STAMP-two", "STAMP-job");
  await run(s, "notes:later", { ms: 1500 });
  const long = run(s, "notes:long", { ms: 1500, text: "begun before" });
  const slow = run(s, "notes:slow", { ms: 700 });
  await Bun.sleep(100);
  await deployed(s, job);
  note("a query begun before is answered", typeof (await slow));
  note("an action begun before", await long);
  note("a job from before", await until(() => run(s, "notes:ticked", { by: "STAMP-job" }), Boolean));
  await deployed(s, two);
  await watched("two once more", "STAMP-two");

  for (const [what, code, more] of REFUSED) {
    note(what, await push(s, code, more).then((r) => JSON.parse(plain(JSON.stringify(r)))));
    note(`...and two goes on`, await run(s, "notes:version"));
  }
  for (const [what, code] of BROKEN) {
    const r = await push(s, code);
    note(what, [r.status, r.ok, /^The deployed code failed to load: ./.test(r.error)]);
    note(`...and two goes on`, await run(s, "notes:version"));
  }
  note("the wrong key", (await admin(s, "deploy", { code: one }, "wrong")).status);
  const from = Date.now();
  const never = push(s, before("await new Promise(() => {});") + one);
  await Bun.sleep(300);
  note("while code loads that never finishes", [await run(s, "notes:version"), await run(s, "notes:add", { text: "meanwhile", n: 2 })]);
  const next = push(s, one);
  note("code that never finishes", await never);
  note("...after half a minute", Math.round((Date.now() - from) / 5000) * 5);
  note("...and a deploy that waited for it", (await next).ok);
  await watched("one again", "STAMP-one");
  note("rolling back", await cli(s, "--rollback"));
  await look("two again");
  await watched("two again", "STAMP-two");
  note("the vectors are still there", await run(s, "notes:near", { vector: [1, 0.1, 0] }));

  // Without the index, and with it again: what it holds is made from the documents, not taken from what was in memory.
  note("without the index", (await push(s, one)).value?.indexes.dropped.length);
  note("the CLI again", await cli(s, "--dir", "two"));
  note("the index is made again", await run(s, "notes:near", { vector: [1, 0.1, 0] }));
  note("no files with it, so none", (await page("/style.css"))[0]);

  // Variables: the code loads again. (In onebase not always, if it waits for something while it loads: see deploy/two/imports.ts.)
  await deployed(s, one);
  note("a variable", await admin(s, "envSet", { set: { DEPLOY_TEST: "a value" } }).then(({ ok }) => ok));
  note("...as the code saw it when it loaded", ((await run(s, "imports:all")) as any).variable);
  note("...and as a query sees it", await run(s, "imports:variableNow"));
  await deployed(s, two);
  note("...after a deploy", [((await run(s, "imports:all")) as any).variable, await run(s, "imports:variableNow")]);

  note("the client was never cut off", client.closed);
  await s.crash();
  s = await start(s.name as Which, port, s.data, "deploy/one");
  await look("started again");
  await s.crash();
  // A database either of them has used runs in the other.
  const other = SERVERS.find((w) => w !== s.name) ?? (s.name as Which);
  const swapped = await startOn(other, port, s);
  note("the other server on it", [await run(swapped, "notes:version"), await run(swapped, "notes:near", { vector: [1, 0.1, 0] }), await run(swapped, "notes:add", { text: "by the other", n: 9 })]);
  note("...rolls back", (await admin(swapped, "rollback", {})).ok);
  await swapped.crash();
  s = await start(s.name as Which, port, s.data, "deploy/one");
  note("back in the first", [await run(s, "notes:version"), await run(s, "notes:latest")]);
  await s.crash();
  process.env.ONEBASE_DEPLOY = "off";
  s = await start(s.name as Which, port, s.data, "deploy/one");
  delete process.env.ONEBASE_DEPLOY;
  note("with deploys off", [await health(), await push(s, two), await admin(s, "rollback", {})]);
  await s.stop();
  return said;
}

if (wants("answers")) {
  const all = await Promise.all(SERVERS.map(async (which, i) => answers(await start(which, PORT + i, undefined, "deploy/one"), PORT + i)));
  let differ = 0;
  for (const [i, [what, first]] of all[0]!.entries()) {
    const [b, second] = all[1]?.[i] ?? all[0]![i]!;
    if (process.env.SHOW) console.log(what, JSON.stringify(first).slice(0, 300));
    if (what === b && JSON.stringify(first) === JSON.stringify(second)) continue;
    differ++;
    console.log(`DIFF ${what}\n  ${SERVERS[0]}: ${JSON.stringify(first)}\n  ${SERVERS[1]}: ${JSON.stringify(second)}${what === b ? "" : ` (${b})`}`);
  }
  console.log(`${all[0]!.length} answers compared, ${differ} differ`);
  bad += differ;
}

// ---------- Deploys while many clients read, write and watch ----------

/** Which deploy an answer came from. */
const numberIn = (value: unknown) => Number(/^v(\d+);/.exec(String(value))?.[1] ?? NaN);
/** onebase takes seconds for each under this load. */
function textsIn(s: Server): string[] {
  const db = new Database(join(s.data, "db.sqlite"), { readonly: true });
  try {
    return (db.query(`SELECT json_extract(doc, '$.text') AS text FROM documents WHERE tbl = 'notes'`).all() as { text: string }[]).map((r) => r.text);
  } finally {
    db.close();
  }
}
const DEPLOYS = { onebase: 6, blood: 30, rust: 0 };
async function load(s: Server) {
  const deploys = DEPLOYS[s.name as Which];
  const stamped = (n: number) => (n % 2 ? two : one).replace(/STAMP-(one|two)/, `v${n};`);
  await deployed(s, stamped(1));
  /** The deploy that was last confirmed, and the newest code anyone had an answer from. */
  let confirmed = 1, seen = 1, on = true, calls = 0, writes = 0, longest = 0;
  const stale: string[] = [], back: string[] = [], failed: string[] = [];
  const saved: string[] = [];
  /** Checks an answer against what was known when the question was asked. */
  const check = async (what: string, ask: () => Promise<unknown>) => {
    const [c, n, from] = [confirmed, seen, performance.now()];
    const value: any = await ask().catch((err) => ({ error: String(err) }));
    longest = Math.max(longest, performance.now() - from);
    calls++;
    const got = numberIn(value);
    if (Number.isNaN(got)) return void failed.push(`${what}: ${JSON.stringify(value)}`), false;
    if (got < c) stale.push(`${what}: v${got} after v${c} was confirmed`);
    else if (got < n) back.push(`${what}: v${got} after somebody had v${n}`);
    seen = Math.max(seen, got);
    return true;
  };
  const clients = await Promise.all(Array.from({ length: 30 }, () => connect(s)));
  for (const c of clients) c.sub(1, "notes:version"), c.sub(2, "notes:latest"), c.sub(3, "notes:slow", { ms: 60 });
  const loops = clients.map(async (c, i) => {
    for (let n = 0; on; n++) {
      const text = `${i}-${n}`;
      if (i < 4) {
        // Many at once: some of them queue behind the deploy's own transaction.
        await Promise.all(Array.from({ length: 40 }, async (_, k) => {
          if (await check("a mutation of many", () => c.call("mutation", "notes:add", { text: `${text}-${k}`, n: n + 1 }))) saved.push(`${text}-${k}`), writes++;
        }));
      } else if (i < 8) {
        if (await check("a mutation on a socket", () => c.call("mutation", "notes:add", { text, n: n + 1 }))) saved.push(text), writes++;
      } else if (i < 12) {
        if (await check("a mutation over HTTP", () => run(s, "notes:add", { text, n: n + 1 }))) saved.push(text), writes++;
      } else if (i < 16) await check("a query on a socket", () => c.call("query", "notes:version"));
      else if (i < 20) await check("a query over HTTP", () => run(s, "notes:latest"));
      else if (i < 23) await check("a kept result", () => run(s, "notes:latest", {}, "/api/query"));
      else if (i < 25) await check("a slow query", () => run(s, "notes:slow", { ms: 60 + (n % 3) }));
      else if (i < 27) {
        if (await check("an action", () => run(s, "notes:long", { ms: 10, text }))) saved.push(text);
      } else if (i < 28) await check("an HTTP route", async () => (await (await fetch(`${s.url}/version`)).text()).replace(/^\w+ /, ""));
      else {
        // A new client, whose first result is from the newest code.
        const [c, n] = [confirmed, seen];
        const fresh = await connect(s);
        fresh.sub(1, "notes:version");
        const got = numberIn(await until(() => fresh.last(1), (v) => v !== undefined));
        if (!(got >= c)) stale.push(`a new subscription: v${got} after v${c} was confirmed`);
        else if (got < n) back.push(`a new subscription: v${got} after somebody had v${n}`);
        fresh.ws.close();
      }
    }
  });
  const took: number[] = [];
  let late = 0, unindexed = 0;
  /** What was written while the index was being made has to be in it. */
  const lookAtIndex = () => {
    const db = new Database(join(s.data, "db.sqlite"), { readonly: true });
    unindexed += (db.query(`SELECT count(*) AS n FROM documents WHERE tbl = 'notes' AND id NOT IN (SELECT s.doc_id FROM _search_ids s JOIN sx_notes__search_text t ON t.rowid = s.rid)`).get() as any).n;
    db.close();
  };
  for (let n = 2; n <= deploys + 1; n++) {
    await Bun.sleep(100);
    const from = performance.now();
    if (n % 5 === 0) await push(s, `throw new Error("not this one");`);
    await deployed(s, stamped(n));
    took.push(performance.now() - from);
    confirmed = n;
    if (n % 2 && !process.env.COMPARE_DB) lookAtIndex();
    const got = await until(() => clients.map((c) => [numberIn(c.last(1)), numberIn(c.last(2)), numberIn(c.last(3))]), (all) => all.every((v) => v.every((x) => x === n)), 5000);
    if (!got.every((v) => v.every((x) => x === n))) late++;
  }
  on = false;
  const left = new Set(loops.keys());
  loops.forEach((loop, i) => void loop.then(() => left.delete(i)));
  await until(() => left.size, (n) => !n, 10_000);
  // Not all in one query, where a fast server has written more than fits in one's memory.
  const there = process.env.COMPARE_DB ? ((await run(s, "notes:texts")) as string[]) : textsIn(s);
  const kept = new Set(there);
  const lost = saved.filter((t) => !kept.has(t));
  took.sort((a, b) => a - b);
  console.log(`     ${s.name}: ${deploys} deploys (${took[took.length >> 1]!.toFixed(0)} ms, at most ${took.at(-1)!.toFixed(0)}), ${calls} calls, ${writes} writes confirmed, the longest call ${longest.toFixed(0)} ms`);
  const all = (list: string[]) => `${list.length}${list.length ? ` (${[...new Set(list)].slice(0, 3).join("; ")})` : ""}`;
  // What onebase itself does isn't on trial.
  const good = (ok: boolean) => ok || s.name === "onebase";
  say(good(!stale.length), `${s.name}: old answers after a deploy was confirmed: ${all(stale)}`);
  say(good(!back.length), `${s.name}: old answers after somebody had a new one: ${all(back)}`);
  say(good(!left.size), `${s.name}: clients with a call that was never answered: ${left.size}${left.size ? ` (${[...left]})` : ""}`);
  say(good(!failed.length), `${s.name}: failed calls: ${all(failed)}`);
  say(good(!lost.length && kept.size === there.length), `${s.name}: confirmed writes that are missing: ${all(lost)}, saved twice: ${there.length - kept.size}`);
  say(good(!unindexed), `${s.name}: documents that a new index doesn't have: ${unindexed}`);
  say(good(!late), `${s.name}: deploys after which not all live queries had the new code within 5 s: ${late}`);
  say(good(!clients.some((c) => c.closed)), `${s.name}: clients that were cut off: ${clients.filter((c) => c.closed).length}`);
  for (const c of clients) c.ws.close();
}
if (wants("load")) for (const which of SERVERS) {
  const s = await start(which, PORT + 2, undefined, "deploy/one");
  await load(s).finally(() => s.stop());
}

// ---------- Code that would stop onebase, and memory ----------

const rss = (s: Server) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) / 1024;

async function hostile(s: Server) {
  let on = true, longest = 0, wrong = 0, n = 0;
  const client = Promise.all([0, 1].map(async (i) => {
    while (on) {
      const from = performance.now();
      const got = i ? await run(s, "notes:add", { text: "x", n: ++n }) : await run(s, "notes:version");
      longest = Math.max(longest, performance.now() - from);
      if (got !== "STAMP-one") wrong++;
      await Bun.sleep(2);
    }
  }));
  for (const [what, code, error] of [
    ["runs forever", "for (;;) {}", /ran for more than 5s while it was loading/],
    ["runs forever after a pause", "await new Promise((r) => setTimeout(r, 50)); for (;;) {}", /ran for more than 5s while it was loading/],
    ["runs forever in promises", "for (;;) await null;", /ran for more than 5s while it was loading/],
    ["takes all memory", "const hoard = []; for (;;) hoard.push(new Array(1000).fill(hoard.length));", /needed more than \d+ MB of memory while it was loading/],
    ["calls itself forever", "const deeper = () => deeper() + 1; deeper();", /failed to load/],
    ["imports what isn't in this server", `import net from "node:net"; net.connect();`, /The app uses node:net, which isn't in this server/],
  ] as const) {
    const from = performance.now();
    const r = await push(s, `${code}\n${one}`);
    say(r.status === 400 && error.test(r.error), `${s.name}: code that ${what} is refused after ${((performance.now() - from) / 1000).toFixed(1)} s: ${r.error}`);
  }
  on = false;
  await client;
  say(!wrong && longest < 1000, `${s.name}: meanwhile ${wrong} wrong answers, the longest took ${longest.toFixed(0)} ms`);
}

async function memory(s: Server) {
  const at: string[] = [];
  let early = 0;
  const watcher = await connect(s);
  watcher.sub(1, "notes:latest");
  for (let n = 1; n <= 110; n++) {
    await deployed(s, (n % 2 ? two : one).replace(/STAMP-(one|two)/, `v${n};`));
    if (n % 10 === 5) await Promise.all(Array.from({ length: 50 }, () => run(s, "notes:latest")));
    if (n === 10) early = rss(s);
    if ([1, 10, 60, 110].includes(n)) at.push(`${n}: ${rss(s).toFixed(0)}`);
  }
  const grown = rss(s) - early;
  say(grown < 20 || s.name === "onebase", `${s.name}: MB of memory after so many deploys: ${at.join(", ")}`);
  watcher.ws.close();
}
if (wants("memory")) for (const which of SERVERS) {
  const s = await start(which, PORT + 3, undefined, "deploy/one");
  await (async () => {
    if (which === "blood") await hostile(s);
    await memory(s);
  })().finally(() => s.stop());
}

// ---------- Mutations that wait behind a deploy ----------

/** `plain` has a function that the others don't, `indexed` a search index, and `counted` a component that follows the table. */
const KINDS_OF_APP = ["plain", "indexed", "counted"] as const;
async function waitingApp(kind: (typeof KINDS_OF_APP)[number]) {
  const dir = join(work, kind);
  mkdirSync(dir, { recursive: true });
  const v = `import { v } from "onebase/values";`;
  await Bun.write(join(dir, "schema.ts"), `import { defineSchema, defineTable } from "onebase/server";\n${v}\nexport default defineSchema({ notes: defineTable({ text: v.string() })${kind === "indexed" ? `.searchIndex("search_text", { searchField: "text" })` : ""} });`);
  const adds = `mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => { await ctx.db.insert("notes", { text }); return VERSION; } })`;
  await Bun.write(join(dir, "notes.ts"), `import { mutation, query } from "onebase/server";\n${v}
const VERSION = "STAMP-one";
export const add = ${adds};
${kind === "plain" ? `export const only = ${adds};` : ""}
export const texts = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((d: any) => d.text) });
${kind === "counted" ? `export const total = query({ args: {}, handler: async (ctx: any) => await ctx.components.counts.count({}) });` : ""}`);
  if (kind === "counted") await Bun.write(join(dir, "components.ts"), `import { defineComponents } from "onebase/components";\nimport { aggregate } from "onebase/components/aggregate";\nexport default defineComponents({ counts: aggregate({ table: "notes", sortKey: (d: any) => d._creationTime }) });`);
  return (await bundleProject(dir)).code;
}
async function waiting(s: Server) {
  const apps: string[] = [];
  for (const kind of KINDS_OF_APP) apps.push(await waitingApp(kind)); // not side by side: bundleProject() mixes them up
  const deploys = s.name === "onebase" ? 8 : 17; // the last one is `counted`
  const many = process.env.COMPARE_DB ? 12 : 40; // the component has to count them all in the end, which takes long with Postgres
  let confirmed = 0, on = true, refused = 0;
  const deploy = async (n: number) => (await deployed(s, apps[n % 3]!.replace("STAMP-one", `v${n};`)), (confirmed = n));
  await deploy(0);
  const wrong: string[] = [], saved: string[] = [];
  const clients = await Promise.all(Array.from({ length: 3 }, () => connect(s)));
  const loops = clients.map(async (client, i) => {
    for (let n = 0; on; n++) {
      await Promise.all(Array.from({ length: many }, async (_, k) => {
        const [text, name, since] = [`${i}-${n}-${k}`, k % 4 ? "add" : "only", confirmed];
        const value = await client.call("mutation", `notes:${name}`, { text });
        if (numberIn(value) >= since) saved.push(text);
        else if (name === "only" && /not found/i.test(value?.error)) refused++;
        else wrong.push(`${name} after v${since}: ${JSON.stringify(value)}`);
      }));
    }
  });
  let unindexed = 0;
  for (let n = 1; n <= deploys; n++) {
    await Bun.sleep(60);
    await deploy(n);
    if (n % 3 !== 1 || process.env.COMPARE_DB) continue;
    const db = new Database(join(s.data, "db.sqlite"), { readonly: true });
    unindexed += (db.query(`SELECT count(*) AS n FROM documents WHERE tbl = 'notes' AND id NOT IN (SELECT s.doc_id FROM _search_ids s JOIN sx_notes__search_text t ON t.rowid = s.rid)`).get() as any).n;
    db.close();
  }
  on = false;
  await Promise.all(loops);
  const texts = (await run(s, "notes:texts")) as string[];
  const total = await until(() => run(s, "notes:total"), (n) => n === texts.length, 60_000); // it has to catch up first
  const there = new Set(texts);
  const lost = saved.filter((t) => !there.has(t));
  console.log(`     ${s.name}: ${deploys} deploys, ${saved.length} mutations confirmed, ${refused} refused because their function was gone`);
  say(!wrong.length, `${s.name}: mutations that failed, or ran old code after a deploy: ${wrong.length}${wrong.length ? ` (${wrong.slice(0, 3).join("; ")})` : ""}`);
  say(!lost.length && there.size === saved.length && texts.length === saved.length, `${s.name}: confirmed and missing: ${lost.length}, there but not confirmed: ${texts.length - saved.length + lost.length}`);
  say(!unindexed, `${s.name}: not in the search index that a deploy had just made: ${unindexed}`);
  say(total === texts.length, `${s.name}: counted by the component: ${JSON.stringify(total)} of ${texts.length}`);
}
if (wants("waiting")) {
  for (const [i, which] of SERVERS.entries()) {
    const s = await start(which, PORT + 8 + i, undefined, "deploy/one");
    await waiting(s);
    await s.stop();
  }
}

// ---------- Documents that change while their index comes and goes ----------

/** With an index on the text or not. A patch of anything else leaves that one alone in Blood, so it has to know which there are: see engines/call.c. */
async function editingApp(indexed: boolean) {
  const dir = join(work, `editing-${indexed}`);
  mkdirSync(dir, { recursive: true });
  const v = `import { v } from "onebase/values";`;
  await Bun.write(join(dir, "schema.ts"), `import { defineSchema, defineTable } from "onebase/server";\n${v}
export default defineSchema({ notes: defineTable({ text: v.string(), n: v.optional(v.number()) })${indexed ? `.index("by_text", ["text"])` : ""} });`);
  await Bun.write(join(dir, "notes.ts"), `import { mutation, query } from "onebase/server";\n${v}
export const make = mutation({ args: { many: v.number() }, handler: async (ctx: any, { many }: any) => {
  const ids = [];
  for (let i = 0; i < many; i++) ids.push(await ctx.db.insert("notes", { text: "new" }));
  return ids;
} });
export const edit = mutation({ args: { id: v.id("notes"), text: v.optional(v.string()), n: v.optional(v.number()) }, handler: async (ctx: any, { id, ...change }: any) => { await ctx.db.patch(id, change); return "STAMP-one"; } });
export const all = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((d: any) => [d._id, d.text, d.n]) });
${indexed ? `export const found = query({ args: { text: v.string() }, handler: async (ctx: any, { text }: any) => (await ctx.db.query("notes").withIndex("by_text", (q: any) => q.eq("text", text)).collect()).map((d: any) => d._id) });` : ""}`);
  return (await bundleProject(dir)).code;
}
async function editing(s: Server) {
  const apps = [await editingApp(false), await editingApp(true)];
  await deployed(s, apps[0]!.replace("STAMP-one", "v0;"));
  const ids = (await run(s, "notes:make", { many: 50 })) as string[];
  const want = new Map(ids.map((id) => [id, ["new", undefined] as [string, number | undefined]]));
  let on = true;
  const wrong: string[] = [];
  const clients = await Promise.all(Array.from({ length: 5 }, () => connect(s)));
  // Each has documents of its own, of which it changes the text and the number in turns.
  const loops = clients.map(async (client, c) => {
    for (let n = 0; on; n++) {
      await Promise.all(ids.filter((_, i) => i % 5 === c).map(async (id, i) => {
        const change = (n + i) % 3 ? { n } : { text: `t${n % 7}` };
        const value = await client.call("mutation", "notes:edit", { id, ...change });
        if (!/^v\d+;$/.test(value)) return void wrong.push(JSON.stringify(value));
        const [text, was] = want.get(id)!;
        want.set(id, ["text" in change ? change.text! : text, "n" in change ? change.n : was]);
      }));
    }
  });
  for (let n = 1; n <= 9; n++) {
    await Bun.sleep(100);
    await deployed(s, apps[n % 2]!.replace("STAMP-one", `v${n};`));
  }
  await Bun.sleep(100);
  on = false;
  await Promise.all(loops);
  const all = (await run(s, "notes:all")) as [string, string, number | undefined][];
  const differ = all.filter(([id, text, n]) => !Bun.deepEquals(want.get(id), [text, n ?? undefined]));
  say(!wrong.length && !differ.length, `${s.name}: edits that failed while an index came and went: ${wrong.length} ${wrong.slice(0, 2)}, documents that aren't as they were left: ${differ.length}`);
  let missing = 0;
  for (const text of new Set(all.map(([, text]) => text))) {
    const found = (await run(s, "notes:found", { text })) as string[];
    if (!Bun.deepEquals(found.toSorted(), all.filter((d) => d[1] === text).map(([id]) => id).toSorted())) missing++;
  }
  say(!missing, `${s.name}: texts for which that index has other documents: ${missing}`);
}
if (wants("editing")) {
  for (const [i, which] of SERVERS.entries()) {
    const s = await start(which, PORT + 12 + i, undefined, "deploy/one");
    await editing(s);
    await s.stop();
  }
}

// ---------- Two servers with one Postgres database ----------

if (wants("shared") && process.env.COMPARE_DB) {
  const id = async (s: Server) => ((await (await fetch(`${s.url}/api/health`)).json()) as any).deployment;
  for (const [a, b] of [["blood", "blood"], ["blood", "onebase"], ["onebase", "blood"]] as [Which, Which][]) {
    const first = await start(a, PORT + 4, undefined, "deploy/one");
    const second = await start(b, PORT + 5, undefined, "deploy/one");
    const client = await connect(second);
    client.sub(1, "notes:version");
    for (const [n, code] of [two, one, two].entries()) {
      const stamp = `v${n}${a}${b};`;
      const pushed = await deployed(first, code.replace(/STAMP-(one|two)/, stamp));
      const from = performance.now();
      const there = await until(() => id(second), (x) => x === pushed);
      const took = performance.now() - from;
      const live = await until(() => client.last(1), (v) => v === stamp);
      say(there === pushed && live === stamp && (await run(second, "notes:version")) === stamp && (await run(second, "notes:add", { text: stamp, n })) === stamp, `pushed to ${a}, it runs in ${b} ${took.toFixed(0)} ms later, live queries too`);
    }
    const back = await admin(second, "rollback", {});
    say(back.ok && (await until(() => id(first), (x) => x === back.value.id)) === back.value.id, `rolled back in ${b}, so is ${a}`);
    await first.crash();
    const again = await start(a, PORT + 4, first.data, "deploy/one");
    say((await id(again)) === back.value.id, `${a} started again runs it`);
    client.ws.close();
    await again.stop(), await second.stop();
  }
}

console.log(bad ? `${bad} bad` : "all good");
process.exit(bad ? 1 : 0);

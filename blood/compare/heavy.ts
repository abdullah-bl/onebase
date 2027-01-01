// Functions that compute for long, which `onebase serve --blood` runs in Bun (js/heavy.ts): their answers are onebase's, and nothing that
// happens to that process is a trouble for the server.
//   bun compare/heavy.ts     COMPARE_DB as in servers.ts
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const onebase = resolve(process.env.ONEBASE_SERVER || join(import.meta.dir, "../../dist/onebase")), bare = resolve(process.env.BLOOD_SERVER || join(import.meta.dir, "../onebase_blood"));
const port = Number(process.env.COMPARE_PORT ?? 5790), work = mkdtempSync(join(tmpdir(), "compare-heavy-")), bin = join(work, "bin");
process.once("exit", () => rmSync(work, { recursive: true, force: true }));
const failed: string[] = [];
const same = (what: string, is: unknown, should: unknown) => {
  const [a, b] = [is, should].map((x) => JSON.stringify(x));
  if (a !== b) failed.push(`${what}: ${a!.slice(0, 400)}, not ${b!.slice(0, 400)}`);
  if (a !== b || !process.env.QUIET) console.log(`${a === b ? "ok  " : "BAD "} ${what}`);
};
const until = async (fn: () => unknown, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await fn()) return true;
  return false;
};

mkdirSync(bin);
mkdirSync(join(work, "empty"));
cpSync(onebase, join(bin, "onebase"));
const built = Bun.spawnSync(["bun", join(import.meta.dir, "../js/build.ts"), join(work, "empty"), join(bin, "onebase_blood"), bare]);
if (built.exitCode) throw new Error(built.stderr.toString());

const { ONEBASE_BLOOD: _blood, ONEBASE_DB: _db, ONEBASE_DATA: _data, DATABASE_URL: _url, ...outside } = process.env;
type Ran = Awaited<ReturnType<typeof serve>>;
async function serve(name: "onebase" | "blood", port: number, env: Record<string, string> = {}) {
  const url = `http://127.0.0.1:${port}`, db = process.env.COMPARE_DB?.replace("WHICH", name), data = join(work, name);
  const proc = Bun.spawn([join(bin, "onebase"), "serve", "--port", String(port), "--host", "127.0.0.1", "--dir", join(import.meta.dir, "heavy"), "--data", data, ...(db ? ["--db", db] : []), ...(name === "blood" ? ["--blood"] : [])], {
    cwd: work, stdout: "ignore", stderr: "pipe", env: { ...outside, FROM_OUTSIDE: "a b", ONEBASE_ACTION_TIMEOUT: "3s", ONEBASE_QUERY_TIMEOUT: "3s", ...env },
  });
  const said = new Response(proc.stderr).text();
  process.once("exit", () => proc.kill("SIGKILL"));
  if (!(await until(() => proc.exitCode !== null || fetch(`${url}/api/health`).then((r) => r.ok, () => false))) || proc.exitCode !== null) throw new Error(`${name} didn't start: ${proc.exitCode === null ? "" : await said}`);
  /** What it answers, and where it ran. */
  let n = 0;
  const ask = async (name: string, a?: unknown, token?: string): Promise<{ bun?: boolean; is: unknown }> => {
    const res = await fetch(`${url}/api/run`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ path: `work:${name}`, args: { a, n: name[0] === "q" ? ++n : undefined } }) }).then((r) => r.json(), () => ({ error: "cut off" })) as any;
    const bun = res.value?.bun;
    if (res.value) delete res.value.bun;
    return { bun, is: res };
  };
  const get = (name: string, args: object = {}) => fetch(`${url}/api/run`, { method: "POST", body: JSON.stringify({ path: `work:${name}`, args }) }).then((r) => r.json()).then((r: any) => r.value);
  /** Often enough to know that it's heavy. */
  const warm = async (name: string, a?: unknown) => { for (let i = 0; i < 5; i++) await ask(name, a); };
  return { name, url, proc, data, said, ask, get, warm };
}
const fine = (is: unknown) => "value" in (is as object);
const admin = (s: { url: string; data: string }, path: string, body: object = {}) =>
  fetch(`${s.url}/_admin/api/${path}`, { method: "POST", headers: { Authorization: `Bearer ${readFileSync(join(s.data, "admin.key"), "utf8").trim()}` }, body: JSON.stringify(body) });
/** The process that Bun runs in. */
const helpers = (of: Ran) =>
  readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[1] === String(of.proc.pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("action-host");
    } catch {
      return false;
    }
  }).map(Number);
const runs = (pid: number) => { try { return !/\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };

// ---------- The same answers ----------

async function answers(s: Ran) {
  const all: [string, unknown][] = [], here: string[] = [];
  const tell = async (name: string, warm: unknown, ...args: unknown[]) => {
    await s.warm(name, warm);
    for (const a of args) {
      const { bun, is } = await s.ask(name, a);
      const what = `${name} ${JSON.stringify(a)?.slice(0, 40)}`;
      if (bun === false) here.push(what);
      all.push([what, is]);
    }
  };
  await tell("values", 1, { a: [1, { b: "$" }] }, { $odd: 1 }, "x", null, undefined);
  await tell("fails", "type", "data", "type", "bug", "other");
  await tell("files", "abc", "abc", "", "ü".repeat(70_000));
  await tell("asks", "warm", "one", "two");
  await until(async () => (await s.get("sum", { key: "two later" })) === 1);
  all.push(["what they wrote", [await s.get("sum", { key: "two" }), await s.get("sum", { key: "two later" })]]);
  const res = await admin(s, "env/set", { name: "STORED", value: "a value" });
  all.push(["a variable is set", res.status]);
  await Bun.sleep(200);
  await tell("text", "a", "hello", "ü");
  await tell("long", 1, 5, 3_000_000);
  await tell("forgets", "warm", "forgotten");
  for (const [path, init] of [["echo", { method: "POST", body: "short", headers: { "x-a": "1" } }], ["echo", { method: "POST", body: "L".repeat(3_000_000) }], ["parts", {}], ["breaks", {}]] as const) {
    for (let i = 0; i < 4; i++) await (await fetch(`${s.url}/${path}`, init)).arrayBuffer();
    const r = await fetch(`${s.url}/${path}`, init);
    all.push([`/${path}`, [r.status, r.headers.get("content-type"), r.headers.get("x-b"), await r.text()]]);
  }
  await s.warm("endless", "no"), await s.warm("rests", 0), await s.warm("quits", "no");
  const from = Date.now(), endless = s.ask("endless", "endless"), beside = s.ask("rests", 100);
  let worst = 0;
  while (Date.now() - from < 1500) {
    const t = performance.now();
    await s.get("sum", { key: "two" });
    worst = Math.max(worst, performance.now() - t);
  }
  all.push(["beside an endless one", (await beside).is], ["an endless one", (await endless).is], ["it's stopped in time", Date.now() - from < 8000], ["others don't wait for it", worst < 500]);
  all.push(["one that quits", (await s.ask("quits", "quit")).is], ["the next one", (await s.ask("rests", 0)).is]);
  return { all, here };
}
/** What a live query says, one after another. */
function watch(s: Ran, key: string) {
  const got: any[] = [], ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`);
  ws.onopen = () => ws.send(JSON.stringify({ type: "sub", id: 1, path: "work:qLive", args: { key } }));
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); got.push(m.ok ? m.value.sum : m); };
  return { got, close: () => ws.close() };
}

async function queries(s: Ran) {
  const all: [string, unknown][] = [], here: string[] = [];
  const tell = async (name: string, warm: unknown, args: unknown[], token?: string) => {
    for (let i = 0; i < 5; i++) await s.ask(name, warm, token);
    for (const a of args) {
      const { bun, is } = await s.ask(name, a, token), what = `${name} ${JSON.stringify(a)?.slice(0, 40)}${token ? " signed in" : ""}`;
      if (bun === false) here.push(what);
      all.push([what, is]);
    }
  };
  for (const key of ["one", "one", "two"]) await s.ask("add", undefined).then(() => s.get("add", { key, n: 2 }));
  await tell("qValues", 1, [{ a: [1, { b: "$" }] }, { $odd: 1 }, "x", null, undefined]);
  await tell("qFails", "type", ["data", "type", "other"]);
  await tell("qDocs", "one", ["one", "two", "none"]);
  await tell("qWrites", 1, [1]);
  await tell("qWrong", "right", ["right", "wrong", 3]);
  await tell("qHandle", 1, [1]);
  await tell("qWho", 1, [1]);
  const { token } = (await (await fetch(`${s.url}/api/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "password", params: { flow: "signUp", email: "a@example.com", password: "a long password for a test" } }) })).json()) as { token: string };
  await tell("qWho", 1, [1], token);
  await tell("qWho", 1, [1], `${token}x`);
  await tell("qSays", "warm", ["something"]);
  await Bun.sleep(400); // engines tell of their calls four times a second
  const calls = (await (await admin(s, "calls")).json()) as any;
  all.push(["the last call in the logs", ((c: any) => [c.name, c.type, c.source, c.ok, c.lines])(calls.value.filter((c: any) => c.name === "work:qSays").sort((x: any, y: any) => y.at - x.at)[0])]);
  const l = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: "work:qLong", args: { n: 7 } }) }).then((r) => r.json()) as any;
  if (!l.value?.bun) here.push("qLong");
  all.push(["the first time of one that takes far too long without a compiler", l.value?.h]);
  // Live ones.
  const seen = [watch(s, "live"), watch(s, "live")];
  await until(() => seen.every((w) => w.got.length));
  for (let i = 0; i < 60; i++) await s.get("add", { key: "live", n: 1 });
  await until(() => seen.every((w) => w.got.at(-1) === 60), 5000);
  for (const w of seen) all.push(["a live one", [w.got[0], w.got.at(-1), w.got.every((x, i) => !i || x > w.got[i - 1])]]), w.close();
  return { all, here };
}
const one = await serve("onebase", port), blood = await serve("blood", port + 1);
same("it's the Blood server", readFileSync(`/proc/${blood.proc.pid}/comm`, "utf8").trim(), "onebase_blood");
same("without heavy ones there's no other process", [await blood.get("light"), helpers(blood)], [[false, 0], []]);
const [a, b] = await Promise.all([answers(one), answers(blood)]);
for (const [i, [name, is]] of b.all.entries()) same(name, is, a.all[i]![1]);
// The engine doesn't notice how long one took that forgets an await: the call that fails for that begins another turn.
same("all others ran in Bun", b.here.filter((what) => !what.startsWith("forgets")), []);
{
  const [a, b] = await Promise.all([queries(one), queries(blood)]);
  for (const [i, [name, is]] of b.all.entries()) same(name, is, a.all[i]![1]);
  // Handles are for the engine that has all functions.
  same("all other queries ran in Bun", b.here.filter((what) => !what.startsWith("qHandle")), []);
}
one.proc.kill();
await one.proc.exited;

// ---------- What may happen to that process ----------

same("one process for all of them", helpers(blood).length, 1);
same("light ones stay in the server", (await blood.get("light"))[0], false);
{
  const before = await blood.get("sum", { key: "rests" }), all = Array.from({ length: 50 }, () => blood.ask("rests", 400)), [pid] = helpers(blood);
  await Bun.sleep(200);
  process.kill(pid!, "SIGKILL");
  const lost = await Promise.all(all), done = lost.filter((r) => fine(r.is)).length;
  same("killed: those that ran there fail, and what they wrote is there", [done < 50, await blood.get("sum", { key: "rests" })], [true, before + done]);
  same("...and the next ones run in Bun again", (await Promise.all([blood.ask("rests", 0), blood.ask("rests", 0)])).map((r) => r.bun), [true, true]);
}
{
  // onebase can't stop one on its main thread, and ends.
  for (let i = 0; i < 5; i++) await blood.ask("qEndless", "no");
  const from = Date.now(), endless = blood.ask("qEndless", "endless");
  let worst = 0;
  while (Date.now() - from < 1500) {
    const t = performance.now();
    await blood.get("sum", { key: "live" });
    worst = Math.max(worst, performance.now() - t);
  }
  same("an endless query is stopped in time", [(await endless).is, Date.now() - from < 5000], [{ status: "error", errorMessage: "work:qEndless didn't finish within the query time limit (3s)." }, true]);
  same("...others don't wait for it, and the next one runs", [worst < 500, fine((await blood.ask("qEndless", "no")).is)], [true, true]);
}
{
  const all = Array.from({ length: 200 }, () => blood.ask("qValues", 1)), [pid] = helpers(blood);
  await Bun.sleep(100);
  process.kill(pid!, "SIGKILL");
  same("killed: queries run again", (await Promise.all(all)).filter((r) => !fine(r.is)), []);
  same("...in another process, as do the next ones", [(await blood.ask("qValues", 1)).bun, helpers(blood).length, helpers(blood)[0] !== pid], [true, 1, true]);
}
{
  const all = Array.from({ length: 5 }, () => blood.ask("rests", 400)), [pid] = helpers(blood);
  await Bun.sleep(150);
  blood.proc.kill();
  same("the server stops: those that ran there may end", (await Promise.all(all)).map((r) => fine(r.is)), all.map(() => true));
  same("...it ends well, and that process too", [await blood.proc.exited, await until(() => !runs(pid!), 3000)], [0, true]);
}
// onebase's own process would end, too. Next to the one below, as both wait for the 30 s.
const crashes = (async () => {
  const s = await serve("blood", port + 5);
  await s.warm("qQuits", "no");
  await s.warm("qValues", 1);
  const [quits, ...others] = await Promise.all([s.ask("qQuits", "quit"), ...Array.from({ length: 8 }, () => s.ask("qValues", 1))]);
  same("a query that ends that process each time runs in the server", [quits!.bun, fine(quits!.is)], [false, true]);
  same("...others next to it get their answers", others.filter((r) => !fine(r.is)), []);
  const next = await s.ask("qValues", 1);
  same("...and for a while the next ones do, too", [next.bun, fine(next.is)], [false, true]);
  same("...without that process", await until(() => !helpers(s).length, 45_000), true);
  s.proc.kill();
  same("...which the log says once", [await s.proc.exited, (await s.said).split("Bun couldn't run the app").length - 1], [0, 1]);
})();
{
  const s = await serve("blood", port + 2);
  await s.warm("rests", 0);
  const [pid] = helpers(s);
  same("another one", (await s.ask("rests", 0)).bun, true);
  // It's the 30 s of js/heavy.ts.
  same("it's stopped when there's nothing to do", await until(() => !runs(pid!), 45_000), true);
  same("...and comes back", [(await s.ask("rests", 0)).bun, helpers(s).length], [true, 1]);
  const [last] = helpers(s);
  s.proc.kill("SIGKILL");
  same("the server is killed: that process ends", await until(() => !runs(last!), 3000), true);
}
await crashes;

// ---------- Without it ----------

{
  const s = await serve("blood", port + 3, { ONEBASE_HEAVY: "off" });
  await s.warm("rests", 0);
  const { bun, is } = await s.ask("rests", 0);
  same("turned off: they stay in the server", [bun, fine(is), helpers(s)], [false, true, []]);
  s.proc.kill();
  await s.proc.exited;
}
{
  // The program that it's told to start isn't there any more.
  const s = await serve("blood", port + 4);
  cpSync(join(bin, "onebase"), join(bin, "moved"));
  rmSync(join(bin, "onebase"));
  const all = [];
  for (let i = 0; i < 6; i++) all.push(await s.ask("rests", 0));
  same("Bun doesn't start: they run in the server", all.map((r) => [r.bun, fine(r.is)]), all.map(() => [false, true]));
  s.proc.kill();
  same("...which says so, once", [await s.proc.exited, (await s.said).split("Bun couldn't run the app").length - 1], [0, 1]);
}
console.log(failed.length ? `not fine:\n  ${failed.join("\n  ")}` : "all fine");
process.exit(failed.length ? 1 : 0);

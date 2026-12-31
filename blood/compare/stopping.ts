// What happens to calls and jobs that run while a server is told to stop, on Blood and on onebase.
//   bun compare/stopping.ts, with BLOOD_APP a bundle of compare/stopping
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OnebaseClient } from "../../src/client";
import { call, SERVERS, start, type Which } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 5670), postgres = !!process.env.COMPARE_DB;
const failed: string[] = [];
const get = (url: string) => fetch(url).then(async (r) => `${r.status} ${await r.text()}`, () => "no answer");
const until = async (fn: () => Promise<unknown>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await fn()) return true;
  return false;
};

async function check(which: Which, port: number) {
  const data = mkdtempSync(join(tmpdir(), `stopping-${which}-`)), seen: Record<string, unknown> = {};
  const say = (what: string, fine: boolean, more: unknown = "") => {
    if (!fine) failed.push(`${which}: ${what}`);
    if (!fine || !process.env.QUIET) console.log(`${fine ? "ok  " : "BAD "} ${which}: ${what} ${typeof more === "string" ? more : JSON.stringify(more)}`);
  };
  const run = () => start(which, port, data, "stopping");
  const notes = async (url: string) => ((await call(url, "slow:all")) as string[]).sort();
  const times = (list: string[], text: string) => list.filter((t) => t === text).length;
  /** Whether something is only in SQLite's log. */
  const log = () => existsSync(join(data, "db.sqlite-wal")) && statSync(join(data, "db.sqlite-wal")).size > 0;

  // Nothing runs, but clients are connected, one with a live query and one with an answer that never ends.
  let s = await run();
  let client = new OnebaseClient(s.url);
  let live: unknown;
  client.onUpdate("slow:count" as any, {} as any, (n: unknown) => void (live = n));
  await client.mutation("slow:add" as any, { text: "first" } as any);
  const ticks = await fetch(`${s.url}/ticks`);
  await ticks.body!.getReader().read();
  let end = await s.end();
  client.close();
  say("stops at once if nothing runs", end.code === 0 && end.ms < 1000, `${Math.round(end.ms)} ms, code ${end.code}`);
  if (!postgres) say("the database is one file again", !log());

  // Calls and jobs of every kind.
  s = await run();
  client = new OnebaseClient(s.url);
  client.onUpdate("slow:count" as any, {} as any, (n: unknown) => void (live = n));
  await call(s.url, "slow:plans", { text: "job", ms: 1200, after: 0, action: true });
  await call(s.url, "slow:plans", { text: "later", ms: 0, after: 600, action: false });
  await until(async () => (await notes(s.url)).includes("job began"));
  const all = Promise.all([
    call(s.url, "slow:writes", { text: "mutation", ms: 700 }), call(s.url, "slow:acts", { text: "action", ms: 1000 }), get(`${s.url}/slow`),
    client.mutation("slow:writes" as any, { text: "socket's mutation", ms: 400 } as any), client.action("slow:acts" as any, { text: "socket's action", ms: 1100 } as any),
  ].map((p: Promise<unknown>) => p.catch((e: Error) => `failed: ${e.message}`)));
  await Bun.sleep(150);
  const ending = s.end();
  await Bun.sleep(100);
  seen.meanwhile = await get(`${s.url}/api/health`);
  seen.connected = await (client.mutation("slow:add" as any, { text: "while it stops" } as any) as Promise<unknown>).then(() => "saved", (e: Error) => e.message);
  seen.answers = await all;
  end = await ending;
  client.close();
  say("waits for what runs, and no longer", end.code === 0 && end.ms > 800 && end.ms < 2500, `${Math.round(end.ms)} ms, code ${end.code}`);
  if (!postgres) say("the database is one file again", !log());
  s = await run();
  await until(async () => (await notes(s.url)).includes("later"));
  await Bun.sleep(200);
  seen.notes = await notes(s.url);

  // Many small writes, until nobody answers any more. On Postgres there's always one under way, so there the time runs out.
  let isOver!: () => void;
  const stopped = new Promise<void>((resolve) => (isOver = resolve));
  const saved: string[] = [];
  const clients = Array.from({ length: 20 }, () => new OnebaseClient(s.url));
  const writing = clients.map(async (c, i) => {
    for (let n = 0; ; n++) {
      const text = `many ${i} ${n}`;
      const fine = await Promise.race([(c.mutation("slow:add" as any, { text } as any) as Promise<unknown>).then(() => true, () => false), stopped.then(() => false)]);
      if (!fine) return;
      saved.push(text);
    }
  });
  await Bun.sleep(300);
  end = await s.end("SIGINT");
  isOver();
  await Promise.all(writing);
  for (const c of clients) c.close();
  s = await run();
  const there = await notes(s.url), kept = new Set(there);
  say("stops while clients go on writing", end.code === 0 && end.ms < (postgres ? 12_500 : 3000), `${Math.round(end.ms)} ms`);
  say("whatever was confirmed is saved, once", saved.length > 100 && saved.every((t) => kept.has(t)) && kept.size === there.length, `${saved.length} confirmed`);

  // One that takes too long is cut off. A job runs again after that.
  await call(s.url, "slow:plans", { text: "endless", ms: 60_000, after: 0, action: true });
  await until(async () => (await notes(s.url)).includes("endless began"));
  const cut = call(s.url, "slow:acts", { text: "cut off", ms: 60_000 }).then(() => "answered", () => "cut off");
  await Bun.sleep(100);
  end = await s.end();
  seen.cut = await cut;
  say("waits ten seconds at most", end.code === 0 && end.ms > 9500 && end.ms < 12_500, `${(end.ms / 1000).toFixed(1)} s, code ${end.code}`);
  s = await run();
  // On Postgres another server might still run it, so that takes until its last sign of life is old.
  seen.again = postgres ? "" : await until(async () => times(await notes(s.url), "endless began") === 2);
  seen.never = times(await notes(s.url), "cut off");

  // A second signal ends it at once.
  void call(s.url, "slow:acts", { text: "x", ms: 60_000 }).catch(() => {});
  await Bun.sleep(100);
  const first = s.end();
  await Bun.sleep(300);
  process.kill(s.pid, "SIGTERM");
  say("a second signal ends it at once", (await first).ms < 1000, `${Math.round((await first).ms)} ms`);
  s = await run();
  await s.stop();
  return seen;
}

const answers = await Promise.all(SERVERS.map((which, i) => check(which, port + i * 5)));
for (const [i, a] of answers.entries()) {
  if (!process.env.QUIET) console.log(SERVERS[i], JSON.stringify(a));
  if (JSON.stringify(a) !== JSON.stringify(answers[0])) failed.push(`${SERVERS[i]} answers ${JSON.stringify(a)}, ${SERVERS[0]} ${JSON.stringify(answers[0])}`);
}
console.log(failed.length ? `not fine:\n  ${failed.join("\n  ")}` : "all fine");
process.exit(failed.length ? 1 : 0);

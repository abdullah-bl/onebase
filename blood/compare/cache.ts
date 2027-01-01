// Results are kept for whoever asks for the same. This looks for what that could get wrong: a result older than a write that
// was confirmed, random numbers and times that several get, somebody else's answer, and no end to what's kept.
// bun compare/cache.ts, with BLOOD_APP a bundle of compare/cache.
import { readFileSync } from "node:fs";
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Server } from "./servers";

process.env.ONEBASE_QUERY_CACHE_MB = "4";
let bad = 0;
const say = (good: boolean, what: string) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", what);
};
const WAYS = ["run", "query", "socket"] as const;

async function test(s: Server) {
  const client = new OnebaseClient(s.url);
  const ask = async (way: (typeof WAYS)[number], name: string, args: unknown = {}, headers: Record<string, string> = {}): Promise<any> => {
    if (way === "socket") return client.query(`kept:${name}` as any, args as any);
    const res = await fetch(`${s.url}/api/${way}`, { method: "POST", headers, body: JSON.stringify({ path: `kept:${name}`, args }) });
    const body: any = await res.json();
    if (body.status !== "success") throw new Error(body.errorMessage);
    return body.value;
  };

  // Everyone has a document, which only they write.
  let old = 0;
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    for (let n = 1; n <= 25; n++) {
      await ask("run", "add", { name: `own ${i}` });
      for (const way of WAYS) if ((await ask(way, "get", { name: `own ${i}` })) !== n) old++;
    }
  }));
  say(!old, `${s.name}: 3,000 reads right after a write of one's own: ${old} too old`);

  // Everyone writes the same one, and reads it in every way at the same time.
  let least = 0;
  old = 0;
  let on = true;
  const readers = Array.from({ length: 30 }, async (_, i) => {
    while (on) {
      const known = least;
      if ((await ask(WAYS[i % 3]!, "get", { name: "shared" })) < known) old++;
    }
  });
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let k = 0; k < 60; k++) least = Math.max(least, await ask("run", "add", { name: "shared" }));
  }));
  on = false;
  await Promise.all(readers);
  say(!old && (await ask("run", "total")) === 1000 + 600, `${s.name}: readers during 600 writes of one document: ${old} results older than a confirmed write`);

  // An error isn't kept either.
  const before = await Promise.all([1, 2, 3].map(() => ask("run", "fails", { name: "new" }).catch((err: Error) => err.message)));
  await ask("run", "add", { name: "new" });
  say(new Set(before).size === 1 && before[0] !== "there" && (await ask("run", "fails", { name: "new" })) === "there", `${s.name}: an error is over once it doesn't hold any more`);

  for (const way of WAYS) {
    const values = await Promise.all(Array.from({ length: 200 }, () => ask(way, "random")));
    say(new Set(values).size === 200, `${s.name}: ${new Set(values).size} different random numbers for 200 calls over ${way}`);
  }
  for (const clock of ["clock", "instant"]) {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) times.push(await ask("run", clock)), await Bun.sleep(15);
    say(times.every((t, i) => !i || t >= times[i - 1]! + 10), `${s.name}: the ${clock} goes on`);
  }

  // Two people and a stranger ask the same.
  const people = await Promise.all(["ada", "bob"].map(async (name) => {
    const params = { flow: "signUp", email: `${name}@example.com`, password: `a long password of ${name}` };
    const res = await fetch(`${s.url}/api/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "password", params }) });
    return (await res.json()) as { token: string };
  }));
  const got = await Promise.all(Array.from({ length: 90 }, (_, i) => ask(i % 2 ? "run" : "query", "me", {}, i % 3 < 2 ? { Authorization: `Bearer ${people[i % 3]!.token}` } : {})));
  const each = [0, 1, 2].map((k) => new Set(got.filter((_, i) => i % 3 === k)));
  say(each.every((e) => e.size === 1) && new Set(each.map((e) => [...e][0])).size === 3 && each[2]!.has(null), `${s.name}: everyone gets their own answer`);

  // 60 MB of results, where 4 may be kept. Each engine takes some memory of its own at first.
  const memory = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) >> 10;
  const from = memory();
  let wrong = 0;
  let early = 0;
  for (let round = 0; round < 8; round++) {
    if (round === 4) early = memory();
    for (let i = 0; i < 10_000; i += 100) {
      const all = await Promise.all(Array.from({ length: 100 }, (_, k) => ask("query", "large", { i: i + k })));
      all.forEach((x, k) => void (x.startsWith(`${i + k} x`) || wrong++));
    }
  }
  const later = memory() - early;
  say(!wrong && (s.name === "onebase" || later < 15), `${s.name}: 80,000 calls for 10,000 results of 6 KB: ${wrong} wrong, memory grew by ${early - from} MB with the first half, then by ${later} MB`);
  client.close();
}

for (const [i, which] of SERVERS.entries()) {
  const s = await start(which, Number(process.env.COMPARE_PORT ?? 3980) + i, undefined, "cache");
  await test(s).finally(() => s.stop());
}
console.log(bad ? `${bad} bad` : "all fine");
process.exit(bad ? 1 : 0);

// What's particular to Postgres: many clients writing one document, two servers on one database, functions over
// their limits, reading what was just written, and a database that goes away or stops answering. COMPARE_DB as in servers.ts, with empty databases, and BLOOD_APP a
// bundle of compare/postgres. PG_CONTAINER: the Docker container to restart; without it, that part is left out.
import { $ } from "bun";
import { OnebaseClient } from "../../src/client/index";
import { start, type Server, type Which } from "./servers";

type Answer = { value: any } | { error: string };
const port = Number(process.env.COMPARE_PORT ?? 3700);
let bad = 0;
const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", ...what);
};

async function call(s: Server, name: string, args: unknown = {}, ms = 30_000): Promise<Answer> {
  try {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: `hard:${name}`, args }), signal: AbortSignal.timeout(ms) });
    const body: any = await res.json();
    return body.status === "success" ? { value: body.value } : { error: body.errorMessage };
  } catch (err) {
    return { error: (err as Error).name };
  }
}
const countOf = async (s: Server, name: string) => ((await call(s, "count", { name })) as any).value as number;

/** Every client adds 1 to the same document, `each` times. */
async function bump(servers: Server[], name: string, clients: number, each: number) {
  const answers: number[] = [];
  let failed = 0;
  await Promise.all(
    Array.from({ length: clients }, async (_, i) => {
      for (let k = 0; k < each; k++) {
        const a = await call(servers[i % servers.length]!, "bump", { name });
        if ("value" in a) answers.push(a.value);
        else failed++;
      }
    }),
  );
  const count = await countOf(servers[0]!, name);
  say(count === answers.length && new Set(answers).size === count, `${servers.map((s) => s.name).join(" + ")}: ${clients} clients on one document: ${answers.length} confirmed, ${failed} refused, count ${count}`);
}

// ---------- The same calls to both ----------

const both = [await start("onebase", port, undefined, "postgres"), await start("blood", port + 1)] as const;
const blood = both[1];
for (const s of both) await bump([s], "a", 40, 20);
const values = [null, 0, -0.5, 1e300, 1e-7, 2 ** 53 + 2, 123456789012345680000, "", "it's \"q\" \\ \u2028 é 🩸 $1 ?", [1, [2, { a: null }]], { b: 1, a: { c: [] } }, true, false, "\ud83d", "x".repeat(300_000)];
const calls: [string, unknown?][] = [...values.map((x): [string, unknown] => ["put", { x }]), ["many", { n: 25 }], ["parallel"], ["failsInParallel"], ["caught"], ["count", { name: "caught" }], ["zero", { name: "zero" }], ["count", { name: "zero" }], ["caughtNested", { name: "nested" }], ["count", { name: "nested" }], ["count", { name: "par" }]];
for (const [name, args] of calls) {
  const [want, got] = await Promise.all(both.map((s) => call(s, name, args)));
  say(Bun.deepEquals(want, got), name, JSON.stringify(args ?? {}).slice(0, 50), Bun.deepEquals(want, got) ? "is the same" : `${JSON.stringify(want).slice(0, 200)} ${JSON.stringify(got).slice(0, 200)}`);
}
for (const name of ["waits", "spinInQuery", "spinAfterWrite", "hangs"]) {
  const a = await call(blood, name);
  const after = await call(blood, "bump", { name: `after ${name}` });
  say("error" in a && "value" in after && (await countOf(blood, name)) === 0, name, JSON.stringify(a));
}

// One that goes over its limit while others wait behind it, and one that does while it's behind another.
{
  const good = Array.from({ length: 5 }, () => call(blood, "bump", { name: "queued" }));
  const spin = call(blood, "spinAfterWrite");
  const more = Array.from({ length: 5 }, () => call(blood, "bump", { name: "queued" }));
  const all = await Promise.all([...good, ...more]);
  say(all.every((a) => "value" in a) && "error" in (await spin) && (await countOf(blood, "queued")) === 10, "only the write that goes over its limit fails, not those before and after it");
}

// Writes that wait for each other are saved together. Those that fail mustn't take others with them, nor be told anything else than alone.
{
  const alone = { zero: await call(blood, "zero", { name: "crowd" }), nested: await call(blood, "caughtNested", { name: "crowd" }) };
  const kinds = Array.from({ length: 400 }, (_, i) => (i % 9 === 4 ? "zero" : i % 11 === 5 ? "caughtNested" : i === 200 ? "spinAfterWrite" : "bump"));
  const answers = await Promise.all(kinds.map((kind) => call(blood, kind, kind === "spinAfterWrite" ? {} : { name: "crowd" })));
  const wrong = answers.filter((a, i) => (kinds[i] === "zero" ? !Bun.deepEquals(a, alone.zero) : kinds[i] === "caughtNested" ? !Bun.deepEquals(a, alone.nested) : kinds[i] === "bump" ? !("value" in a) : !("error" in a)));
  const good = kinds.filter((k) => k === "bump" || k === "caughtNested").length + 1;
  const values = new Set(answers.flatMap((a, i) => (kinds[i] === "bump" && "value" in a ? [a.value] : [])));
  const count = await countOf(blood, "crowd");
  say(!wrong.length && count === good && values.size === kinds.filter((k) => k === "bump").length, `400 writes at once, ${400 - good + 1} of them bad: ${wrong.length} wrong answers, ${count} of ${good} saved`, JSON.stringify(wrong.slice(0, 2)));
}

// The server is killed while it writes, three times. What it confirmed has to be there.
{
  let confirmed = 0;
  let lost = 0;
  for (let round = 0; round < 3; round++) {
    const s = await start("blood", port + 4 + round);
    const saved: string[] = [];
    let on = true;
    const writers = Array.from({ length: 100 }, async (_, i) => {
      for (let k = 0; on; k++) {
        const name = `kill ${round} ${i} ${k}`;
        if ("value" in (await call(s, "bump", { name }))) saved.push(name);
      }
    });
    await Bun.sleep(300 + 150 * round);
    await s.crash();
    on = false;
    await Promise.all(writers);
    const counts = await Promise.all(saved.map((name) => countOf(blood, name)));
    confirmed += saved.length;
    lost += counts.filter((n) => n !== 1).length;
  }
  say(confirmed > 0 && !lost, `killed three times while 100 clients write: ${confirmed} confirmed, ${lost} of them lost`);
}

// ---------- Whoever writes sees it ----------

/** Writes to one server, and at once asks another in each way there is. */
async function seen(from: Server, to: Server, sameSocket: boolean) {
  const client = new OnebaseClient(from.url);
  const wrong = { http: 0, cached: 0, live: 0 };
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      const name = crypto.randomUUID();
      let live = -1;
      client.onUpdate("hard:count" as any, { name }, (n: any) => void (live = n));
      for (let i = 1; i <= 20; i++) {
        await client.mutation("hard:bump" as any, { name });
        if (live !== i) wrong.live++;
        if ((await countOf(to, name)) !== i) wrong.http++;
        const res = await fetch(`${to.url}/api/query`, { method: "POST", body: JSON.stringify({ path: "hard:count", args: { name } }) });
        if (((await res.json()) as any).value !== i) wrong.cached++;
      }
    }),
  );
  client.close();
  say(!wrong.http && !wrong.cached && (!sameSocket || !wrong.live), `200 writes on ${from.name}, each read at once on ${to.name}: ${wrong.http + wrong.cached} of 400 reads too old, ${wrong.live} live results later than the write's answer`);
}
await seen(blood, blood, true);

// ---------- The database goes away ----------

if (process.env.PG_CONTAINER) {
  const client = new OnebaseClient(blood.url);
  let live = 0;
  client.onUpdate("hard:count" as any, { name: "a" }, (n: any) => void (live = n));
  await $`docker restart -t 1 ${process.env.PG_CONTAINER}`.quiet();
  const from = performance.now();
  let a = await call(blood, "bump", { name: "a" });
  while ("error" in a && performance.now() - from < 10_000) await Bun.sleep(20), (a = await call(blood, "bump", { name: "a" }));
  const back = performance.now() - from;
  await Bun.sleep(1500); // it listens again after a second
  await call(blood, "bump", { name: "a" });
  await Bun.sleep(300);
  say("value" in a && live === (await countOf(blood, "a")), `writes again ${back.toFixed(0)} ms after the database's restart, and the live query followed`);

  // It stops answering, while 20 clients write. What they're told has to be true.
  const told = { saved: 0, unsure: 0, no: 0, other: new Set<string>() };
  const start = await countOf(blood, "a");
  let on = true;
  let slowest = 0;
  const timed = async (s: Server, name: string, args: unknown) => {
    const at = performance.now();
    const answer = await call(s, name, args, 60_000);
    slowest = Math.max(slowest, performance.now() - at);
    return answer;
  };
  const writers = Array.from({ length: 20 }, async () => {
    while (on) {
      const a = await timed(blood, "bump", { name: "a" });
      if ("value" in a) told.saved++;
      else if (a.error.includes("may still have been saved")) told.unsure++;
      else if (a.error.includes("Nothing was saved") || a.error.includes("within the mutation time limit")) told.no++;
      else told.other.add(a.error);
    }
  });
  await Bun.sleep(500);
  await $`docker pause ${process.env.PG_CONTAINER}`.quiet();
  on = false;
  const kept = live;
  const reads = Array.from({ length: 50 }, (_, i) => timed(blood, "count", { name: `n${i}` }));
  let health = 0;
  let newcomer = 0;
  const pausedAt = performance.now();
  while (performance.now() - pausedAt < 3000) {
    const at = performance.now();
    await fetch(`${blood.url}/api/health`);
    health = Math.max(health, performance.now() - at);
    await Bun.sleep(20);
  }
  const second = new OnebaseClient(blood.url);
  const at = performance.now();
  await new Promise<void>((resolve) => second.onUpdate("hard:count" as any, { name: "a" }, () => ((newcomer = performance.now() - at), resolve())));
  second.close();
  const answers = await Promise.all(reads);
  await Promise.all(writers);
  say(health < 100 && newcomer < 2500, `with the database frozen: /api/health took ${health.toFixed(0)} ms at most, a live query that's kept ${newcomer.toFixed(0)} ms`);
  say(answers.every((r) => "error" in r) && slowest < 35_000, `50 reads: ${[...new Set(answers.map((r) => JSON.stringify(r)))].join(" ")}, the longest wait ${(slowest / 1000).toFixed(1)} s`);
  say(live === kept, "nobody's live result was replaced by an error");
  await $`docker unpause ${process.env.PG_CONTAINER}`.quiet();
  const thawed = performance.now();
  while ("error" in (await call(blood, "count", { name: "a" })) && performance.now() - thawed < 15_000) await Bun.sleep(20);
  const again = performance.now() - thawed;
  await Bun.sleep(1000);
  const count = (await countOf(blood, "a")) - start;
  say(count >= told.saved && count <= told.saved + told.unsure && !told.other.size, `${told.saved} writes confirmed, ${told.unsure} "may have been saved", ${told.no} told that they failed; saved: ${count}`, ...told.other);
  await Bun.sleep(5000);
  say(live === count + start, `it works again ${again.toFixed(0)} ms after the database does, and the live query is right`);
  client.close();
}
for (const s of both) await s.stop();

// ---------- Two servers on one database ----------

for (const which of ["blood", "onebase"] satisfies Which[]) {
  const database = process.env.COMPARE_DB!;
  process.env.COMPARE_DB = database.replace("WHICH", "blood"); // the same for both
  const pair = [await start(which, port + 2, undefined, "postgres"), await start("blood", port + 3)] as const;
  process.env.COMPARE_DB = database;
  for (const [from, to] of [pair, pair.toReversed()] as [Server, Server][]) {
    const client = new OnebaseClient(to.url);
    const name = crypto.randomUUID();
    let live = 0;
    client.onUpdate("hard:count" as any, { name }, (n: any) => void (live = n));
    await Bun.sleep(200);
    const lag: number[] = [];
    for (let i = 1; i <= 30; i++) {
      const at = performance.now();
      await call(from, "bump", { name });
      while (live !== i && performance.now() - at < 3000) await Bun.sleep(1);
      lag.push(performance.now() - at);
    }
    client.close();
    lag.sort((x, y) => x - y);
    say(live === 30, `written on ${from.name}, live on ${to.name}: median ${lag[15]!.toFixed(1)} ms from write to update, worst ${lag[29]!.toFixed(1)}`);
  }
  await seen(pair[0], pair[1], false);
  await seen(pair[1], pair[0], false);
  await bump([...pair], `both ${which}`, 40, 10);
  for (const s of pair) await s.stop();
}
console.log(bad ? `${bad} bad` : "all fine");
process.exit(bad ? 1 : 0);

// What's particular to Postgres: many clients writing one document, two servers on one database, functions over
// their limits, reading what was just written, and a database that goes away or stops answering. COMPARE_DB as in servers.ts, with empty databases, and BLOOD_APP a
// bundle of compare/postgres. PG_CONTAINER: the Docker container to restart; without it, that part is left out.
import { $, SQL } from "bun";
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

/** What `from` has confirmed is there for a mutation at `to`, however busy that is with other writes: they may share a transaction. */
async function known(from: Server, to: Server) {
  let on = true;
  let missed = 0;
  let failed = 0;
  let others = 0;
  const busy = Array.from({ length: 4 }, async () => {
    for (; on; others++) if ("error" in (await call(to, "slowly"))) failed++;
  });
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      for (let k = 0; k < 40; k++) {
        const name = crypto.randomUUID();
        const first: any = await call(from, "bump", { name });
        const second: any = await call(to, "sees", { name });
        if (first.error || second.error) failed++;
        else if (second.value !== 1) missed++;
      }
    }),
  );
  on = false;
  await Promise.all(busy);
  say(!missed && !failed, `saved on ${from.name}, then read in a mutation on ${to.name}: ${missed} of 800 weren't there yet, next to ${others} other writes, ${failed} failed`);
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
// Made-up documents: what comes back has to be the same text, with the names in the same order.
{
  const any = (n: number) => Math.floor(Math.random() * n);
  const letters = ["a", '"', "\\", "/", "\n", "\t", " ", ", ", ": ", "{", "}", "[", "]", "é", "🩸", "\u2028", "\u007f", "\b", "\ud83d", "0", "\u0001"];
  const numbers = [0, -0, 1, 0.1, 1.5, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7, -2.5e-9, 2 ** 53, -(2 ** 53) + 1, 5e-324, 1.7976931348623157e308, 0.30000000000000004, 1e15, 1e16, 1e17, 1782983091234.0127, 8796093022207.999, 8798540735817.521, 8850699954206.031, 8800000000000.2, 0.000001234, -0.00000123];
  const names = ["a", "b", "zz", "id", "ct", "doc", "a b", "é", "k,:", "constructor", "toJSON", "length", "7", "10", "1a", "007", "-1"];
  const text = () => Array.from({ length: any(12) }, () => letters[any(letters.length)]).join("");
  const number = () => (any(3) ? numbers[any(numbers.length)]! : (Math.random() - 0.5) * 10 ** (any(40) - 20));
  const value = (depth: number): unknown => {
    const kind = any(depth > 3 ? 5 : 7);
    if (kind === 5) return Array.from({ length: any(4) }, () => value(depth + 1));
    if (kind === 6) return Object.fromEntries(Array.from({ length: any(5) }, () => [names[any(names.length)], value(depth + 1)]));
    return kind === 0 ? null : kind === 1 ? any(2) === 0 : kind === 2 ? number() : text();
  };
  const answer = async (s: Server, name: string, args: unknown) => (await (await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: `hard:${name}`, args }) })).text()).replace(/"_creationTime"[:,][\d.]+/g, "TIME").replace(/"[a-z0-9]{20}"/g, '"ID"');
  let same = 0;
  const differ: string[] = [];
  await Promise.all(
    Array.from({ length: 16 }, async (_, client) => {
      for (let i = 0; i < 50; i++) {
        const group = `${client} ${i}`;
        const docs = Array.from({ length: 1 + any(4) }, () => ({ group, x: value(0), ...(any(2) ? { n: number() } : {}) }));
        await Promise.all(both.map((s) => call(s, "keep", { docs })));
        for (const how of ["as they are", "changed", "sorted", "one"]) {
          const [want, got] = await Promise.all(both.map((s) => answer(s, "kept", { group, how })));
          if (want === got && want!.includes("success")) same++;
          else differ.push(`${how}: ${want!.slice(0, 300)} ${got!.slice(0, 300)}`);
        }
      }
    }),
  );
  say(!differ.length, `${same} answers with made-up documents are the same text, ${differ.length} differ`, ...differ.slice(0, 2));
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

// ---------- Queries have engines of their own ----------

/** How long `n` calls take, 20 at a time: the longest, in ms, and how many failed. */
async function longest(s: Server, n: number, make: (i: number) => [string, unknown]) {
  let ms = 0;
  let failed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (next < n) {
        const at = performance.now();
        const a = await call(s, ...make(next++));
        ms = Math.max(ms, performance.now() - at);
        if ("error" in a) failed++;
      }
    }),
  );
  return { ms, failed };
}
{
  await longest(blood, 200, (i) => ["count", { name: `warm ${i}` }]); // so that the engines are there
  for (const spins of [1, 12]) {
    const spinning = Array.from({ length: spins }, () => call(blood, "spinInQuery"));
    await Bun.sleep(100);
    const writes = await longest(blood, 200, () => ["bump", { name: "beside" }]);
    // With an endless one in every engine, other queries wait for the first of them to end.
    const reads = spins === 1 ? await longest(blood, 500, (i) => ["count", { name: `n${i}` }]) : { ms: 0, failed: 0 };
    say(!writes.failed && !reads.failed && writes.ms < 1000 && reads.ms < 1000, `beside ${spins} endless queries: 200 writes, the longest ${writes.ms.toFixed(0)} ms; 500 reads, the longest ${reads.ms.toFixed(0)} ms`);
    const ended = await Promise.all(spinning);
    say(ended.every((a) => "error" in a) && "value" in (await call(blood, "count", { name: "a" })), `they end with ${JSON.stringify([...new Set(ended.map((a) => JSON.stringify(a)))])}`);
  }
}
{
  // The same as the first thing a server hears, when it has one engine for queries at most: it mustn't get all the connections.
  const s = await start("blood", port + 8);
  const spinning = Array.from({ length: 12 }, () => call(s, "spinInQuery"));
  await Bun.sleep(100);
  const writes = await longest(s, 200, () => ["bump", { name: "beside" }]);
  say(!writes.failed && writes.ms < 1000, `beside 12 endless queries on a server that has just started: 200 writes, the longest ${writes.ms.toFixed(0)} ms`);
  await Promise.all(spinning);
  await s.stop();
}
{
  // The most connections there may be, whatever the engines do.
  const sql = new SQL(process.env.COMPARE_DB!.replace("WHICH", "blood"), { max: 1 });
  const connections = async () => Number((await sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend'`)[0].n);
  const before = await connections();
  process.env.ONEBASE_DB_POOL = "4";
  const s = await start("blood", port + 7);
  delete process.env.ONEBASE_DB_POOL;
  let most = 0;
  let on = true;
  const watching = (async () => {
    while (on) most = Math.max(most, (await connections()) - before);
  })();
  const load = await Promise.all([longest(s, 4000, (i) => ["count", { name: `n${i}` }]), longest(s, 1000, (i) => ["bump", { name: `pool ${i % 50}` }])]);
  on = false;
  await watching;
  const stopping = performance.now();
  const busy = Array.from({ length: 50 }, (_, i) => call(s, i % 10 ? "count" : "spinInQuery", i % 10 ? { name: "a" } : {}));
  await Bun.sleep(50);
  await s.stop();
  const stopped = performance.now() - stopping;
  await Promise.all(busy);
  await Bun.sleep(300);
  const left = (await connections()) - before;
  // One more listens for what other servers write, and one is there for a moment when an engine starts.
  say(most <= 6 && load.every((x) => !x.failed) && !left, `ONEBASE_DB_POOL=4: ${most} connections at most under load, ${left} left behind; it stopped in ${stopped.toFixed(0)} ms while it was busy`);
  await sql.end();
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
  await known(pair[0], pair[1]);
  await known(pair[1], pair[0]);
  await bump([...pair], `both ${which}`, 40, 10);
  for (const s of pair) await s.stop();
}
console.log(bad ? `${bad} bad` : "all fine");
process.exit(bad ? 1 : 0);

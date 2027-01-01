// Mutations that come at the same time and take each other's documents away: the first task of a list, a counter, the last one written.
// On Postgres, Blood's server runs them together and knows from the first what the next one finds (see js/held.ts and js/windows.ts). Each
// has to answer as it would have alone. So onebase gets the same calls one after another, and both have to say the same.
//   bun compare/groups.ts, with BLOOD_APP a bundle of compare/groups. CALLS, SEED, KINDS: only these
//   bun compare/groups.ts shared     two servers on one Postgres database: no task is taken twice, and no number counted twice
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Which } from "./servers";

const CALLS = Number(process.env.CALLS ?? 3000), SEED = Number(process.env.SEED ?? 1);
const NAMES = process.env.KINDS?.split(",") ?? ["put", "put", "put", "put", "put", "pop", "move", "move", "last", "some", "give", "word", "open", "either", "none", "newest", "count", "count", "own", "both", "fail", "nested", "later", "look", "odd", "above", "above", "atLeast", "between", "under", "filled", "before", "text", "text", "rare", "since", "next", "recent", "due", "today", "beats", "beats", "beat", "beat", "beatsGone", "after", "after", "far", "whose", "made", "mine", "hashed", "hashed", "odds", "odds", "each", "each", "keyed", "worded", "worded", "beside", "beside", "many", "hashes", "hashes", "waits", "waits", "ways", "ways", "early", "crossed", "crossed", "tally", "tally", "drain", "drain", "wander", "wander", "passed", "double", "abreast", "more"];

/** The same numbers for the same seed. */
let state = SEED * 2654435761;
const below = (n: number) => {
  state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) | 0;
  return ((state ^ (state >>> 13)) >>> 0) % n;
};
type Call = { name: string; args: { list: string; n: number } };
const bursts: Call[][] = [];
for (let n = 0; n < CALLS; ) {
  // Sometimes mostly the same one, as when many take from one list.
  const often = below(3) ? null : NAMES[below(NAMES.length)]!, size = [1, 5, 20, 80, 200][below(5)]!;
  bursts.push(Array.from({ length: size }, () => ({ name: often && below(5) ? often : NAMES[below(NAMES.length)]!, args: { list: `list ${below(4)}`, n: n++ } })));
}

async function run(which: (typeof SERVERS)[number], port: number, together: boolean) {
  const s = await start(which, port, undefined, "groups");
  const client = new OnebaseClient(s.url);
  const lists = [0, 1, 2, 3].map((i) => {
    const live = { list: `list ${i}`, last: null as unknown };
    client.onUpdate("steps:list" as any, { list: live.list } as any, (v: any) => void (live.last = v));
    return live;
  });
  // Who calls is one of them, too: see auth.config.ts.
  const pins = (await client.mutation("steps:pins" as any, {} as any)) as string[], began = Date.now();
  client.setAuth(pins[2]!);
  const answers: unknown[] = [], from = performance.now();
  const ask = (c: Call) => client.mutation(`steps:${c.name}` as any, { ...c.args, pin: pins[c.args.n % 5 % 4], from: began } as any).then((v: unknown) => v ?? null, (e: Error) => ({ error: e.message }));
  for (const burst of bursts) {
    if (together) answers.push(...(await Promise.all(burst.map(ask))));
    else for (const c of burst) answers.push(await ask(c));
  }
  const ms = performance.now() - from;
  const all = await client.query("steps:all" as any, {} as any);
  // What was heard last is what there is.
  for (const { list, last } of await settled(client, lists)) if (last) throw new Error(`${which}: a live query of ${list} has ${last}`);
  client.close();
  await s.stop();
  return { answers, all, ms };
}
async function settled(client: OnebaseClient, lists: { list: string; last: unknown }[]) {
  const wrong = async () => Promise.all(lists.map(async (l) => {
    const now = JSON.stringify(await client.query("steps:list" as any, { list: l.list } as any)), had = JSON.stringify(l.last);
    return { list: l.list, last: now === had ? null : `${had}, not ${now}` };
  }));
  for (let i = 0; i < 40 && (await wrong()).some((w) => w.last); i++) await Bun.sleep(50);
  return wrong();
}

const port = Number(process.env.COMPARE_PORT ?? 5650);

async function shared(others: Which) {
  // One after the other: the first makes the tables.
  const servers = [await start("blood", port, undefined, "groups"), await start(others, port + 1, undefined, "groups")];
  const clients = servers.map((s) => new OnebaseClient(s.url)), list = `shared ${others}`;
  const live = clients.map((c) => {
    const l = { list, last: null as unknown };
    c.onUpdate("steps:list" as any, { list } as any, (v: any) => void (l.last = v));
    return l;
  });
  const put = new Set<number>(), taken: number[] = [], counts: number[] = [], made: number[] = [];
  const [pin] = (await clients[0]!.mutation("steps:pins" as any, {} as any)) as string[];
  let failed = 0, n = 0;
  const run = (c: OnebaseClient, name: string, args: { list: string; n: number; pin?: string }) => c.mutation(`steps:${name}` as any, args as any).catch((e: Error) => (failed++, { error: e.message })) as Promise<any>;
  for (let round = 0; round < Math.ceil(CALLS / 240); round++) {
    await Promise.all(clients.flatMap((c) => Array.from({ length: 120 }, async () => {
      const args = { list, n: ++n, pin }, what = below(5);
      const got = await run(c, what < 2 ? "put" : what === 2 ? "pop" : what === 3 ? "count" : "made", args);
      if (got?.error) return;
      if (what < 2) put.add(args.n);
      else if (what === 3) counts.push(got);
      else if (what === 4) made.push(got[0]); // found by what a document says
      else if (got) taken.push(got[0]);
    })));
  }
  const left = ((await clients[0]!.query("steps:list" as any, { list } as any)) as any[]).map((t) => t[0] as number);
  const wrong = [
    ...[counts, made].map((all) => (new Set(all).size !== all.length || Math.max(...all) !== all.length - 1 ? `${all.length} counted, ${new Set(all).size} numbers up to ${Math.max(...all)}` : "")),
    new Set([...taken, ...left]).size !== taken.length + left.length ? "a task was taken twice" : "",
    taken.length + left.length !== put.size || [...taken, ...left].some((t) => !put.has(t)) ? `${put.size} put, ${taken.length} taken, ${left.length} left` : "",
    ...(await Promise.all(clients.map((c, i) => settled(c, [live[i]!])))).flat().map((l, i) => (l.last ? `a live query of ${servers[i]!.name} has ${l.last}` : "")),
  ].filter(Boolean);
  for (const c of clients) c.close();
  await Promise.all(servers.map((s) => s.stop()));
  console.log(`${wrong.length ? "BAD " : "ok  "} blood + ${others}: ${put.size} put, ${taken.length} taken, ${left.length} left, ${counts.length} and ${made.length} counted, ${failed} refused${wrong.map((w) => `\n      ${w}`).join("")}`);
  return !wrong.length;
}
if (process.argv[2] === "shared") {
  const fine = [await shared("blood"), SERVERS.includes("onebase") ? await shared("onebase") : true];
  console.log(fine.every(Boolean) ? "all fine" : "not fine");
  process.exit(fine.every(Boolean) ? 0 : 1);
}
const [a, b] = await Promise.all([run(SERVERS[0]!, port, false), run(SERVERS[1] ?? SERVERS[0]!, port + 1, true)]);
const calls = bursts.flat();
let differ = 0;
for (const [i, c] of calls.entries()) {
  const x = JSON.stringify(a.answers[i]), y = JSON.stringify(b.answers[i]);
  if (x !== y && differ++ < 5) console.log(`${c.name}(${c.args.list}, ${c.args.n}):\n  alone    ${x?.slice(0, 300)}\n  together ${y?.slice(0, 300)}`);
}
for (const table of Object.keys(a.all as object)) {
  const x = JSON.stringify((a.all as any)[table]), y = JSON.stringify((b.all as any)[table]);
  if (x !== y) differ++, console.log(`${table} in the end:\n  alone    ${x.slice(0, 300)}\n  together ${y.slice(0, 300)}`);
}
const counts = new Set(a.answers.map((v) => JSON.stringify(v)));
console.log(`${calls.length} calls in ${bursts.length} bursts, ${counts.size} different answers: ${differ ? `${differ} differ` : "all the same"} (${a.ms.toFixed(0)} ms alone, ${b.ms.toFixed(0)} ms together)`);
process.exit(differ ? 1 : 0);

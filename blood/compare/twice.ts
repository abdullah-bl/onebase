// Two servers, of one kind or one of each, that change the same documents of one Postgres database at the same time. Most of their transactions lose against another
// and run again, so this counts what's in the database afterwards: everything that a client was told is saved has to be there once.
//   bun compare/twice.ts [onebase] [blood] [mixed], with COMPARE_DB, as compare/servers.ts says
import { SQL } from "bun";
import { call, start, type Server } from "./servers";

/** The first one's database is the one that both use. */
const PAIRS = { onebase: ["onebase", "onebase"], blood: ["blood", "blood"], mixed: ["blood", "onebase"] } as const;
type Pair = keyof typeof PAIRS;

const port = Number(process.env.COMPARE_PORT ?? 21000), given = process.argv.slice(2) as Pair[], TIMES = Number(process.env.TIMES ?? 60), LANES = 6;
if (!process.env.COMPARE_DB) throw new Error("It needs COMPARE_DB.");
let bad = 0;
const say = (fine: boolean, text: string) => (fine || bad++, console.log(`${fine ? "ok  " : "BAD "} ${text}`));

const nameOf = (servers: Server[]) => [...new Set(servers.map((s) => s.name))].join(" + ");

/**
 * Each server waits for the turns of those whose notices say that they do the same: see PG_TAKES_TURNS in ../../src/engine/driver.ts. Next to
 * one that doesn't say so, onebase saves each write alone and waits for nobody, and both lose until they give up.
 */
async function turns(servers: Server[], database: string) {
  const heard: string[] = [], sql = new SQL(database, { max: 1 }) as any;
  await sql.listen("onebase_commits", (m: string) => heard.push(m));
  const ids: string[] = await call(servers[0]!.url, "counts:make", { many: 20 });
  // One after the other, several that are saved together, and through a mutation that calls another.
  for (const s of servers) {
    await call(s.url, "counts:count", { id: ids[0] });
    await Promise.all(ids.map((id) => call(s.url, "counts:touch", { id, by: "turns" })));
    await call(s.url, "counts:bump", { id: ids[1], shared: ids[2], by: "turns", then: "" });
  }
  for (let i = 0; i < 40 && new Set(heard.map((m) => /"o":"([^"]*)"/.exec(m)?.[1])).size < servers.length; i++) await Bun.sleep(50);
  await sql.close();
  const silent = heard.filter((m) => !m.endsWith(" "));
  const from = new Set(heard.map((m) => /"o":"([^"]*)"/.exec(m)?.[1])).size;
  say(!silent.length && from === servers.length, `${nameOf(servers)}: ${heard.length} notices of ${from} servers, ${silent.length} don't say that their server takes turns${silent.length ? `: ${silent[0]!.slice(0, 200)}` : ""}`);
}

/** Clients of both servers count one document up. */
async function count(servers: Server[], clients: number) {
  const [id] = await call(servers[0]!.url, "counts:make", { many: 1 }), until = Date.now() + 2000;
  let done = 0;
  const failed: string[] = [];
  await Promise.all(servers.flatMap((s) => Array.from({ length: clients }, async () => {
    while (Date.now() < until) await call(s.url, "counts:count", { id }).then(() => done++, (err) => failed.push(err.message));
  })));
  const n: number = (await call(servers[0]!.url, "counts:all", {})).at(-1);
  say(n === done && !failed.length, `${nameOf(servers)}: ${clients} clients of each server count the same document up: ${done} times, and it says ${n}; ${failed.length} failed${failed.length ? `: ${failed[0]}` : ""}`);
}

/**
 * Mutations that catch what goes wrong in a mutation they call. What that one asked for may lose against the other server, which the
 * server only hears of when it's being undone anyway. `then`: what it asks after that. `database`: then it's a program of somebody else's that
 * changes the same, in there. It knows of no turns, so a mutation may lose at any time.
 */
async function caught(servers: Server[], then: string, times: number, database?: string) {
  const { url } = servers[0]!, [shared, ...own]: string[] = await call(url, "counts:make", { many: LANES + 1 });
  let going = true;
  const others = database ? [(async () => {
    const sql = new SQL(database, { max: 1 });
    for (; going; await Bun.sleep(50 + Math.random() * 100)) await sql`UPDATE documents SET doc = doc WHERE id = ${shared}`;
    await sql.end();
  })()] : servers.map(async (s) => {
    // With a pause as long as each took, or the mutations below would hardly ever get through without turns.
    for (let i = 0; going; i++) {
      const from = performance.now();
      await call(s.url, "counts:touch", { id: shared, by: `${i}` }).catch(() => {});
      await Bun.sleep(performance.now() - from);
    }
  });
  const failed: string[] = [], done: number[] = own.map(() => 0);
  await Promise.all(own.map(async (id, lane) => {
    for (let i = 0; i < times; i++) {
      await call(servers[lane % 2]!.url, "counts:bump", { id, shared, by: `${lane}/${i}`, then }).then(() => void done[lane]!++, (err) => failed.push(err.message));
    }
  }));
  going = false;
  await Promise.all(others);
  const now: number[] = (await call(url, "counts:all", {})).slice(-LANES);
  say(!failed.length && now.every((n, i) => n === done[i]), `${nameOf(servers)}: ${LANES} x ${times} mutations catch another that changes something${then && ` and ${then}`}${database ? ", next to another program" : ""}: ${now.reduce((sum, n, i) => sum + Math.abs(n - done[i]!), 0)} not saved once, ${failed.length} failed${failed.length ? `: ${failed[0]}` : ""}`);
}

// One pair at a time: they share Postgres and its disk. When onebase's turn takes more than 250 ms there, it takes none for ten seconds (PG_TURN_REST_MS
// in ../../src/engine/driver.ts). Then a longer mutation can lose to short ones until it's refused.
for (const [at, pair] of (given.length ? given : (["onebase", "blood", "mixed"] as Pair[])).entries()) {
  const [first, second] = PAIRS[pair], database = process.env.COMPARE_DB!.replace("WHICH", pair), env = { COMPARE_DB: database };
  // One after the other: they'd set up the same database.
  const servers = [await start(first, port + at * 10, undefined, "twice", undefined, env), await start(second, port + at * 10 + 1, undefined, "twice", undefined, env)];
  await turns(servers, database);
  for (const clients of [1, 5, 40]) await count(servers, clients);
  for (const then of ["", "reads", "asks"]) await caught(servers, then, TIMES);
  await caught(servers, "writes much", Math.ceil(TIMES / 6));
  await caught(servers, "writes much and computes", Math.ceil(TIMES / 3), database);
  await Promise.all(servers.map((s) => s.stop()));
}
console.log(bad ? `${bad} went wrong.` : "Everything was saved once.");
process.exit(bad ? 1 : 0);

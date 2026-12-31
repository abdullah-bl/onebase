// Two servers that change the same documents of one Postgres database at the same time. Most of their transactions lose against another
// and run again, so this counts what's in the database afterwards: everything that a client was told is saved has to be there once.
//   bun compare/twice.ts [onebase] [blood], with COMPARE_DB, as compare/servers.ts says
import { call, start, type Server, type Which } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 21000), given = process.argv.slice(2) as Which[], TIMES = Number(process.env.TIMES ?? 60), LANES = 6;
if (!process.env.COMPARE_DB) throw new Error("It needs COMPARE_DB.");
let bad = 0;
const say = (fine: boolean, text: string) => (fine || bad++, console.log(`${fine ? "ok  " : "BAD "} ${text}`));

/** Clients of both servers count one document up. */
async function count(servers: Server[], clients: number) {
  const [id] = await call(servers[0]!.url, "counts:make", { many: 1 }), until = Date.now() + 2000;
  let done = 0;
  const failed: string[] = [];
  await Promise.all(servers.flatMap((s) => Array.from({ length: clients }, async () => {
    while (Date.now() < until) await call(s.url, "counts:count", { id }).then(() => done++, (err) => failed.push(err.message));
  })));
  const n: number = (await call(servers[0]!.url, "counts:all", {})).at(-1);
  say(n === done && !failed.length, `${servers[0]!.name}: ${clients} clients of each server count the same document up: ${done} times, and it says ${n}; ${failed.length} failed${failed.length ? `: ${failed[0]}` : ""}`);
}

/**
 * Mutations that catch what goes wrong in a mutation they call. What that one asked for may lose against the other server, which the
 * server only hears of when it's being undone anyway. `then`: what it asks after that.
 */
async function caught(servers: Server[], then: string, times: number) {
  const { url } = servers[0]!, [shared, ...own]: string[] = await call(url, "counts:make", { many: LANES + 1 });
  let going = true;
  const others = servers.map(async (s) => {
    for (let i = 0; going; i++) await call(s.url, "counts:touch", { id: shared, by: `${i}` }).catch(() => {});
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
  say(!failed.length && now.every((n, i) => n === done[i]), `${servers[0]!.name}: ${LANES} x ${times} mutations catch another that changes something${then && ` and ${then}`}: ${now.reduce((sum, n, i) => sum + Math.abs(n - done[i]!), 0)} not saved once, ${failed.length} failed${failed.length ? `: ${failed[0]}` : ""}`);
}

await Promise.all((given.length ? given : (["onebase", "blood"] as Which[])).map(async (which, at) => {
  // One after the other: they'd set up the same database.
  const servers = [await start(which, port + at * 10, undefined, "twice"), await start(which, port + at * 10 + 1, undefined, "twice")];
  for (const clients of [1, 5, 40]) await count(servers, clients);
  for (const then of ["", "reads", "asks"]) await caught(servers, then, TIMES);
  await caught(servers, "writes much", Math.ceil(TIMES / 6));
  await Promise.all(servers.map((s) => s.stop()));
}));
console.log(bad ? `${bad} went wrong.` : "Everything was saved once.");
process.exit(bad ? 1 : 0);

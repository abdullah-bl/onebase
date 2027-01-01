// What a pause of the whole machine does to writes on Postgres. A turn in which a mutation runs may take 100 ms while others wait, and a pause counts.
// Then the mutation is stopped wherever it is. That may only ever undo it, and the server has to go on saving: see mine() in js/writes.ts.
// Here the servers are stopped and go on, again and again, while clients write. Then everything that a client was told is saved has to be there once.
//   bun compare/pauses.ts, with BLOOD_SERVER, BLOOD_APP a bundle of compare/twice, and COMPARE_DB, as compare/servers.ts says. SECONDS: how long each part takes
import { call, start, type Server } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 21400), SECONDS = Number(process.env.SECONDS ?? 12), LANES = 12;
if (!process.env.COMPARE_DB) throw new Error("It needs COMPARE_DB.");
let bad = 0;
const say = (fine: boolean, text: string) => (fine || bad++, console.log(`${fine ? "ok  " : "BAD "} ${text}`));
/** Longer than HURRY_MS in js/driver.ts. */
const PAUSE_MS = 115;
/** The longest that a call may take, with all the pauses. When a server saves nothing any more, calls take ten seconds or thirty. */
const MOST_MS = 8000;

/** Stops a server for a moment, at any point of what it does. Returns how to end that. */
function pauses(s: Server) {
  let going = true, n = 0;
  const over = (async () => {
    for (; going; n++) {
      await Bun.sleep(20 + Math.random() * 60);
      process.kill(s.pid, "SIGSTOP");
      await Bun.sleep(PAUSE_MS);
      process.kill(s.pid, "SIGCONT");
    }
  })();
  return async () => ((going = false), await over, n);
}

async function check(servers: Server[], name: string) {
  const [shared, ...own]: string[] = await call(servers[0]!.url, "counts:make", { many: LANES + 1 }), until = performance.now() + SECONDS * 1000;
  const done = own.map(() => 0), failed: string[] = [];
  let longest = 0;
  const ends = servers.map(pauses);
  await Promise.all(own.map(async (id, lane) => {
    const { url } = servers[lane % servers.length]!;
    for (let i = 0; performance.now() < until; i++) {
      const at = performance.now();
      // Most of them keep the server busy for long. In between are some that the engine runs itself.
      const what = i % 8 === 7 ? call(url, "counts:count", { id }) : call(url, "counts:bump", { id, shared, by: `${lane}/${i}`, then: "writes much" });
      await what.then(() => void done[lane]!++, (err) => failed.push(err.message));
      longest = Math.max(longest, performance.now() - at);
    }
  }));
  const times = (await Promise.all(ends.map((end) => end()))).reduce((a, b) => a + b);
  const now: number[] = (await call(servers[0]!.url, "counts:all", {})).slice(-LANES);
  const wrong = now.reduce((sum, n, i) => sum + Math.abs(n - done[i]!), 0);
  say(!wrong && !failed.length && longest < MOST_MS, `${name}, stopped ${times} times for a moment: ${done.reduce((a, b) => a + b)} mutations, ${wrong} not saved once, the longest took ${longest | 0} ms, ${failed.length} failed${failed.length ? `: ${failed[0]}` : ""}`);
}

/** The engine runs that one, and has to stop what it has left. */
async function leaves({ url }: Server) {
  const [id] = await call(url, "counts:make", { many: 1 });
  const said = await call(url, "counts:leaves", { id }).then(() => "nothing", (err: Error) => err.message), at = performance.now();
  const then = await call(url, "counts:count", { id }).then(() => "", (err: Error) => err.message), n = (await call(url, "counts:all", {})).at(-1);
  say(/ran for more than 5s/.test(said) && !then && n === 1, `after a mutation that left an endless loop (${said}) the next one is saved in ${(performance.now() - at) | 0} ms${then && `: ${then}`}, and the document says ${n}`);
}

const servers = [await start("blood", port)];
await check(servers, "one server");
// Otherwise each call would take as long as it may.
if (!bad) {
  servers.push(await start("blood", port + 1));
  await check(servers, "two servers");
  await leaves(servers[0]!);
}
await Promise.all(servers.map((s) => s.stop()));
console.log(bad ? `${bad} went wrong.` : "Everything was saved once.");
process.exit(bad ? 1 : 0);

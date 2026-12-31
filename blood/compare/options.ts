// Allowed origins (--cors) and time limits of one's own, on Blood and on onebase.
//   bun compare/options.ts, with BLOOD_APP a bundle of compare/options
import { call, SERVERS, start, type Server, type Which } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 5770), postgres = !!process.env.COMPARE_DB;
process.env.ONEBASE_ADMIN_KEY = "a-key-only-for-this-test";
const failed: string[] = [];
let checks = 0;
function same(what: string, all: [string, unknown][], expected: unknown) {
  checks++;
  for (const [who, got] of all) {
    if (JSON.stringify(got) === JSON.stringify(expected)) continue;
    failed.push(what);
    console.log(`BAD  ${who}: ${what}\n     ${JSON.stringify(got)}\n     and not ${JSON.stringify(expected)}`);
  }
}
/** The same servers, each with these settings. */
async function both(at: number, env: Record<string, string>, use: (servers: Server[]) => Promise<void>, which: readonly Which[] = SERVERS) {
  const servers = await Promise.all(which.map((w, i) => start(w, port + at + i, undefined, "options", undefined, env)));
  await use(servers);
  await Promise.all(servers.map((s) => s.stop()));
}

// ---------- Which pages may read the answers ----------

const JSON_TYPE = { "Content-Type": "application/json" };
const post = (path: string, body: unknown, more: Record<string, string> = {}): [string, RequestInit & { headers: Record<string, string> }] => [path, { method: "POST", headers: { ...JSON_TYPE, ...more }, body: JSON.stringify(body) }];
const REQUESTS: Record<string, [string, RequestInit & { headers: Record<string, string> }]> = {
  "a query": post("/api/query", { path: "work:all", args: {} }),
  "the same again": post("/api/query", { path: "work:all", args: {} }),
  "a mutation": post("/api/run", { path: "work:add", args: { text: "x" } }),
  "a large answer": post("/api/run", { path: "work:all", args: {} }),
  "an action": post("/api/action", { path: "work:rests", args: { ms: 1 } }),
  "one with a token": post("/api/query", { path: "work:all", args: {} }, { Authorization: "Bearer rubbish" }),
  "a function that isn't there": post("/api/run", { path: "work:nothing", args: {} }),
  "no JSON": ["/api/run", { method: "POST", headers: JSON_TYPE, body: "{" }],
  "a preflight": ["/api/run", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } }],
  "a preflight for signing in": ["/api/auth/signin", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } }],
  "the ways to sign in": ["/api/auth/methods", { headers: {} }],
  "health": ["/api/health", { headers: {} }],
  "the client": ["/_onebase/client.js", { headers: {} }],
  "a route": ["/route", { headers: {} }],
  "a file that isn't there": ["/api/storage/nothing", { headers: {} }],
  "nothing": ["/nothing", { headers: {} }],
  "a socket without the upgrade": ["/api/sync", { headers: {} }],
};
const PAGES = [undefined, "https://a.example", "http://b.example:3000", "https://a.example.evil", "https://A.example", "null", "http://localhost:5173"];
const says = (res: Response, all: boolean) => ["origin", ...(all ? ["methods", "headers"] : [])].map((h) => res.headers.get(`access-control-allow-${h}`)).concat(res.headers.get("vary")!);

async function origins(at: number, cors: string) {
  await both(at, { ONEBASE_CORS: cors }, async (servers) => {
    await Promise.all(servers.map((s) => call(s.url, "work:add", { text: "y".repeat(40_000) })));
    for (const page of PAGES) {
      const from: Record<string, string> = page === undefined ? {} : { Origin: page };
      for (const [what, [path, init]] of Object.entries(REQUESTS)) {
        const got = await Promise.all(servers.map(async (s): Promise<[string, unknown]> => {
          const res = await fetch(s.url + path, { ...init, headers: { ...init.headers, ...from } });
          const text = await res.text();
          // Without a list the Blood server leaves out what only answers to a preflight need.
          // Not a page's doing, and onebase says nothing of origins there.
          if (path === "/api/sync") return [s.name, [res.status, res.status === 403 ? text : ""]];
          return [s.name, [res.status, ...says(res, what.startsWith("a preflight") || (cors !== "" && cors !== "*")), res.status === 403 ? text : ""]];
        }));
        same(`${what} from ${page ?? "no page"}, with --cors "${cors}"`, got.slice(1), got[0]![1]);
      }
      const opened = await Promise.all(servers.map((s): Promise<[string, unknown]> => new Promise((resolve) => {
        const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`, { headers: from } as any);
        ws.onopen = () => (ws.close(), resolve([s.name, true]));
        ws.onerror = () => resolve([s.name, false]);
      })));
      same(`a socket from ${page ?? "no page"}, with --cors "${cors}"`, opened, cors === "" || cors === "*" || page === undefined || ["https://a.example", "http://b.example:3000"].includes(page));
    }
  });
}

// ---------- Time limits ----------

const run = (s: Server, name: string, args: unknown) => call(s.url, `work:${name}`, args).catch((err: Error) => err.message);
const over = (name: string, kind: string, limit: string) => `work:${name} didn't finish within the ${kind} time limit (${limit}).`;
type Asks = [name: string, args: unknown, says: string, alone?: boolean];

async function limits(at: number, env: Record<string, string>, asks: Asks[], most: number, atOnce: boolean, more?: (s: Server) => Promise<void>) {
  await both(at, env, async (servers) => {
    await Promise.all(servers.map(async (s) => {
      await call(s.url, "work:add", { text: "first" });
      // onebase can't stop what computes, and nothing else would run meanwhile.
      const ask = async ([name, args, says, alone]: Asks) => {
        if (alone && s.name !== "blood") return;
        const from = performance.now(), title = `${name} ${JSON.stringify(args)} with ${JSON.stringify(env)}`;
        same(title, [[s.name, await run(s, name, args)]], says);
        const took = performance.now() - from;
        if (took > most) same(`${title} took ${Math.round(took)} ms`, [[s.name, false]], true);
      };
      if (atOnce) await Promise.all(asks.map(ask));
      else for (const one of asks) await ask(one);
      await more?.(s);
    }));
  });
}
const SHORT = { ONEBASE_QUERY_TIMEOUT: "1s", ONEBASE_MUTATION_TIMEOUT: "1.5s", ONEBASE_ACTION_TIMEOUT: "2s" };
const LONG = { ONEBASE_QUERY_TIMEOUT: "off", ONEBASE_MUTATION_TIMEOUT: "9s", ONEBASE_ACTION_TIMEOUT: "20s", ONEBASE_MAX_READS: "off" };

await Promise.all([
  origins(0, "https://a.example, http://b.example:3000/"),
  ...(postgres ? [] : [origins(4, ""), origins(8, "*")]),
  limits(12, SHORT, [
    ["waits", { ms: 700 }, "waited for 700 ms"],
    ["waits", { ms: 3000 }, over("waits", "mutation", "1500ms")],
    ["rests", { ms: 1200 }, "waited for 1200 ms"],
    ["rests", { ms: 4000 }, over("rests", "action", "2s")],
    ["calls", { name: "waits", query: false, ms: 3000 }, `failed: ${over("waits", "mutation", "1500ms")}`],
    ["reads", { ms: 3000 }, over("reads", "query", "1s"), !postgres],
    ["asks", { ms: 600 }, "computed for 600 ms"],
    ["asks", { ms: 3500 }, over("asks", "query", "1s"), true],
    ["writes", { ms: 3500 }, over("writes", "mutation", "1500ms"), true],
    ["acts", { ms: 4000 }, over("acts", "action", "2s"), true],
  ], 3000, false, async (s) => {
    const res = await fetch(`${s.url}/rests`);
    same("a route that takes too long", [[s.name, [res.status, (await res.text()).includes("after a while")]]], [500, false]);
    if (s.name === "blood") {
      // Others write meanwhile, so it runs on a thread of its own first.
      const slow = run(s, "writes", { ms: 3500 });
      for (let i = 0; i < 20; i++) await run(s, "add", { text: "meanwhile" }), await Bun.sleep(20);
      same("a mutation that others would wait for", [[s.name, await slow]], over("writes", "mutation", "1500ms"));
    }
    const left = ((await call(s.url, "work:all")) as string[]).filter((t) => t.startsWith("waits") || (t.startsWith("computes") && t !== "computes 6000"));
    same("what is saved of those", [[s.name, left]], ["waits 700"]);
  }),
  // The action has time to hear of it: what is tried on a thread of its own first may compute for that long, which takes longer on a busy machine.
  limits(20, { ...SHORT, ONEBASE_ACTION_TIMEOUT: "20s" }, [
    ["writes", { ms: 3500 }, over("writes", "mutation", "1500ms"), true],
    ["calls", { name: "asks", query: true, ms: 1900 }, `failed: ${over("asks", "query", "1s")}`, true],
    ["calls", { name: "writes", query: false, ms: 1900 }, `failed: ${over("writes", "mutation", "1500ms")}`, true],
  ], 15_000, false),
  // Longer than the Blood server lets anything compute without them.
  limits(16, LONG, [
    ["asks", { ms: 6000 }, "computed for 6000 ms", true],
    ["writes", { ms: 6000 }, "computed for 6000 ms", true],
    ["acts", { ms: 6000 }, "computed for 6000 ms", true],
    ...(postgres ? [["reads", { ms: 11_000 }, "read for 11000 ms"] as Asks] : []), // SQLite answers at once, so it would be too much for one call
  ], 14_000, true),
]);
console.log(failed.length ? `${failed.length} of ${checks} failed` : `${checks} checks, all fine`);
process.exit(failed.length ? 1 : 0);

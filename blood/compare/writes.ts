// As features.ts, for the way a client's queries and mutations take through the server (blood/js/fast.ts): what an app does
// with ctx, writes side by side, errors, odd values, limits and calls that go on after the answer.
// bun compare/writes.ts, with BLOOD_APP a bundle of compare/writes.
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Server } from "./servers";

type Step = { name: string; answer: unknown };
process.env.ONEBASE_ADMIN_KEY = "an-admin-key-that-is-long-enough";
/** Where Blood's server has always answered otherwise, with why. They're printed, but don't fail the comparison. */
const KNOWN: [name: RegExp, why: string][] = [
  [/^ways:viaAction .*throws(Text|Nothing)/, "what isn't an Error reaches an action as it is"],
  ...(process.env.COMPARE_DB ? [[/^ways:viaAction .*schedulesOdd/, "an error of Postgres reaches an action with its name"] as [RegExp, string]] : []),
  [/^(ways:useKept|after keepsCtx)/, "a kept ctx can't write once its mutation is over, and queries run in another process"],
  [/"tooMany|^queries:tooMany/, "the engine writes numbers without the commas"],
  [/(circle|deep(999|1000|1200))\b/, "the engine's stack ends before a thousand levels"],
];
/**
 * How many made-up mutations to run, and from which number on. None on Postgres: which of two steps side by side ends first depends on
 * the network there, and onebase differs from itself just as often.
 */
const MANY = Number(process.env.MANY ?? (process.env.COMPARE_DB ? 0 : 300));
const SEED = Number(process.env.SEED ?? 1);
/** Also endless loops, which onebase stops in its own way: to compare two versions of the Blood server, the older as ONEBASE_SERVER. */
const { LOOPS } = process.env;

/** Rounds of 1000 and more stand for the network, and a step that doesn't wait for it any more says so. The order of steps side by side depends on it too. */
function apart(name: string, x: unknown): unknown {
  if (!process.env.COMPARE_DB) return x;
  if (name.startsWith("rounds:oneOf")) return JSON.parse(JSON.stringify(x), (key, v) => (key !== "value" ? v : Array.isArray(v) ? v[1] : null));
  if (name.startsWith("rounds:")) return JSON.parse(JSON.stringify(x), (_, v) => (Array.isArray(v) && typeof v[0] === "string" && v.length === 2 ? [v[0], Array.isArray(v[1]) ? v[1][1] : null] : v));
  if (name.startsWith("side by side")) return JSON.parse(JSON.stringify(x), (key, v) => (key === "value" && Array.isArray(v) ? v.map((e) => JSON.stringify(e)).sort() : v));
  return x;
}

/** Ids become the place where they first appear in an answer, whatever was asked before. How an engine words its own errors isn't compared. */
function normal(x: unknown) {
  if (x === undefined) return null;
  const seen = new Map<string, string>();
  return JSON.parse(
    JSON.stringify(x)
      .replace(/(?<=\b|sp_)(?!0{20})[0-9a-hjkmnp-tv-z]{20}\b/gi, (id) => {
        const low = id.toLowerCase();
        if (!seen.has(low)) seen.set(low, `${id === low ? "id" : "ID"}${seen.size}`);
        return seen.get(low)!;
      })
      .replace(/TypeError: (?:[^"\\]|\\.)*/g, "TypeError"),
  );
}

/**
 * Nested mutations, and other writes, that are asked for side by side. SQLite's savepoints lie inside each other, so if these ran at
 * once, the end of one would also be the end of those that began after it. They have to wait for each other: see turns.ts.
 */
const within = (name: string, ticks: number, fail: boolean) => ["within", [[["insert", { name }], ["tick", ticks]]], fail];
const SIDE_BY_SIDE: Record<string, unknown[][][]> = {
  "the first fails, after the second is done": [[within("A", 60, true)], [within("B", 1, false)]],
  "the first fails, while the second runs": [[within("A", 1, true)], [within("B", 60, false)]],
  "the second fails, after the first is done": [[within("A", 1, false)], [within("B", 60, true)]],
  "the second ends after the first": [[within("A", 1, false)], [within("B", 60, false)]],
  "the first ends after the second": [[within("A", 60, false)], [within("B", 1, false)]],
  "both fail": [[within("A", 1, true)], [["insert", { name: "own" }], within("B", 60, true)], [["tick", 200], ["insert", { name: "last" }]]],
  "nobody waits for either": [[within("A", 30, true)], [within("B", 1, false)]],
  "one fails beside another write": [[within("A", 30, true)], [["tick", 12], ["insert", { name: "own" }]]],
};

const STORED: Record<string, string> = {
  "the first fails, after the second is done": "B", "the first fails, while the second runs": "B", "the second fails, after the first is done": "A", "the second ends after the first": "A,B",
  "the first ends after the second": "A,B", "both fail": "last,own", "one fails beside another write": "own", "nobody waits for either": "B",
};

/** The same numbers every time. */
function dice(seed: number) {
  let x = (seed * 2654435761) >>> 0 || 1;
  return (n: number) => ((x ^= x << 13), (x >>>= 0), (x ^= x >>> 17), (x ^= x << 5), (x >>>= 0), x % n);
}

/** Chains of writes and reads of a few documents, side by side. `tag`: what only this mutation has. */
function chains(roll: (n: number) => number, ids: string[], tag: string, depth = 0, reads = false): unknown[][][] {
  const id = () => ids[roll(ids.length)]!;
  const value = () => [{ n: roll(9) }, { a: { x: roll(3) } }, { b: roll(9) }, { n: undefined, b: "b" }, { a: undefined }, { n: "wrong" }][roll(6)];
  const step = (): unknown[] => {
    const inner = (reads: boolean) => [chains(roll, ids, tag, depth + 1, reads), !roll(3), roll(5) ? null : chains(roll, ids, tag, 3, reads), roll(2)];
    switch (reads ? [2, 2, 7, 8, 11, 12, 13, 14, 16, 17][roll(10)]! : roll(18)) {
      case 0: case 1: return ["insert", { name: `new${roll(3)}`, n: roll(5) }];
      case 2: return ["get", id()];
      case 3: case 4: return ["patch", id(), value()];
      case 5: return ["add", id(), 1];
      case 6: return ["replace", id(), { name: "d0", ...value() }];
      case 7: return reads || roll(3) ? ["named", "d0"] : ["delete", id()];
      case 8: return roll(2) ? ["list"] : ["tick", 1 + roll(9)];
      case 9: return ["asked"];
      case 10: return depth < 3 ? ["within", ...inner(false)] : ["list"];
      case 11: return depth < 3 ? ["asks", ...inner(true)] : ["get", id()];
      case 12: return ["who"];
      case 13: return ["url", roll(2) ? "a file" : "nope"];
      case 14: return roll(2) ? ["clock"] : ["about", "nope"];
      case 15: return roll(3) ? ["later", roll(1000), `${tag} ${roll(9)}`] : ["limit", tag];
      case 16: return ["left", reads || roll(2) ? ["get", id()] : ["insert", { name: "left" }]];
      default: return depth < 2 && !reads ? ["within", ...inner(false)] : ["list"];
    }
  };
  return Array.from({ length: 1 + roll(depth ? 2 : 3) }, () => Array.from({ length: 1 + roll(4) }, step));
}

const auth = async (s: Server, path: string, body: unknown, token?: string) => {
  const res = await fetch(`${s.url}/api/auth/${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return (await res.json()) as any;
};
const signUp = async (s: Server, email: string, flow = "signUp") => (await auth(s, "signin", { provider: "password", params: { flow, email, password: "correct horse battery" } })).token as string;

/** Who's calling over HTTP: Blood's server remembers that for a while, until anything about it changes. */
async function people(s: Server, steps: Step[], raw: (path: string, args?: unknown, token?: string) => Promise<[number, any]>, call: (path: string, args?: unknown, token?: string) => Promise<any>) {
  const said = async (name: string, headers: [string, string][]) => {
    for (const path of ["ways:me", "ways:meThere", "ways:me"]) {
      const res = await fetch(`${s.url}/api/run`, { method: "POST", headers, body: JSON.stringify({ path, args: {} }) });
      steps.push({ name: `${path} ${name}`, answer: normal([res.status, await res.json()]) });
    }
  };
  const as = (token: string): [string, string][] => [["Authorization", `Bearer ${token}`]];
  const [one, two] = [await signUp(s, "eve@example.com"), await signUp(s, "eve@example.com", "signIn")];
  for (const token of [one, two]) await said("of a session", as(token));
  for (const [name, headers] of Object.entries<[string, string][]>({
    "of nobody": [], "of a wrong token": as(`${one}x`), "of a short token": as(one.slice(0, -1)), "of an empty token": as(""), "of another kind of token": as("something"), "of a session's token alone": [["Authorization", one]], "in small letters": [["authorization", `bearer ${one}`]],
    "with two spaces": [["Authorization", `Bearer  ${one}`]], "with a space behind": [["Authorization", `Bearer ${one} `]], "in two headers": [...as(one), ...as(two)], "in two headers, one wrong": [...as(one), ...as("x")], "with a password": [["Authorization", "Basic YTpi"]], "of the dashboard": as(process.env.ONEBASE_ADMIN_KEY!),
  })) await said(name, headers);
  // Whatever becomes of the account holds from the answer on.
  for (const name of ["Eve", "Eva", "Evi"]) {
    await call("ways:callMe", { name }, one);
    await said(`called ${name}`, as(two));
  }
  await Promise.all(Array.from({ length: 20 }, (_, i) => raw(i % 2 ? "ways:me" : "ways:meThere", {}, i % 4 > 1 ? one : two)));
  await auth(s, "signout", {}, two);
  await said("signed out", as(two));
  await said("of the other session", as(one));
  const more = await Promise.all(Array.from({ length: 5 }, () => signUp(s, "eve@example.com", "signIn")));
  for (const token of more) await raw("ways:me", {}, token);
  await auth(s, "signout", { everywhere: true }, more[0]);
  for (const token of [one, ...more]) await said("signed out everywhere", as(token));
  const last = await signUp(s, "eve@example.com", "signIn");
  await said("signed in again", as(last));
  await call("ways:removeMe", {}, last);
  await said("whose account is gone", as(last));
  for (const [email, password] of [["eve@example.com", "correct horse battery"], ["eve@example.com", "wrong wrong wrong"], ["nobody@example.com", "correct horse battery"]] as const)
    steps.push({ name: `a password of an account that's gone or never was: ${email}`, answer: normal(await auth(s, "signin", { provider: "password", params: { flow: "signIn", email, password } })) });
}

async function run(s: Server): Promise<Step[]> {
  const steps: Step[] = [];
  const raw = async (path: string, args: unknown = {}, token?: string) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ path, args }) }).catch((err) => { throw new Error(`${s.name}: ${path} got no answer, after ${steps.at(-1)?.name}`, { cause: err }); });
    return [res.status, await res.json()] as [number, any];
  };
  const call = async (path: string, args: unknown = {}, token?: string) => {
    const answer = await raw(path, args, token);
    steps.push({ name: `${path} ${JSON.stringify(normal(args))}`.slice(0, 700), answer: normal(answer) });
    return answer[1].value;
  };
  /** What's stored, which is then removed: the next step starts from nothing. */
  const docs = async (name: string) => {
    steps.push({ name: `after ${name}`, answer: normal(await raw("chains:all")) });
    await raw("chains:clear");
  };

  for (const way of (await raw("ways:allNames"))[1].value as string[]) {
    if (process.env.SHORT && /^(tooMany|never)/.test(way)) continue;
    if (!LOOPS && way.startsWith("loops")) continue; // onebase stops a loop in its own way
    for (const how of ["change", "ask", "viaAction"]) {
      // In a query these say what this server says about time: features.ts and platform.ts look at that.
      if ((how === "ask" && /^(waits|never)/.test(way)) || (how !== "change" && /^(too|never)/.test(way))) continue;
      await call(`ways:${how}`, { way });
      if (way === "keepsCtx") await call("ways:useKept");
      if (way !== "schedules") continue;
      await Bun.sleep(50); // for one that was canceled and runs all the same
      const jobs = how === "viaAction" ? 2 : 1; // stored so far (a query schedules none); a busy machine takes longer now and then
      for (const end = Date.now() + 5000; Date.now() < end && (await raw("chains:all"))[1].value.length < jobs; ) await Bun.sleep(10);
    }
    await docs(way);
  }
  for (const value of (await raw("ways:valueNames"))[1].value as string[]) for (const table of ["docs", "loose"]) {
    await call("ways:write", { value, table });
    await docs(`${value} in ${table}`);
  }

  // Arguments and answers.
  const [doc, other] = [(await raw("chains:seed", { n: 1 }))[1].value[0], "0".repeat(20)];
  const some = [null, 0, 1, -0, 1.5, "", "a", "1", true, [], [1], [1, "2"], [[1]], {}, { a: "a" }, { a: "a", b: 1 }, { a: "a", b: null }, { a: "a", c: 1 }, { a: 1 }, { 1: 1, a: "x" }, { x: 1 }, { x: 2 }, { x: [doc] }, { x: [other] }, { k: doc }, { k: other }, { k: doc, l: 1 }, doc, other, doc.toUpperCase(), `${doc} `, "é".repeat(20)];
  for (const kind of (await raw("ways:kindNames"))[1].value as string[]) {
    for (const x of some) await call(`ways:${kind}`, { x });
    await call(`ways:${kind}`, {});
    await call(`ways:${kind}`, { x: "a", y: 1 });
  }
  for (const args of [null, [], "text", 5, { x: { a: 1 } }]) for (const path of ["text", "free", "returns", "change", "none", "inner"]) await call(`ways:${path}`, args);
  for (const x of [{ a: 1 }, { a: 1, b: "b" }, { a: "1" }, { a: 1, c: 1 }, null, 5]) await call("ways:returns", { x });
  await docs("answers that don't fit");

  // An account, which a mutation can sign out.
  const signedUp: any = await (await fetch(`${s.url}/api/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "password", params: { flow: "signUp", email: "ada@example.com", password: "correct horse battery" } }) })).json();
  steps.push({ name: "who it is", answer: (await raw("ways:change", { way: "whoIs" }, signedUp.token))[1].value.map((x: any) => (x && typeof x === "object" ? Object.keys(x).toSorted() : x)) });
  await call("ways:end", {}, signedUp.token);
  steps.push({ name: "after its sessions ended", answer: (await raw("ways:change", { way: "whoIs" }, signedUp.token))[0] });

  await people(s, steps, raw, call);
  await raw("chains:clear");

  // Mutations at once, some of which fail or wait, and what a live query makes of them.
  const client = new OnebaseClient(s.url);
  let last: any;
  client.onUpdate("chains:all" as any, {} as any, (x: any) => (last = x));
  const told = await Promise.all(Array.from({ length: 60 }, (_, i) => client.mutation("ways:change" as any, { way: ["throws", "forgets", "catches", "waits", "schedules", "logs"][i % 6] } as any).then((x: any) => x ?? null, (err: any) => [err.message, err.data ?? null])));
  steps.push({ name: "many at once", answer: normal(told) });
  await Bun.sleep(200);
  const now = (await raw("chains:all"))[1].value;
  steps.push({ name: "the live query has it all", answer: Bun.deepEquals(last, now) && now.length > 0 });
  for (const [name, chains] of Object.entries(SIDE_BY_SIDE)) {
    await raw("chains:clear");
    await Bun.sleep(100);
    const answer = await raw("chains:run", name.startsWith("nobody") ? { chains: [], behind: chains } : { chains });
    await Bun.sleep(100);
    // Said without onebase, which once did it wrong: what was answered is stored, and nothing else.
    const kept = ((await raw("chains:all"))[1].value as any[]).map((d) => d.name).toSorted().join();
    if (kept !== STORED[name]) throw new Error(`${s.name}: after "${name}" there is "${kept}", not "${STORED[name]}".`);
    steps.push({ name: `side by side: ${name}`, answer: normal([answer, await raw("chains:all")]) }, { name: `a live query after side by side: ${name}`, answer: normal(last) });
  }
  const [id] = (await raw("chains:seed", { n: 1 }))[1].value;
  // What a function that another one called still does once that has ended is refused in its own name.
  for (const n of [0, 1, 5, 5]) await call("chains:run", { chains: [[["tick", n]]], behind: [[["asks", [[["get", id], ["get", id], ["get", id], ["url", "nope"], ["who"], ["insert", {}]]], false]]] });
  await raw("chains:run", { chains: [[["add", id, 1]], [["add", id, 1]]] });
  await Bun.sleep(100);
  steps.push({ name: "a live query is still told", answer: normal(last) });
  client.close();
  steps.push({ name: "how many there are of each", answer: Object.entries(Object.groupBy(now, (d: any) => d.name)).map(([k, l]) => [k, l!.length]).toSorted() });

  // The call log.
  const admin = async (path: string) => (await (await fetch(`${s.url}/_admin/api/${path}`, { method: "POST", headers: { Authorization: `Bearer ${process.env.ONEBASE_ADMIN_KEY}` }, body: "{}" })).json()) as any;
  const logged = await admin("calls");
  const records = (logged.value ?? logged.calls ?? logged) as any[];
  // The server's own word about a scheduled call is in the log of whichever call it came along with.
  const ofClients = records.filter((r) => r.source === "client").map(({ id, at, ms, lines, ...r }) => ({ ...r, at: typeof at, ms: typeof ms, lines: lines.filter((l: any) => !/Scheduled .* failed/.test(l.text)) }));
  steps.push({ name: "the call log", answer: normal(ofClients.toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))) });

  // What's counted for each function, also when many are over in the same second. onebase itself counts a query when it answers it from its cache too.
  const counted = await admin("metrics");
  const metrics = counted.value ?? counted;
  const changing = (metrics?.functions ?? []).filter((f: any) => f.type === "mutation");
  steps.push({ name: "the counts of each mutation", answer: normal(changing.map((f: any) => [f.name, f.calls, f.errors, f.cached, f.badArguments, f.expectedMs, f.slow, f.lastError, f.maxMs >= f.p95 && f.p95 > 0, Date.now() - f.lastAt < 60_000]).toSorted()) });
  const sums = ["1m", "1h"].map((r) => metrics.ranges[r]).map(({ calls, errors, p50, p95 }: any) => [calls >= changing.reduce((n: number, f: any) => n + f.calls, 0) || calls, errors > 0, p50 > 0, p95 >= p50]);
  steps.push({ name: "the counts of all calls", answer: sums });

  // How long everything takes, in rounds of the queue of jobs.
  await raw("chains:clear");
  const aRow = async () => (await raw("rounds:make"))[1].value;
  for (const path of ["ask", "change", "askKnown", "changeKnown", "viaAction"]) await call(`rounds:${path}`, { id: await aRow() });
  const [reads, writes] = (await raw("rounds:names"))[1].value as string[][];
  for (const what of reads!) await call("rounds:oneOf", { id: await aRow(), what });
  for (const what of [...reads!, ...writes!]) await call("rounds:oneOfThere", { id: await aRow(), what });
  await docs("rounds");
  await call("rounds:goesOn");
  await docs("goesOn");

  // ctx.db.query(), in every form.
  await raw("queries:fill");
  for (const way of (await raw("queries:names"))[1].value as string[]) for (const how of ["see", "seeThere"]) await call(`queries:${how}`, { way });
  for (const path of ["tooMany", "tooManyCaught"]) await call(`queries:${path}`);
  steps.push({ name: "a query for an answer", answer: (await raw("queries:itself"))[0] });
  const INDEXES: Record<string, string[]> = { by_a: ["a"], by_ab: ["a", "b"], by_x: ["a.x", "c"], by_c: ["c"], by_creation_time: [] };
  const roll = dice(SEED + 77);
  /** Any query: now and then one that's wrong. */
  const made = () => {
    const index = roll(8) ? Object.keys(INDEXES)[roll(5)]! : undefined;
    const fields = [...(INDEXES[index!] ?? []), "_creationTime"];
    const range: [string, string, number][] = [];
    const eq = roll(fields.length + 1);
    for (let i = 0; i < eq; i++) range.push(["eq", fields[i]!, roll(23)]);
    const field = fields[roll(12) ? Math.min(eq, fields.length - 1) : 0]!;
    if (!roll(3)) range.push([["gt", "gte"][roll(2)]!, field, roll(23)]);
    if (!roll(3)) range.push([["lt", "lte"][roll(2)]!, field, roll(23)]);
    return { index, ...(roll(6) && { range }), ...(roll(2) && { order: ["asc", "desc"][roll(2)] }), end: ["collect", "take", "first", "unique", "count"][roll(5)]!, n: roll(12), ...(!roll(5) && { filter: roll(3) }) };
  };
  for (let i = 0; i < MANY * 2; i++) await call(`queries:${["ask", "askThere", "askNested", "askInside", "askInsideThere"][i % 5]}`, { q: made() });
  // Whatever changes, who follows a query hears of it.
  const follower = new OnebaseClient(s.url);
  type Followed = { path: string; args: any; last: any };
  const followed: Followed[] = Array.from({ length: MANY ? 60 : 0 }, () => ({ path: ["ask", "askInside"][roll(2)]!, args: { q: made() }, last: undefined }));
  if (MANY) for (const id of (await raw("queries:ids"))[1].value as string[]) followed.push({ path: "one", args: { id }, last: undefined });
  for (const f of followed) follower.onUpdate(`queries:${f.path}` as any, f.args, (x: any) => (f.last = x));
  const missed: unknown[] = [];
  for (let i = 0; i < 12 && followed.length; i++) {
    for (let k = 0; k < 6; k++) await raw("queries:change", { n: roll(1000), a: roll(23), b: roll(23), how: ["insert", "patch", "replace", "delete"][roll(4)] });
    await Bun.sleep(60);
    for (const f of followed) {
      const now = (await raw(`queries:${f.path}There`, f.args))[1].value;
      if (!Bun.deepEquals(f.last, now)) missed.push([JSON.stringify(f.args), f.last, now]);
    }
  }
  follower.close();
  // onebase misses some: to SQLite true is 1, to its check of what a query read it isn't.
  steps.push({ name: "changes that nobody heard of", answer: s.name === "onebase" ? [] : missed });

  // What was put off.
  const jobs = ((await admin("jobs")).value as any[]).filter((j) => j.fn.startsWith("ways:")).map((j) => [j.fn, j.args, j.runAt > 39e11 && j.runAt < 5e12 ? j.runAt : "soon", j.state]);
  steps.push({ name: "scheduled", answer: normal(jobs.map((j) => JSON.stringify(j)).toSorted()) });

  // Made up.
  const account = await signUp(s, "bob@example.com");
  const to = (await raw("chains:upload"))[1].value as string;
  const file = ((await (await fetch(to, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "a file" })).json()) as any).storageId;
  const here = (made: unknown[][][]) => JSON.parse(JSON.stringify(made).replaceAll('"a file"', JSON.stringify(file)));
  for (let i = SEED; i < SEED + MANY; i++) {
    const roll = dice(i);
    await raw("chains:clear");
    const ids = (await raw("chains:seed", { n: 3 }))[1].value;
    const [behind, fail] = [!roll(4), !roll(8)];
    // From an action it takes onebase's own way through the server, not the one of fast.ts.
    const made = () => ({ ...(fail && { fail }), ...(behind && { behind: here(chains(roll, ids, `t${i}`, 2)) }) });
    const token = roll(2) ? account : undefined;
    const answer = await raw(i % 4 ? "chains:run" : "chains:viaAction", { chains: here(chains(roll, ids, `t${i}`)), ...made() }, token);
    const jobs = ((await admin("jobs")).value as any[]).filter((j) => j.args.what?.startsWith(`t${i} `)).map((j) => [j.fn, j.args.what, j.state]).toSorted();
    // Who had to wait for its turn, Blood's server calls by the name of whoever it waited for.
    const nameless = (x: unknown) => JSON.parse(JSON.stringify(x).replace(/chains:(run|look)(?= had already finished)/g, "it"));
    steps.push({ name: `made up ${i}`, answer: nameless(normal([answer, await Promise.all(ids.map((id: string) => raw("chains:one", { id }))), await raw("chains:all"), jobs])) });
    steps.push({ name: `made up ${i}, reading`, answer: nameless(normal(await raw("chains:look", { chains: here(chains(roll, ids, `t${i}`, 0, true)), ...(fail && { fail }) }, token))) });
  }
  return steps;
}

const answers = await Promise.all(
  SERVERS.map(async (which, i) => {
    const s = await start(which, Number(process.env.COMPARE_PORT ?? 3960) + i, undefined, "writes");
    try {
      return (await run(s)).map(({ name, answer }) => ({ name, answer: apart(name, answer) }));
    } finally {
      await s.stop();
    }
  }),
);
let differ = 0;
for (const [i, which] of SERVERS.entries()) {
  if (i === 0) continue;
  if (answers[i]!.length !== answers[0]!.length) throw new Error("Not the same steps: is one of the bundles an old one?");
  const known = new Map<string, number>();
  answers[0]!.forEach((want, n) => {
    const got = answers[i]![n]!;
    if (Bun.deepEquals(got.answer, want.answer)) return;
    const why = KNOWN.find(([name]) => name.test(want.name))?.[1];
    if (why) return void known.set(why, (known.get(why) ?? 0) + 1);
    differ++;
    console.log(`DIFFERS ${want.name}\n  ${SERVERS[0]}: ${JSON.stringify(want.answer).slice(0, 9000)}\n  ${which}: ${JSON.stringify(got.answer).slice(0, 9000)}`);
  });
  console.log(`${which}: ${answers[0]!.length} answers compared with ${SERVERS[0]}'s, ${differ} differ`);
  for (const [why, n] of known) console.log(`  and ${n} as before: ${why}`);
}
process.exit(differ ? 1 : 0);

// As features.ts, for what's around the functions: scheduler, crons, HTTP routes, variables, fetch, timers, components,
// accounts, files, a restart and a new schema. bun compare/platform.ts, with BLOOD_APP a bundle of compare/platform
// and BLOOD_APP_NEXT one of compare/platform-next.
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Server } from "./servers";

type Step = { name: string; answer: unknown };
process.env.PLATFORM_GREETING = "hello";
process.env.ONEBASE_ADMIN_KEY = "an-admin-key-that-is-long-enough";
process.env.ONEBASE_SECRET_KEY = "a made-up secret for stored variables";

/** The outside world. */
const outside = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/slow") await Bun.sleep(100);
    if (url.pathname === "/slower") await Bun.sleep(400);
    if (url.pathname === "/moved") return Response.redirect(`${url.origin}/json`, 302);
    if (url.pathname === "/json") return Response.json({ method: req.method, body: await req.text(), type: req.headers.get("content-type"), mine: req.headers.get("x-mine") });
    if (url.pathname === "/big") return new Response("0123456789".repeat(300_000));
    if (url.pathname === "/no") return new Response("no such thing", { status: 404 });
    return new Response(url.pathname);
  },
});
const world = `http://127.0.0.1:${outside.port}`;

function normalizer(s: Server) {
  const seen = new Map<string, string>();
  return (x: unknown) =>
    x === undefined ? null :
    JSON.parse(
      JSON.stringify(x)
        .replaceAll(s.url, "SITE").replaceAll(world, "WORLD").replace(/localhost:\d+/g, "HOST")
        .replace(/\b[0-9a-hjkmnp-tv-z]{20}\b/g, (id) => {
          if (!seen.has(id)) seen.set(id, `id${seen.size}`);
          return seen.get(id)!;
        })
        .replace(/\b17\d{11}(\.\d+)?\b/g, "0").replace(/\b18\d{11}(\.\d+)?\b/g, "0"),
    );
}

async function until<T>(get: () => Promise<T> | T, good: (x: T) => boolean, ms = 4000): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(10)) {
    const x = await get();
    if (good(x) || Date.now() > end) return x;
  }
}

async function run(which: (typeof SERVERS)[number], port: number): Promise<Step[]> {
  let s = await start(which, port, undefined, "platform");
  const steps: Step[] = [];
  const normal = normalizer(s);
  const note = (name: string, x: unknown) => void steps.push({ name, answer: normal(x) });
  const raw = async (path: string, args: unknown = {}, token?: string) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ path, args }) });
    return [res.status, await res.json()] as [number, any];
  };
  const call = async (path: string, args: unknown = {}, token?: string) => {
    const answer = await raw(path, args, token);
    note(`${path} ${JSON.stringify(normal(args))}${token ? " signed in" : ""}`, answer);
    return answer[1].value;
  };
  const http = async (path: string, options: RequestInit = {}, name = `${options.method ?? "GET"} ${path}`) => {
    const res = await fetch(s.url + path, { redirect: "manual", ...options });
    const body = await res.text();
    note(name, [res.status, ["content-type", "location", "x-made-by", "access-control-allow-origin", "access-control-allow-headers", "cache-control", "content-disposition"].map((h) => res.headers.get(h)), body]);
    return body;
  };
  const log = async () => (await raw("jobs:log", { but: "cron" }))[1].value as [string, number | null][];

  // The scheduler and crons.
  await call("jobs:plan");
  await call("jobs:planAndFail");
  await call("jobs:planBroken");
  note("what the scheduler ran", (await until(log, (l) => l.length >= 5)).toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)));
  note("a cron runs", (await until(async () => (await raw("jobs:log"))[1].value, (l: any) => l.some((d: any) => d[0] === "cron"), 5000)).some((d: any) => d[0] === "cron"));

  // Outside.
  await call("outside:env");
  await call("outside:get", { url: `${world}/plain` });
  await call("outside:get", { url: `${world}/json`, options: { method: "POST", body: "{\"a\":1}", headers: { "X-Mine": "yes", "Content-Type": "application/json" } } });
  await call("outside:get", { url: `${world}/moved` });
  await call("outside:get", { url: `${world}/no` });
  note("a big answer", ((await raw("outside:get", { url: `${world}/big` }))[1].value?.body.length));
  await call("outside:together", { urls: [`${world}/slow`, `${world}/slow`, `${world}/slow`, "http://127.0.0.1:1/"] });
  await call("outside:giveUp", { url: `${world}/slower` });
  await call("outside:timers");
  await call("outside:web");
  await call("outside:both");
  // Its message is this server's own, so only that it fails.
  if (which === "onebase") note("a query that waits for a timer", "fine"); else note("a query that waits for a timer", (await raw("outside:waits"))[0] === 400 ? "fine" : "not refused");

  // Components.
  for (let i = 0; i < 4; i++) await call("parts:post", { who: "ada" });
  await call("parts:post", { who: "bo" });
  await call("parts:score", { group: "a", points: [5, 1, 9, 3] });
  await call("parts:score", { group: "b", points: [7] });
  await call("parts:stats", { group: "a" });
  await call("parts:unscore", { points: 9 });
  await call("parts:stats", { group: "a" });
  await call("parts:hit", { n: 25 });
  await call("parts:hits");
  await call("parts:inside");
  await call("parts:enqueue");
  note("the queue's work", (await until(log, (l) => l.filter((d) => d[0] === "worked").length >= 3)).filter((d) => d[0] === "worked").map((d) => d[1]).toSorted());
  const flow = await call("parts:begin", { n: 20 });
  note("a workflow", await until(async () => (await raw("parts:progress", { id: flow }))[1], (x: any) => x.value && x.value.status !== "running"));

  // The app's own HTTP routes, and the server's.
  await http("/hooks/note", { method: "POST", body: JSON.stringify({ what: "hook" }), headers: { "X-Test": "agent" } });
  await http("/hooks/note", { method: "POST", body: "not json" });
  await http("/hooks/note");
  await http("/echo", { method: "PUT", body: "some «text»", headers: { "Content-Type": "text/x-mine" } });
  await http("/files/a%20b/c?d=e&f=%C3%BC");
  await http("/me");
  await http("/moved");
  await http("/breaks");
  await http("/nothing/here");
  await http("/api/nothing");
  await http("/api/run", { method: "OPTIONS" });
  await http("/api/auth/methods");
  note("the browser's client", (await (await fetch(`${s.url}/_onebase/client.js`)).text()).length > 10_000);
  const upload = new Uint8Array(3_000_000).map((_, i) => i * 7);
  note("3 MB there and back", Buffer.from(await (await fetch(`${s.url}/echo`, { method: "PUT", body: upload })).arrayBuffer()).equals(Buffer.from(upload)));

  // Accounts.
  const auth = async (what: string, body: unknown, token?: string) => {
    const res = await fetch(`${s.url}/api/auth/${what}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
    const answer: any = await res.json().catch(() => null);
    note(`${what} ${JSON.stringify(body)}`, [res.status, answer && JSON.parse(JSON.stringify(answer, (k, v) => (k === "token" ? typeof v : v)))]);
    return answer?.token as string;
  };
  const params = { email: "ada@example.com", password: "correct horse battery" };
  const ada = await auth("signin", { provider: "password", params: { flow: "signUp", ...params } });
  await auth("signin", { provider: "password", params: { flow: "signUp", ...params } });
  await auth("signin", { provider: "password", params: { flow: "signIn", ...params, password: "wrong wrong wrong" } });
  const ada2 = await auth("signin", { provider: "password", params: { flow: "signIn", ...params } });
  const bo = await auth("signin", { provider: "password", params: { flow: "signUp", email: "bo@example.com", password: "another long password" } });
  await call("notes:add", { text: "mine" });
  await call("notes:add", { text: "ada's" }, ada);
  await call("notes:mine", {}, ada2);
  await call("notes:mine", {}, bo);
  await call("notes:mine");
  await call("notes:me", {}, ada);
  await call("notes:mine", {}, "rubbish");
  await http("/me", { headers: { Authorization: `Bearer ${ada}` } }, "GET /me signed in");

  // The same query for two people and for nobody, live. The client library keeps the last value of each.
  const people = [ada, bo, null].map((token) => {
    const client = new OnebaseClient(s.url, { authStorage: null } as any);
    const got: Record<string, unknown[]> = { mine: [], all: [], me: [] };
    if (token) client.setAuth(token);
    for (const name of Object.keys(got)) client.onUpdate(`notes:${name}` as any, {}, (x: any) => void got[name]!.push(x));
    return { client, got };
  });
  const last = () => people.map(({ got }) => Object.values(got).map((l) => l.at(-1)));
  /** Good, and the same for a while: the other queries' new results may still be on their way. */
  const settled = async (name: string, good: (l: any[][]) => boolean) => {
    let before = "";
    let since = 0;
    note(name, await until(last, (l) => {
      const now = JSON.stringify(l);
      if (now !== before || !good(l)) [before, since] = [now, Date.now()];
      return good(l) && Date.now() - since > 200;
    }));
  };
  const [a, b, nobody] = people as [any, any, any];
  await settled("each sees their own", (l) => l.every((p) => p.every((x) => x !== undefined)));
  await b.client.mutation("notes:add", { text: "bo's" });
  await a.client.mutation("notes:add", { text: "ada's second" });
  await settled("after two writes", (l) => l[2]![1] === 3 && l[1]![1] === 3 && l[0]![1] === 3 && l[0]![0].length === 2);
  note("a client's own write", await nobody.client.mutation("notes:add", { text: "x" }).catch((e: any) => e.message));
  nobody.client.setAuth(bo);
  await settled("nobody signs in as bo", (l) => l[2]![0]?.length === 1);
  nobody.client.setAuth(null);
  await settled("and out again", (l) => l[2]![0] === "nobody");
  await auth("signout", {}, bo);
  await settled("bo's session ends", (l) => l[1]![0] === "nobody");
  await call("notes:mine", {}, bo);
  for (const p of people) p.client.close();

  // Files.
  const uploadUrl: string = (await raw("files:uploadUrl"))[1].value;
  const uploaded: any = await (await fetch(uploadUrl, { method: "POST", headers: { "Content-Type": "image/x-test" }, body: "the file's bytes" })).json();
  note("an upload's answer", uploaded);
  const fileUrl = await call("files:url", { id: uploaded.storageId });
  await call("files:info", { id: uploaded.storageId });
  note("used twice", (await fetch(uploadUrl, { method: "POST", body: "again" })).status);
  if (fileUrl) await http(fileUrl.replace(s.url, "").replace(/^https?:\/\/[^/]+/, ""), {}, "the file");
  if (fileUrl) await http(fileUrl.replace(s.url, "").replace(/^https?:\/\/[^/]+/, ""), { headers: { Range: "bytes=4-7" } }, "part of the file");
  await call("files:store", { text: "from an action" });
  await call("files:remove", { id: uploaded.storageId });
  await call("files:url", { id: uploaded.storageId });

  // Variables, set while it runs.
  const admin = (path: string, body?: unknown, method = "POST") => fetch(`${s.url}/_admin/api/${path}`, { method, headers: { Authorization: `Bearer ${process.env.ONEBASE_ADMIN_KEY}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  note("without the key", (await fetch(`${s.url}/_admin/api/envList`, { method: "POST" })).status);
  note("set a variable", (await admin("envSet", { set: { STORED: "kept", GONE: "x" } })).status);
  note("remove one", (await admin("envSet", { remove: ["GONE"] })).status);
  note("the variables", ((await (await admin("envList")).json()) as any).value?.map?.((x: any) => x.name));
  await call("outside:env");
  note("an endpoint that isn't there", (await admin("nothing")).status);

  // Killed and started again.
  await call("jobs:plan");
  await s.crash();
  s = await start(which, port, s.data, "platform");
  // Not in order: onebase runs a job that was due when it crashed up to a second later.
  const planned = async () => (await log()).filter((d) => d[0] === "later" || d[0] === "now").length;
  note("what was planned before a crash still runs", await until(planned, (n) => n >= 4));
  await call("outside:env");
  await call("notes:mine", {}, ada);
  await s.crash();

  // Another version of the app: its schema refuses a document, and then not.
  if (process.env.BLOOD_APP_NEXT) {
    const app = process.env.BLOOD_APP;
    const next = async (n: string) => {
      const t = await start(which, port, s.data, `platform-${n}`, which === "blood" ? process.env[`BLOOD_APP_${n.toUpperCase()}`] : app).catch((e) => String(e.message));
      return t;
    };
    const refused = await next("wrong");
    note("a schema the data doesn't fit", typeof refused === "string" ? "refused" : "started");
    if (typeof refused !== "string") await refused.crash();
    const fine = await next("next");
    if (typeof fine === "string") note("the next version", fine);
    else {
      s = fine;
      await call("more:byText", { text: "ada's" });
      await call("more:search", { text: "second" });
    }
  }
  await s.stop();
  return steps;
}

const answers = await Promise.all(SERVERS.map((which, i) => run(which, 3600 + i)));
let differ = 0;
for (const [i, which] of SERVERS.entries()) {
  if (!i) continue;
  for (const [n, want] of answers[0]!.entries()) {
    const got = answers[i]![n];
    if (got?.name === want.name && Bun.deepEquals(got.answer, want.answer)) continue;
    differ++;
    console.log(`DIFFERS ${want.name}${got?.name === want.name ? "" : ` (${got?.name})`}\n  ${SERVERS[0]}: ${JSON.stringify(want.answer).slice(0, 900)}\n  ${which}: ${JSON.stringify(got?.answer)?.slice(0, 900)}`);
  }
  console.log(`${which}: ${answers[0]!.length} answers compared with ${SERVERS[0]}'s, ${differ} differ`);
}
outside.stop(true);
process.exit(differ ? 1 : 0);

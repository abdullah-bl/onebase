// Who the client is and how often it may call: the same requests to both servers, with a limit and behind a proxy.
// bun compare/doors.ts, with BLOOD_APP a bundle of compare/platform.
import { dashboardAssets } from "../../src/dashboard/bundle.generated";
import { SERVERS, start, type Server } from "./servers";

process.env.ONEBASE_RATE_LIMIT = "4/8s";
process.env.ONEBASE_TRUST_PROXY = "2";
process.env.ONEBASE_ADMIN_KEY = "a-key-only-for-this-test";
const JSON_TYPE = { "Content-Type": "application/json" };

/** Seconds and milliseconds depend on when it was asked. */
const plain = (text: string) => text.replace(/again in \d+s/g, "again in Ns").replace(/_[a-z0-9]{6,}|[0-9a-f-]{32,}/g, "ID");

async function ask(s: Server) {
  const said: [string, unknown][] = [];
  const http = async (what: string, path: string, init: RequestInit = {}) => {
    const res = await fetch(s.url + path, { redirect: "manual", ...init });
    said.push([what, [res.status, res.headers.has("retry-after"), plain(await res.text()).slice(0, 300)]]);
    return res;
  };
  const from = (address: string) => ({ "X-Forwarded-For": `${address}, 10.0.0.9` });
  const run = (what: string, headers: Record<string, string>, path = "/api/run") => http(what, path, { method: "POST", headers: { ...JSON_TYPE, ...headers }, body: JSON.stringify({ path: "notes:all", args: {} }) });

  for (let i = 0; i < 6; i++) await run(`call ${i} of one client`, from("1.1.1.1"), ["/api/run", "/api/query"][i % 2]);
  await run("another client", from("1.1.1.2"));
  await run("the first with an address made up in front", from("9.9.9.9, 1.1.1.1"));
  await run("the first with a token", { ...from("1.1.1.1"), Authorization: "Bearer rubbish" });
  await run("the first, by X-Real-IP, which doesn't count here", { ...from("1.1.1.1"), "X-Real-IP": "5.5.5.5" });
  await run("only X-Real-IP", { "X-Real-IP": "1.1.1.1" });
  for (let i = 0; i < 5; i++) await run(`one IPv6 network, address ${i}`, from(`2001:db8:0:1::${i + 1}`));
  await run("another IPv6 network", from("2001:db8:0:2::1"));
  await run("IPv4 as IPv6", from("::ffff:1.1.1.1"));
  for (const path of ["/api/mutation", "/api/action", "/api/storage/upload", "/api/auth/signin"]) await http(`${path} over the limit`, path, { method: "POST", headers: { ...JSON_TYPE, ...from("1.1.1.1") }, body: "{}" });
  await http("a large body over the limit", "/api/storage/upload", { method: "POST", headers: from("1.1.1.1"), body: new Uint8Array(3_000_000) });
  for (const path of ["/api/health", "/api/auth/methods", "/breaks", "/nothing"]) await http(`${path} never counts`, path, { headers: from("1.1.1.1") });
  await http("a preflight never counts", "/api/run", { method: "OPTIONS", headers: from("1.1.1.1") });

  // Over a socket: calls, sign-ins and subscriptions count together.
  const open = async (address: string) => {
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`, { headers: from(address) } as any);
    const got: any[] = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      got.push(...(m.type === "transition" ? [...m.updates.map((u: any) => ({ type: "update", ...u })), ...m.results.map((r: any) => ({ type: "result", ...r }))] : [m]));
    };
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    const until = async (good: (m: any) => boolean, ms = 6000) => {
      const end = Date.now() + ms;
      while (!got.some(good) && Date.now() < end) await Bun.sleep(10);
      const at = got.findIndex(good);
      return at < 0 ? "nothing" : got.splice(at, 1)[0];
    };
    return { ws, got, until, send: (m: unknown) => ws.send(JSON.stringify(m)) };
  };
  const short = (m: any) => (m === "nothing" ? m : JSON.parse(plain(JSON.stringify(m))));
  const a = await open("2.2.2.2");
  for (let i = 0; i < 3; i++) a.send({ type: "sub", id: i, path: "notes:all", args: {} });
  for (let i = 0; i < 3; i++) said.push([`subscription ${i}`, short(await a.until((m) => m.type === "update" && m.id === i))]);
  a.send({ type: "call", kind: "query", requestId: "x", path: "notes:all", args: {} });
  said.push(["the fourth call", short(await a.until((m) => m.requestId === "x"))]);
  a.send({ type: "call", kind: "mutation", requestId: "y", path: "notes:add", args: { text: "one too many" } });
  said.push(["the fifth", short(await a.until((m) => m.requestId === "y"))]);
  a.send({ type: "auth", token: "rubbish" });
  said.push(["a token over the limit", short(await a.until((m) => m.type === "auth"))]);
  a.send({ type: "auth", token: null });
  // Blood has no /api/first yet: a server says it has it if, and only if, it does.
  const { first = false, ...signedOut } = (await a.until((m) => m.type === "auth")) as { first?: boolean };
  said.push(["signing out", short(signedOut)]);
  const asked = await fetch(`${s.url}/api/first`, { method: "POST", headers: { ...JSON_TYPE, ...from("2.2.2.3") }, body: JSON.stringify({ token: null, subs: [] }) });
  said.push(["whether it has /api/first", first === (asked.status === 200)]);
  await Bun.sleep(100);
  a.got.length = 0;
  const since = Date.now();
  a.send({ type: "sub", id: 7, path: "notes:all", args: {} });
  a.send({ type: "sub", id: 8, path: "notes:all", args: {} });
  a.send({ type: "unsub", id: 8 });
  said.push(["a subscription over the limit", short(await a.until((m) => m.type === "update" && m.id === 7 && !m.ok))]);
  said.push(["...starts by itself", short(await a.until((m) => m.type === "update" && m.id === 7 && m.ok))]);
  const waited = Date.now() - since;
  said.push(["...after about two seconds", waited > 1000 && waited < 3500 ? true : waited]);
  await Bun.sleep(2300);
  said.push(["...and one that was given up doesn't", a.got.filter((m) => m.id === 8 && m.ok).length]);
  a.send({ type: "sub", id: 0, path: "notes:all", args: {} });
  said.push(["the same number again", short(await a.until((m) => m.type === "update" && m.id === 0))]);
  a.send({ type: "sub", id: 1, path: "notes:all", args: {} });
  said.push(["...over the limit", short(await a.until((m) => m.type === "update" && m.id === 1))]);
  a.send({ type: "auth", token: null });
  a.ws.close();

  // The dashboard.
  const page = await fetch(`${s.url}/_admin`, { headers: from("3.3.3.3") });
  const html = await page.text();
  said.push(["the dashboard's page", [page.status, [...page.headers].filter(([k]) => /security|frame|opener|cache|type/.test(k)).sort()]]);
  for (const [, link] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const res = await fetch(new URL(link!, `${s.url}/_admin`));
    const bytes = await res.arrayBuffer();
    if (link!.includes(".js")) {
      // The other server may have been built from another version of it.
      said.push(["its script", res.status === 200 && (s.name === "onebase" || Buffer.from(bytes).equals(Buffer.from(dashboardAssets.js)))]);
      continue;
    }
    said.push([`its ${link!.replace(/\?.*/, "")}`, [res.status, res.headers.get("content-type"), res.headers.get("cache-control"), bytes.byteLength, String(Bun.hash(bytes))]]);
  }
  for (let i = 0; i < 12; i++) await http(`wrong key ${i}`, "/_admin/api/metrics", { headers: { ...from("4.4.4.4"), Authorization: "Bearer wrong" } });
  const right = await fetch(`${s.url}/_admin/api/metrics`, { headers: { ...from("4.4.4.5"), Authorization: "Bearer a-key-only-for-this-test" } });
  said.push(["the right key from elsewhere", right.status]);
  return said;
}

const all = await Promise.all(SERVERS.map(async (which, i) => {
  const s = await start(which, Number(process.env.COMPARE_PORT ?? 3990) + i, undefined, "platform");
  return ask(s).finally(() => s.stop());
}));
let differ = 0;
for (const [i, [what, first]] of all[0]!.entries()) {
  const [b, second] = all[1]![i] ?? ["nothing"];
  if (what === b && JSON.stringify(first) === JSON.stringify(second)) continue;
  differ++;
  console.log(`DIFF ${what}\n  ${SERVERS[0]}: ${JSON.stringify(first)}\n  ${SERVERS[1]}: ${JSON.stringify(second)}${what === b ? "" : ` (${b})`}`);
}
console.log(`${all[0]!.length} answers compared, ${differ} differ`);
process.exit(differ ? 1 : 0);

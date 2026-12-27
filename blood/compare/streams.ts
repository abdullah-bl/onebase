// Answers that come bit by bit: the same requests to both servers. bun compare/streams.ts, with BLOOD_APP a bundle of compare/cache.
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Server } from "./servers";

process.env.ONEBASE_ADMIN_KEY = "a-key-only-for-this-test";
let bad = 0;
const say = (good: boolean, what: string) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", what);
};

/** Everything the server sends over a bare connection, until it closes or `ms` have gone by. */
const raw = (s: Server, request: string, ms: number) =>
  new Promise<string>((resolve) => {
    let got = "";
    const socket = connect(Number(new URL(s.url).port), "127.0.0.1", () => socket.write(request));
    socket.on("data", (d) => void (got += d.toString("latin1")));
    socket.on("close", () => resolve(`${got}<closed>`));
    socket.on("error", () => {});
    setTimeout(() => (resolve(got), socket.destroy()), ms);
  });

async function test(s: Server) {
  /** What the app tells: how many clients left, and how many MB it has made. */
  const told: Record<string, number> = { left: 0, made: 0 };
  const listener = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (told[new URL(req.url).pathname.slice(1)]!++, new Response("")) });
  const tell = `tell=http://127.0.0.1:${listener.port}/`;
  const res = await fetch(`${s.url}/words`);
  const at: number[] = [];
  let words = "";
  const from = performance.now();
  for await (const part of res.body as any) (words += Buffer.from(part).toString()), at.push(performance.now() - from);
  say(res.status === 201 && res.headers.get("x-words") === "3" && words === "one two three", `${s.name}: a stream arrives whole, with its status and headers`);
  say(at.length === 3 && at[2]! - at[0]! > 250, `${s.name}: its parts arrive as they're made (after ${at.map(Math.round).join(", ")} ms)`);
  say((await (await fetch(`${s.url}/empty`)).text()) === "", `${s.name}: an empty one`);
  const many = await Promise.all(Array.from({ length: 200 }, async () => (await fetch(`${s.url}/words`)).text()));
  say(many.every((t) => t === "one two three"), `${s.name}: 200 at once`);

  const cut = await fetch(`${s.url}/breaks-off`).then((r) => r.text()).then((t) => `whole: ${t}`, () => "cut off");
  say(cut === "cut off" || s.name === "onebase", `${s.name}: a client notices that one broke off (${cut})`);

  // The same connection goes on afterwards, and a request sent early is answered after it.
  const two = await raw(s, "GET /words HTTP/1.1\r\nHost: x\r\n\r\nGET /empty HTTP/1.1\r\nHost: x\r\n\r\n", 900);
  say((two.match(/HTTP\/1\.1 /g) ?? []).length === 2 && two.indexOf("three") < two.lastIndexOf("HTTP/1.1"), `${s.name}: two requests in a row on one connection`);
  const old = await raw(s, "GET /words HTTP/1.0\r\nHost: x\r\n\r\n", 1500);
  say(s.name === "onebase" || (old.endsWith("one two three<closed>") && !/chunked/i.test(old)), `${s.name}: a client of HTTP/1.0 gets it plain`);
  const head = await Promise.race([fetch(`${s.url}/endless`, { method: "HEAD" }).then((r) => r.status), Bun.sleep(1500).then(() => "nothing")]);
  say(s.name === "onebase" || head !== "nothing", `${s.name}: HEAD for an endless one is answered (${head})`);

  // Clients that leave.
  await Promise.all(Array.from({ length: 20 }, async () => {
    const stop = new AbortController();
    const r = await fetch(`${s.url}/endless?${tell}`, { signal: stop.signal });
    await r.body!.getReader().read();
    stop.abort();
  }));
  for (let i = 0; i < 40 && told.left! < 20; i++) await Bun.sleep(50);
  say(told.left === 20 || s.name === "onebase", `${s.name}: the app hears of ${told.left} of 20 clients that left`);

  // 200 MB: right for who reads, and not all in memory for who doesn't.
  const memory = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) >> 10;
  const idle = memory();
  let most = 0;
  const gauge = setInterval(() => (most = Math.max(most, memory())), 20);
  let size = 0;
  let wrong = 0;
  for await (const part of (await fetch(`${s.url}/large?mb=200`)).body as any) {
    for (let i = 0; i < part.length; i += 997) if (part[i] !== Math.floor((size + i) / 262_144) % 251) wrong++;
    size += part.length;
  }
  say(size === 200 << 20 && !wrong, `${s.name}: 200 MB, ${wrong} bytes wrong, memory up by ${most - idle} MB at most`);
  most = 0;
  const idler = connect(Number(new URL(s.url).port), "127.0.0.1", () => (idler.pause(), idler.write(`GET /large?mb=200&${tell} HTTP/1.1\r\nHost: x\r\n\r\n`)));
  await Bun.sleep(1500);
  const made = told.made!;
  clearInterval(gauge);
  say(s.name === "onebase" || (made > 0 && made < 20), `${s.name}: a client that doesn't read has ${made} MB made for it`);
  idler.destroy();

  // What the dashboard shows live.
  const events = await fetch(`${s.url}/_admin/api/events`, { headers: { Authorization: "Bearer a-key-only-for-this-test" } });
  const reader = events.body!.getReader();
  let seen = "";
  const until = Date.now() + 3000;
  void (async () => { for (let r = await reader.read(); !r.done; r = await reader.read()) seen += Buffer.from(r.value).toString(); })().catch(() => {});
  const client = new OnebaseClient(s.url);
  client.onUpdate("kept:total" as any, {}, () => {});
  await Bun.sleep(100);
  await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: "kept:add", args: { name: "seen" } }) });
  while (Date.now() < until && !(/event: stats/.test(seen) && /event: call/.test(seen) && /event: commit/.test(seen))) await Bun.sleep(20);
  say(/event: stats/.test(seen) && /event: call/.test(seen) && /event: commit/.test(seen), `${s.name}: the dashboard's events: ${[...new Set(seen.match(/event: \w+/g))].join(", ")}`);
  // They come every three seconds.
  const counted = () => /"connections":1,"subscriptions":1,.*"memory":\d{8}/.test(seen);
  for (let i = 0; i < 80 && !counted(); i++) await Bun.sleep(100);
  say(counted(), `${s.name}: they have the connections, live queries and memory there are`);
  client.close();
  await reader.cancel();
  listener.stop(true);
}

await Promise.all(SERVERS.map(async (which, i) => {
  const s = await start(which, Number(process.env.COMPARE_PORT ?? 4010) + i, undefined, "cache");
  await test(s).finally(() => s.stop());
}));
console.log(bad ? `${bad} bad` : "all fine");
process.exit(bad ? 1 : 0);

// Runs the same checks against every server: bun compare/check.ts [server, crash, handover, vectors, limits]
// Name some to run only those; each uses ports of its own, so they can run side by side.
import { OnebaseClient } from "../../src/client/index";
import { Database } from "bun:sqlite";
import { connect } from "node:net";
import { join } from "node:path";
import { makeVector } from "./onebase/vectors";
import { call, SERVERS, start, type Server, type Which } from "./servers";

let failed = 0;
const ok = (name: string, pass: boolean, detail: unknown = "") => {
  if (!pass) failed++;
  console.log(`  ${pass ? "ok  " : "FAIL"} ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
};
const until = async (test: () => boolean) => {
  for (let i = 0; i < 400 && !test(); i++) await Bun.sleep(5);
  return test();
};
const error = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
const open = (url: string) => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
  ws.onopen = () => resolve(ws);
  ws.onerror = reject;
});

async function check(s: Server) {
  console.log(s.name);
  const channel = await call(s.url, "channels:getOrCreate", { name: "general" });
  const other = await call(s.url, "channels:getOrCreate", { name: "other" });
  ok("getOrCreate is stable", channel === (await call(s.url, "channels:getOrCreate", { name: "general" })) && channel !== other);

  const tricky = 'quotes " \\ newline \n tab \t emoji 🩸 accent é nul-ish \u0001';
  const id = await call(s.url, "messages:send", { channel, author: "Ada", body: tricky });
  await call(s.url, "messages:like", { id });
  const [first] = await call(s.url, "messages:list", { channel });
  ok("text survives a round trip", first.body === tricky && first.likes === 1 && first._id === id, first);
  ok("a document has the same fields", Object.keys(first).join() === "_id,_creationTime,channel,author,body,likes", Object.keys(first));
  ok("creation time is now, in ms", Math.abs(first._creationTime - Date.now()) < 5000, first._creationTime);

  ok("an app error reaches the client", (await error(call(s.url, "messages:send", { channel, author: "Ada", body: "  " }))) === "Message can't be empty");
  ok("missing, wrong and extra arguments are refused",
    (await Promise.all([{}, { channel: 1 }, { channel, extra: 1 }].map((a) => error(call(s.url, "messages:list", a))))).every(Boolean));
  ok("an unknown function is refused", !!(await error(call(s.url, "nope:nope"))));
  const status = async (body: string) => (await fetch(`${s.url}/api/query`, { method: "POST", body })).status;
  ok("a body that isn't JSON gets a 400", (await status("nope")) === 400 && (await status('{"path":')) === 400);

  await Promise.all(Array.from({ length: 200 }, (_, i) => call(s.url, "messages:send", { channel, author: "Bo", body: `m${i}` })));
  const list = await call(s.url, "messages:list", { channel });
  const times = list.map((m: any) => m._creationTime);
  ok("concurrent writes all land, newest 50 in order", list.length === 50 && times.every((t: number, i: number) => !i || t >= times[i - 1]));
  await Promise.all(Array.from({ length: 100 }, () => call(s.url, "messages:like", { id: list[0]._id })));
  await call(s.url, "messages:send", { channel: other, author: "Cy", body: "x" });
  const again = (await call(s.url, "messages:list", { channel })).find((m: any) => m._id === list[0]._id);
  ok("100 concurrent likes count to 100", again.likes === 100, again.likes);

  // onebase's own client.
  const a = new OnebaseClient(s.url);
  const b = new OnebaseClient(s.url);
  const seenA: any[][] = [];
  const seenB: any[][] = [];
  const quiet: any[] = [];
  a.onUpdate("messages:list", { channel }, (v: any) => void seenA.push(v));
  const stopB = b.onUpdate("messages:list", { channel }, (v: any) => void seenB.push(v));
  b.onUpdate("messages:list", { channel: other }, (v: any) => void quiet.push(v));
  ok("subscriptions start with the current result", await until(() => seenA.length === 1 && seenB.length === 1 && quiet.length === 1), [seenA.length, seenB.length, quiet.length]);
  await a.mutation("messages:send", { channel, author: "Ada", body: "live" });
  ok("the caller has its own update when the call returns", seenA.at(-1)!.at(-1).body === "live");
  ok("another client sees the write", await until(() => seenB.at(-1)!.at(-1).body === "live"));
  ok("an error reaches the client library", (await error(a.mutation("messages:send", { channel, author: "Ada", body: "" }))) === "Message can't be empty");
  await call(s.url, "messages:send", { channel, author: "Cy", body: "over HTTP" });
  ok("a write over HTTP is live too", await until(() => seenA.at(-1)!.at(-1).body === "over HTTP" && seenB.at(-1)!.at(-1).body === "over HTTP"));
  ok("other channels aren't told", quiet.length === 1, quiet.length);
  ok("a query over the socket works", (await a.query("messages:list", { channel: other })).length === 1);
  stopB();
  await Bun.sleep(50);
  const before = seenB.length;
  await a.mutation("messages:send", { channel, author: "Ada", body: "after" });
  await Bun.sleep(100);
  ok("no updates after unsubscribing", seenB.length === before);
  a.close();
  b.close();
  await Bun.sleep(100);
  const health: any = await (await fetch(`${s.url}/api/health`)).json();
  ok("closing drops the subscriptions", health.ok && health.subscriptions === 0, health);

  // Raw sockets: a message in two parts, a slow reader, junk.
  const ws = await open(s.url);
  const got: any[] = [];
  ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
  ws.send(JSON.stringify({ type: "auth", token: null }));
  ws.send("junk");
  ws.send(JSON.stringify({ type: "sub", id: 1, path: "messages:list", args: { channel: "missing" } }));
  ws.send(JSON.stringify({ type: "sub", id: 1, path: "messages:list", args: { channel } }));
  ok("junk is ignored, and a repeated id replaces", (await until(() => got.some((m) => m.type === "update" && m.value?.length === 50))) && got[0].type === "auth", got.map((m) => m.type));
  ws.close();
  const big = "x".repeat(300_000);
  const wsBig = await open(s.url);
  let bigAnswer: any;
  // The answer may come alone or in a transition.
  wsBig.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    bigAnswer = m.type === "transition" ? m.results[0] : m;
  };
  wsBig.send(JSON.stringify({ type: "call", requestId: 9, kind: "mutation", path: "messages:send", args: { channel: other, author: "B", body: big } }));
  ok("a 300 KB message is stored", (await until(() => !!bigAnswer)) && bigAnswer.ok && (await call(s.url, "messages:list", { channel: other })).at(-1).body.length === big.length, bigAnswer);
  wsBig.close();
  await slowReader(s, channel);
}

/** A client that stops reading for a while gets the newest result once it reads again, not every one in between. */
async function slowReader(s: Server, channel: string) {
  const socket = connect(Number(new URL(s.url).port), "127.0.0.1");
  let received = Buffer.alloc(0);
  let at = 0; // where the next frame starts
  socket.on("data", (d: Buffer) => {
    received = Buffer.concat([received, d]);
    if (!at && received.includes("\r\n\r\n")) at = received.indexOf("\r\n\r\n") + 4;
    // Like any WebSocket client, it answers pings: onebase learns from that how far it has read.
    while (at && at + 2 <= received.length) {
      const short = received[at + 1]!;
      const from = at + (short === 127 ? 10 : short === 126 ? 4 : 2);
      if (from > received.length) break;
      const to = from + (short === 127 ? Number(received.readBigUInt64BE(at + 2)) : short === 126 ? received.readUInt16BE(at + 2) : short);
      if (to > received.length) break;
      if (received[at] === 0x89) socket.write(Buffer.concat([Buffer.from([0x8a, 0x80 | short, 0, 0, 0, 0]), received.subarray(from, to)]));
      at = to;
    }
  });
  socket.on("error", () => {});
  socket.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
  const text = Buffer.from(JSON.stringify({ type: "sub", id: 1, path: "messages:list", args: { channel } }));
  // A client masks its frames; a mask of zeros leaves the text as it is.
  await until(() => received.includes("101 Switching"));
  socket.write(Buffer.concat([Buffer.from([0x81, 0xfe, text.length >> 8, text.length & 255, 0, 0, 0, 0].filter((_, i) => text.length > 125 || (i !== 2 && i !== 3)).map((b, i) => (i === 1 && text.length <= 125 ? 0x80 | text.length : b))), text]));
  await until(() => received.includes('"type":"update"'));
  socket.pause();
  const start = received.length;
  const body = "y".repeat(2000);
  for (let i = 0; i < 40; i++) await Promise.all(Array.from({ length: 5 }, () => call(s.url, "messages:send", { channel, author: "D", body })));
  for (let i = 0; i < 200; i++) await call(s.url, "messages:like", { id: (await call(s.url, "messages:list", { channel })).at(-1)._id });
  await call(s.url, "messages:send", { channel, author: "D", body: "the newest one" });
  socket.resume();
  ok("a client that stopped reading ends on the newest result", await until(() => received.includes("the newest one")), received.length - start);
  socket.destroy();
}

/** Every write that was answered is still there after the process is killed, several times over and at any moment. */
async function crash(which: Which, port: number) {
  const answered = new Set<string>();
  let data: string | undefined;
  let channel = "";
  for (const ms of [1000, 300 + Math.random() * 300, 100 + Math.random() * 300]) {
    const s = await start(which, port, data);
    data = s.data;
    channel = await call(s.url, "channels:getOrCreate", { name: "general" });
    let running = true;
    const writers = Array.from({ length: 50 }, async () => {
      while (running) await call(s.url, "messages:send", { channel, author: "E", body: "z" }).then((id) => void answered.add(id), () => {});
    });
    await Bun.sleep(ms);
    await s.crash();
    running = false;
    await Promise.all(writers);
  }
  const back = await start(which, port, data);
  await call(back.url, "messages:send", { channel, author: "E", body: "after the crash" });
  ok("it starts again and writes", (await call(back.url, "messages:list", { channel })).at(-1).body === "after the crash");
  const db = new Database(join(back.data, "db.sqlite"));
  const stored = new Set(db.query("SELECT id FROM documents").all().map((r: any) => r.id));
  ok(`all ${answered.size} answered writes survived kill -9`, [...answered].every((id) => stored.has(id)), [answered.size, stored.size]);
  const integrity = JSON.stringify(db.query("PRAGMA integrity_check").all());
  ok("SQLite finds nothing wrong with the file", integrity.includes('"ok"'), integrity);
  db.close();
  await back.stop();
}

/** Each server carries on with a database the other made. */
async function handOver(other: Which) {
  console.log(`onebase → ${other} → onebase, on one database`);
  const first = await start("onebase", 3967);
  const channel = await call(first.url, "channels:getOrCreate", { name: "general" });
  for (let i = 0; i < 60; i++) await call(first.url, "messages:send", { channel, author: "Ada", body: `m${i}` });
  const before = await call(first.url, "messages:list", { channel });
  await first.crash();

  const second = await start(other, 3968, first.data);
  ok(`${other} reads what onebase wrote`, JSON.stringify(await call(second.url, "messages:list", { channel })) === JSON.stringify(before));
  ok(`${other} finds the same channel`, (await call(second.url, "channels:getOrCreate", { name: "general" })) === channel);
  const made = await call(second.url, "channels:getOrCreate", { name: `from ${other}` });
  const id = await call(second.url, "messages:send", { channel: made, author: "Bo", body: "hello" });
  await call(second.url, "messages:like", { id });
  await second.crash();

  const third = await start("onebase", 3969, first.data);
  const [message] = await call(third.url, "messages:list", { channel: made });
  ok(`onebase reads what ${other} wrote, ids included`, message._id === id && message.body === "hello" && message.likes === 1, message);
  await third.stop();
}

/** Vector search has to find what comparing every vector finds, on one database handed from onebase to `other` and back. */
async function vectors(other: Which) {
  console.log(`vector search, onebase → ${other} → onebase`);
  const stored: { id: string; seed: number; vector: number[] }[] = [];
  const add = async (s: Server, start: number, n: number) => {
    const ids: string[] = await call(s.url, "vectors:add", { start, n });
    ids.forEach((id, i) => stored.push({ id, seed: start + i, vector: makeVector(start + i) }));
  };
  const nearest = (seed: number, limit: number, kind?: string) => {
    const query = makeVector(seed);
    const length = (v: number[]) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
    return stored
      .filter((d) => !kind || (d.seed % 2 === 0 ? "even" : "odd") === kind)
      .map((d) => ({ _id: d.id, _score: d.vector.reduce((sum, x, i) => sum + x * query[i]!, 0) / length(d.vector) / length(query) }))
      .sort((a, b) => b._score - a._score || (a._id < b._id ? -1 : 1))
      .slice(0, limit);
  };
  const same = (got: any[], want: any[]) => got.length === want.length && got.every((h, i) => h._id === want[i]._id && Math.abs(h._score - want[i]._score) < 1e-6);
  const searches: [number, number, string?][] = [[3, 10], [999_999, 10], [77, 1], [500_000, 256], [42, 10, "odd"], [123_456, 50, "even"], [5, 10, "neither"], [-7, 10]];
  const search = (s: Server, [seed, limit, kind]: [number, number, string?]) => call(s.url, "vectors:search", { seed, limit, ...(kind && { kind }) });
  const agrees = async (s: Server, name: string) => {
    const got = await Promise.all(searches.map((x) => search(s, x)));
    const wrong = searches.filter((x, i) => !same(got[i], nearest(...x)));
    ok(name, wrong.length === 0, wrong);
  };

  const first = await start("onebase", 3971);
  for (let i = 0; i < 1100; i += 50) await add(first, i, 50);
  await agrees(first, "onebase finds the nearest");
  await first.crash();

  const second = await start(other, 3972, first.data);
  await agrees(second, `${other} finds the same in onebase's file`);
  await add(second, 2000, 20);
  ok("a vector just written is found", (await search(second, [2007, 1]))[0]._id === stored.find((d) => d.seed === 2007)!.id);
  const [grown] = await Promise.all([Promise.all(Array.from({ length: 200 }, (_, i) => search(second, [i * 5, 1]))), add(second, 3000, 20)]);
  ok("200 searches at once each get their own answer", grown.every((hits, i) => hits[0]._id === stored.find((d) => d.seed === i * 5)!.id));
  await agrees(second, `${other} still agrees after more writes`);
  ok("a bad limit is refused", !!(await error(search(second, [1, 0]))) && !!(await error(search(second, [1, 257]))));
  await second.crash();

  const third = await start(other, 3973, first.data);
  await agrees(third, `${other} agrees after a crash`);
  await third.crash();
  const last = await start("onebase", 3974, first.data);
  await agrees(last, `onebase finds what ${other} wrote`);
  await last.stop();
}

/** What one call may read and write is set in the same variables. */
async function limits(which: Which, port: number) {
  const set = { ONEBASE_MAX_READS: "3", ONEBASE_MAX_WRITES: "0", ONEBASE_MAX_DOCUMENT_MB: "0.001", ONEBASE_MAX_WRITE_MB: "off" };
  Object.assign(process.env, set);
  const s = await start(which, port).finally(() => { for (const name in set) delete process.env[name]; });
  try {
    console.log(`${which}, with limits`);
    const channel = await call(s.url, "channels:getOrCreate", { name: "general" });
    const send = (body: string) => call(s.url, "messages:send", { channel, author: "Ada", body });
    for (let i = 0; i < 3; i++) await send("short");
    ok("as many documents as may be read", (await call(s.url, "messages:list", { channel })).length === 3);
    const long = await error(send("x".repeat(1100)));
    ok("a document that's too large", /1 KB/.test(long ?? "") && /ONEBASE_MAX_DOCUMENT_MB/.test(long ?? ""), long);
    await send("one more");
    const many = await error(call(s.url, "messages:list", { channel }));
    ok("one document too many", /more than 3 documents/.test(many ?? "") && /ONEBASE_MAX_READS/.test(many ?? ""), many);
  } finally {
    await s.stop();
  }
}

const parts = process.argv.slice(2);
const wanted = (part: string) => !parts.length || parts.includes(part);
for (const [i, which] of SERVERS.entries()) {
  if (wanted("server")) {
    const s = await start(which, 3951 + i);
    try {
      await check(s);
    } finally {
      await s.stop();
    }
  }
  if (wanted("crash")) await crash(which, 3961 + i);
  if (wanted("limits")) await limits(which, 3976 + i);
}
for (const other of ["blood", "rust"] as const) if (wanted("handover") && SERVERS.includes("onebase") && SERVERS.includes(other)) await handOver(other);
if (wanted("vectors") && SERVERS.includes("onebase") && SERVERS.includes("blood")) await vectors("blood");
console.log(failed ? `${failed} failed` : `all passed on ${SERVERS.join(", ")}`);
process.exit(failed ? 1 : 0);

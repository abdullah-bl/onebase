// What live queries send to clients that ask for no more than what has changed (see "Deltas" in docs/client-protocol.md): every message has
// to be the same as onebase's, byte for byte. Then a client that falls behind, and onebase's own client through random changes.
// bun compare/deltas.ts, with BLOOD_APP a bundle of compare/deltas. SEED and STEPS: for other random changes, and more of them.
import net from "node:net";
import { OnebaseClient } from "../../src/client";
import { checksum } from "../../src/engine/delta";
import { call, start, type Server } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 3800);
let bad = 0;
const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  if (!good || !process.env.QUIET) console.log(good ? "ok  " : "BAD ", ...what);
};
const both = [await start("onebase", port, undefined, "deltas"), await start("blood", port + 1)];
const off = [await start("onebase", port + 2, undefined, "deltas", undefined, { ONEBASE_LIVE_DELTAS: "off" }), await start("blood", port + 3, undefined, undefined, undefined, { ONEBASE_LIVE_DELTAS: "off" })];
const [onebase, blood] = both as [Server, Server];

const set = (s: Server, name: string, value: unknown) => call(s.url, "texts:set", { name, json: typeof value === "string" ? value : JSON.stringify(value) });
const until = async (ok: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(2)) if (await ok()) return true;
  return false;
};

/** A connection, and the text of every message it got. */
async function open(s: Server) {
  const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`), got: string[] = [];
  ws.onmessage = (e) => void got.push(String(e.data));
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const send = (message: object) => ws.send(JSON.stringify(message));
  /** Does something that leads to so many messages. */
  const leads = async (n: number, act: () => unknown) => {
    const before = got.length;
    await act();
    if (!(await until(() => got.length >= before + n))) got.push(`nothing came: ${got.length - before} of ${n}`);
  };
  return { s, got, send, leads, close: () => ws.close(), sub: (name: string, more: object = { delta: true }, id = 1, path = "texts:get") => leads(1, () => send({ type: "sub", id, path, args: { name }, ...more })) };
}
type Client = Awaited<ReturnType<typeof open>>;

const short = (text: string) => (text.length > 300 ? `${text.slice(0, 200)} … ${text.slice(-60)} (${text.length})` : text);
/** `want`: what kinds of messages there should be, in order, so that it isn't two servers that never send a delta. */
async function same(name: string, want: string, play: (c: Client) => Promise<unknown>, servers = both) {
  const [a, b] = await Promise.all(servers.map(async (s) => {
    const c = await open(s);
    await play(c);
    await Bun.sleep(30); // for one too many
    c.close();
    return c.got;
  })) as [string[], string[]];
  const kind = (m: string) => (m.includes('"type":"transition"') ? "both" : m.includes('"delta":[') ? "delta" : m.includes('"same":"') ? "same" : m.includes(',"tag":"') ? "tag" : m.includes('"type":"auth"') ? "auth" : m.includes('"ok":false') ? "error" : "whole");
  const kinds = a.map(kind).join(" "), at = a.findIndex((m, i) => m !== b[i]);
  const fine = at < 0 && a.length === b.length && kinds === want;
  say(fine, name, fine ? `(${kinds})` : `\n     onebase: ${kinds}\n     blood:   ${b.map(kind).join(" ")}\n     expected ${want}${at < 0 ? "" : `\n     message ${at + 1}\n       ${short(a[at]!)}\n       ${short(b[at] ?? "none")}`}`);
}

const row = (i: number, text = `This is what row ${i} says, and it's about as long as such rows are.`) => ({ _id: `id${i}`, pos: i, text });
const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => row(from + i));
/** The list with other rows at some places. */
const edit = (list: any[], ...at: [number, any][]) => list.map((r, i) => at.find(([k]) => k === i)?.[1] ?? r);

const list = rows(200);
await same("one changed row, then another", "tag delta delta", async (c) => {
  await set(c.s, "one", list);
  await c.sub("one");
  const first = edit(list, [100, row(100, "changed")]);
  await c.leads(1, () => set(c.s, "one", first));
  await c.leads(1, () => set(c.s, "one", edit(first, [3, row(3, "changed, too")])));
});
await same("new rows at the beginning, the middle and the end, and rows that are gone or moved", "tag delta delta delta delta delta", async (c) => {
  await set(c.s, "rows", list);
  await c.sub("rows");
  let now: any[] = list;
  for (const next of [(l: any[]) => [row(900), ...l], (l: any[]) => [...l.slice(0, 90), row(901), row(902), ...l.slice(95)], (l: any[]) => [...l, row(903)], (l: any[]) => [...l.slice(50), ...l.slice(0, 50)], (l: any[]) => edit(l, [0, l[150]], [150, l[0]], [70, row(70, "x")])])
    await c.leads(1, () => set(c.s, "rows", (now = next(now))));
});
await same("characters of every length, cut in the middle of nothing", "tag delta delta delta delta delta", async (c) => {
  const odd = [..."😀😁é€مرحبا\u2028\u0000\u001f\"\\/\u007f"].join(""), texts = rows(150).map((r) => ({ ...r, text: `${odd} ${r.text} 😀` }));
  await set(c.s, "odd", texts);
  await c.sub("odd");
  for (const text of ["😀", "😁", "é", "ê", `},{ "}] \ud83d ${odd}`]) await c.leads(1, () => set(c.s, "odd", edit(texts, [70, { ...texts[70]!, text }])));
});
await same("small ones always go whole, and so does one that's mostly new", "whole whole tag whole tag tag", async (c) => {
  await set(c.s, "small", rows(3));
  await c.sub("small");
  await c.leads(1, () => set(c.s, "small", rows(4)));
  await c.leads(1, () => set(c.s, "small", list));
  await c.leads(1, () => set(c.s, "small", rows(5)));
  await c.leads(1, () => set(c.s, "small", list));
  await c.leads(1, () => set(c.s, "small", rows(200, 1000)));
});
await same("around 4,096 characters, of one byte and of three", "whole whole tag tag whole tag", async (c) => {
  const text = (n: number, ch = "x") => ch.repeat(n - 2);
  await set(c.s, "edge", JSON.stringify(text(4094)));
  await c.sub("edge");
  for (const [n, ch] of [[4095, "x"], [4096, "x"], [4096, "€"], [4095, "€"], [4097, "€"]] as const) await c.leads(1, () => set(c.s, "edge", JSON.stringify(text(n, ch))));
});
await same("an error in between: whole again afterwards", "tag error tag delta", async (c) => {
  await set(c.s, "error", list);
  await c.sub("error");
  await c.leads(1, () => set(c.s, "error", "!"));
  await c.leads(1, () => set(c.s, "error", list));
  await c.leads(1, () => set(c.s, "error", edit(list, [5, row(5, "x")])));
});
const tagOf = (c: Client) => /"tag":"([^"]+)"/.exec(c.got.at(-1)!)![1]!;
await same("a client that comes back with what it has, which may have changed meanwhile, or is nonsense", "tag same delta same tag tag tag tag", async (c) => {
  await set(c.s, "back", list);
  await c.sub("back");
  const have = tagOf(c);
  await c.sub("back", { delta: true, have });
  const next = edit(list, [9, row(9, "x")]);
  await c.leads(1, () => set(c.s, "back", next));
  await c.sub("back", { delta: true, have: tagOf(c) }, 2);
  await c.sub("back", { delta: true, have }, 3);
  for (const wrong of ["", "nonsense", 7]) await c.sub("back", { delta: true, have: wrong }, 4);
});
await same("one that doesn't ask for it", "whole whole whole", async (c) => {
  await set(c.s, "plain", list);
  await c.sub("plain", {});
  await c.leads(1, () => set(c.s, "plain", edit(list, [9, row(9, "x")])));
  await c.sub("plain", { delta: false });
});
await same("turned off", "whole whole", async (c) => {
  await set(c.s, "off", list);
  await c.sub("off");
  await c.leads(1, () => set(c.s, "off", edit(list, [9, row(9, "x")])));
}, off);
await same("with the answer to the client's own mutation, in one message", "tag both both", async (c) => {
  await set(c.s, "own", list);
  await c.sub("own");
  for (const [requestId, next] of [edit(list, [9, row(9, "x")]), rows(200, 500)].entries())
    await c.leads(1, () => c.send({ type: "call", requestId, kind: "mutation", path: "texts:set", args: { name: "own", json: JSON.stringify(next) } }));
});
await same("a large result, and a delta that's large itself", "tag delta delta delta tag", async (c) => {
  // Eight of ten parts first.
  const part = (i: number) => rows(1000, i * 1000);
  for (let i = 0; i < 8; i++) await set(c.s, `large${i}`, part(i));
  await c.sub("large", { delta: true }, 1, "texts:many");
  await c.leads(1, () => set(c.s, "large0", edit(part(0), [100, row(100, "x")])));
  await c.leads(1, () => set(c.s, "large3", edit(part(3), [500, row(3500, "y".repeat(70_000))])));
  await c.leads(1, () => set(c.s, "large3", part(3)));
  await c.leads(1, () => set(c.s, "large8", part(8)));
});
await same("somebody else signs in: the same, or whole, but never what changed since another user's", "tag auth same tag delta auth tag", async (c) => {
  const value = { rows: list, personal: false };
  await set(c.s, "mine", value);
  await c.sub("mine", { delta: true }, 1, "texts:mine");
  await c.leads(2, () => c.send({ type: "auth", token: "ann" }));
  await c.leads(1, () => set(c.s, "mine", { rows: rows(200, 300), personal: true }));
  await c.leads(1, () => set(c.s, "mine", { rows: edit(rows(200, 300), [7, row(7, "x")]), personal: true }));
  await c.leads(2, () => c.send({ type: "auth", token: "bea" }));
});

// ---------- Random changes ----------

let seed = Number(process.env.SEED ?? 1);
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), (seed ^ (seed >>> 15)) >>> 0) / 2 ** 32;
const upTo = (n: number) => Math.floor(random() * n), one = <T>(all: T[]) => all[upTo(all.length)]!;
const ODD = ["", "},{", '"}],[{"', "\\", "\u2028", "é😀", "\ud83d", "😁", "مرحبا", "long ".repeat(150)];
const some = () => ({ _id: `id${upTo(100_000)}`, text: random() < 0.7 ? `Text ${upTo(1000)} that is as long as such texts are, or longer. ${"More of it. ".repeat(upTo(20))}` : one(ODD), ...(random() < 0.3 && { more: one<unknown>([null, 1.5, [], [[]], [{}], { a: [{ x: 1 }, { x: 1 }] }, one(ODD)]) }) });
function change(list: any[]): any[] {
  const next = [...list], at = upTo(next.length + 1), what = random();
  if (what < 0.25) next.splice(at, 0, ...Array.from({ length: 1 + upTo(3) }, some));
  else if (what < 0.65) for (let k = 1 + upTo(random() < 0.1 ? 60 : 3); k--; ) next[upTo(next.length)] = some();
  else if (what < 0.8) next.splice(at, 1 + upTo(3));
  else if (what < 0.9) next.push(...next.splice(0, upTo(next.length)));
  else if (what < 0.95) next.push(next[0] ?? some(), next[0] ?? some());
  else return rows(upTo(60));
  return next;
}
const steps = Number(process.env.STEPS ?? 400);
{
  const clients = await Promise.all(both.map(open)) as [Client, Client];
  let now: any = Array.from({ length: 40 }, some), deltas = 0, sizes = 0, wholes = 0, wrong = 0;
  const wrap = (list: any[]) => (list.length % 3 ? list : { rows: list, n: list.length });
  await Promise.all(clients.map(async (c) => (await set(c.s, "random", wrap(now)), await c.sub("random"))));
  for (let i = 0; i < steps && !wrong; i++) {
    const next = change(now);
    if (JSON.stringify(wrap(next)) === JSON.stringify(wrap(now))) continue;
    await Promise.all(clients.map((c) => c.leads(1, () => set(c.s, "random", wrap(next)))));
    now = next;
    const [a, b] = clients.map((c) => c.got.at(-1)!) as [string, string];
    if (a !== b) say(false, `random change ${i} (SEED=${process.env.SEED ?? 1})\n       ${short(a)}\n       ${short(b)}`), wrong++;
    if (b.includes('"delta":[')) deltas++;
    sizes += b.length;
    wholes += JSON.stringify(wrap(now)).length;
  }
  say(!wrong && deltas > steps / 4 && clients[0].got.length === clients[1].got.length, `${steps} random changes: ${deltas} went as what changed, ${Math.round((sizes / wholes) * 100)}% of the characters`);
  for (const c of clients) c.close();
}

// ---------- A client that reads nothing for a while ----------

{
  const big = Array.from({ length: 200 }, (_, i) => row(i, `${i} ${"x".repeat(20_000)}`));
  const names = ["b0", "b1", "b2", "b3"];
  for (const name of names) for (let i = 0; i < 10; i++) await set(blood, `${name}-${i}`, big.slice(i * 20, i * 20 + 20));
  const received: Buffer[] = [], tcp = net.connect(port + 1, "127.0.0.1");
  tcp.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await new Promise<void>((r) => tcp.once("data", () => r()));
  tcp.on("data", (b) => void received.push(b as Buffer));
  tcp.pause();
  for (const [id, name] of names.entries()) {
    const body = Buffer.from(JSON.stringify({ type: "sub", id, path: "texts:many", args: { name: `${name}-` }, delta: true }));
    tcp.write(Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body]));
  }
  await Bun.sleep(300);
  let now = big;
  for (let i = 0; i < 6; i++) {
    now = edit(now, [100 + i, row(100 + i, `edited ${i}`)]);
    for (const name of names) await set(blood, `${name}-5`, now.slice(100, 120));
  }
  tcp.resume();
  const texts = new Map<number, string>();
  let messages: any[] = [], wrong = 0;
  const replay = () => {
    const data = Buffer.concat(received);
    messages = [], wrong = 0;
    for (let at = 0; at + 10 <= data.length; ) {
      const first = data[at + 1]! & 127, size = first === 127 ? Number(data.readBigUInt64BE(at + 2)) : first === 126 ? data.readUInt16BE(at + 2) : first;
      const from = at + (first === 127 ? 10 : first === 126 ? 4 : 2);
      if (from + size > data.length) break;
      if ((data[at]! & 15) === 1) messages.push(JSON.parse(data.subarray(from, from + size).toString()));
      at = from + size;
    }
    for (const m of messages) {
      if (m.value) { texts.set(m.id, JSON.stringify(m.value)); continue; }
      const old = texts.get(m.id)!;
      let text = "";
      for (let i = 0; i < m.delta.length; i++) text += typeof m.delta[i] === "string" ? m.delta[i] : old.slice(m.delta[i], m.delta[++i]);
      if (checksum(text) !== m.check) wrong++;
      texts.set(m.id, text);
    }
    return names.every((_, id) => texts.get(id) === JSON.stringify({ rows: now }));
  };
  const caughtUp = await until(async () => (await Bun.sleep(50), replay()));
  const whole = messages.filter((m) => m.value).length;
  say(caughtUp && !wrong && whole === 4 && messages.length < 4 * 7, `a client that fell behind: ${messages.length} messages, ${whole} of them whole`);
  tcp.destroy();
}

// ---------- onebase's own client ----------

{
  let socket: WebSocket | undefined;
  const got: string[] = [];
  class Seen extends WebSocket {
    constructor(url: string) { super(url); socket = this; }
    override set onmessage(f: any) { super.onmessage = (e: MessageEvent) => { got.push(String(e.data)); f(e); }; }
  }
  const client = new OnebaseClient(blood.url, { webSocketConstructor: Seen as any, authStorage: null }), warned: unknown[] = [];
  const warn = console.warn;
  console.warn = (...what) => void warned.push(what.join(" "));
  const shown = new Map<string, string>(), stops = new Map<string, () => void>();
  const show = (name: string, path: string) => stops.set(path, client.onUpdate(path as any, { name } as any, (value: any) => void shown.set(path, JSON.stringify(value))));
  const paths = ["texts:get", "texts:mine"];
  let now: any = { rows: Array.from({ length: 50 }, some), personal: true }, token: string | null = null, wrong = 0;
  await set(blood, "client", now);
  for (const path of paths) show("client", path);
  for (let i = 0; i < steps / 2 && !wrong; i++) {
    const what = random();
    for (let k = 1 + upTo(3); k--; ) {
      now = { rows: change(now.rows), personal: random() < 0.8 };
      const args = { name: "client", json: JSON.stringify(now) };
      await (random() < 0.4 ? client.mutation("texts:set" as any, args as any) : call(blood.url, "texts:set", args));
    }
    if (what < 0.15) { (client as any).retryMs = 1; socket!.close(); }
    else if (what < 0.3) client.setAuth((token = one([null, "ann", "bea"])));
    else if (what < 0.4) { const path = one(paths); stops.get(path)!(); shown.delete(path); show("client", path); }
    if (random() < 0.3) continue;
    for (const path of paths) {
      let truth = "";
      const right = await until(async () => shown.get(path) === (truth = JSON.stringify(await call(blood.url, path, { name: "client" }, token ?? ""))), 5000);
      if (!right) say(false, `step ${i}, ${path} shows\n       ${short(shown.get(path) ?? "nothing")}\n       ${short(truth)}`), wrong++;
    }
  }
  const deltas = got.filter((m) => m.includes('"delta":[')).length, sames = got.filter((m) => m.includes('"same":"')).length;
  say(!wrong && !warned.length && deltas > 20 && sames > 3, `onebase's client, through ${steps / 2} steps of changes, drops, sign-ins and new subscriptions: ${got.length} messages, ${deltas} deltas, ${sames} the same`, ...warned);
  console.warn = warn;
  client.close();
}

// Nothing of it may be left.
await Promise.all([...both, ...off].map((s) => s.stop()));
console.log(bad ? `${bad} differ.` : "Every message was the same as onebase's.");
process.exit(bad ? 1 : 0);

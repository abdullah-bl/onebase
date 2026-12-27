// Answers around and far over the size from which they aren't copied for each client: over HTTP and sockets, to clients that read slowly,
// and as live results that change meanwhile. The same calls to both servers.
// bun compare/answers.ts, with BLOOD_APP a bundle of compare/stress. COMPARE_DB as for the others.
import { connect, type Socket } from "node:net";
import { SERVERS, start, type Server } from "./servers";

/** A short name for a long text, that changes with every letter. */
const brief = (text: string) => (text.length < 300 ? text : `${text.length}:${Bun.hash(text)}`);
const request = (at: string, path: string, args: unknown, more = "") => {
  const body = JSON.stringify({ path, args });
  return `POST /api/${at} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n${more}Content-Length: ${body.length}\r\n\r\n${body}`;
};

/** A connection that reads in pieces, with a pause after each. */
class Slow {
  socket: Socket;
  got: Buffer[] = [];
  size = 0;
  closed = false;
  constructor(s: Server, public pause = 0) {
    this.socket = connect(Number(new URL(s.url).port), "127.0.0.1");
    this.socket.on("data", (d) => {
      this.got.push(Buffer.from(d));
      this.size += d.length;
      if (this.pause) { this.socket.pause(); setTimeout(() => this.socket.resume(), this.pause); }
    });
    this.socket.on("error", () => {}).on("close", () => (this.closed = true));
  }
  /** Waits until `n` bytes are there, or `find` is, and takes them. */
  async take(n: number | string, ms = 15_000): Promise<Buffer> {
    for (const until = Date.now() + ms; ; await Bun.sleep(2)) {
      if (typeof n === "string" && this.got.length) {
        const all = Buffer.concat(this.got), at = all.indexOf(n);
        this.got = [all];
        if (at >= 0) n = at + n.length;
      }
      if (typeof n === "number" && this.size >= n) {
        const all = Buffer.concat(this.got);
        this.got = [all.subarray(n)];
        this.size -= n;
        return all.subarray(0, n);
      }
      if (this.closed || Date.now() > until) throw new Error(this.closed ? "closed" : "nothing more came");
    }
  }
  async answer() {
    const head = (await this.take("\r\n\r\n")).toString("latin1");
    const body = (await this.take(Number(/content-length: (\d+)/i.exec(head)![1]))).toString();
    return `${head.slice(9, 12)} ${brief(body)}`;
  }
  /** Turns it into a socket for live queries. */
  async open() {
    this.socket.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
    await this.take("\r\n\r\n");
    return this;
  }
  send(message: unknown) {
    const text = Buffer.from(JSON.stringify(message));
    if (text.length > 125) this.socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | 126, text.length >> 8, text.length & 255, 0, 0, 0, 0]), text]));
    else this.socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), text]));
  }
  async message(): Promise<any> {
    for (;;) {
      const [first, second] = await this.take(2);
      let n = second! & 127;
      if (n === 126) n = (await this.take(2)).readUInt16BE();
      else if (n === 127) n = Number((await this.take(8)).readBigUInt64BE());
      const text = (await this.take(n)).toString();
      if ((first! & 15) === 1) return JSON.parse(text);
    }
  }
  /** What came until `done` says that's all: the last result of each query, and the answers. */
  async until(done: (updates: Map<number, any>, results: Map<number, any>) => boolean) {
    const updates = new Map<number, any>(), results = new Map<number, any>();
    while (!done(updates, results)) {
      const m = await this.message();
      for (const u of m.type === "transition" ? m.updates : m.type === "update" ? [m] : []) updates.set(u.id, said(u));
      for (const r of m.type === "transition" ? m.results : m.type === "result" ? [m] : []) results.set(r.requestId, said(r));
    }
    return [[...updates].sort((a, b) => a[0] - b[0]), [...results].sort((a, b) => a[0] - b[0])];
  }
  end() { this.socket.destroy(); }
}
const said = (x: any) => brief(JSON.stringify(x.ok ? { value: x.value } : { error: x.error, data: x.data }));

async function ask(s: Server) {
  const out: [string, unknown][] = [];
  const note = async (name: string, what: () => Promise<unknown>) => out.push([name, await what().catch((e) => `failed: ${e.message}`)]);
  const c = new Slow(s);
  const one = (text: string) => async () => (c.socket.write(text), await c.answer());
  // What's sent takes as much as the result and two quotes.
  for (const size of [100, 65_000, 65_500, 65_520, 65_521, 65_522, 65_523, 65_524, 65_530, 65_536, 70_000, 300_000, 5_000_000]) {
    await note(`${size} bytes`, one(request("run", "bad:large", { n: 1, size })));
    await note(`${size} bytes, kept`, one(request("query", "bad:large", { n: 1, size })));
  }
  await note("from a mutation", one(request("run", "bad:largeWrite", { size: 90_000, channel: "a" })));
  await note("from an action", one(request("run", "bad:largeAction", { size: 900_000 })));
  await note("as an error", one(request("run", "bad:largeError", { size: 200_000 })));
  await note("four requests at once", async () => {
    c.socket.write([1, 2, 3, 4].map((n) => request("query", "bad:large", { n, size: n % 2 ? 2_000_000 : 50 })).join(""));
    return [await c.answer(), await c.answer(), await c.answer(), await c.answer()];
  });
  await note("the last one on its connection", async () => {
    const last = new Slow(s);
    last.socket.write(request("run", "bad:large", { n: 5, size: 3_000_000 }, "Connection: close\r\n"));
    const answer = await last.answer();
    for (let i = 0; i < 500 && !last.closed; i++) await Bun.sleep(2);
    return [answer, last.closed];
  });
  c.end();
  await note("30 who want the same, some slow", async () => {
    const all = Array.from({ length: 30 }, (_, i) => new Slow(s, i % 3 ? 0 : 3));
    for (const x of all) x.socket.write(request("query", "bad:large", { n: 9, size: 4_000_000 }));
    const answers = await Promise.all(all.map((x) => x.answer()));
    for (const x of all) x.end();
    return [...new Set(answers)];
  });
  await note("some leave halfway", async () => {
    const all = Array.from({ length: 30 }, () => new Slow(s, 5));
    for (const x of all) x.socket.write(request("query", "bad:large", { n: 10, size: 4_000_000 }));
    for (const x of all.filter((_, i) => i % 2)) { await x.take(1000); x.end(); }
    const answers = await Promise.all(all.filter((_, i) => i % 2 === 0).map((x) => ((x.pause = 0), x.answer())));
    for (const x of all) x.end();
    return [...new Set(answers)];
  });
  const a = await new Slow(s).open(), b = await new Slow(s).open(), slow = await new Slow(s, 40).open();
  await note("a call over a socket", async () => (a.send({ type: "call", kind: "query", requestId: 1, path: "bad:large", args: { n: 1, size: 2_000_000 } }), a.until((_, r) => r.has(1))));
  await note("several calls", async () => {
    for (let i = 2; i < 8; i++) a.send({ type: "call", kind: "query", requestId: i, path: "bad:large", args: { n: i, size: i % 2 ? 700_000 : 10 } });
    return a.until((_, r) => r.size === 6);
  });
  await note("an error over a socket", async () => (a.send({ type: "call", kind: "query", requestId: 8, path: "bad:largeError", args: { size: 200_000 } }), a.until((_, r) => r.has(8))));
  for (const [name, x] of [["one", a], ["another", b], ["a slow one", slow]] as const)
    await note(`${name} watches`, async () => {
      x.send({ type: "sub", id: 1, path: "bad:names", args: { times: 200_000 } });
      x.send({ type: "sub", id: 2, path: "bad:names", args: { times: 3 } });
      x.send({ type: "sub", id: 3, path: "bad:names", args: { times: 90_000 } });
      return x.until((u) => u.size === 3);
    });
  await note("a write with a large answer, and what it changes", async () => (a.send({ type: "call", kind: "mutation", requestId: 9, path: "bad:largeWrite", args: { size: 80_000, channel: "b" } }), a.until((u, r) => r.has(9) && u.size === 3)));
  await note("the other one hears of it", () => b.until((u) => u.size === 3));
  await note("the slow one, once it has caught up after ten more", async () => {
    for (let i = 0; i < 10; i++) {
      a.send({ type: "call", kind: "mutation", requestId: 10 + i, path: "bad:largeWrite", args: { size: 5, channel: String(i) } });
      await a.until((u, r) => r.has(10 + i) && u.size === 3);
    }
    slow.pause = 0;
    const newest = (times: number) => said({ ok: true, value: ["a", "b", ..."0123456789"].map((x) => x.repeat(times)) });
    return slow.until((u) => u.get(1) === newest(200_000) && u.get(2) === newest(3) && u.get(3) === newest(90_000));
  });
  for (const x of [a, b, slow]) x.end();
  return out;
}

const port = Number(process.env.COMPARE_PORT ?? 5970);
const servers = await Promise.all(SERVERS.map((which, i) => start(which, port + i, undefined, "stress")));
const all = await Promise.all(servers.map(ask));
let bad = 0;
all[0]!.forEach(([name, want], i) => {
  const others = all.slice(1).map((x) => JSON.stringify(x[i]![1]));
  const fails = JSON.stringify(want).includes("failed:");
  if (!fails && others.every((x) => x === JSON.stringify(want))) return;
  bad++;
  console.log(`DIFF ${name}\n  ${servers[0]!.name}: ${JSON.stringify(want).slice(0, 400)}${others.map((x, n) => `\n  ${servers[n + 1]!.name}: ${x.slice(0, 400)}`).join("")}`);
});
await Promise.all(servers.map((s) => s.stop()));
console.log(`${all[0]!.length} answers compared, ${bad} differ`);
process.exit(bad ? 1 : 0);

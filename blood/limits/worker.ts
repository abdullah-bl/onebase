// The load, run inside a container that shares a private network with the server.
//   bun worker.ts <kind> <port> <mode> ...     prints one JSON line (watch: one a line)
import { appendFileSync } from "node:fs";

const [kind, port_, mode, ...rest] = process.argv.slice(2);
const port = Number(port_);
const convex = kind === "convex";
// Each address has its own 64,000 ports, so more connections than that need more addresses.
const HOST = process.env.TARGET ?? "127.0.0.1";
const sleep = Bun.sleep;

type Reply = { code: string; ms: number; text: string };

/** One connection that sends a request, waits for the answer, and connects again if it's cut off. */
class Client {
  private socket: any = null;
  private done: ((r: Reply) => void) | null = null;
  private left = -1;
  private head = "";
  private code = "";
  private text = "";
  private at = 0;
  private timer: Timer | null = null;

  private finish(code: string) {
    const done = this.done;
    this.done = null;
    if (this.timer) clearTimeout(this.timer);
    done?.({ code, ms: performance.now() - this.at, text: this.text });
  }

  private drop(code: string) {
    const s = this.socket;
    this.socket = null;
    s?.terminate?.();
    this.finish(code);
  }

  private data(chunk: Uint8Array) {
    let part = chunk;
    if (this.left < 0) {
      this.head += Buffer.from(chunk).toString("latin1");
      const end = this.head.indexOf("\r\n\r\n");
      if (end < 0) return;
      this.code = this.head.slice(9, 12);
      const length = /content-length: (\d+)/i.exec(this.head.slice(0, end));
      if (!length) return this.drop("no-length");
      const extra = this.head.length - end - 4;
      this.left = Number(length[1]);
      part = chunk.subarray(chunk.length - extra);
      this.head = "";
    }
    this.left -= part.length;
    // Enough of the answer to tell a success from an error, wherever the status is.
    if (this.text.length < 600) this.text += Buffer.from(part.subarray(0, 600)).toString();
    if (this.left > 0) return;
    this.left = -1;
    const good = this.code === "200" && !this.text.includes('"status":"error"');
    this.finish(good ? "ok" : this.code === "200" ? "function-error" : this.code);
  }

  async connect(): Promise<boolean> {
    try {
      // A server that's too busy to take it lets the system try again and again, for minutes.
      let late = false;
      const connecting = Bun.connect({
        hostname: HOST,
        port,
        socket: {
          data: (s: any, d: Uint8Array) => void (s === this.socket && this.data(d)),
          close: (s: any) => void (s === this.socket && ((this.socket = null), this.finish("cut-off"))),
          error: (s: any) => void (s === this.socket && ((this.socket = null), this.finish("cut-off"))),
        },
      });
      const socket: any = await Promise.race([connecting, sleep(15_000).then(() => void (late = true))]);
      if (!socket) {
        void connecting.then((s: any) => late && s.terminate?.(), () => {});
        return false;
      }
      this.socket = socket;
      this.left = -1;
      this.head = "";
      return true;
    } catch {
      return false;
    }
  }

  async send(endpoint: "query" | "mutation" | "action", path: string, args: unknown, timeout = 15_000): Promise<Reply> {
    this.at = performance.now();
    this.text = "";
    if (!this.socket && !(await this.connect())) return { code: "no-connection", ms: performance.now() - this.at, text: "" };
    const body = Buffer.from(JSON.stringify({ path, args, format: "json" }));
    const request = Buffer.concat([
      Buffer.from(`POST /api/${endpoint} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`),
      body,
    ]);
    return new Promise((resolve) => {
      this.done = resolve;
      this.timer = setTimeout(() => this.drop("timeout"), timeout);
      const socket = this.socket;
      let sent = socket.write(request);
      const more = () => {
        if (!this.done || this.socket !== socket || sent >= request.length) return;
        sent += Math.max(0, socket.write(request.subarray(sent)));
        if (sent < request.length) setTimeout(more, 2);
      };
      if (sent < request.length) setTimeout(more, 2);
    });
  }

  close() {
    this.drop("closed");
  }
}

const idOf = (r: Reply): string => {
  const id = /"value":"([^"]+)"/.exec(r.text)?.[1];
  if (r.code !== "ok" || !id) throw new Error(`${r.code} ${r.text.slice(0, 300)}`);
  return id;
};
const counts: Record<string, number> = {};
const samples: Record<string, string> = {};
const latencies: number[] = [];
const note = (r: Reply) => {
  counts[r.code] = (counts[r.code] ?? 0) + 1;
  if (r.code === "ok") latencies.push(r.ms);
  else samples[r.code] ??= r.text.slice(0, 300);
};
const report = (extra: object = {}) => {
  latencies.sort((a, b) => a - b);
  // Few enough points that several workers can be merged.
  const points = Array.from({ length: Math.min(1000, latencies.length) }, (_, i) => Math.round(latencies[Math.floor((i * latencies.length) / Math.min(1000, latencies.length))]! * 10) / 10);
  console.log(JSON.stringify({ counts, samples, points, ...extra }));
};

const channelsOf = async (c: Client) => {
  const out: string[] = [];
  for (let i = 0; i < 20; i++) out.push(idOf(await c.send("mutation", "channels:getOrCreate", { name: `c${i}` })));
  return out;
};
const text = "A message about as long as chat messages are, give or take a few words.";

if (mode === "watch") {
  const path = convex ? "/version" : "/api/health";
  for (;;) {
    const at = performance.now();
    const ok = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000), keepalive: false }).then((r) => r.ok, () => false);
    console.log(JSON.stringify({ ok, ms: Math.round(performance.now() - at) }));
    await sleep(ok ? 250 : 100);
  }
} else if (mode === "seed") {
  const c = new Client();
  const channels = await channelsOf(c);
  for (const channel of channels) for (let i = 0; i < 50; i++) idOf(await c.send("mutation", "messages:send", { channel, author: "Ada", body: `${text} ${i}` }));
  const big = idOf(await c.send("mutation", "channels:getOrCreate", { name: "big" }));
  for (let i = 0; i < 50; i++) idOf(await c.send("mutation", "messages:send", { channel: big, author: "Ada", body: "b".repeat(100_000) }));
  report();
} else if (mode === "vectors" || mode === "grow") {
  // vectors: adds a number of them, 20 at a time. grow: adds them until nothing more gets through.
  const [from, many, step, ids] = [Number(rest[0]), Number(rest[1]), Number(rest[2]), rest[3]!];
  const c = new Client();
  const start = performance.now();
  let streak = 0;
  for (let i = from; i < from + many * step && streak < 20; i += step) {
    const r = await c.send("mutation", "vectors:add", { start: i, n: 20 }, 30_000);
    note(r);
    if (r.code === "ok") {
      streak = 0;
      appendFileSync(ids, r.text.match(/[0-9a-z]{20}/g)!.join("\n") + "\n");
    } else {
      streak++;
      await sleep(100);
    }
  }
  report({ seconds: (performance.now() - start) / 1000 });
} else if (mode === "search") {
  // Clients that each search for the 10 nearest, over and over. The first worker also reads a channel 20 times a second.
  const [connections, seconds, worker] = [Number(rest[0]), Number(rest[1]), Number(rest[2])];
  const reader = new Client();
  const channels = worker === 0 ? await channelsOf(reader).catch(() => []) : [];
  const clients = Array.from({ length: connections }, () => new Client());
  let open = 0;
  for (let i = 0; i < clients.length; i += 100) await Promise.all(clients.slice(i, i + 100).map(async (c) => void ((await c.connect()) && open++)));
  const start = performance.now();
  const end = start + seconds * 1000;
  let last = start;
  const reads: number[] = [];
  const reading = (async () => {
    while (channels.length && performance.now() < end) {
      const r = await reader.send("query", "messages:list", { channel: channels[reads.length % 20]! });
      if (r.code === "ok") reads.push(Math.round(r.ms * 10) / 10);
      await sleep(50);
    }
  })();
  await Promise.all(clients.map(async (c) => {
    while (performance.now() < end) {
      const r = await c.send("action", "vectors:search", { seed: 1_000_000 + Math.floor(Math.random() * 1e9), limit: 10 }, 30_000);
      note(r.code === "ok" && !r.text.includes('"_score"') ? { ...r, code: "nothing-found" } : r);
      if (r.code === "ok") last = performance.now();
      else await sleep(100);
    }
    c.close();
  }));
  await reading;
  reads.sort((a, b) => a - b);
  report({ open, seconds: (last - start) / 1000, reads });
} else if (mode === "mix" || mode === "heavy" || mode === "fill") {
  // mix: 4 reads of a channel to 1 message sent. heavy: reads of 5 MB. fill: 100 KB messages.
  const [connections, seconds, ids] = [Number(rest[0]), Number(rest[1]), rest[2]!];
  const first = new Client();
  const channels = await channelsOf(first).catch(() => null);
  if (!channels) {
    console.log(JSON.stringify({ counts: { "no-connection": 1 }, samples: {}, points: [] }));
    process.exit(0);
  }
  const big = mode === "heavy" ? idOf(await first.send("mutation", "channels:getOrCreate", { name: "big" })) : "";
  first.close();
  const clients = Array.from({ length: connections }, () => new Client());
  let open = 0;
  for (let i = 0; i < clients.length; i += 100) {
    await Promise.all(clients.slice(i, i + 100).map(async (c) => void ((await c.connect()) && open++)));
    await sleep(5);
  }
  const start = performance.now();
  const end = start + seconds * 1000;
  let kept: string[] = [];
  let streak = 0;
  let stop = false;
  await Promise.all(
    clients.map(async (c, n) => {
      for (let i = n; performance.now() < end && !stop; i++) {
        const channel = channels[i % 20]!;
        const write = mode === "fill" || (mode === "mix" && i % 5 === 0);
        const r = write
          ? await c.send("mutation", "messages:send", { channel, author: "Bo", body: mode === "fill" ? "f".repeat(100_000) : text })
          : await c.send("query", "messages:list", { channel: big || channel });
        note(r);
        if (r.code === "ok") {
          streak = 0;
          if (write) kept.push(idOf(r));
        } else {
          // A full disk stays full: stop once nothing gets through any more.
          if (mode === "fill" && ++streak > 300) stop = true;
          await sleep(100);
        }
        if (kept.length > 1000) appendFileSync(ids, kept.splice(0).join("\n") + "\n");
      }
      c.close();
    }),
  );
  if (kept.length) appendFileSync(ids, kept.join("\n") + "\n");
  report({ open, seconds: (performance.now() - start) / 1000 });
} else if (mode === "live") {
  // Subscribers to 20 channels. Worker 0 also sends a message twice a second.
  const [subscribers, seconds, worker] = [Number(rest[0]), Number(rest[1]), Number(rest[2])];
  const writer = new Client();
  const channels = await channelsOf(writer).catch(() => null);
  if (!channels) {
    console.log(JSON.stringify({ counts: { "no-connection": 1 }, samples: {}, points: [], open: 0, current: 0 }));
    process.exit(0);
  }
  const last: string[] = Array(subscribers).fill("");
  let open = 0;
  let cut = 0;
  let measuring = false;
  const sockets: WebSocket[] = [];
  const subscribe = (i: number) =>
    new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://${HOST}:${port}${convex ? "/api/1.48.0/sync" : "/api/sync"}`);
      sockets.push(ws);
      const args = { channel: channels[i % 20]! };
      let ready = false;
      const timer = setTimeout(resolve, 15_000);
      ws.onopen = () => {
        if (convex) {
          ws.send(JSON.stringify({ type: "Connect", sessionId: crypto.randomUUID(), connectionCount: 0, lastCloseReason: null, clientTs: Date.now() }));
          ws.send(JSON.stringify({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "messages:list", args: [args] }] }));
        } else ws.send(JSON.stringify({ type: "sub", id: 1, path: "messages:list", args }));
      };
      ws.onmessage = (e) => {
        const data = String(e.data);
        if (!data.includes('"_id"')) return;
        if (!ready) {
          ready = true;
          open++;
          clearTimeout(timer);
          resolve();
        }
        const at = data.lastIndexOf("@@");
        if (at < 0) return;
        const mark = data.slice(at + 2, at + 15);
        if (mark === last[i]) return;
        last[i] = mark;
        if (measuring) latencies.push(Date.now() - Number(mark));
      };
      ws.onclose = ws.onerror = () => {
        if (ready) cut++;
        ready = false;
        clearTimeout(timer);
        resolve();
      };
    });
  for (let i = 0; i < subscribers; i += 50) await Promise.all(Array.from({ length: Math.min(50, subscribers - i) }, (_, j) => subscribe(i + j)));
  // Start together, however long each worker took to connect.
  const from = Number(rest[3]);
  if (Date.now() < from) await sleep(from - Date.now());
  const late = Date.now() - from;
  measuring = true;
  if (worker === 0) {
    const marks: Promise<Reply>[] = [];
    for (let i = 0; i < seconds * 2; i++) {
      marks.push(writer.send("mutation", "messages:send", { channel: channels[i % 20]!, author: "F", body: `${text} @@${Date.now()}` }));
      note(await marks.at(-1)!);
      await sleep(500);
    }
  } else await sleep(seconds * 1000);
  await sleep(6000);
  // The newest message of each channel, to see who has it.
  const want = await Promise.all(channels.map(async (channel) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "messages:list", args: { channel }, format: "json" }), signal: AbortSignal.timeout(10_000) }).then((x) => x.text(), () => "");
    const at = r.lastIndexOf("@@");
    return at < 0 ? "" : r.slice(at + 2, at + 15);
  }));
  const current = last.filter((mark, i) => want[i % 20] && mark === want[i % 20]).length;
  const asked = last.filter((_, i) => want[i % 20]).length;
  report({ open, cut, current, asked, late });
  process.exit(0);
} else if (mode === "verify") {
  // Every id handed out must still be there.
  const ids = (await Bun.file(rest[0]!).text().catch(() => "")).split("\n").filter(Boolean);
  const step = Math.max(1, Math.floor(ids.length / 1000));
  const some = ids.filter((_, i) => i % step === 0 || i >= ids.length - 200);
  let at = 0;
  await Promise.all(Array.from({ length: 10 }, async () => {
    const c = new Client();
    while (at < some.length) {
      const r = await c.send("mutation", "messages:like", { id: some[at++] });
      note(r.text.includes("not found") || r.text.includes("Not found") ? { ...r, code: "LOST" } : r);
    }
    c.close();
  }));
  report({ answered: ids.length, checked: some.length });
}
process.exit(0);

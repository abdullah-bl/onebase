// What run.ts doesn't do: misuse, and searching while vectors change. One server per scenario, started here.
//   bun stress.ts <scenario> <port>     BLOOD_SERVER and BLOOD_APP (a bundle of ../compare/stress) in the environment
// PREFIX goes before the server's command: taskset, systemd-run with MemoryMax…
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeVector } from "../compare/stress/vectors";

const [scenario, port_] = process.argv.slice(2);
const port = Number(port_);
const url = `http://127.0.0.1:${port}`;
const data = mkdtempSync(join(tmpdir(), "stress-"));
const prefix = (process.env.PREFIX ?? "").split(" ").filter(Boolean);
const server = Bun.spawn([...prefix, process.env.BLOOD_SERVER!, process.env.BLOOD_APP!, String(port), join(data, "db.sqlite")], { stdout: "ignore", stderr: "pipe" });
const errors = new Response(server.stderr).text();
let pid = 0;
for (let i = 0; i < 200 && !pid; i++) {
  await Bun.sleep(25);
  if (await fetch(`${url}/api/health`).then((r) => r.ok, () => false)) pid = Number((await Bun.$`ss -ltnp sport = :${port}`.text()).match(/pid=(\d+)/)?.[1]);
}
const rss = () => Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) / 1024);
const alive = () => server.exitCode === null && !server.killed;

type Reply = { status: number; ms: number; value: any; error?: string; retry: string | null };
async function call(path: string, args: unknown = {}, endpoint = "run", timeout = 30_000): Promise<Reply> {
  const at = performance.now();
  try {
    const res = await fetch(`${url}/api/${endpoint}`, { method: "POST", body: JSON.stringify({ path, args }), signal: AbortSignal.timeout(timeout) });
    const body: any = await res.json();
    return { status: res.status, ms: performance.now() - at, value: body.value, error: body.errorMessage, retry: res.headers.get("retry-after") };
  } catch (e: any) {
    return { status: e.name === "TimeoutError" ? -1 : 0, ms: performance.now() - at, value: null, error: String(e.message), retry: null };
  }
}
const say = (name: string, x: unknown) => console.log(`${scenario} ${name}: ${typeof x === "string" ? x : JSON.stringify(x)}`);
const spread = (all: number[]) => {
  const s = all.toSorted((a, b) => a - b);
  return { n: s.length, p50: +(s[s.length >> 1] ?? 0).toFixed(1), p99: +(s[Math.floor(s.length * 0.99)] ?? 0).toFixed(1), max: +(s.at(-1) ?? 0).toFixed(1) };
};
const tally = (all: Reply[]) => Object.fromEntries([...Map.groupBy(all, (r) => `${r.status}${r.status === 503 && !r.retry ? " without Retry-After" : ""}${r.status > 0 && r.status !== 200 && r.status !== 503 ? ` ${r.error?.slice(0, 60)}` : ""}`)].map(([k, v]) => [k, v.length]));

const channel = (await call("channels:getOrCreate", { name: "g" })).value;
const saved: string[] = [];
const send = async () => {
  const r = await call("messages:send", { channel, author: "Ada", body: "about as long as a message is" });
  if (r.status === 200) saved.push(r.value);
  return r;
};
for (let i = 0; i < 50; i++) await send();

/** Clients that read and write as usual until told to stop. */
function others(clients = 8) {
  let on = true;
  const reads: Reply[] = [], writes: Reply[] = [];
  const all = Array.from({ length: clients }, async (_, i) => {
    while (on) {
      if (i % 4 === 0) writes.push(await send());
      else reads.push(await call("messages:list", { channel }));
      await Bun.sleep(2);
    }
  });
  return async () => {
    on = false;
    await Promise.all(all);
    return { reads: spread(reads.filter((r) => r.status === 200).map((r) => r.ms)), readCodes: tally(reads), writes: spread(writes.filter((r) => r.status === 200).map((r) => r.ms)), writeCodes: tally(writes) };
  };
}
/** It has settled: takes connections and calls again. */
async function recovered() {
  const at = performance.now();
  for (;;) {
    const r = await call("messages:list", { channel });
    const ws = await new Promise<boolean>((done) => {
      const s = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
      s.onopen = () => (s.close(), done(true));
      s.onerror = () => done(false);
    });
    if (r.status === 200 && ws) return { afterMs: Math.round(performance.now() - at), rssMb: rss() };
    if (performance.now() - at > 20_000 || !alive()) return { never: true, alive: alive(), status: r.status, ws, rssMb: alive() ? rss() : 0 };
    await Bun.sleep(100);
  }
}
async function whatIsSaved() {
  let missing = 0;
  if (!alive()) return "the server died";
  await Bun.sleep(200);
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(data, "db.sqlite"), { readonly: true });
  for (const id of saved) if (!db.query("SELECT 1 FROM documents WHERE id = ?").get(id)) missing++;
  db.close();
  return { confirmed: saved.length, missing };
}

const scenarios: Record<string, () => Promise<void>> = {
  /** Reads of 5 MB: each another, or all of them the same. */
  async reads() {
    for (const [name, endpoint, same] of [["others", "run", false], ["kept, each another", "query", false], ["kept, the same", "query", true]] as const)
      for (const clients of [50, 200]) {
        const stop = others();
        let n = 0;
        const all = (await Promise.all(Array.from({ length: clients }, async () => {
          const mine: Reply[] = [];
          for (const end = Date.now() + 4000; Date.now() < end; ) {
            const r = await call("bad:large", { n: same ? 1 : ++n, size: 5_000_000 }, endpoint);
            mine.push({ ...r, value: null });
            if (r.status === 503) await Bun.sleep(200);
          }
          return mine;
        }))).flat();
        say(`${clients} × 5 MB, ${name}`, { ...tally(all), alive: alive(), rssMb: alive() ? rss() : 0, others: await stop() });
        if (!alive()) return;
      }
  },
  /** Bodies of 60 MB, side by side. */
  async uploads() {
    const body = new Uint8Array(60_000_000);
    const stop = others();
    const all = await Promise.all(Array.from({ length: Number(process.env.MANY ?? 20) }, async () => {
      const at = performance.now();
      try {
        const res = await fetch(`${url}/api/storage/upload?token=none`, { method: "POST", body, signal: AbortSignal.timeout(30_000) });
        return { status: res.status, ms: performance.now() - at, value: null, error: (await res.text()).slice(0, 60), retry: res.headers.get("retry-after") };
      } catch (e: any) {
        return { status: 0, ms: performance.now() - at, value: null, error: e.message, retry: null };
      }
    }));
    say("20 × 60 MB", { ...tally(all), alive: alive(), others: await stop() });
  },
  /** Clients that take large answers slowly, on a connection for each: every one another, or all the same. */
  async slowly() {
    const { connect } = await import("node:net");
    for (const [clients, mb, pause, same] of [[100, 20, 5, false], [200, 5, 100, false], [200, 5, 200, true], [1000, 1, 200, true]] as const) {
      const stop = others();
      const end = Date.now() + 4000;
      const one = (n: number) => new Promise<Reply>((done) => {
        const at = performance.now(), body = JSON.stringify({ path: "bad:large", args: { n, size: mb * 1_000_000 } });
        let head = "", left = -1;
        const s = connect(port, "127.0.0.1", () => s.write(`POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
        const over = (status: number) => (s.destroy(), done({ status, ms: performance.now() - at, value: null, retry: /retry-after/i.exec(head)?.[0] ?? null }));
        s.on("data", (d) => {
          if (left < 0) {
            head += d.toString("latin1");
            const stop = head.indexOf("\r\n\r\n");
            if (stop < 0) return;
            left = Number(/content-length: (\d+)/i.exec(head)![1]) - (head.length - stop - 4);
          } else left -= d.length;
          if (left <= 0) return over(Number(head.slice(9, 12)));
          s.pause();
          setTimeout(() => s.resume(), pause);
        });
        s.on("error", () => {}).on("close", () => over(0));
      });
      const all = (await Promise.all(Array.from({ length: clients }, async (_, i) => { const mine: Reply[] = []; while (Date.now() < end && alive()) { const r = await one(same ? 0 : i); mine.push(r); if (r.status !== 200) await Bun.sleep(200); } return mine; }))).flat();
      say(`${clients} × ${mb} MB, ${same ? "the same" : "each another"}, a pause of ${pause} ms after each piece`, { ...tally(all), alive: alive(), rssMb: alive() ? rss() : 0, others: await stop() });
      if (!alive()) return;
    }
  },
  /** Subscribers to large results who never read what they're sent. */
  async deaf() {
    const stop = others();
    const sockets: any[] = [];
    let cut = 0, refused = 0;
    for (let i = 0; i < 150; i++) {
      const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
      const s: any = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
        data(s: any, d) { if (s.up) return; s.up = true; if (!Buffer.from(d).toString().startsWith("HTTP/1.1 101")) { refused++; return; }
          const text = Buffer.from(JSON.stringify({ type: "sub", id: 1, path: "bad:large", args: { n: i, size: 4_000_000 } }));
          const frame = Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), text]); s.write(frame); s.pause(); },
        close() { cut++; }, error() {} } }).catch(() => (refused++, null));
      s?.write(`GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`);
      sockets.push(s);
      await Bun.sleep(15);
    }
    await Bun.sleep(2000);
    // One that does read gets its result, though the others are in the way.
    const at = performance.now();
    const reader = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
    const served = await new Promise<number | string>((done) => {
      reader.onopen = () => reader.send(JSON.stringify({ type: "sub", id: 1, path: "bad:large", args: { n: 1000, size: 4_000_000 } }));
      reader.onmessage = (m) => done(String(m.data).length > 4_000_000 ? Math.round(performance.now() - at) : String(m.data).slice(0, 100));
      reader.onerror = reader.onclose = () => done("disconnected");
      setTimeout(() => done("nothing after 40 s"), 40_000);
    });
    reader.close();
    say("one more, who reads: ms until it has its result", served);
    say("150 who never read 4 MB", { refused, cut, alive: alive(), rssMb: alive() ? rss() : 0, others: await stop() });
    for (const s of sockets) s?.terminate?.();
  },
  async stuck() { await misuse(["bad:spin", "bad:spinWriting"]); },
  async hungry() { await misuse(["bad:eat", "bad:eatWaiting"]); },
  /** As many writes as it takes, for a minute, while others read and one watches. Then the same while another program reads an old state. */
  async wal() {
    const { Database } = await import("bun:sqlite");
    const file = join(data, "db.sqlite");
    const body = JSON.stringify({ path: "messages:send", args: { channel, author: "Ada", body: "about as long as a message is" } });
    let updates = 0, newest = "";
    const watcher = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
    watcher.onopen = () => watcher.send(JSON.stringify({ type: "sub", id: 1, path: "messages:list", args: { channel } }));
    watcher.onmessage = (e) => { updates++; newest = JSON.parse(String(e.data)).value.at(-1)._id; };
    const write = async (seconds: number) => {
      const load = Array.from({ length: 2 }, () => Bun.spawn([...(process.env.LOAD ?? "").split(" ").filter(Boolean), "bun", join(import.meta.dir, "../compare/load.ts"), String(port), "50", String(seconds), "/api/run", body], { stdout: "pipe" }));
      const sizes: number[] = [], reads: number[] = [];
      let on = true;
      const reading = (async () => { while (on) { const r = await call("messages:list", { channel }); if (r.status === 200) reads.push(r.ms); await Bun.sleep(5); } })();
      const all = Promise.all(load.map(async (p) => JSON.parse(await new Response(p.stdout).text()))).finally(() => (on = false));
      while (on) { sizes.push(statSync(`${file}-wal`).size / 1048576); await Bun.sleep(50); }
      const done = await all;
      await reading;
      return { perSecond: Math.round(done.reduce((n, p) => n + p.n, 0) / seconds), failed: done.reduce((n, p) => n + p.failed, 0), p99: +Math.max(...done.map((p) => p.p99)).toFixed(1), reads: spread(reads), walMb: spread(sizes) };
    };
    say("a minute of writing", { ...(await write(Number(process.env.SECONDS ?? 60))), updates });
    const other = new Database(file, { readonly: true });
    other.run("BEGIN");
    other.query("SELECT count(*) FROM documents").get();
    say("while another program reads an old state", await write(5));
    other.run("COMMIT");
    other.close();
    say("after it", await write(5));
    const last = (await send()).value;
    await Bun.sleep(200);
    say("the watcher has the newest", newest === last);
    watcher.close();
  },
  /** 200 clients search while documents come, change and go. */
  async vectors() {
    const seeds = new Map<string, [number, string]>();
    const add = async (start: number, n: number) => { const r = await call("vectors:add", { start, n }); (r.value as string[]).forEach((id, i) => seeds.set(id, [start + i, (start + i) % 2 ? "odd" : "even"])); };
    await Promise.all(Array.from({ length: 5 }, async (_, w) => { for (let i = 0; i < 20; i++) await add((w * 20 + i) * 20, 20); }));
    let stop = others();
    const first = await call("vectors:search", { seed: 9_000_001, limit: 10 });
    say("the first search", { ms: Math.round(first.ms), documents: seeds.size, others: await stop() });
    stop = others();
    let on = true, next = 100_000;
    const found: Reply[] = [];
    const searchers = Array.from({ length: 200 }, async (_, i) => { while (on) found.push(await call("vectors:search", { seed: 9_100_000 + i, limit: 10 })); });
    let changes = 0, wrongAtOnce = 0;
    const end = Date.now() + 12_000;
    const writers = Array.from({ length: 4 }, async (_, w) => {
      while (Date.now() < end) {
        const ids = [...seeds.keys()].filter((id) => id.charCodeAt(19) % 4 === w || id.charCodeAt(0) % 4 === w);
        const id = ids[Math.floor(Math.random() * ids.length)]!;
        const seed = next++, kind = Math.random() < 0.5 ? "odd" : "even";
        const what = changes++ % 3;
        if (what === 0) {
          const r = await call("vectors:add", { start: seed, n: 1 });
          if (r.status !== 200) continue;
          seeds.set(r.value[0], [seed, seed % 2 ? "odd" : "even"]);
          // What has just been saved is found at once: its own vector is the nearest there is.
          const s = await call("vectors:search", { seed, limit: 1 });
          if (s.value?.[0]?._id !== r.value[0]) wrongAtOnce++;
        } else if (what === 1) {
          const taken = seeds.get(id);
          seeds.delete(id);
          if (!taken) continue;
          const r = await call("more:change", { id, seed, kind });
          if (r.status !== 200) { seeds.set(id, taken); continue; }
          seeds.set(id, [seed, kind]);
          const s = await call("vectors:search", { seed, limit: 1, kind });
          if (s.value?.[0]?._id !== id) wrongAtOnce++;
        } else {
          const taken = seeds.get(id);
          if (!taken || !seeds.delete(id)) continue;
          if ((await call("more:remove", { id })).status !== 200) continue;
          const s = await call("vectors:search", { seed: taken[0], limit: 1 });
          if (s.value?.[0]?._id === id) wrongAtOnce++;
        }
      }
    });
    await Promise.all(writers);
    on = false;
    await Promise.all(searchers);
    say("200 search while it changes", { perSecond: Math.round(found.length / 12), ...tally(found), searches: spread(found.map((r) => r.ms)), changes, wrongAtOnce, others: await stop(), rssMb: rss() });
    // Then every answer against comparing them all here.
    const docs = ((await call("more:all")).value as [string, number, string][]).map(([id, seed, kind]) => ({ id, kind, vector: Float32Array.from(makeVector(seed)) }));
    let wrong = 0;
    for (let i = 0; i < 40; i++) {
      const q = Float32Array.from(makeVector(9_200_000 + i)), kind = i % 2 ? undefined : "odd";
      const best = docs.filter((d) => !kind || d.kind === kind).map((d) => { let x = 0; for (let k = 0; k < q.length; k++) x += q[k]! * d.vector[k]!; return { id: d.id, x }; }).toSorted((a, b) => b.x - a.x).slice(0, 10).map((d) => d.id);
      const got = (await call("vectors:search", { seed: 9_200_000 + i, limit: 10, ...(kind && { kind }) })).value.map((h: any) => h._id);
      if (best.join() !== got.join()) wrong++;
    }
    say("against comparing them all", { documents: docs.length, expected: seeds.size, searches: 40, wrong });
  },
};
async function misuse(paths: string[]) {
  let stop = others();
  await Bun.sleep(3000);
  say("others alone", await stop());
  for (const path of paths)
    for (const clients of path === "bad:spinWriting" ? [1, 2] : [1, 8]) {
      stop = others();
      const end = Date.now() + 11_000;
      let n = 0;
      const all = (await Promise.all(Array.from({ length: clients }, async () => { const mine: Reply[] = []; while (Date.now() < end) mine.push(await call(path, path.endsWith("g") ? {} : { n: n++ })); return mine; }))).flat();
      say(`${clients} × ${path}`, { ...tally(all), took: spread(all.map((r) => r.ms)), alive: alive(), rssMb: alive() ? rss() : 0, others: await stop() });
      if (!alive()) return;
    }
  say("left behind by the failed writes", (await call("bad:never")).value);
}
try {
  await scenarios[scenario!]!();
  if (alive()) say("afterwards", await recovered());
  say("saved", await whatIsSaved());
} finally {
  if (pid) try { process.kill(pid); } catch {}
  server.kill();
  const text = (await errors).trim();
  if (text) say("server says", text.slice(0, 600));
  rmSync(data, { recursive: true, force: true });
}
process.exit(0);

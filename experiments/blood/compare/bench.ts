// Compares the two servers: bun compare/bench.ts (Linux). The servers get SERVER_CPUS, the load LOAD_CPUS.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { call, start, type Server } from "./servers";

const SECONDS = Number(process.env.SECONDS ?? 3);
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const LOADERS = 4;
const { SERVER_CPUS, LOAD_CPUS } = process.env;
const pin = (cpus: string | undefined) => (cpus ? ["taskset", "-c", cpus] : []);

const cpuMs = (pid: number) => {
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return (Number(f[11]) + Number(f[12])) * 10;
};
const memoryMb = (pid: number, key = "VmRSS") => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;

async function load(s: Server, endpoint: string, connections: number, bodies: unknown[]) {
  const args = [new URL(s.url).port, String(connections / LOADERS), String(SECONDS), endpoint, ...bodies.map((b) => JSON.stringify(b))];
  const procs = Array.from({ length: LOADERS }, () => Bun.spawn([...pin(LOAD_CPUS), "bun", join(import.meta.dir, "load.ts"), ...args], { stdout: "pipe" }));
  await Bun.sleep(700);
  const [cpu, at] = [cpuMs(s.pid), performance.now()];
  await Bun.sleep(SECONDS * 1000 - 400);
  const cores = (cpuMs(s.pid) - cpu) / (performance.now() - at);
  const parts = await Promise.all(procs.map(async (p) => JSON.parse(await new Response(p.stdout).text())));
  if (parts.some((p) => p.failed)) throw new Error(`${s.name} ${endpoint}: failed requests ${JSON.stringify(parts)}`);
  const perSecond = parts.reduce((n, p) => n + p.n, 0) / SECONDS;
  return { perSecond, cores, usPerRequest: (cores * 1e6) / perSecond, p50: median(parts.map((p) => p.p50)), p99: Math.max(...parts.map((p) => p.p99)) };
}

/** `clients` connections watch one channel: how long until all of them have a new message. */
async function fanOut(s: Server, channel: string, clients: number) {
  let waiting = 0;
  let body = "";
  let arrived = () => {};
  const sockets = await Promise.all(Array.from({ length: clients }, (_, i) => new Promise<WebSocket>((resolve) => {
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`);
    ws.onopen = () => ws.send(JSON.stringify({ type: "sub", id: i, path: "messages:list", args: { channel } }));
    ws.onmessage = (e) => {
      if (!body) return resolve(ws);
      if (String(e.data).includes(body) && --waiting === 0) arrived();
    };
  })));
  const memory = memoryMb(s.pid);
  const cpu = cpuMs(s.pid);
  const times: number[] = [];
  for (let i = 0; i < 100; i++) {
    body = `fan-${i}-out`;
    waiting = clients;
    const all = new Promise<void>((r) => (arrived = r));
    const at = performance.now();
    void call(s.url, "messages:send", { channel, author: "F", body });
    await all;
    times.push(performance.now() - at);
  }
  const cpuPerMessage = (cpuMs(s.pid) - cpu) / 100;
  for (const ws of sockets) ws.close();
  times.sort((a, b) => a - b);
  return { p50: times[50]!, p99: times[98]!, cpuPerMessage, memory };
}

type Results = Record<string, number[]>;
const results: Record<string, Results> = { onebase: {}, blood: {} };
const add = (s: string, key: string, value: number) => (results[s]![key] ??= []).push(value);

for (let round = 0; round < ROUNDS; round++) {
  // Take turns going first.
  for (const which of round % 2 ? (["blood", "onebase"] as const) : (["onebase", "blood"] as const)) {
    const at = performance.now();
    const s = await start(which, 3971);
    add(which, "start, ms", performance.now() - at);
    if (SERVER_CPUS) Bun.spawnSync(["taskset", "-a", "-p", "-c", SERVER_CPUS, String(s.pid)]);
    await Bun.sleep(1000);
    add(which, "memory idle, MB", memoryMb(s.pid));
    const channels: string[] = [];
    for (let i = 0; i < 20; i++) {
      const channel = await call(s.url, "channels:getOrCreate", { name: `c${i}` });
      channels.push(channel);
      await Promise.all(Array.from({ length: 60 }, (_, m) => call(s.url, "messages:send", { channel, author: "Ada", body: `Message ${m} in this channel, about as long as a chat message is.` })));
    }
    const lists = channels.map((channel) => ({ path: "messages:list", args: { channel } }));
    const sends = channels.map((channel) => ({ path: "messages:send", args: { channel, author: "Bo", body: "Another message, about as long as a chat message is." } }));
    for (const [name, endpoint, connections, bodies] of [
      ["ping", "/api/run", 100, [{ path: "bench:ping", args: {} }]],
      ["list 50", "/api/run", 100, lists],
      ["list 50 (/api/query)", "/api/query", 100, lists],
      ["send", "/api/run", 100, sends],
    ] as const) {
      const r = await load(s, endpoint, connections, bodies as unknown[]);
      add(which, `${name}: per second`, r.perSecond);
      add(which, `${name}: CPU µs each`, r.usPerRequest);
      add(which, `${name}: cores used`, r.cores);
      add(which, `${name}: p50 ms`, r.p50);
      add(which, `${name}: p99 ms`, r.p99);
    }
    const f = await fanOut(s, channels[0]!, 500);
    add(which, "live, 500 clients: p50 ms", f.p50);
    add(which, "live, 500 clients: p99 ms", f.p99);
    add(which, "live, 500 clients: CPU ms per message", f.cpuPerMessage);
    add(which, "memory peak, MB", memoryMb(s.pid, "VmHWM"));
    await s.stop();
  }
}

const show = (n: number) => (n >= 100 ? Math.round(n).toLocaleString("en") : n.toFixed(2));
console.log(`Median of ${ROUNDS} rounds (lowest-highest), ${SECONDS}s per load test\n`);
for (const key of Object.keys(results.onebase!)) {
  const cell = (s: string) => `${show(median(results[s]![key]!))} (${show(Math.min(...results[s]![key]!))}-${show(Math.max(...results[s]![key]!))})`;
  console.log(`${key.padEnd(40)} onebase ${cell("onebase").padEnd(32)} blood ${cell("blood").padEnd(32)} ratio ${(median(results.onebase![key]!) / median(results.blood![key]!)).toFixed(2)}`);
}

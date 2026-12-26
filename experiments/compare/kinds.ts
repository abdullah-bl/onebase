// How many calls of each kind a server does per second, and what they cost it. Results aren't kept: every read is one that nobody asked for before. SERVERS and BLOOD_APP as in bench.ts, with the
// app `kinds`. SERVER_CPUS, LOAD_CPUS: which processors to use. ROUNDS=3 SECONDS=2 CLIENTS=120 KINDS=add,rename
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call, SERVERS, start } from "./servers";

const { SERVER_CPUS, LOAD_CPUS } = process.env;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const SECONDS = Number(process.env.SECONDS ?? 2);
const CLIENTS = Number(process.env.CLIENTS ?? 120);
const LOADERS = CLIENTS < 3 ? 1 : 3;
const KINDS = process.env.KINDS?.split(",");
const pin = (cpus?: string) => (cpus ? ["taskset", "-c", cpus] : []);
const median = (all: number[]) => [...all].sort((a, b) => a - b)[all.length >> 1]!;

/** Seconds of processor time so far, of each thread. */
function threads(pid: number) {
  const all = new Map<string, number>();
  for (const t of readdirSync(`/proc/${pid}/task`)) all.set(t, Number(readFileSync(`/proc/${pid}/task/${t}/schedstat`, "utf8").split(" ")[0]) / 1e9);
  return all;
}

process.env.ONEBASE_QUERY_CACHE_MB = "0";
const found: Record<string, number[]> = {};
for (let round = 0; round < ROUNDS; round++) {
  for (const which of round % 2 ? [...SERVERS].reverse() : SERVERS) {
    const s = await start(which, Number(process.env.COMPARE_PORT ?? 5250), undefined, "kinds");
    if (SERVER_CPUS) Bun.spawnSync(["taskset", "-a", "-p", "-c", SERVER_CPUS, String(s.pid)]);
    const projects: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const project = await call(s.url, "tasks:project", { name: `p${i}` });
      projects.push(project);
      for (let n = 0; n < 10; n++) ids.push(await call(s.url, "tasks:add", { project, title: `Task ${n} of a project`, position: n }));
    }
    const kinds: Record<string, unknown[]> = {
      add: projects.map((project, i) => ({ path: "tasks:add", args: { project, title: "Something that has to be done", position: i } })),
      rename: ids.map((id) => ({ path: "tasks:rename", args: { id, title: "Something else that has to be done" } })),
      toggle: ids.map((id) => ({ path: "tasks:toggle", args: { id } })),
      next: projects.map((project) => ({ path: "tasks:next", args: { project } })),
      addFour: projects.map((project) => ({ path: "tasks:addFour", args: { project, titles: ["One thing", "Another thing", "A third thing", "The last thing"] } })),
      get: ids.map((id) => ({ path: "tasks:get", args: { id } })),
      list: projects.map((project) => ({ path: "tasks:list", args: { project } })),
      ping: [{ path: "tasks:ping", args: {} }],
    };
    for (const [kind, bodies] of Object.entries(kinds)) {
      if (KINDS && !KINDS.includes(kind)) continue;
      const args = [String(new URL(s.url).port), String(Math.ceil(CLIENTS / LOADERS)), String(SECONDS), "/api/run", ...bodies.map((b) => JSON.stringify(b))];
      const procs = Array.from({ length: LOADERS }, () => Bun.spawn([...pin(LOAD_CPUS), "bun", join(import.meta.dir, "load.ts"), ...args], { stdout: "pipe" }));
      await Bun.sleep(700);
      const [cpu, at] = [threads(s.pid), performance.now()];
      await Bun.sleep(SECONDS * 1000 - 400);
      const used = [...threads(s.pid)].map(([t, now]) => (now - (cpu.get(t) ?? 0)) / ((performance.now() - at) / 1000)).sort((a, b) => b - a);
      const parts = await Promise.all(procs.map(async (p) => JSON.parse(await new Response(p.stdout).text())));
      if (parts.some((p) => p.failed)) throw new Error(`${which} ${kind}: failed requests ${JSON.stringify(parts)}`);
      const each = parts.reduce((n, p) => n + p.n, 0) / SECONDS;
      (found[`${kind.padEnd(8)} ${which.padEnd(8)}`] ??= []).push(each);
      if (process.env.VERBOSE) console.log(`${kind} ${which}: ${Math.round(each)}/s, p50 ${median(parts.map((p) => p.p50)).toFixed(2)} ms, p99 ${Math.max(...parts.map((p) => p.p99)).toFixed(2)} ms, busiest threads ${used.slice(0, 4).map((u) => u.toFixed(2)).join(" ")}, ${((used.reduce((a, b) => a + b, 0) * 1e6) / each).toFixed(1)} us each`);
    }
    await s.stop();
  }
}
for (const [name, all] of Object.entries(found)) console.log(name, Math.round(median(all)).toLocaleString("en").padStart(8), " ", all.map((n) => Math.round(n).toLocaleString("en")).join(" "));

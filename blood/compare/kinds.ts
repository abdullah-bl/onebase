// How many calls of each kind a server does per second, and what they cost it. Results aren't kept: every read is one that nobody asked for before. SERVERS and BLOOD_APP as in bench.ts, with the
// app `kinds`. SERVER_CPUS, LOAD_CPUS: which processors to use. ROUNDS=3 SECONDS=2 CLIENTS=120 KINDS=add,rename
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call, SERVERS, start } from "./servers";

const { LOAD_CPUS } = process.env;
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
    const projects: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const project = await call(s.url, "tasks:project", { name: `p${i}` });
      projects.push(project);
      for (let n = 0; n < 10; n++) ids.push(await call(s.url, "tasks:add", { project, title: `Task ${n} of a project`, position: n }));
    }
    const users: { token: string; items: string[] }[] = [];
    for (let i = 0; i < LOADERS; i++) {
      const signedUp = await fetch(`${s.url}/api/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "password", params: { flow: "signUp", email: `u${i}@example.com`, password: "a long password for a test" } }) });
      const { token } = (await signedUp.json()) as { token: string };
      const items: string[] = [];
      for (let n = 0; n < 20; n++) items.push(await call(s.url, "ctx:addMine", { title: `Item ${n}` }, token));
      const { storageId } = (await (await fetch(await call(s.url, "ctx:uploads"), { method: "POST", headers: { "Content-Type": "image/png" }, body: "not really" })).json()) as { storageId: string };
      for (const id of items) await call(s.url, "ctx:illustrate", { id, image: storageId });
      users.push({ token, items });
    }
    /** Calls of signed-in users, who each have their own documents. */
    const signedIn = (kind: "query" | "mutation", path: string, args: (id: string) => unknown) => users.map(({ items }) => items.map((id) => ({ kind, path: `ctx:${path}`, args: args(id) })));
    const kinds: Record<string, unknown[] | unknown[][]> = {
      add: projects.map((project, i) => ({ path: "tasks:add", args: { project, title: "Something that has to be done", position: i } })),
      rename: ids.map((id) => ({ path: "tasks:rename", args: { id, title: "Something else that has to be done" } })),
      toggle: ids.map((id) => ({ path: "tasks:toggle", args: { id } })),
      next: projects.map((project) => ({ path: "tasks:next", args: { project } })),
      addFour: projects.map((project) => ({ path: "tasks:addFour", args: { project, titles: ["One thing", "Another thing", "A third thing", "The last thing"] } })),
      get: ids.map((id) => ({ path: "tasks:get", args: { id } })),
      list: projects.map((project) => ({ path: "tasks:list", args: { project } })),
      ping: [{ path: "tasks:ping", args: {} }],
      bareGet: ids.map((id) => ({ path: "tasks:bareGet", args: { id } })),
      bareAdd: projects.map((project, i) => ({ path: "tasks:bareAdd", args: { project, title: "Something that has to be done", position: i } })),
      // One in 100 has something undone.
      undone: Array.from({ length: 100 }, (_, i) => ({ path: "tasks:addAfter", args: { project: projects[i % projects.length], title: "Something that has to be done", position: i, fails: !i } })),
      // What more of ctx costs: over sockets, but for the last two.
      mine: signedIn("query", "mine", () => ({})),
      seen: signedIn("query", "seen", (id) => ({ id })),
      addMine: signedIn("mutation", "addMine", () => ({ title: "Something of one's own" })),
      editMine: signedIn("mutation", "editMine", (id) => ({ id, title: "Another title for it" })),
      touch: signedIn("mutation", "touch", (id) => ({ id })),
      age: signedIn("query", "age", (id) => ({ id })),
      remind: signedIn("mutation", "remind", () => ({ title: "Something for later" })),
      picture: signedIn("query", "picture", (id) => ({ id })),
      asks: signedIn("query", "asks", (id) => ({ id })),
      tells: signedIn("mutation", "tells", (id) => ({ id, title: "Another title for it" })),
      seenHttp: signedIn("query", "seen", (id) => ({ id })),
      editHttp: signedIn("mutation", "editMine", (id) => ({ id, title: "Another title for it" })),
    };
    for (const [kind, bodies] of Object.entries(kinds)) {
      if (KINDS && !KINDS.includes(kind)) continue;
      const procs = Array.from({ length: LOADERS }, (_, i) => {
        const own = Array.isArray(bodies[0]) ? (bodies[i] as unknown[]) : null;
        const args = [new URL(s.url).port, String(Math.ceil(CLIENTS / LOADERS)), String(SECONDS), own && !kind.endsWith("Http") ? "/api/sync" : "/api/run", ...(own ?? bodies).map((b) => JSON.stringify(b))];
        return Bun.spawn([...pin(LOAD_CPUS), "bun", join(import.meta.dir, "load.ts"), ...args], { stdout: "pipe", env: { ...process.env, TOKEN: own ? users[i]!.token : "" } });
      });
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

// Gives each server 2 CPU cores, 512 MB of memory and a 1 GB disk, and pushes until it breaks.
//   bun run.ts <server> [test...]      Linux with Docker and udisksctl. See README.md.
import { $ } from "bun";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

type Kind = "onebase" | "blood" | "rust" | "convex";
const kind = process.argv[2] as Kind;
const tests = process.argv.slice(3);
const WORK = process.env.WORK!; // disk images, results and logs
const LABEL = process.env.LABEL ?? kind; // what the results call this server
const EXTRA = (process.env.SERVER_ENV ?? "").split(" ").filter(Boolean).flatMap((x) => ["-e", x]); // settings for the server
const WIDE = process.env.WIDE === "1"; // spread the load over four addresses, for more than 64,000 connections
// The app that Blood runs, and with JavaScriptCore a folder with the libraries it needs that ubuntu:24.04 doesn't have.
const BLOOD = kind === "blood" && process.env.BLOOD_APP ? { app: process.env.BLOOD_APP, libs: process.env.BLOOD_LIBS } : null;
const VERIFY_MEMORY = process.env.VERIFY_MEMORY; // more memory for the check after the restart
const VECTORS = Number(process.env.VECTORS ?? 10_000);
const FILL_SECONDS = Number(process.env.FILL_SECONDS ?? 90);
const SERVER_CPUS = process.env.SERVER_CPUS ?? "5,6";
const LOAD_CPUS = process.env.LOAD_CPUS ?? "7-9,0-4";
const LOADERS = 4;
const NET = `limits-net-${LABEL}`; // so that two runs of one server can go side by side
const NAME = `limits-${LABEL}`;
const PORT = kind === "convex" ? 3210 : 8090;
const here = import.meta.dir;
const out = join(WORK, "out", kind);
mkdirSync(out, { recursive: true });
const log = (...x: unknown[]) => {
  const line = `[${LABEL}] ${x.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")}`;
  console.log(line);
  appendFileSync(join(WORK, `${LABEL}.log`), line + "\n");
};

// ---------- Disks ----------

type Disk = { image: string; loop: string; path: string };
async function mount(image: string): Promise<Disk> {
  // Two runs at the same moment can be given the same device; the second one tries again.
  const setup = () => $`udisksctl loop-setup --no-user-interaction -f ${image}`.quiet().text();
  const loop = /(\/dev\/loop\d+)/.exec(await setup().catch(() => Bun.sleep(1000).then(setup)))![1]!;
  await Bun.sleep(300);
  const info = await $`udisksctl mount --no-user-interaction -b ${loop}`.nothrow().quiet();
  const path = (await $`findmnt -n -o TARGET ${loop}`.nothrow().text()).trim();
  if (!path) throw new Error(`Couldn't mount ${image}: ${info.stderr}`);
  return { image, loop, path };
}
async function unmount(d: Disk) {
  for (let i = 0; i < 20; i++) {
    if ((await $`udisksctl unmount --no-user-interaction -b ${d.loop}`.nothrow().quiet()).exitCode === 0) break;
    await Bun.sleep(300);
  }
  await $`udisksctl loop-delete --no-user-interaction -b ${d.loop}`.nothrow().quiet();
}
const used = async (d: Disk) => Number((await $`df --output=pcent ${d.path}`.text()).replace(/\D/g, ""));

// ---------- Containers ----------

const limits = ["--cpuset-cpus", SERVER_CPUS, "--ulimit", "nofile=200000:200000"];
async function startServer(d: Disk, memory = "512m") {
  await $`docker rm -f ${NAME}`.nothrow().quiet();
  const common = ["-d", "--name", NAME, "--network", `container:${NET}`, ...limits, "--memory", memory, "--memory-swap", memory, "--mount", `type=bind,src=${d.path},dst=/data`];
  if (kind === "convex") {
    await $`docker run ${common} -e DATA_DIR=/data -e CONVEX_CLOUD_ORIGIN=http://127.0.0.1:3210 -e CONVEX_SITE_ORIGIN=http://127.0.0.1:3211 -e DISABLE_BEACON=true -e DISABLE_METRICS_ENDPOINT=true -e DOCUMENT_RETENTION_DELAY=172800 -e RUST_LOG=info -e APPLICATION_MAX_CONCURRENT_MUTATIONS=16 -e APPLICATION_MAX_CONCURRENT_QUERIES=16 -e APPLICATION_MAX_CONCURRENT_V8_ACTIONS=16 -e APPLICATION_MAX_CONCURRENT_NODE_ACTIONS=16 ${EXTRA} --stop-signal SIGINT ghcr.io/convex/convex-backend:latest`.quiet();
  } else {
    const binary = process.env[`${kind.toUpperCase()}_SERVER`]!;
    const args = kind === "onebase" ? ["serve", "--host", WIDE ? "0.0.0.0" : "127.0.0.1", "--port", "8090", "--data", "/data", "--dir", "/app/onebase"] : [...(BLOOD ? ["/app/app.js"] : []), "8090", "/data/db.sqlite", ...(WIDE ? ["0.0.0.0"] : [])];
    const extra = BLOOD ? ["-v", `${BLOOD.app}:/app/app.js:ro`, ...(BLOOD.libs ? ["-v", `${BLOOD.libs}:/libs:ro`, "-e", "LD_LIBRARY_PATH=/libs"] : [])] : [];
    await $`docker run ${common} ${EXTRA} ${extra} -v ${binary}:/server:ro -v ${join(here, "../compare/onebase")}:/app/onebase:ro -w /app ubuntu:24.04 /server ${args}`.quiet();
  }
}

type State = { running: boolean; oom: boolean; code: number };
const state = async (): Promise<State> => {
  const s = JSON.parse(await $`docker inspect ${NAME} --format ${"{{json .State}}"}`.text());
  return { running: s.Running, oom: s.OOMKilled, code: s.ExitCode };
};
let id = "";
const cgroup = (file: string) => {
  try {
    return readFileSync(`/sys/fs/cgroup/system.slice/docker-${id}.scope/${file}`, "utf8");
  } catch {
    return "";
  }
};
/** Memory it can't give back: not the file cache. */
const memory = () => {
  const s = cgroup("memory.stat");
  const get = (k: string) => Number(new RegExp(`^${k} (\\d+)`, "m").exec(s)?.[1] ?? 0);
  return Math.round((get("anon") + get("kernel") + get("sock")) / 2 ** 20);
};

let turn = 0;
const worker = (...args: (string | number)[]) =>
  Bun.spawn(["docker", "exec", "-e", `TARGET=127.0.0.${WIDE ? 1 + (turn++ % 4) : 1}`, NET, "bun", "/limits/worker.ts", kind, String(PORT), ...args.map(String)], { stdout: "pipe", stderr: "pipe" });
async function result(p: ReturnType<typeof worker>): Promise<any> {
  const [text, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  try {
    return JSON.parse(text.trim().split("\n").at(-1)!);
  } catch {
    log("a load process failed:", err.slice(-400));
    return { counts: { "loader-failed": 1 }, samples: {}, points: [] };
  }
}

/** Waits until the server answers. Returns how long that took, or null if it never did. */
async function ready(seconds: number): Promise<number | null> {
  const at = performance.now();
  const p = worker("watch");
  try {
    for await (const chunk of p.stdout as any) {
      if (new TextDecoder().decode(chunk).includes('"ok":true')) return performance.now() - at;
      if (performance.now() - at > seconds * 1000 || !(await state()).running) return null;
    }
    return null;
  } finally {
    p.kill();
    await $`docker exec ${NET} pkill -f ${"worker.ts .* watch"}`.nothrow().quiet();
  }
}

async function boot(d: Disk, memory?: string) {
  await startServer(d, memory);
  id = (await $`docker inspect ${NAME} --format ${"{{.Id}}"}`.text()).trim();
  return ready(60);
}

// ---------- A disk with the functions and some messages on it ----------

async function template(): Promise<string> {
  const image = join(WORK, `${kind}.img`);
  if (existsSync(image)) return image;
  await $`truncate -s 1G ${image}`;
  await $`/usr/sbin/mkfs.ext4 -q -m 0 -E root_owner=${process.getuid!()}:${process.getgid!()} ${image}`;
  const d = await mount(image);
  try {
    if ((await boot(d)) === null) throw new Error(`${kind} didn't start: ${await $`docker logs --tail 20 ${NAME}`.nothrow().text()}`);
    if (kind === "convex") {
      const key = (await $`docker exec -e DATA_DIR=/data ${NAME} ./generate_admin_key.sh`.text()).trim().split("\n").at(-1)!;
      const deployed = await $`docker run --rm --network container:${NET} -v ${process.env.CONVEX_APP!}:/app -v ${process.env.CONVEX_MODULES!}:/app/node_modules:ro -w /app -e CI=1 -e CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210 -e CONVEX_SELF_HOSTED_ADMIN_KEY=${key} node:24-alpine node node_modules/convex/bin/main.js deploy --typecheck disable`.nothrow().quiet();
      if (deployed.exitCode) throw new Error(`Deploy failed: ${deployed.stderr.toString().replaceAll(key, "<key>").slice(-1500)}`);
    }
    const seeded = await result(worker("seed"));
    if (!seeded.counts || seeded.counts["loader-failed"]) throw new Error(`Seeding failed`);
    log("seeded; memory", memory(), "MB; disk", await used(d), "%");
    await $`docker stop -t 10 ${NAME}`.quiet();
  } catch (e) {
    await $`docker rm -f ${NAME}`.nothrow().quiet();
    await unmount(d);
    rmSync(image, { force: true });
    throw e;
  }
  await unmount(d);
  return image;
}

// ---------- Tests ----------

const merge = (parts: any[]) => {
  const counts: Record<string, number> = {};
  const samples: Record<string, string> = {};
  for (const p of parts) {
    for (const [k, n] of Object.entries(p.counts ?? {})) counts[k] = (counts[k] ?? 0) + (n as number);
    Object.assign(samples, p.samples);
  }
  const points = parts.flatMap((p) => p.points ?? []).sort((a: number, b: number) => a - b);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const sum = (k: string) => parts.reduce((n, p) => n + (p[k] ?? 0), 0);
  const reads = parts.flatMap((p) => p.reads ?? []).sort((a: number, b: number) => a - b);
  return { counts, samples, reads, total, failed: total ? 1 - (counts.ok ?? 0) / total : 0, p50: points[points.length >> 1] ?? null, p99: points[Math.floor(points.length * 0.99)] ?? null, sum };
};

async function pushed<T>(run: () => Promise<T>) {
  let peak = 0;
  let down = 0;
  let longest = 0;
  const sampler = setInterval(() => void (peak = Math.max(peak, memory())), 100);
  const watch = worker("watch");
  void (async () => {
    let since = 0;
    for await (const chunk of watch.stdout as any)
      for (const line of new TextDecoder().decode(chunk).trim().split("\n")) {
        const ok = line.includes('"ok":true');
        if (!ok) since ||= performance.now();
        else since = 0;
        down += ok ? 0 : 1;
        if (since) longest = Math.max(longest, performance.now() - since);
      }
  })().catch(() => {});
  const value = await run();
  clearInterval(sampler);
  watch.kill();
  await $`docker exec ${NET} pkill -f ${"worker.ts .* watch"}`.nothrow().quiet();
  return { value, peak, unanswered: down, silentMs: Math.round(longest) };
}

const LEVELS: Record<string, number[]> = {
  mix: [25, 100, 1000, 5000, 10_000, 20_000, 40_000],
  live: [1000, 5000, 10_000, 20_000, 40_000],
  heavy: [10, 50, 100, 200, 500],
  fill: [50],
  search: [1, 8, 40, 200, 1000, 4000, 8000], // over VECTORS vectors
  grow: [4],
};
// LEVELS="mix=1000,2000 live=100" tries other levels.
for (const part of (process.env.LEVELS ?? "").split(" ").filter(Boolean)) {
  const [name, list] = part.split("=");
  LEVELS[name!] = list!.split(",").map(Number);
}

const record = (row: object) => {
  log(row);
  appendFileSync(join(WORK, "results.jsonl"), JSON.stringify({ kind: LABEL, ...row }) + "\n");
};

/** One vector search: how long it takes, and the most memory the server used meanwhile. */
async function one() {
  const r = await pushed(() => result(worker("search", 1, 0.001, 1)));
  const s = await state();
  return { ms: r.value.points[0] ?? null, memoryMb: r.peak, running: s.running, oom: s.oom, counts: r.value.counts };
}

async function test(name: string, image: string) {
  const copy = join(WORK, `${kind}-${name}.img`);
  await $`cp --sparse=always ${image} ${copy}`;
  const d = await mount(copy);
  const ids = `/out/ids-${name}`;
  rmSync(join(out, `ids-${name}`), { force: true });
  try {
    const started = await boot(d);
    if (started === null) return log(name, "didn't start");
    log(name, "started in", Math.round(started), "ms; memory", memory(), "MB");
    if (name === "search") {
      const r = await pushed(async () => merge(await Promise.all(Array.from({ length: LOADERS }, (_, w) => result(worker("vectors", w * 20, Math.ceil(VECTORS / LOADERS / 20), LOADERS * 20, ids))))));
      record({ test: "vectors", added: (r.value.counts.ok ?? 0) * 20, perSecond: Math.round(((r.value.counts.ok ?? 0) * 20) / (r.value.sum("seconds") / LOADERS)), memoryMb: r.peak, disk: await used(d), counts: r.value.counts });
      record({ test: "first search", ...(await one()) });
    }
    for (const level of LEVELS[name]!) {
      const loaders = level < LOADERS ? 1 : LOADERS;
      const each = Math.ceil(level / loaders);
      const from = Date.now() + 2000 + level * 1.0;
      const before = Number(/usage_usec (\d+)/.exec(cgroup("cpu.stat"))?.[1] ?? 0);
      const t = performance.now();
      const r = await pushed(async () =>
        merge(await Promise.all(Array.from({ length: loaders }, (_, w) => result(name === "live" ? worker("live", each, 10, w, from) : name === "search" ? worker("search", each, 6, w) : name === "grow" ? worker("grow", w * 20, 1e6, loaders * 20, ids) : worker(name, each, name === "fill" ? FILL_SECONDS : 8, ids))))),
      );
      const cores = (Number(/usage_usec (\d+)/.exec(cgroup("cpu.stat"))?.[1] ?? 0) - before) / 1000 / (performance.now() - t);
      const s = await state();
      const v = r.value;
      const row = {
        test: name, level, ...s, memoryMb: r.peak, cores: s.running ? +cores.toFixed(2) : null, silentMs: r.silentMs, disk: await used(d),
        ...(name === "live"
          ? { open: v.sum("open"), cut: v.sum("cut"), current: v.sum("current"), asked: v.sum("asked") }
          : { perSecond: Math.round(((v.counts.ok ?? 0) * (name === "grow" ? 20 : 1)) / (name === "mix" || name === "heavy" ? 8 : Math.max(1, v.sum("seconds") / loaders))), open: v.sum("open"), failed: +(v.failed * 100).toFixed(1) }),
        p50: v.p50, p99: v.p99, counts: v.counts,
        ...(name === "search" && { readP50: v.reads[v.reads.length >> 1], readP99: v.reads[Math.floor(v.reads.length * 0.99)] }),
      };
      record(row);
      if (Object.keys(v.samples).length) log("  errors:", v.samples);
      if (!s.running || (name !== "live" && v.failed > 0.5) || (name === "live" && v.sum("open") < level / 2)) break;
      await Bun.sleep(1500);
    }
    if (name === "grow" && (await state()).running) record({ test: "first search", ...(await one()) });
    // Start it again on the same disk, and look for everything it said it had saved.
    const s = await state();
    await Bun.write(join(WORK, `${LABEL}-${name}.server.log`), (await $`docker logs --tail 200 ${NAME} 2>&1`.nothrow().quiet()).stdout);
    if (s.running) await $`docker kill ${NAME}`.nothrow().quiet();
    const back = await boot(d, VERIFY_MEMORY);
    if (back === null) return log(name, "DIDN'T START AGAIN:", (await $`docker logs --tail 8 ${NAME} 2>&1`.nothrow().quiet()).stdout.toString().slice(-900));
    const kept = existsSync(join(out, `ids-${name}`)) ? await result(worker("verify", ids)) : null;
    if (name === "grow") record({ test: "first search after a restart", ...(await one()) });
    // On a full disk the check above can't write, so look in the database itself.
    let inFile = {};
    if (kept?.answered && kept.counts.ok !== kept.checked && kind !== "convex") {
      await $`docker kill ${NAME}`.nothrow().quiet();
      const look = join(WORK, `look-${kind}`);
      rmSync(look, { recursive: true, force: true });
      mkdirSync(look);
      await $`sh -c ${`cp ${d.path}/db.sqlite* ${look}/`}`;
      const db = new Database(join(look, "db.sqlite"));
      const has = db.query("SELECT length(doc) AS n FROM documents WHERE id = ?");
      const all = readFileSync(join(out, `ids-${name}`), "utf8").split("\n").filter(Boolean);
      const found = all.filter((x) => ((has.get(x) as { n: number } | null)?.n ?? 0) > 20_000).length;
      inFile = { lookedFor: all.length, found, integrity: Object.values(db.query("PRAGMA integrity_check").get() as object)[0] };
      db.close();
      rmSync(look, { recursive: true, force: true });
    }
    const row = { test: name, ...inFile, restartMs: Math.round(back), disk: await used(d), ...(kept && { answered: kept.answered, checked: kept.checked, counts: kept.counts }) };
    log("  after a restart:", row, kept?.samples ?? "");
    appendFileSync(join(WORK, "results.jsonl"), JSON.stringify({ kind: LABEL, after: true, ...row }) + "\n");
  } finally {
    await $`docker rm -f ${NAME}`.nothrow().quiet();
    await unmount(d);
    rmSync(copy, { force: true });
  }
}

await $`docker rm -f ${NAME} ${NET}`.nothrow().quiet();
await $`docker run -d --name ${NET} --network none --init --cpuset-cpus ${LOAD_CPUS} --sysctl net.ipv4.ip_local_port_range=${"1024 65000"} --sysctl net.ipv4.tcp_tw_reuse=1 --ulimit nofile=200000:200000 --user ${`${process.getuid!()}:${process.getgid!()}`} -v ${here}:/limits:ro -v ${out}:/out oven/bun:1.5.0 sleep infinity`.quiet();
try {
  const image = await template();
  for (const name of tests) await test(name, image);
} finally {
  await $`docker rm -f ${NAME} ${NET}`.nothrow().quiet();
}

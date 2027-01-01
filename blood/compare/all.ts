// Runs the comparisons with onebase that say yes or no, a few at a time, and shows what a failed one said. The measurements, the
// stress tests in limits/ and what needs a download or its own setup aren't among them.
//   bun compare/all.ts [names]     only those whose name starts with one of them
// BLOOD_SERVER and ONEBASE_SERVER: the programs, or ./onebase_blood and ../dist/onebase. COMPARE_PG: a Postgres server with
// pgvector, as postgres://user:password@host:port; without it, what needs one is left out. JOBS: how many run at a time.
import { SQL } from "bun";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

const blood = join(import.meta.dir, ".."), only = process.argv.slice(2), postgres = process.env.COMPARE_PG?.replace(/\/$/, "");
const servers = { BLOOD_SERVER: resolve(process.env.BLOOD_SERVER ?? join(blood, "onebase_blood")), ONEBASE_SERVER: resolve(process.env.ONEBASE_SERVER ?? join(blood, "../dist/onebase")) };
for (const [name, file] of Object.entries(servers)) if (!existsSync(file)) throw new Error(`${name}: there's no ${file}.`);

type Check = { name: string; app?: string; args?: string[]; env?: Record<string, string>; /** On Postgres: a database for each server, or one for both. */ db?: "each" | "shared"; /** Without onebase beside it. */ alone?: true };
const CHECKS: Check[] = [
  // These take the longest.
  { name: "signin", app: "signin" },
  { name: "signin", app: "signin", db: "each" },
  { name: "deploy", app: "deploy/one", args: ["waiting"] },
  { name: "postgres", app: "postgres", db: "each" },
  { name: "check", app: "onebase" },
  { name: "deltas", app: "deltas" },
  { name: "features", app: "features" },
  { name: "platform", app: "platform" },
  { name: "writes", app: "writes" },
  { name: "calls", app: "calls" },
  { name: "intl", app: "intl" },
  { name: "temporal", app: "temporal" },
  { name: "http", app: "platform" },
  { name: "doors", app: "platform" },
  { name: "streams", app: "cache", alone: true },
  { name: "cache", app: "cache", alone: true },
  { name: "undo", app: "kinds", alone: true, env: { CALLS: "8000", DEPLOYS: "1" } },
  { name: "ranges", app: "ranges", alone: true },
  { name: "ranges", app: "ranges", args: ["deploys"], alone: true, env: { SEED: "2", WRITES: "80", DEPLOYS: "1" } },
  { name: "deploy", app: "deploy/one", args: ["editing"] },
  { name: "deploy", app: "deploy/one", args: ["answers"] },
  { name: "deltas", app: "deltas", db: "each", env: { SEED: "2", STEPS: "200" } },
  { name: "features", app: "features", db: "each" },
  { name: "platform", app: "platform", db: "each" },
  { name: "writes", app: "writes", db: "each", env: { SHORT: "1" } },
  { name: "undo", app: "kinds", db: "each", alone: true, env: { CALLS: "4000", DEPLOYS: "1" } },
  { name: "ranges", app: "ranges", db: "each", alone: true, env: { SEED: "3", WRITES: "60" } },
  { name: "twice", app: "twice", db: "each" },
  { name: "pauses", app: "twice", db: "each", alone: true },
  { name: "deploy", app: "deploy/one", db: "shared", args: ["shared"] },
  { name: "stopping", app: "stopping" },
  { name: "stopping", app: "stopping", db: "each" },
  { name: "options", app: "options" },
  { name: "options", app: "options", db: "each" },
  { name: "serve" },
  { name: "serve", db: "shared" },
  { name: "heavy" },
  { name: "heavy", db: "each" },
  { name: "groups", app: "groups" },
  { name: "groups", app: "groups", db: "each" },
  { name: "groups", app: "groups", db: "shared", args: ["shared"] },
];
const chosen = CHECKS.map((c, i) => ({ ...c, port: 21_000 + i * 50, title: [c.name, ...(c.args ?? []), ...(c.db && c.name !== "postgres" ? ["postgres"] : [])].join("-") }))
  .filter((c) => (postgres || !c.db) && (!only.length || only.some((name) => c.title.startsWith(name))));
if (!chosen.length) throw new Error(`None of them is called ${only.join(" or ")}${postgres ? "" : ", or it needs COMPARE_PG"}.`);
const jobs = Number(process.env.JOBS ?? Math.max(1, Math.floor(availableParallelism() / 2)));
const work = mkdtempSync(join(tmpdir(), "onebase-compare-")), bundle = (app: string) => join(work, `${app.replace("/", "-")}.js`);
const failed: string[] = [];

async function database(name: string) {
  const sql = new SQL(`${postgres}/postgres`, { max: 1 });
  await sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await sql.unsafe(`CREATE DATABASE ${name}`);
  await sql.end();
}

async function run(c: (typeof chosen)[number]) {
  const from = Date.now(), db = `compare_${c.name}`;
  if (c.db === "each") for (const which of ["onebase", "blood", ...(c.name === "twice" ? ["mixed"] : [])]) await database(`${db}_${which}`);
  if (c.db === "shared") await database(db);
  const env = {
    ...process.env, ...servers, QUIET: "1", COMPARE_PORT: String(c.port), ...(c.app && { BLOOD_APP: bundle(c.app) }), BLOOD_APP_NEXT: bundle("platform-next"), BLOOD_APP_WRONG: bundle("platform-wrong"),
    ...(c.db && { COMPARE_DB: `${postgres}/${db}${c.db === "each" ? "_WHICH" : ""}` }), ...(c.alone && { ONEBASE_SERVER: "" }), ...c.env,
  };
  const proc = Bun.spawn(["bun", join(import.meta.dir, `${c.name}.ts`), ...(c.args ?? [])], { cwd: blood, env, stdout: "pipe", stderr: "pipe" });
  let late = false;
  const timer = setTimeout(() => (late = true, proc.kill()), 300_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const fine = proc.exitCode === 0, lines = out.trim().split("\n");
  if (!fine) failed.push(c.title);
  console.log(`${fine ? "ok " : "BAD"} ${c.title} (${Math.round((Date.now() - from) / 1000)} s): ${late ? "not done after five minutes" : lines.at(-1)!.trim().slice(0, 200)}`);
  if (!fine) console.log([...lines.slice(-80), ...err.trim().split("\n").slice(-150)].map((l) => `      ${l.slice(0, 600)}`).join("\n"));
}

try {
  const apps = new Set(chosen.flatMap((c) => (c.app === "platform" ? ["platform", "platform-next", "platform-wrong"] : c.app ? [c.app] : [])));
  await Promise.all([...apps].map((app) => $`bun js/build.ts compare/${app} ${bundle(app)}`.cwd(blood).quiet()));
  const left = [...chosen];
  await Promise.all(Array.from({ length: jobs }, async () => { for (let c; (c = left.shift()); ) await run(c); }));
} finally {
  rmSync(work, { recursive: true });
}
console.log(failed.length ? `${failed.length} of ${chosen.length} failed: ${failed.join(", ")}` : `All ${chosen.length} are fine.`);
process.exit(failed.length ? 1 : 0);

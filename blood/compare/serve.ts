// `onebase serve --blood`: one functions folder and one data folder, served by onebase and by this server in turn. Then its backups, and
// `onebase dev --blood`.
//   bun compare/serve.ts     COMPARE_DB: a Postgres database for both, instead of SQLite
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fakeS3 } from "../../tests/fake-s3";
import { call } from "./servers";

const onebase = resolve(process.env.ONEBASE_SERVER || join(import.meta.dir, "../../dist/onebase")), bare = resolve(process.env.BLOOD_SERVER || join(import.meta.dir, "../onebase_blood"));
const port = Number(process.env.COMPARE_PORT ?? 5690), url = `http://127.0.0.1:${port}`, postgres = process.env.COMPARE_DB;
const work = mkdtempSync(join(tmpdir(), "compare-serve-")), app = join(work, "app"), data = join(work, "data"), bin = join(work, "bin");
const failed: string[] = [];
const same = (what: string, is: unknown, should: unknown) => {
  const fine = JSON.stringify(is) === JSON.stringify(should);
  if (!fine) failed.push(`${what}: ${JSON.stringify(is)}, not ${JSON.stringify(should)}`);
  if (!fine || !process.env.QUIET) console.log(`${fine ? "ok  " : "BAD "} ${what}`);
};

/** The app says which version it is, and what a stored variable was when it loaded. */
const write = (version: number) =>
  Bun.write(join(app, "onebase/notes.ts"), `
import { action, mutation, query } from "onebase/server";
import { v } from "onebase/values";
const stored = process.env.STORED ?? "not set";
export const add = mutation({ args: { text: v.string() }, handler: async (ctx, { text }) => void (await ctx.db.insert("notes", { text })) });
export const all = query({ args: {}, handler: async (ctx) => ({ version: ${version}, stored, notes: (await ctx.db.query("notes").withIndex("by_text").collect()).map((n: any) => n.text) }) });
export const put = action({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.storage.store(new Blob([text])) });
export const breaks = query({ args: {}, handler: async () => { throw new Error("what went wrong"); } });
export const rests = action({ args: { ms: v.number() }, handler: (_, { ms }) => new Promise<void>((resolve) => setTimeout(resolve, ms)) });
export const get = action({ args: { id: v.string() }, handler: async (ctx, { id }) => (await ctx.storage.get(id as any))?.text() ?? null });
`);
await Bun.write(join(app, "onebase/schema.ts"), `
import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";
export default defineSchema({ notes: defineTable({ text: v.string() }).index("by_text", ["text"]) });
`);
await Bun.write(join(app, "public/index.html"), "the frontend");
await write(1);

// As people have them: the programs next to each other, the second one with an empty app inside.
mkdirSync(bin);
mkdirSync(join(work, "empty"));
cpSync(onebase, join(bin, "onebase"));
const built = Bun.spawnSync(["bun", join(import.meta.dir, "../js/build.ts"), join(work, "empty"), join(bin, "onebase_blood"), bare]);
if (built.exitCode) throw new Error(built.stderr.toString());

const { ONEBASE_BLOOD: _blood, ONEBASE_DB: _db, ONEBASE_DATA: _data, DATABASE_URL: _url, ...env } = process.env;
const cli = (...args: string[]) => {
  const ran = Bun.spawnSync([join(bin, "onebase"), ...args, "--url", url], { cwd: app, env: { ...env, ONEBASE_DEPLOY_KEY: readFileSync(join(data, "admin.key"), "utf8").trim() } });
  if (ran.exitCode) throw new Error(`${args.join(" ")}: ${ran.stderr}${ran.stdout}`);
};
async function served(name: string, flags: string[], fn: (proc: Bun.Subprocess) => Promise<void>) {
  const proc = Bun.spawn([join(bin, "onebase"), "serve", "--port", String(port), "--data", data, ...(postgres ? ["--db", postgres] : []), ...flags], { cwd: app, env, stdout: "ignore", stderr: "pipe" });
  const said = new Response(proc.stderr).text();
  process.once("exit", () => proc.kill());
  for (const until = Date.now() + 15_000; !(await fetch(`${url}/api/health`).then((r) => r.ok, () => false)); await Bun.sleep(10)) {
    if (Date.now() > until || proc.exitCode !== null) throw new Error(`${name} didn't start: ${proc.exitCode === null ? "" : await said}`);
  }
  same(`${name}: it's the program it should be`, (await Bun.file(`/proc/${proc.pid}/comm`).text()).trim(), flags.includes("--blood") ? "onebase_blood" : "onebase");
  await fn(proc);
  proc.kill();
  same(`${name}: it ends well`, await proc.exited, 0);
}
const all = () => call(url, "notes:all"), add = (text: string) => call(url, "notes:add", { text }), read = (id: string) => call(url, "notes:get", { id });

let first = "", second = "";
await served("onebase", [], async () => {
  await add("a");
  first = await call(url, "notes:put", { text: "kept by onebase" });
  cli("env", "set", "STORED=yes");
});
await served("Blood", ["--blood"], async () => {
  await add("b");
  second = await call(url, "notes:put", { text: "kept by Blood" });
  same("Blood has the documents, variables and files", [await all(), await read(first), await read(second)], [{ version: 1, stored: "yes", notes: ["a", "b"] }, "kept by onebase", "kept by Blood"]);
  same("the frontend", await (await fetch(url)).text(), "the frontend");
  await write(2);
  cli("deploy");
  same("a deploy", (await all()).version, 2);
});
await write(3);
await served("Blood again", ["--blood"], async () => same("what was pushed comes before the folder", (await all()).version, 2));
await served("Blood without deploys", ["--blood", "--no-deploy"], async () => same("the folder", [await all(), await read(first)], [{ version: 3, stored: "yes", notes: ["a", "b"] }, "kept by onebase"]));
await served("onebase again", [], async () => {
  await add("c");
  same("onebase has all of it", [await all(), await read(second)], [{ version: 2, stored: "yes", notes: ["a", "b", "c"] }, "kept by Blood"]);
});

const until = async (fn: () => unknown, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await fn()) return true;
  return false;
};
if (!postgres) {
  let hold = false;
  const held = Promise.withResolvers<void>();
  // Whoever deletes an old snapshot has made its copy already, and still has it.
  const s3 = fakeS3({ onDelete: () => (hold ? (held.resolve(), new Promise<Response>(() => {})) : undefined) });
  const snapshots = () => [...s3.objects.keys()].filter((k) => k.startsWith("mine/db/")).length, copies = () => readdirSync(data).filter((f) => f.includes("snapshot"));
  await served("Blood with backups", ["--blood", "--backup", s3.url("mine"), "--backup-every", "2s", "--backup-keep", "1", "--backup-keep-daily", "0"], async () => {
    let writing = true, n = 0;
    const writes = Promise.all(Array.from({ length: 8 }, async () => { while (writing) await add(`while it's backed up ${n++}`), await Bun.sleep(5); }));
    const seen = new Set<string>();
    await until(() => (s3.objects.forEach((_, k) => k.startsWith("mine/db/") && seen.add(k)), seen.size > 1));
    writing = false;
    await writes;
    const { notes } = await all();
    same("it makes one after another, while others write", [seen.size > 1, n > 100, notes.length], [true, true, n + 3]);
    await until(() => !copies().length && snapshots() === 1);
    same("only the newest is kept, and no copy of the database", [snapshots(), copies()], [1, []]);
    same("files too", [...s3.objects.keys()].filter((k) => k.startsWith("mine/files/")).length, 2);
    // The next one has everything.
    const last = [...s3.objects.keys()].filter((k) => k.startsWith("mine/db/"))[0];
    await until(() => ![...s3.objects.keys()].includes(last!) && snapshots() === 1);
    const there = join(work, "restored"), ran = Bun.spawn([join(bin, "onebase"), "restore", "--backup", s3.url("mine"), "--data", there], { cwd: work, env, stdout: "ignore", stderr: "inherit" });
    same("one can be restored", await ran.exited, 0);
    const db = new Database(join(there, "db.sqlite"));
    same("...with everything in it", [(db.query("SELECT count(*) AS n FROM documents WHERE tbl = 'notes'").get() as any).n, db.query("PRAGMA integrity_check").get(), readdirSync(join(there, "files")).length], [n + 3, { integrity_check: "ok" }, 2]);
    db.close();
    hold = true;
    await held.promise;
    same("a copy is there while a backup runs", copies().length, 1);
  });
  same("stopping gives that backup up, and its copy", copies(), []);
  s3.stop();
}

/** Under `onebase dev` the folder counts, not what was pushed. */
if (!postgres) {
  // A new server: no app yet, and no folder for the data either.
  const there = join(work, "new/data"), proc = Bun.spawn([join(bin, "onebase"), "serve", "--blood", "--port", String(port), "--data", there], { cwd: join(work, "empty"), env, stdout: "ignore", stderr: "ignore" });
  process.once("exit", () => proc.kill());
  for (const until = Date.now() + 10_000; Date.now() < until && proc.exitCode === null && !(await fetch(`${url}/api/health`).then((r) => r.ok, () => false)); ) await Bun.sleep(10);
  same("a new server makes its data folder", [proc.exitCode, existsSync(join(there, "db.sqlite"))], [null, true]);
  proc.kill();
  await proc.exited;
}

const dev = Bun.spawn([join(bin, "onebase"), "dev", "--blood", "--port", String(port), "--data", data, ...(postgres ? ["--db", postgres] : [])], { cwd: app, env, stdout: "pipe", stderr: "inherit" });
process.once("exit", () => dev.kill());
const said = new Response(dev.stdout).text();
const version = (n: number) => until(async () => (await all().catch(() => null))?.version === n);
same("dev runs the folder", await version(3), true);
same("...on Blood", (await (await fetch(`${url}/_admin`)).text()).includes("<html"), true);
same("...and says what went wrong", await call(url, "notes:breaks").catch((e: Error) => e.message), "what went wrong");
const waits = call(url, "notes:rests", { ms: 8000 }).then(() => "ended", () => "cut off");
await Bun.sleep(100);
const saved = Date.now();
await write(4);
same("...restarts when a file is saved", await version(4), true);
same("...without waiting for long", [await waits, Date.now() - saved < 4000], ["cut off", true]);
dev.kill();
await dev.exited;
same("...and ends with it", await until(() => fetch(url).then(() => false, () => true)), true);
const told = await said;
same("...having shown where the dashboard is", new RegExp(`dashboard +http://localhost:${port}/_admin#key=.+`).test(told), true);
if (failed.length) console.log(told);

same("the database is where it should be", existsSync(join(data, "db.sqlite")), !postgres);
rmSync(work, { recursive: true, force: true });
console.log(failed.length ? `not fine:\n  ${failed.join("\n  ")}` : "all fine");
process.exit(failed.length ? 1 : 0);

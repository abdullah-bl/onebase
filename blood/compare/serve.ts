// `onebase serve --blood`: one functions folder and one data folder, served by onebase and by this server in turn.
//   bun compare/serve.ts     COMPARE_DB: a Postgres database for both, instead of SQLite
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
async function served(name: string, flags: string[], fn: () => Promise<void>) {
  const proc = Bun.spawn([join(bin, "onebase"), "serve", "--port", String(port), "--data", data, ...(postgres ? ["--db", postgres] : []), ...flags], { cwd: app, env, stdout: "ignore", stderr: "pipe" });
  const said = new Response(proc.stderr).text();
  process.once("exit", () => proc.kill());
  for (const until = Date.now() + 15_000; !(await fetch(`${url}/api/health`).then((r) => r.ok, () => false)); await Bun.sleep(10)) {
    if (Date.now() > until || proc.exitCode !== null) throw new Error(`${name} didn't start: ${proc.exitCode === null ? "" : await said}`);
  }
  same(`${name}: it's the program it should be`, (await Bun.file(`/proc/${proc.pid}/comm`).text()).trim(), flags.includes("--blood") ? "onebase_blood" : "onebase");
  await fn();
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
same("the database is where it should be", existsSync(join(data, "db.sqlite")), !postgres);
rmSync(work, { recursive: true, force: true });
console.log(failed.length ? `not fine:\n  ${failed.join("\n  ")}` : "all fine");
process.exit(failed.length ? 1 : 0);

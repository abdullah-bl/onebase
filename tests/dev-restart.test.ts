// `onebase dev` restarts at every saved file: what's running then, and how long it holds up the new code.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "onebase-dev-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const code = (version: string) => `
import { action, mutation, query } from "onebase/server";
import { appendFileSync } from "node:fs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const version = query({ args: {}, handler: async () => "${version}" });
export const count = query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).length });
export const wait = action({ handler: async (ctx, { ms }) => { appendFileSync("started.txt", "${version} "); await sleep(ms); return "${version}"; } });
export const later = mutation({ handler: async (ctx, { ms }) => { await ctx.scheduler.runAfter(0, "app:wait", { ms }); } });
export const save = mutation({ handler: async (ctx, { ms }) => {
  await ctx.db.insert("notes", {});
  appendFileSync("started.txt", "${version} ");
  await sleep(ms);
  await ctx.db.insert("notes", {});
  return "${version}";
} });
`;

async function run(command: "dev" | "serve") {
  const dir = mkdtempSync(join(root, "project-"));
  mkdirSync(join(dir, "onebase"));
  // The project's own "onebase", as an installed package would be.
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(join(import.meta.dir, ".."), join(dir, "node_modules/onebase"));
  const save = (version: string) => writeFileSync(join(dir, "onebase/app.ts"), code(version));
  save("1");
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const log = Bun.file(join(dir, "log.txt"));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), command, "--port", String(port), "--host", "127.0.0.1", "--data", join(dir, "data")], { cwd: dir, stdout: log, stderr: log });
  const call = (kind: string, name: string, args = {}) =>
    fetch(`http://127.0.0.1:${port}/api/${kind}`, { method: "POST", body: JSON.stringify({ path: `app:${name}`, args }) }).then(
      async (r) => ((await r.json()) as any).value,
      () => "no answer",
    );
  const until = async (what: () => Promise<boolean>) => {
    for (const from = Date.now(); !(await what()); await Bun.sleep(10)) {
      if (Date.now() - from > 20_000) throw new Error(`Timed out: ${await log.text()}`);
    }
  };
  const serves = (version: string) => until(async () => (await call("query", "version")) === version);
  /** The versions whose `wait` or `save` has started. */
  const started = async () => (await Bun.file(join(dir, "started.txt")).text().catch(() => "")).trim();
  // Its last line, too: until it has started all the way, a signal ends it on the spot.
  await until(async () => (await log.text()).includes("dashboard "));
  await serves("1");
  return { proc, save, call, serves, started, until, log: () => log.text(), stop: async () => (proc.kill(), await proc.exited) };
}

test("dev: a saved file doesn't wait for an action to end, and a scheduled one runs again", async () => {
  const dev = await run("dev");
  try {
    const cut = dev.call("action", "wait", { ms: 60_000 });
    await dev.call("mutation", "later", { ms: 60_000 });
    await dev.until(async () => (await dev.started()) === "1 1");
    dev.save("2");
    await dev.serves("2");
    expect(await cut).toBe("no answer");
    expect(await dev.log()).toContain("Shutting down with 2 call(s) still running after 250ms.");
    await dev.until(async () => (await dev.started()) === "1 1 2");
  } finally {
    await dev.stop();
  }
}, 40_000);

test("dev: a saved file waits for a mutation to end", async () => {
  const dev = await run("dev");
  try {
    const saved = dev.call("mutation", "save", { ms: 1500 });
    await dev.until(async () => (await dev.started()) === "1");
    dev.save("2");
    expect(await saved).toBe("1");
    await dev.serves("2");
    expect(await dev.call("query", "count")).toBe(2);
    expect(await dev.log()).not.toContain("still running");
  } finally {
    await dev.stop();
  }
}, 40_000);

test("dev: saving again during a restart starts one server, with the newest code", async () => {
  const dev = await run("dev");
  try {
    void dev.call("action", "wait", { ms: 60_000 });
    await dev.until(async () => (await dev.started()) === "1");
    for (const version of ["2", "3", "4"]) {
      dev.save(version);
      await Bun.sleep(200); // past the 150 ms a save waits for the next, within the action's 250 ms
    }
    await dev.serves("4");
    await Bun.sleep(500);
    expect(await dev.call("query", "version")).toBe("4");
    expect(await dev.log()).not.toContain("Failed to start server");
  } finally {
    await dev.stop();
  }
}, 40_000);

test("serve: SIGTERM still gives an action time to end", async () => {
  const server = await run("serve");
  const done = server.call("action", "wait", { ms: 1500 });
  await server.until(async () => (await server.started()) === "1");
  await server.stop();
  expect(await done).toBe("1");
}, 40_000);

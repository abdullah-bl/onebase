// The prebuilt binary, compiled with the same flags as a release (the `compile` script).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver } from "../src/engine/driver";
import { fakeS3 } from "./fake-s3";

const root = mkdtempSync(join(tmpdir(), "onebase-binary-"));
const binary = join(root, "onebase-bin");

beforeAll(async () => {
  const build = Bun.spawn([process.execPath, "run", "compile", "--outfile", binary], { cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe" });
  const errors = await new Response(build.stderr).text();
  if ((await build.exited) !== 0) throw new Error(errors);
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("serves functions that import npm packages, resolved through their package.json", async () => {
  const dir = join(root, "project");
  // No index.js, so only the package.json says where the code is. Without
  // --compile-autoload-package-json a compiled binary doesn't read it: "Cannot find package".
  const packages = {
    "with-exports": { exports: { ".": "./lib/entry.mjs" } },
    "with-main": { main: "./lib/entry.mjs" },
  };
  for (const [name, fields] of Object.entries(packages)) {
    mkdirSync(join(dir, "node_modules", name, "lib"), { recursive: true });
    writeFileSync(join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0", ...fields }));
    writeFileSync(join(dir, "node_modules", name, "lib/entry.mjs"), `export const name = ${JSON.stringify(name)};\n`);
  }
  mkdirSync(join(dir, "onebase"));
  writeFileSync(
    join(dir, "onebase/packages.ts"),
    `import { action, query } from "onebase/server";
import { name as a } from "with-exports";
import { name as b } from "with-main";
export const get = query({ args: {}, handler: () => [a, b] });
export const run = action({ args: {}, handler: async () => [a, b] });
`,
  );

  const server = Bun.spawn([binary, "serve", "--port", "0", "--host", "127.0.0.1", "--data", join(root, "data")], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  try {
    let log = "";
    const decoder = new TextDecoder();
    for await (const chunk of server.stdout) {
      log += decoder.decode(chunk);
      if (/http:\/\/[\w.]+:\d+/.test(log)) break;
    }
    const url = /http:\/\/[\w.]+:\d+/.exec(log)?.[0];
    if (!url) throw new Error(`The binary didn't start: ${await new Response(server.stderr).text()}`);
    // An action runs on a worker thread, which loads the project (and its packages) again.
    for (const [kind, path] of [["query", "packages:get"], ["action", "packages:run"]]) {
      const res = await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, args: {} }) });
      expect(await res.json()).toEqual({ status: "success", value: ["with-exports", "with-main"] });
    }
  } finally {
    server.kill();
    await server.exited;
  }
}, 30_000);

test("copies the database for a backup on a thread, as from source", async () => {
  const data = join(root, "backup-data");
  await new SqliteDriver(join(data, "db.sqlite")).close();
  const s3 = fakeS3();
  try {
    const backup = Bun.spawn([binary, "backup", "--data", data, "--backup", s3.url("binary")], { stdout: "pipe", stderr: "pipe" });
    const [said, complaints] = await Promise.all([new Response(backup.stdout).text(), new Response(backup.stderr).text()]);
    expect(complaints).toBe(""); // it would say so if it had to do it on the main thread
    expect(said).toStartWith("Uploaded binary/db/onebase-");
    expect(s3.objects.size).toBe(1);
    expect(await backup.exited).toBe(0);
  } finally {
    s3.stop();
  }
}, 30_000);

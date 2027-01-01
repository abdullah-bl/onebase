// `onebase serve --blood`: how its options reach the program. The program itself is tested in blood/compare.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bloodCommand, bloodProgram, type BloodOptions } from "../src/blood";

const work = mkdtempSync(join(tmpdir(), "onebase-blood-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const base: BloodOptions = { dir: null, public: null, data: "/data", db: "/data/db.sqlite", port: 8090, host: "0.0.0.0", hops: false, dashboard: true, deploys: true, dev: false };

test("the options become arguments and variables, and the app keeps its own", () => {
  const plain = bloodCommand(base, null, { MINE: "1", GONE: undefined });
  expect(plain.args).toEqual(["8090", "", "0.0.0.0"]);
  expect(plain.env).toEqual({ MINE: "1", ONEBASE_DATA: "/data", ONEBASE_DB: "/data/db.sqlite" });

  const db = "postgres://user:secret@db/app";
  const all = bloodCommand({ ...base, db, public: "pub", siteUrl: "https://a.example", files: "s3://b/c", rateLimit: "10/s", hops: 2, maxUpload: "5mb", adminHost: "admin.example", dashboard: false, deploys: false, cors: "https://b.example", dev: true }, "/data/blood/app.js", {});
  expect(all.args).toEqual(["8090", "", "0.0.0.0", resolve("pub")]);
  expect(all.args.join(" ")).not.toContain("secret"); // others can read a program's arguments
  expect(all.env).toEqual({
    ONEBASE_APP: "/data/blood/app.js", ONEBASE_DATA: "/data", ONEBASE_DB: db, ONEBASE_SITE_URL: "https://a.example", ONEBASE_FILES: "s3://b/c", ONEBASE_RATE_LIMIT: "10/s",
    ONEBASE_TRUST_PROXY: "2", ONEBASE_MAX_UPLOAD: "5mb", ONEBASE_ADMIN_HOST: "admin.example", ONEBASE_DASHBOARD: "off", ONEBASE_DEPLOY: "off",
    ONEBASE_CORS: "https://b.example", ONEBASE_DEV: "1",
  });
  expect(bloodCommand({ ...base, bun: ["/bin/bun", "/src/cli.ts", "action-host"] }, null, { ONEBASE_BUN: "/elsewhere" }).env.ONEBASE_BUN).toBe("/bin/bun\n/src/cli.ts\naction-host");
  expect(bloodCommand(base, null, { ONEBASE_BUN: "/elsewhere" }).env.ONEBASE_BUN).toBeUndefined();
});

test("a flag wins over the variable it stands for", () => {
  // The options have it from the variable already, unless a flag says otherwise.
  expect(bloodCommand(base, null, { ONEBASE_DEPLOY: "on", ONEBASE_DEV: "1", ONEBASE_CORS: "*", ONEBASE_BACKUP: "s3://a/b", ONEBASE_APP: "/elsewhere", ONEBASE_DB: "other.sqlite" }).env).toEqual({ ONEBASE_DATA: "/data", ONEBASE_DB: "/data/db.sqlite" });
});

test("time limits are the program's to read, and backups are for this one to take", () => {
  const backup = { url: "s3://b/c", every: "15m", keep: 24, keepDaily: 7, command: ["/bin/bun", "/src/cli.ts"] };
  expect(bloodCommand({ ...base, backup }, null, { ONEBASE_QUERY_TIMEOUT: "30s" }).env).toEqual({
    ONEBASE_DATA: "/data", ONEBASE_DB: "/data/db.sqlite", ONEBASE_QUERY_TIMEOUT: "30s",
    ONEBASE_BACKUP: "s3://b/c", ONEBASE_BACKUP_EVERY: "15m", ONEBASE_BACKUP_KEEP: "24", ONEBASE_BACKUP_KEEP_DAILY: "7", ONEBASE_BACKUP_COMMAND: "/bin/bun\n/src/cli.ts",
  });
  expect(() => bloodCommand({ ...base, backup, db: "postgres://db/app" }, null, {})).toThrow("--backup works with the SQLite driver");
  expect(() => bloodCommand({ ...base, backup: { ...backup, url: "https://b/c" } }, null, {})).toThrow("s3://");
});

test("what that server doesn't have is refused, not left out", () => {
  expect(() => bloodCommand({ ...base, db: "libsql://x.turso.io" }, null, {})).toThrow("SQLite and Postgres only");
  expect(() => bloodCommand({ ...base, port: 0 }, null, {})).toThrow("--port");
});

test("the program: from $ONEBASE_BLOOD, beside onebase, or in $PATH", () => {
  const program = join(work, "onebase_blood"), nowhere = join(work, "nowhere");
  expect(() => bloodProgram({ PATH: nowhere }, nowhere)).toThrow("needs the program onebase_blood. Download it");
  expect(() => bloodProgram({ ONEBASE_BLOOD: nowhere }, work)).toThrow(`there's none at ${nowhere}`);
  writeFileSync(program, "#!/bin/sh\n", { mode: 0o644 });
  expect(() => bloodProgram({ PATH: "" }, work)).toThrow("chmod +x");
  chmodSync(program, 0o755);
  expect(bloodProgram({ PATH: "" }, work)).toBe(program);
  expect(bloodProgram({ PATH: work }, nowhere)).toBe(program);
  expect(bloodProgram({ ONEBASE_BLOOD: program, PATH: "" }, nowhere)).toBe(program);
});

// A program in its place says what it was given.
test.skipIf(process.platform !== "linux")("onebase serve --blood bundles the functions and becomes the program", async () => {
  const program = join(work, "says"), app = join(work, "app"), data = join(work, "data");
  writeFileSync(program, `#!/bin/sh\n[ "$1" = --help ] && echo "$HELP_SAYS" >&2 && exit 2\necho "pid $$ args $*"\necho "db $ONEBASE_DB from .env: $FROM_FILE"\n`, { mode: 0o755 });
  await Bun.write(join(app, "onebase/notes.ts"), `import { query } from "onebase/server";\nexport const hello = query({ args: {}, handler: async () => "hello from the app" });\n`);
  await Bun.write(join(app, ".env"), "FROM_FILE=yes\n");
  const { ONEBASE_DB: _db, DATABASE_URL: _url, ...env } = process.env;
  let says = "ONEBASE_APP is a file, ONEBASE_BACKUP";
  const run = (...more: string[]) => Bun.spawn([process.execPath, resolve("src/cli.ts"), "serve", "--blood", "--port", "4321", "--data", data, ...more], { cwd: app, env: { ...env, ONEBASE_BLOOD: program, HELP_SAYS: says }, stdout: "pipe", stderr: "pipe" });
  const ran = run();
  const out = await new Response(ran.stdout).text();
  expect(await ran.exited).toBe(0);
  expect(out).toBe(`pid ${ran.pid} args 4321  0.0.0.0\ndb ${join(data, "db.sqlite")} from .env: yes\n`);
  expect(readFileSync(join(data, "blood/app.js"), "utf8")).toContain("hello from the app");

  const refused = run("--backup", "s3://a/b", "--db", "postgres://127.0.0.1:1/none");
  expect(await new Response(refused.stderr).text()).toContain("--backup works with the SQLite driver");
  expect(await refused.exited).toBe(1);

  says = "Usage: an older one";
  const old = run();
  expect(await new Response(old.stderr).text()).toContain("it's from an older release");
  expect(await old.exited).toBe(1);
});

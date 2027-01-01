#!/usr/bin/env bun
// onebase command line. Also the entry point of the single-file binary.

import { existsSync, mkdirSync, readdirSync, statSync, watch, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { directoryAssets, embeddedAssets, startApp, VERSION } from "./app";
import { backupNow, listBackups, restore } from "./backup";
import { serveBlood } from "./blood";
import { codegen } from "./codegen";
import { deploy } from "./deploy";
import { upgrade } from "./upgrade";
import { shouldCheckForUpdates } from "./update-check";
import { doctor, printFindings } from "./doctor";
import { SqliteDriver } from "./engine/driver";
import { LocalBlobs } from "./engine/files";
import { parseRateLimit, parseSize } from "./engine/http";
import { CALL_LIMIT_ENV } from "./engine/limits";
import type { AuthConfig } from "./engine/jwt";
import { consoleLogger, type Modules } from "./engine/runtime";
import { loadEnv, withoutBunEnv } from "./env";
import { envCommand } from "./env-command";
import { loadProject, projectEntry, type Project } from "./project";
import type { ComponentsDefinition } from "./components";
import type { SchemaDefinition } from "./schema";
import type { Crons, HttpRouter } from "./server";

/** A project compiled into the binary by `onebase build`. */
export type EmbeddedProject = {
  /** Imports the project's code: called once the database is open, so stored environment variables are set first. */
  load: () => Promise<{
    schema: SchemaDefinition<any> | null;
    modules: Modules;
    http: HttpRouter | null;
    authConfig: AuthConfig | null;
    crons: Crons | null;
    components: ComponentsDefinition | null;
  }>;
  publicFiles: Record<string, string>;
  /** The binary's action worker program (its path inside the binary), which has the same project built in. */
  actionWorkerEntry?: string;
};

const HELP = `onebase v${VERSION}: a lightweight, Convex-style reactive backend

Usage:
  onebase serve    Run the server
  onebase dev      Run the server, regenerate types and restart on changes
  onebase deploy   Push functions (and ./public) to a running server, with no restart
  onebase env      Set, list and remove a running server's environment variables (onebase env help)
  onebase upgrade  Replace this binary with the latest release (or: upgrade 0.3.0; --check to only look)
  onebase codegen  Write <dir>/_generated (typed api, server, dataModel)
  onebase doctor   Check schema and functions for common mistakes
  onebase build    Compile functions + frontend into one executable (from source)
  onebase backup   Take one SQLite snapshot to --backup now
  onebase backups  List snapshots in --backup
  onebase restore  Restore the newest snapshot (or --at <time>) into --data
  onebase vacuum   Shrink the SQLite file to the data it holds (stop the server first)

Options (each $NAME can also come from a .env file):
  --dir <path>      Functions directory (default: ./onebase, or $ONEBASE_DIR; a ported ./convex folder also works)
  --data <path>     Data directory (default: ./onebase_data, or $ONEBASE_DATA)
  --public <path>   Static frontend directory (default: ./public if it exists, or $ONEBASE_PUBLIC)
  --port <n>        Port (default: 8090, or $PORT)
  --host <addr>     Bind address (default: 0.0.0.0, or $ONEBASE_HOST)
  --url <url>       Public URL, used for file URLs (default: http://localhost:<port>, or $ONEBASE_URL)
                    deploy: the server to push to ($ONEBASE_DEPLOY_URL)
  --db <url>        Database: SQLite path (default <data>/db.sqlite), postgres://… or
                    libsql://… / https://… for Turso ($ONEBASE_DB, $DATABASE_URL)
  --files <s3url>   Keep uploaded files in S3/R2/MinIO: s3://bucket/prefix ($ONEBASE_FILES)
  --backup <s3url>  Back up SQLite to s3://bucket/prefix ($ONEBASE_BACKUP)
  --backup-every <d>  Backup interval, e.g. 15m, 1h, 1d (default: 1h, or $ONEBASE_BACKUP_EVERY)
  --backup-keep <n>   Newest snapshots to keep (default: 24, or $ONEBASE_BACKUP_KEEP)
  --backup-keep-daily <n>  Also keep the newest snapshot of each of the last n days (default: 7, or $ONEBASE_BACKUP_KEEP_DAILY)
  --cors <origins>  Browser origins allowed to call the API, comma-separated (default: any, but sign-in only from
                    your site and localhost; $ONEBASE_CORS)
  --rate-limit <r>  Per-IP limit on function calls, e.g. 100/10s or 600/m (default: off; $ONEBASE_RATE_LIMIT)
  --max-upload <s>  Largest upload (any request body), e.g. 1gb or 512mb (default: 1gb; $ONEBASE_MAX_UPLOAD)
  --trust-proxy     Take the client IP from X-Forwarded-For (when behind a reverse proxy; $ONEBASE_TRUST_PROXY=1)
  --proxy-hops <n>  With --trust-proxy: how many proxies append to X-Forwarded-For (default: 1;
                    $ONEBASE_TRUST_PROXY=<n> sets both). The client is the n-th entry from the right.
  --blood           serve, dev: run on the Blood server, a preview for Linux: the program onebase_blood next to this one, in
                    $PATH or at $ONEBASE_BLOOD
  --at <time>       restore: snapshot to use, e.g. 20261022T0300 (default: newest)
  --force           restore: overwrite an existing database
  --admin-host <h>  Serve the dashboard and admin API only on this host name, e.g. admin.example.com, so they
                    don't share an origin with your app ($ONEBASE_ADMIN_HOST)
  --no-dashboard    Don't serve the dashboard or admin API at /_admin, which also turns off deploys ($ONEBASE_DASHBOARD=off)
  --no-deploy       Refuse onebase deploy and run the local code, not what was pushed ($ONEBASE_DEPLOY=off)
  --no-update-check Don't ask GitHub once a day whether a newer onebase is out, for the dashboard's notice
                    (only the binary checks, never onebase dev; $ONEBASE_UPDATE_CHECK=off)
  --from-file <f>   env set: set every variable in this .env file
  --check           upgrade: only say whether a newer release exists
  --no-verify       upgrade: don't check the release's signed build attestation
  --dry-run         deploy: check the code against the server's data without changing anything
  --rollback        deploy: go back to the previous deployment
  --env-file <path> Read this .env file instead of the defaults (repeatable)
  --out <file>      Output file for build (default: ./app)
  --target <t>      Build target, e.g. bun-linux-x64, bun-linux-arm64, bun-darwin-arm64, bun-windows-x64

.env files: onebase dev reads .env, .env.local, .env.development and .env.development.local;
other commands read .env, .env.local, .env.production and .env.production.local. Later files win,
and real environment variables win over all of them.

deploy authenticates with $ONEBASE_DEPLOY_KEY: the server's admin key ($ONEBASE_ADMIN_KEY there,
or the contents of its onebase_data/admin.key).

S3 credentials come from S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_REGION
(or the AWS_* equivalents), or as ?endpoint=…&region=… on the s3:// URL.
Turso tokens come from ?authToken=… or $TURSO_AUTH_TOKEN.
`;

/** Compiled binaries are built without bun's own .env loading; from source, bun has already done it. */
const COMPILED = Bun.main.includes("$bunfs") || Bun.main.includes("~BUN");

const enabled = (value: string | undefined) => value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase());

/** For switches that default to on, like ONEBASE_DEPLOY: an unknown value is an error, so a typo can't leave it on. */
function off(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "") return false;
  if (["0", "false", "no", "off"].includes(value.toLowerCase())) return true;
  if (enabled(value)) return false;
  throw new Error(`${name}=${value} isn't understood: use on or off.`);
}

/** Flags, then .env files, then environment variables, then defaults. */
function options(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      data: { type: "string" },
      public: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      url: { type: "string" },
      db: { type: "string" },
      files: { type: "string" },
      backup: { type: "string" },
      "backup-every": { type: "string" },
      "backup-keep": { type: "string" },
      "backup-keep-daily": { type: "string" },
      cors: { type: "string" },
      "rate-limit": { type: "string" },
      "trust-proxy": { type: "boolean" },
      "proxy-hops": { type: "string" },
      "max-upload": { type: "string" },
      at: { type: "string" },
      force: { type: "boolean", default: false },
      "no-dashboard": { type: "boolean" },
      "admin-host": { type: "string" },
      "no-deploy": { type: "boolean" },
      "no-update-check": { type: "boolean" },
      "dry-run": { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      "no-verify": { type: "boolean", default: false },
      rollback: { type: "boolean", default: false },
      "env-file": { type: "string", multiple: true },
      "from-file": { type: "string" },
      out: { type: "string", default: "./app" },
      target: { type: "string" },
      blood: { type: "boolean", default: false },
      dev: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const command = positionals[0];
  // `onebase dev` passes its flags to a `serve --dev` child, which reads the files (again on each restart).
  if (command !== "dev" && !values.help) {
    loadEnv({ mode: values.dev ? "development" : "production", files: values["env-file"], bunAutoloaded: !COMPILED });
  }
  const env = process.env;
  const port = Number(values.port ?? env.PORT ?? "8090");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a number, got "${values.port ?? env.PORT}"`);
  const givenDir = values.dir ?? env.ONEBASE_DIR;
  return {
    ...values,
    command,
    // Default to ./onebase, but pick up ./convex in a project ported from Convex.
    dir: givenDir ?? (!existsSync("./onebase") && existsSync("./convex") ? "./convex" : "./onebase"),
    givenDir: givenDir !== undefined,
    data: values.data ?? env.ONEBASE_DATA ?? "./onebase_data",
    public: values.public ?? env.ONEBASE_PUBLIC,
    port,
    host: values.host ?? env.ONEBASE_HOST ?? "0.0.0.0",
    // For deploy and env, --url is the server to call; its own public URL is a server setting.
    url: values.url ?? (command === "deploy" || command === "env" ? env.ONEBASE_DEPLOY_URL : env.ONEBASE_URL),
    args: positionals.slice(1),
    db: values.db ?? env.ONEBASE_DB ?? env.DATABASE_URL,
    files: values.files ?? env.ONEBASE_FILES,
    backup: values.backup ?? env.ONEBASE_BACKUP,
    "backup-every": values["backup-every"] ?? env.ONEBASE_BACKUP_EVERY ?? "1h",
    "backup-keep": values["backup-keep"] ?? env.ONEBASE_BACKUP_KEEP ?? "24",
    "backup-keep-daily": values["backup-keep-daily"] ?? env.ONEBASE_BACKUP_KEEP_DAILY ?? "7",
    cors: values.cors ?? env.ONEBASE_CORS,
    "rate-limit": values["rate-limit"] ?? env.ONEBASE_RATE_LIMIT,
    "trust-proxy": values["trust-proxy"] ?? (enabled(env.ONEBASE_TRUST_PROXY) || /^[1-9]\d*$/.test(env.ONEBASE_TRUST_PROXY ?? "")),
    "proxy-hops": values["proxy-hops"] ?? (/^[1-9]\d*$/.test(env.ONEBASE_TRUST_PROXY ?? "") ? env.ONEBASE_TRUST_PROXY : undefined),
    "max-upload": values["max-upload"] ?? env.ONEBASE_MAX_UPLOAD,
    "no-dashboard": values["no-dashboard"] ?? off("ONEBASE_DASHBOARD", env.ONEBASE_DASHBOARD),
    "admin-host": values["admin-host"] ?? env.ONEBASE_ADMIN_HOST,
    "no-deploy": values["no-deploy"] ?? off("ONEBASE_DEPLOY", env.ONEBASE_DEPLOY),
    "no-update-check": values["no-update-check"] ?? off("ONEBASE_UPDATE_CHECK", env.ONEBASE_UPDATE_CHECK),
  };
}

function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(text.trim());
  if (!m) throw new Error(`Invalid duration "${text}": use e.g. 30m, 1h or 1d.`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

/** A time limit from $name: a duration, or off (0). Unset: the default. */
function timeLimit(name: string): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (["0", "off", "none"].includes(value.toLowerCase())) return 0;
  try {
    return duration(value);
  } catch {
    throw new Error(`${name}=${value} isn't understood: use e.g. 10s, 2m or off.`);
  }
}

/** A read or write limit from $name: a number (`mb`: of megabytes), or off (0). Unset: the default. */
function callLimit(name: string, mb = false): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (["0", "off", "none"].includes(value.toLowerCase())) return 0;
  const n = Number(value.replace(/_/g, ""));
  if (!Number.isFinite(n) || n <= 0 || (!mb && !Number.isInteger(n))) {
    throw new Error(`${name}=${value} isn't understood: use ${mb ? "a number of megabytes, e.g. 16" : "a whole number, e.g. 100000"}, or off.`);
  }
  return mb ? Math.round(n * 2 ** 20) : n;
}

/** --trust-proxy and --proxy-hops as the number of appending proxies (false: X-Forwarded-For isn't read). */
function proxyHops(trust: boolean | undefined, hops: string | undefined): number | false {
  if (!trust) {
    if (hops !== undefined) throw new Error("--proxy-hops needs --trust-proxy.");
    return false;
  }
  if (hops === undefined) return 1;
  const n = Number(hops);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error(`--proxy-hops must be a whole number from 1 to 16, got "${hops}".`);
  return n;
}

/** Database, storage, backup and HTTP settings shared by `serve` and embedded binaries. */
function serverOptions(opts: ReturnType<typeof options>) {
  const keep = Number(opts["backup-keep"]);
  if (!Number.isInteger(keep) || keep < 1) throw new Error(`--backup-keep must be a positive integer.`);
  const keepDaily = Number(opts["backup-keep-daily"]);
  if (!Number.isInteger(keepDaily) || keepDaily < 0) throw new Error(`--backup-keep-daily must be 0 or a positive integer.`);
  return {
    db: opts.db,
    files: opts.files,
    backup: opts.backup ? { url: opts.backup, everyMs: duration(opts["backup-every"]), keep, keepDaily } : undefined,
    cors: opts.cors ? opts.cors.split(",").map((o) => o.trim()).filter(Boolean) : undefined,
    rateLimit: opts["rate-limit"] ? parseRateLimit(opts["rate-limit"]) : null,
    trustProxy: proxyHops(opts["trust-proxy"], opts["proxy-hops"]),
    maxBodyBytes: opts["max-upload"] ? parseSize(opts["max-upload"]) : undefined,
    dashboard: !opts["no-dashboard"],
    adminHost: opts["admin-host"]?.trim() || undefined,
    deploys: !opts["no-deploy"],
    timeLimits: {
      queryMs: timeLimit("ONEBASE_QUERY_TIMEOUT"),
      mutationMs: timeLimit("ONEBASE_MUTATION_TIMEOUT"),
      actionMs: timeLimit("ONEBASE_ACTION_TIMEOUT"),
    },
    // Stops a server whose one thread is stuck, so its supervisor restarts it.
    watchdogMs: timeLimit("ONEBASE_WATCHDOG") ?? 30_000,
    callLimits: {
      documentsRead: callLimit(CALL_LIMIT_ENV.documentsRead),
      documentsWritten: callLimit(CALL_LIMIT_ENV.documentsWritten),
      bytesWritten: callLimit(CALL_LIMIT_ENV.bytesWritten, true),
      documentBytes: callLimit(CALL_LIMIT_ENV.documentBytes, true),
    },
  };
}

function requireBackupUrl(opts: ReturnType<typeof options>): string {
  if (!opts.backup) throw new Error("Pass --backup s3://bucket/prefix (or set $ONEBASE_BACKUP).");
  return opts.backup;
}

/** The SQLite file --db (or --data) points at, or null when --db is a database URL. */
function sqliteFile(opts: ReturnType<typeof options>): string | null {
  const db = opts.db ?? join(opts.data, "db.sqlite");
  return /^[a-z]+:\/\//.test(db) ? null : db.replace(/^file:/, "");
}

/** The existing SQLite file a command works on. */
function requireSqliteFile(opts: ReturnType<typeof options>, command: string): string {
  const dbPath = sqliteFile(opts);
  if (!dbPath) throw new Error(`${command} works with a SQLite database file, not a database URL.`);
  if (!existsSync(dbPath)) throw new Error(`No database at ${dbPath}.`);
  return dbPath;
}

async function backupCommand(opts: ReturnType<typeof options>) {
  const url = requireBackupUrl(opts);
  const dbPath = requireSqliteFile(opts, "backup");
  const driver = new SqliteDriver(dbPath);
  // The Blood server starts this for its backups, and may have to stop meanwhile: then the copy mustn't stay.
  const cancel = new AbortController();
  process.once("SIGTERM", () => cancel.abort(new Error("The backup was stopped.")));
  try {
    const blobs = opts.files ? undefined : new LocalBlobs(join(opts.data, "files"));
    const r = await backupNow(driver, url, Number(opts["backup-keep"]), blobs, Number(opts["backup-keep-daily"]), { log: consoleLogger, signal: cancel.signal });
    console.log(`Uploaded ${r.key} (${(r.bytes / 1024).toFixed(1)} KB)${r.filesUploaded ? ` and ${r.filesUploaded} file(s)` : ""}.`);
  } catch (err) {
    if (cancel.signal.aborted) process.exit(143); // whoever sent the signal knows
    throw new Error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await driver.close();
  }
}

async function vacuumCommand(opts: ReturnType<typeof options>) {
  const dbPath = requireSqliteFile(opts, "vacuum");
  const driver = new SqliteDriver(dbPath);
  try {
    const bytes = () => {
      const space = driver.space();
      return { total: space.pages * space.pageSize, free: space.free * space.pageSize };
    };
    const before = bytes();
    const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
    console.log(`Vacuuming ${dbPath}: ${mb(before.total)}, ${mb(before.free)} of it free…`);
    await driver.vacuum();
    console.log(`Done: ${mb(bytes().total)}. The server now gives space from deleted documents back by itself.`);
  } finally {
    await driver.close();
  }
}

async function backupsCommand(opts: ReturnType<typeof options>) {
  const list = await listBackups(requireBackupUrl(opts));
  if (!list.length) return console.log("No backups yet.");
  for (const b of list) console.log(`${b.key}  ${(b.size / 1024).toFixed(1)} KB`);
}

async function restoreCommand(opts: ReturnType<typeof options>) {
  const dbPath = opts.db ?? join(opts.data, "db.sqlite");
  const r = await restore(requireBackupUrl(opts), dbPath, join(opts.data, "files"), { at: opts.at, force: opts.force });
  console.log(`Restored ${r.key} into ${dbPath}${r.files ? ` and ${r.files} file(s)` : ""}.`);
}

function publicDir(explicit: string | undefined): string | null {
  if (explicit) return explicit;
  return existsSync("./public") ? "./public" : null;
}

async function serveCommand(opts: ReturnType<typeof options>) {
  // A server that only runs what `onebase deploy` pushes needs no functions folder.
  const empty: Project = { dir: resolve(opts.dir), schema: null, modules: {}, http: null, crons: null, authConfig: null, components: null, sources: {} };
  const local = opts.givenDir || existsSync(opts.dir) || opts.dev;
  const pub = publicDir(opts.public);
  if (opts.blood) return serveOnBlood(opts, local, pub);
  await startApp({
    schema: null,
    modules: {},
    // Loaded once the database is open, so stored environment variables are set first.
    load: async () => {
      const project = local ? await loadProject(opts.dir) : empty;
      return { schema: project.schema, modules: project.modules, http: project.http, auth: project.authConfig, crons: project.crons, components: project.components };
    },
    dataDir: opts.data,
    ...serverOptions(opts),
    port: opts.port,
    hostname: opts.host,
    siteUrl: opts.url,
    dev: opts.dev,
    // Only the onebase binary itself: an app from `onebase build` is upgraded by rebuilding it.
    updateCheck: shouldCheckForUpdates({ compiled: COMPILED, dev: opts.dev, optedOut: opts["no-update-check"] }),
    assets: pub ? directoryAssets(pub) : null,
    // Action workers load the same files.
    source: local ? { dir: resolve(opts.dir) } : null,
  });
}

async function serveOnBlood(opts: ReturnType<typeof options>, local: boolean, pub: string | null) {
  const { trustProxy, backup } = serverOptions(opts); // it also checks the others
  if (local && !existsSync(opts.dir)) throw new Error(`Functions directory not found: ${resolve(opts.dir)}\nCreate it (e.g. mkdir onebase) or pass --dir <path>.`);
  await serveBlood({
    dir: local ? opts.dir : null,
    public: pub,
    data: resolve(opts.data),
    db: opts.db ?? join(resolve(opts.data), "db.sqlite"),
    port: opts.port,
    host: opts.host,
    siteUrl: opts.url,
    files: opts.files,
    rateLimit: opts["rate-limit"],
    hops: Number(trustProxy) || false,
    maxUpload: opts["max-upload"],
    adminHost: opts["admin-host"]?.trim() || undefined,
    dashboard: !opts["no-dashboard"],
    deploys: !opts["no-deploy"],
    cors: opts.cors,
    backup: backup && { url: backup.url, every: opts["backup-every"], keep: backup.keep, keepDaily: backup.keepDaily!, command: selfCommand() },
    bun: ["off", "0", "false", "no"].includes(process.env.ONEBASE_HEAVY?.trim().toLowerCase() ?? "") ? undefined : [...selfCommand(), "action-host"],
    dev: opts.dev,
  });
}

/** The binary re-runs itself as the child; from source we re-run the script. */
function selfCommand(): string[] {
  return COMPILED ? [process.execPath] : [process.execPath, Bun.main];
}

async function devCommand(opts: ReturnType<typeof options>, argv: string[]) {
  const dir = resolve(opts.dir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const childArgs = ["serve", "--dev", ...argv.filter((a) => a !== "dev")];
  // The child reads the .env files itself; give it the environment without bun's copy of them, so edits apply on restart.
  const childEnv = COMPILED ? { ...process.env } : withoutBunEnv(process.env);
  let child: ReturnType<typeof Bun.spawn> | null = null;

  let restarts = 0;
  const restart = async (reason?: string) => {
    const turn = ++restarts;
    try {
      const changed = await codegen(dir);
      if (changed.length) console.log(`\x1b[2mcodegen: updated ${changed.map((f) => relative(process.cwd(), f)).join(", ")}\x1b[0m`);
    } catch (err) {
      console.error(`codegen failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (child) {
      child.kill();
      await child.exited;
    }
    if (turn !== restarts) return; // saved again meanwhile: that restart starts the server, once
    if (reason) console.log(`\x1b[2m${reason} changed, restarting…\x1b[0m`);
    child = Bun.spawn([...selfCommand(), ...childArgs], { stdio: ["inherit", "inherit", "inherit"], env: childEnv });
  };

  await restart();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changed = (name: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void restart(name), 150);
  };
  watch(dir, { recursive: true }, (_event, file) => {
    const name = String(file ?? "").replace(/\\/g, "/");
    if (!name || name.startsWith("_generated") || name.includes("node_modules")) return;
    changed(name);
  });
  // The .env files are polled, not watched: a watch on the project root makes bun report writes in a
  // sibling folder like onebase_data/ as changes under `dir`, which restarts the server in a loop.
  const envFiles = () => {
    const found = new Map<string, string>();
    for (const name of readdirSync(process.cwd())) {
      if (!/^\.env(\..+)?$/.test(name)) continue;
      try {
        const stat = statSync(join(process.cwd(), name));
        found.set(name, `${stat.mtimeMs}:${stat.size}`);
      } catch {} // removed between the listing and the stat; the next poll sees it gone
    }
    return found;
  };
  let seen = envFiles();
  const poll = setInterval(() => {
    const now = envFiles();
    for (const name of new Set([...seen.keys(), ...now.keys()])) {
      if (seen.get(name) !== now.get(name)) changed(name);
    }
    seen = now;
  }, 500);
  poll.unref();
  const stop = () => {
    child?.kill();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/** Generates an entry file that statically imports the project, then compiles it. */
async function buildCommand(opts: ReturnType<typeof options>) {
  if (COMPILED) {
    throw new Error("`build` needs onebase's source (run it with bun from an installed package), not the prebuilt binary.");
  }
  const dir = resolve(opts.dir);
  await codegen(dir);
  const { imports, fields, files } = await projectEntry(dir);
  const pub = publicDir(opts.public);
  const lines: string[] = [`import { runEmbedded } from ${JSON.stringify(import.meta.path)};`];
  const publicEntries: string[] = [];
  if (pub) {
    const root = resolve(pub);
    let i = 0;
    for await (const rel of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true })) {
      lines.push(`import f${i} from ${JSON.stringify(join(root, rel))} with { type: "file" };`);
      publicEntries.push(`${JSON.stringify("/" + rel.replace(/\\/g, "/"))}: f${i}`);
      i++;
    }
  }
  // Both entry points sit in .onebase/, so inside the binary the worker is at ./worker.ts.
  // The project is imported lazily, after stored environment variables are applied.
  const lazy = imports.map((line) => line.replace(/^import \* as (\w+) from (.+);$/, "const $1 = await import($2);"));
  lines.push(
    `await runEmbedded({ load: async () => { ${lazy.join(" ")} return { ${fields} }; }, publicFiles: { ${publicEntries.join(", ")} }, actionWorkerEntry: "./worker.ts" });`,
  );
  const entry = join(dirname(dir), ".onebase", "entry.ts");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, lines.join("\n") + "\n");
  // Action workers run the same project, built into a second entry point.
  const worker = join(dirname(entry), "worker.ts");
  writeFileSync(
    worker,
    [
      `import { serveActions } from ${JSON.stringify(join(import.meta.dir, "engine", "action-thread.ts"))};`,
      ...imports,
      `serveActions(() => { const p = { ${fields} }; return { schema: p.schema, modules: p.modules, http: p.http, auth: p.authConfig, crons: [], components: p.components }; });`,
    ].join("\n") + "\n",
  );

  const out = resolve(opts.out);
  // onebase reads .env files itself (see env.ts), in its own order. Bun would also bake in this
  // machine's NODE_ENV: the define keeps the server's own, as `onebase deploy` does.
  const args = [
    process.execPath, "build", "--compile", "--minify", "--no-compile-autoload-dotenv",
    "--define", "process.env.NODE_ENV=process.env.NODE_ENV", entry, worker, "--outfile", out,
  ];
  if (opts.target) args.push("--target", opts.target);
  const proc = Bun.spawn(args, { stdio: ["inherit", "inherit", "inherit"] });
  if ((await proc.exited) !== 0) throw new Error("bun build failed");
  console.log(`\nBuilt ${relative(process.cwd(), out) || out}: ${files} module(s), ${publicEntries.length} static file(s).`);
  console.log(`Run it with: ${relative(process.cwd(), out).startsWith(".") ? "" : "./"}${relative(process.cwd(), out)} --port 8090 --data ./onebase_data`);
}

/** Entry point for binaries built with `onebase build`. */
export async function runEmbedded(project: EmbeddedProject, argv = process.argv.slice(2)) {
  const opts = options(argv);
  if (opts.help) return console.log(HELP);
  if (opts.blood) throw new Error("--blood works with onebase serve, not in an app from onebase build.");
  await startApp({
    schema: null,
    modules: {},
    load: async () => {
      const p = await project.load();
      return { schema: p.schema, modules: p.modules, http: p.http, auth: p.authConfig, crons: p.crons, components: p.components };
    },
    dataDir: opts.data,
    ...serverOptions(opts),
    port: opts.port,
    hostname: opts.host,
    siteUrl: opts.url,
    dev: opts.dev,
    assets: Object.keys(project.publicFiles).length ? embeddedAssets(project.publicFiles) : null,
    source: project.actionWorkerEntry ? { embedded: true } : null,
    actionWorkerEntry: project.actionWorkerEntry,
  });
}

export async function main(argv = process.argv.slice(2)) {
  const opts = options(argv);
  if (opts.help || !opts.command || opts.command === "help") return console.log(HELP);
  switch (opts.command) {
    case "serve":
      return serveCommand(opts);
    case "dev":
      return devCommand(opts, argv);
    case "codegen": {
      const changed = await codegen(opts.dir);
      return console.log(changed.length ? `Updated ${changed.length} file(s) in ${join(opts.dir, "_generated")}` : "Generated files are up to date.");
    }
    case "doctor": {
      const findings = await doctor(opts.dir, { db: sqliteFile(opts) });
      printFindings(findings);
      if (findings.some((f) => f.level === "error")) process.exit(1);
      return;
    }
    case "deploy":
      await deploy({
        dir: opts.dir,
        url: opts.url,
        key: process.env.ONEBASE_DEPLOY_KEY?.trim(),
        public: publicDir(opts.public),
        dryRun: opts["dry-run"],
        rollback: opts.rollback,
      });
      return;
    case "env":
      return envCommand({ args: opts.args, url: opts.url, key: process.env.ONEBASE_DEPLOY_KEY?.trim(), fromFile: opts["from-file"] });
    case "upgrade":
      await upgrade({ version: opts.args[0], check: opts.check, compiled: COMPILED, verify: !opts["no-verify"] });
      return;
    case "build":
      return buildCommand(opts);
    case "backup":
      return backupCommand(opts);
    case "backups":
      return backupsCommand(opts);
    case "restore":
      return restoreCommand(opts);
    case "vacuum":
      return vacuumCommand(opts);
    // The Blood server starts this for actions that compute for long.
    case "action-host":
      return (await import("./engine/action-host")).hostActions();
    case "version":
      return console.log(VERSION);
    default:
      console.error(`Unknown command "${opts.command}".\n`);
      console.log(HELP);
      process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`\x1b[31merror\x1b[0m ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

// Starts a server from a loaded (or embedded) project.

import { statSync } from "node:fs";
import { totalmem } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { RateLimiter, serve, type AssetResolver, type RateLimit } from "./engine/http";
import { startBackups, type BackupOptions } from "./backup";
import { createDriver } from "./engine/driver";
import { memoryGauge, type MemoryUse } from "./engine/memory";
import { startWatchdog } from "./engine/watchdog";
import { surviveStrayErrors } from "./engine/guard";
import { LocalBlobs, parseS3Url, S3Blobs } from "./engine/files";
import type { AuthConfig } from "./engine/jwt";
import { consoleLogger, DEFAULT_TIME_LIMITS, formatMs, jsonLogger, Runtime, type Authenticate, type Logger, type Modules, type TimeLimits } from "./engine/runtime";
import { DEFAULT_CALL_LIMITS, formatBytes, type CallLimits } from "./engine/limits";
import type { ComponentsDefinition } from "./components";
import type { SchemaDefinition } from "./schema";
import type { Crons, HttpRouter } from "./server";
import { clientBundle } from "./client/bundle.generated";
import { dashboardAssets } from "./dashboard/bundle.generated";
import { createAdmin, loadAdminKey } from "./engine/admin";
import { serveAsset } from "./engine/deployments";
import { cacheControlFor, serveStatic } from "./engine/static";
import { importBundle } from "./project";
import { processEnvVars, readEnvVars } from "./engine/env-vars";
import { watchOutgoing } from "./outgoing";
import type { CodeSource } from "./engine/action-wire";

export { VERSION } from "./version";
import { VERSION } from "./version";
import { startUpdateCheck } from "./update-check";

export type AppOptions = {
  /** Serve the dashboard at /_admin (default true). */
  dashboard?: boolean;
  /** Serve the dashboard and admin API only when the request's Host is this (with or without a port). */
  adminHost?: string;
  /**
   * Stop the process when its main thread has been stuck this long (a function looping without
   * awaiting), for a supervisor to restart it. Default 0: off. `onebase serve` turns it on at 30s.
   */
  watchdogMs?: number;
  /** Accept `onebase deploy` and run what it pushed, instead of the code given here (default true; never in dev). */
  deploys?: boolean;
  schema: SchemaDefinition<any> | null;
  modules: Modules;
  /**
   * Imports the code instead of taking it above, once the database is open, so code that reads
   * environment variables when it loads sees the ones set with `onebase env set`.
   */
  load?: () => Promise<AppCode>;
  http?: HttpRouter | null;
  /** auth.config.ts: sign-in methods, external providers and/or authenticate(token, ctx). */
  auth?: AuthConfig | null;
  /** A token verifier to use instead of the one built from `auth`. */
  authenticate?: Authenticate | null;
  crons?: Crons | null;
  /** components.ts's default export. */
  components?: ComponentsDefinition | null;
  dataDir: string;
  /** Database URL: a SQLite path (default <dataDir>/db.sqlite), postgres://… or libsql://… */
  db?: string;
  /** s3://bucket/prefix to keep files in S3 (default: <dataDir>/files). */
  files?: string;
  /** Periodic SQLite backups to S3. */
  backup?: BackupOptions;
  /** Public base URL (for file URLs); defaults to http://localhost:<port>. */
  siteUrl?: string;
  port: number;
  hostname: string;
  dev: boolean;
  assets?: AssetResolver | null;
  /** Origins allowed to call the API from a browser (default: any). */
  cors?: string[];
  /** Per-IP limit on function calls, subscriptions and uploads. */
  rateLimit?: RateLimit | null;
  /** Read the client IP from X-Forwarded-For: true (one proxy) or how many proxies append to it. */
  trustProxy?: boolean | number;
  /** Largest request body (and so upload), in bytes (default 1 GB). */
  maxBodyBytes?: number;
  /** How often open connections re-check their auth token, in ms (default 60s; 0 disables). */
  sessionRecheckMs?: number;
  /** Memory in use against its limit, to refuse connections before it runs out (default: read from the system; null: off). */
  memoryUse?: (() => MemoryUse | null) | null;
  /** Refuse a pushed bundle that takes longer than this to load (default 30s). */
  loadTimeoutMs?: number;
  /** How long a query, mutation or action may run (default 10s, 10s and 10m). */
  timeLimits?: Partial<TimeLimits>;
  /** Where `modules` etc. came from, so actions can run on worker threads (none: on the main thread). */
  source?: CodeSource | null;
  /** Worker threads for actions (default: $ONEBASE_ACTION_WORKERS, else one per core up to 8; 0: the main thread). */
  actionWorkers?: number;
  /** The action workers' program, for a binary from `onebase build`. */
  actionWorkerEntry?: string | URL;
  /** Worker threads for slow queries and re-runs of live ones on SQLite (default: $ONEBASE_QUERY_WORKERS, else up to 2; 0: the main thread). */
  queryWorkers?: number;
  /** How much one query or mutation may read and write (default: DEFAULT_CALL_LIMITS). */
  callLimits?: Partial<CallLimits>;
  /** Ask GitHub about once a day whether a newer onebase is out, for the dashboard (default false; `onebase serve` from a binary turns it on). */
  updateCheck?: boolean;
  quiet?: boolean;
};

/** The project's code, as startApp takes it. */
export type AppCode = Pick<AppOptions, "schema" | "modules" | "http" | "auth" | "crons" | "components">;

/** Serves files from a directory, falling back to index.html for client-side routes. */
export function directoryAssets(dirInput: string): AssetResolver {
  const root = resolve(dirInput);
  return (pathname, req) => {
    const decoded = decodeURIComponent(pathname);
    let file = resolve(join(root, decoded));
    if (file !== root && !file.startsWith(root + sep)) return null;
    let stat = look(file);
    if (stat?.isDirectory()) stat = look((file = join(file, "index.html")));
    if (!stat && !extname(decoded)) stat = look((file = join(root, "index.html")));
    if (!stat) return null;
    const body = Bun.file(file);
    if (!stat.isFile()) return new Response(body);
    return serveStatic(req, {
      key: file,
      version: `${stat.size} ${stat.mtimeMs} ${stat.ctimeMs} ${stat.ino}`,
      // Some file systems keep times in steps of up to 2 seconds.
      fresh: Math.abs(Date.now() - stat.ctimeMs) < 2_000,
      body,
      onDisk: true,
      type: body.type,
      cacheControl: cacheControlFor(file.slice(root.length).replaceAll(sep, "/")),
    });
  };
}

function look(path: string) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** Serves files embedded in a compiled binary (pathname → embedded file path). */
export function embeddedAssets(files: Record<string, string>): AssetResolver {
  return (pathname, req) => {
    const path = pathname.endsWith("/") ? pathname + "index.html" : pathname;
    const served = files[path] ? path : !extname(path) ? "/index.html" : "";
    const file = files[served];
    if (!file) return null;
    const body = Bun.file(file);
    // They have no times, but `bun build` puts a hash of the contents in the embedded path.
    return serveStatic(req, { key: file, version: file, body, type: body.type, cacheControl: cacheControlFor(served) });
  };
}

/** How long `onebase dev` lets running actions and queries go on when it restarts; mutations get the usual time. */
const DEV_GRACE_MS = 250;

export async function startApp(opts: AppOptions) {
  // ONEBASE_LOG_FORMAT=json: one JSON object per line instead of coloured text.
  const log = process.env.ONEBASE_LOG_FORMAT?.trim().toLowerCase() === "json" ? jsonLogger : consoleLogger;
  // Not when quiet: the process is then somebody else's (a test's), as with the signals below.
  const stopSurviving = opts.quiet ? null : surviveStrayErrors((message) => log.error(message));
  try {
    return await start(opts, log, () => stopSurviving?.());
  } catch (err) {
    stopSurviving?.(); // a server that couldn't start ends as usual
    throw err;
  }
}

async function start(opts: AppOptions, log: Logger, closed: () => void) {
  // First: a refused key should stop the server before it has opened the database.
  const adminKey = opts.dashboard === false ? null : loadAdminKey(opts.dataDir, { dev: opts.dev });
  const driver = createDriver(opts.db ?? join(opts.dataDir, "db.sqlite"));
  // Uploads on their way to S3 may take a quarter of the memory there is. The rest of a small server's is soon needed.
  const memory = Math.min(memoryGauge()?.()?.limit ?? Infinity, totalmem());
  const blobs = opts.files ? new S3Blobs(parseS3Url(opts.files), undefined, memory / 4) : new LocalBlobs(join(opts.dataDir, "files"));
  let code: AppCode = opts;
  if (opts.load) {
    await driver.init();
    processEnvVars().apply(await driver.read(readEnvVars));
    code = await opts.load();
  }
  const json = log === jsonLogger;
  const runtime = new Runtime({
    driver,
    driverReady: Boolean(opts.load),
    blobs,
    schema: code.schema,
    modules: code.modules,
    http: code.http,
    auth: code.auth,
    authenticate: opts.authenticate,
    crons: code.crons?.jobs ?? [],
    components: code.components ?? null,
    dev: opts.dev,
    log,
    loadCode: opts.deploys === false ? null : importBundle,
    loadTimeoutMs: opts.loadTimeoutMs,
    maxUploadBytes: opts.maxBodyBytes,
    timeLimits: opts.timeLimits,
    source: opts.source,
    actionWorkers: opts.actionWorkers,
    actionWorkerEntry: opts.actionWorkerEntry,
    queryWorkers: opts.queryWorkers,
    callLimits: opts.callLimits,
  });
  const { created, dropped } = await runtime.init();
  const watchdog = opts.watchdogMs ? startWatchdog(opts.watchdogMs) : null;
  runtime.watchdog = watchdog;
  const updates = opts.updateCheck ? startUpdateCheck({ log: (line) => runtime.log.debug?.(line) }) : null;
  const server = serve({
    runtime,
    port: opts.port,
    hostname: opts.hostname,
    // A deployment's own frontend, if it shipped one; otherwise the server's.
    assets: (path, req) => (runtime.deployment?.assets ? serveAsset(runtime.deployment.assets, path, req) : (opts.assets?.(path, req) ?? null)),
    clientBundle,
    cors: opts.cors,
    rateLimit: opts.rateLimit,
    trustProxy: opts.trustProxy,
    maxBodyBytes: opts.maxBodyBytes,
    sessionRecheckMs: opts.sessionRecheckMs,
    memoryUse: opts.memoryUse,
    adminHost: opts.adminHost,
    admin: adminKey ? createAdmin({ runtime, key: adminKey.key, assets: dashboardAssets, version: VERSION, update: () => updates?.latest() ?? null }) : null,
  });
  const host = opts.hostname === "0.0.0.0" ? "localhost" : opts.hostname;
  runtime.siteUrl = (opts.siteUrl ?? `http://${host}:${server.port}`).replace(/\/$/, "");
  await runtime.startScheduler();
  const backups = opts.backup ? startBackups(driver, opts.backup, runtime.log, blobs) : null;
  const stopOutgoing = watchOutgoing(runtime);

  if (!opts.quiet && json) {
    runtime.log.info(`onebase ${VERSION} is serving on http://${host}:${server.port} (${driver.description}, ${runtime.functions.size} functions)`);
  } else if (!opts.quiet) {
    const names = [...runtime.functions.keys()].filter((n) => !n.startsWith("components/"));
    console.log(`\x1b[1monebase\x1b[0m v${VERSION}${opts.dev ? " (dev)" : ""}`);
    console.log(`  functions  ${names.length}${names.length ? ` (${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""})` : ""}`);
    if (created.length || dropped.length) console.log(`  indexes    +${created.length} -${dropped.length}`);
    if (runtime.deployment) {
      const d = runtime.deployment;
      console.log(`  deployment ${d.id}, pushed ${new Date(d.created).toLocaleString()}${d.assets ? ` (${d.assets.size} static files)` : ""}`);
    } else if (!names.length && opts.deploys !== false && !opts.dev) {
      console.log(`  \x1b[2mno functions yet: add some to ./onebase, or push them with onebase deploy\x1b[0m`);
    }
    if (runtime.mounts.size) {
      console.log(`  components ${[...runtime.mounts.values()].map((m) => `${m.name} (${m.definition.name})`).join(", ")}`);
    }
    if (runtime.cronJobs.length) console.log(`  crons      ${runtime.cronJobs.map((j) => j.name).join(", ")}`);
    if (runtime.auth) console.log(`  sign-in    ${runtime.auth.ids.join(", ")}`);
    if (runtime.actionPool) console.log(`  actions    on up to ${runtime.actionPool.maxThreads} worker thread${runtime.actionPool.maxThreads === 1 ? "" : "s"}`);
    console.log(`  database   ${driver.description}`);
    console.log(`  files      ${blobs.description}`);
    // Not the query: it may carry accessKeyId/secretAccessKey.
    if (opts.backup) console.log(`  backups    ${opts.backup.url.replace(/\?.*$/s, "")} every ${Math.round(opts.backup.everyMs / 60_000)} min, keep ${opts.backup.keep}`);
    if (opts.cors?.length && !opts.cors.includes("*")) console.log(`  cors       ${opts.cors.join(", ")}`);
    const limits = runtime.timeLimits;
    if ((Object.keys(limits) as (keyof TimeLimits)[]).some((k) => limits[k] !== DEFAULT_TIME_LIMITS[k])) {
      const show = (ms: number) => (ms ? formatMs(ms) : "off");
      console.log(`  time limits query ${show(limits.queryMs)}, mutation ${show(limits.mutationMs)}, action ${show(limits.actionMs)}`);
    }
    const calls = runtime.callLimits;
    if ((Object.keys(calls) as (keyof CallLimits)[]).some((k) => calls[k] !== DEFAULT_CALL_LIMITS[k])) {
      const n = (v: number) => (v ? v.toLocaleString("en-US") : "off");
      const b = (v: number) => (v ? formatBytes(v) : "off");
      console.log(
        `  limits     reads ${n(calls.documentsRead)}, writes ${n(calls.documentsWritten)}, ` +
          `written ${b(calls.bytesWritten)}, document ${b(calls.documentBytes)}`,
      );
    }
    if (opts.rateLimit) console.log(`  rate limit ${new RateLimiter(opts.rateLimit).describe()} per IP${opts.trustProxy ? " (X-Forwarded-For)" : ""}`);
    console.log(`  http       http://${host}:${server.port}`);
    console.log(`  sync       ws://${host}:${server.port}/api/sync`);
    if (adminKey) {
      // In dev the key goes in the link (the #fragment never leaves the browser); otherwise say where it is.
      const link = opts.adminHost ? `${/^https?:/.test(opts.adminHost) ? "" : "https://"}${opts.adminHost}/_admin` : `http://${host}:${server.port}/_admin`;
      console.log(`  dashboard  ${opts.dev ? `${link}#key=${adminKey.key}` : `${link} (admin key: ${adminKey.source})`}`);
    }
  }

  /**
   * Stops taking new connections, gives the calls and jobs already running up to `graceMs` to
   * finish (all but mutations: `othersMs`), then closes everything. Whatever is still running
   * after that is cut off.
   */
  const close = async (graceMs = 10_000, othersMs = graceMs) => {
    backups?.stop();
    updates?.stop();
    stopOutgoing();
    void server.stop();
    if (!(await runtime.drain(graceMs, othersMs))) {
      runtime.log.warn(`Shutting down with ${runtime.calls.active} call(s) still running after ${formatMs(runtime.calls.mutating ? graceMs : othersMs)}.`);
    }
    runtime.stop();
    watchdog?.stop();
    await backups?.cancel();
    await server.stop(true);
    await driver.close();
    closed();
  };
  if (!opts.quiet) {
    // In dev this is mostly a saved file: the new code doesn't wait for an AI call to end.
    const shutdown = () => void close(undefined, opts.dev ? DEV_GRACE_MS : undefined).finally(() => process.exit(0));
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return { server, runtime, driver, close };
}

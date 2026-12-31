import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionPathSymbol, getFunctionName, isFunctionHandle, type FunctionLike, type FunctionType } from "../api";
import type { ComponentsDefinition } from "../components";
import { parseCron } from "../cron";
import type { SchemaDefinition } from "../schema";
import { isRegisteredFunction, type CronJob, type HttpAction, type HttpRouter, type RegisteredFunction, type UserIdentity } from "../server";
import { OneBaseError, describeValue, isPlainObject, validate, type AnyValidator } from "../values";
import { ActionPool, defaultActionWorkers, defaultWorkerEntry } from "./action-pool";
import { AfterCommit } from "./after-commit";
import { documentsPage, readsWholeTable, type DocumentsArgs } from "./admin-documents";
import { defaultQueryWorkers, QUERY_WORKERS_AFTER_MS, QueryPool, SLOW_QUERY_MS, type QueryOutcome } from "./query-pool";
import type { CodeSource } from "./action-wire";
import { checkArgs, checkReturn, indexCode, lookupFunction, lookupRoute, type MountCode } from "./code";
import { buildCatalog, covers, TableScope, tableMount, validatesTable, type Catalog } from "./catalog";
import { CronRunner } from "./crons";
import { QueriesAhead, ReadAhead, type EarlyReads } from "./read-ahead";
import { type DirectJob, Scheduler } from "./scheduler";
import type { Watchdog } from "./watchdog";
import { BACKFILL_BATCH, backfilled, coalesce, hookState, readProgress, writeProgress, type HookProgress, type ResolvedHook } from "./hooks";
import { StorageFullError } from "./disk";
import { applySchema, DatabaseImpl, newestCreationTime, OnebaseError, readerView, shortWrite, writerView, type ReadSet, type VectorSearchQuery, type Write } from "./database";
import { besideCreation, isIdForTable, newId } from "./dialect";
import { IndexBuilds } from "./index-build";
import { Turns } from "./turns";
import { envNumber, PostgresDriver, savepoint, Semaphore, SerialQueue, SqliteDriver, type Ahead, type Driver, type Exec, type Row } from "./driver";
import { PostgresIndexes } from "./postgres-indexes";
import {
  CONFIRMED,
  DELETED,
  DIRECT_UPLOAD_DEFAULT_SECONDS,
  DIRECT_UPLOAD_MAX_SECONDS,
  FileStore,
  LocalBlobs,
  RESERVATION_GRACE_MS,
  typeAllowed,
  type BlobBackend,
  type BlobStat,
  type FileMetadata,
  type Leftover,
} from "./files";
import { DEFAULT_MAX_BODY_BYTES } from "./http";
import { addLine, CallLog, callLines, type CallSource } from "./calllog";
import { CallBudget, DEFAULT_CALL_LIMITS, TimeLimitError, type CallLimits } from "./limits";
import { MAX_READ_GROUP, ReadGroups } from "./read-groups";
import { UploadCopies, type Confirming } from "./upload-copies";
import { currentFunction, installGuards } from "./guard";
import { AuthError, AuthService, expired, SESSION_PREFIX } from "./auth";
import { DeviceService } from "./device";
import { checkStorage } from "./storage";
import { compareVersions, compatibleVersions, VERSION } from "../version";
import { isMcpToken, McpService } from "./mcp";
import { isMcpTool, type McpDefinition } from "../mcp";
import { createAuthenticate, type AuthConfig, type AuthenticateCtx } from "./jwt";
import { checkEnvVar, encryptStoredEnvVars, processEnvVars, readEnvVars, writeEnvVars, type EnvVars, type StoredEnvVar } from "./env-vars";
import { secretKey } from "./secrets";
import { totalsReader, type ItemChange } from "./totals";
import {
  activeDeployment,
  activeDeploymentId,
  getDeployment,
  previousDeployment,
  releaseModules,
  saveDeployment,
  setActiveDeployment,
  toDeployment,
  type Deployment,
  type StoredDeployment,
} from "./deployments";

export type Modules = Record<string, Record<string, unknown>>;
export type Authenticate = (token: string, ctx: AuthenticateCtx) => Promise<UserIdentity | null> | UserIdentity | null;
export type Logger = { info(msg: string): void; warn(msg: string): void; error(msg: string): void; debug?(msg: string): void };

/** A project's code: everything `onebase deploy` replaces in a running server. */
export type ProjectCode = {
  schema: SchemaDefinition<any> | null;
  modules: Modules;
  http: HttpRouter | null;
  auth: AuthConfig | null;
  crons: CronJob[];
  /** components.ts's default export. */
  components: ComponentsDefinition | null;
  /** Where the code came from, so action workers can load it too (none: actions run on the main thread). */
  source?: CodeSource | null;
  /** The onebase version a pushed bundle was built with (unknown for older bundles). */
  builtWith?: string | null;
};

/** A warning when code built with onebase `builtWith` may not run right on this server. */
export function versionWarning(builtWith: string | null | undefined, server = VERSION): string | null {
  if (!builtWith || compatibleVersions(builtWith, server)) return null;
  return (
    `This code was built with onebase ${builtWith}, but the server runs ${server}. ` +
    `Deploy from a project on onebase ${server}, or run the server on ${builtWith}.`
  );
}

export type DeployResult = {
  id: string;
  created: number;
  functions: number;
  indexes: { created: string[]; dropped: string[] };
  /** Static files in the deployment (0: the server keeps serving its own --public). */
  files: number;
  warnings: string[];
  dryRun: boolean;
};

/** A component mounted in components.ts, as the runtime runs it. */
export type MountRuntime = MountCode & {
  scope: TableScope;
  /** App tables this mount follows. */
  hooks: ResolvedHook[];
};

/** Who is calling: the app (null), a component, or the system (scheduler, crons, dashboard), which may call anything. */
type Caller = MountRuntime | null | "system";

const SYSTEM_SOURCES = new Set<CallSource>(["scheduler", "cron", "dashboard"]);

/** Code checked and ready to install. */
type PreparedCode = {
  code: ProjectCode;
  functions: Map<string, RegisteredFunction>;
  /** Component functions: which mount each belongs to, and whether it's internal to the component. */
  componentFunctions: Map<string, { mount: MountRuntime; internal: boolean }>;
  mounts: Map<string, MountRuntime>;
  catalog: Catalog | null;
  /** crons.ts's jobs and every mount's. */
  crons: CronJob[];
  auth: AuthService | null;
  authenticate: Authenticate | null;
  mcp: McpService | null;
};

export type RuntimeOptions = {
  driver: Driver;
  schema: SchemaDefinition<any> | null;
  modules: Modules;
  /** Where file bytes go (default: a temporary local directory). */
  blobs?: BlobBackend;
  http?: HttpRouter | null;
  /** auth.config.ts: built-in sign-in methods, external JWT providers and/or authenticate(). */
  auth?: AuthConfig | null;
  /** A token verifier to use instead of the one built from `auth`. */
  authenticate?: Authenticate | null;
  crons?: CronJob[];
  /** components.ts's default export. */
  components?: ComponentsDefinition | null;
  /** Public base URL used for file URLs, e.g. https://api.example.com. */
  siteUrl?: string;
  /** Dev mode: full error messages to clients and index warnings. */
  dev?: boolean;
  log?: Logger;
  /**
   * Imports the source of a bundle pushed with `onebase deploy`. Without it the runtime ignores
   * deployments and refuses new ones; dev mode always does.
   */
  loadCode?: ((source: string, id: string) => Promise<ProjectCode>) | null;
  /** A bundle that takes longer than this to load is refused (default 30s). */
  loadTimeoutMs?: number;
  /** How long a query, mutation or action may run (default: DEFAULT_TIME_LIMITS). */
  timeLimits?: Partial<TimeLimits>;
  /** Where the code above came from, so actions can run on worker threads (none: on the main thread). */
  source?: CodeSource | null;
  /**
   * Worker threads for actions, at most (default: $ONEBASE_ACTION_WORKERS, else one per CPU core up
   * to 8). 0 runs actions on the main thread. Only code with a `source` runs on workers.
   */
  actionWorkers?: number;
  /** The workers' program (default: onebase's own; a binary from `onebase build` has its own). */
  actionWorkerEntry?: string | URL;
  /**
   * Worker threads that run slow queries and re-run live ones in the background, each with its own
   * read-only connection (default: $ONEBASE_QUERY_WORKERS, else up to 2, by the machine's cores). 0 keeps
   * every query on the main thread. Only for SQLite on a file, outside dev mode, and code with a
   * `source`. See query-pool.ts.
   */
  queryWorkers?: number;
  /**
   * How long a round of background re-runs works on the main thread before the rest of it goes to
   * the query workers (default: QUERY_WORKERS_AFTER_MS). 0 sends every background re-run to a
   * worker, even while the first one is still loading the code.
   */
  queryWorkersAfterMs?: number;
  /**
   * A query whose runs take this many ms runs on a query worker from then on (default:
   * $ONEBASE_SLOW_QUERY_MS, else SLOW_QUERY_MS). 0: only background re-runs do.
   */
  slowQueryMs?: number;
  /** How much one query or mutation may read and write (default: DEFAULT_CALL_LIMITS). */
  callLimits?: Partial<CallLimits>;
  /** Applies stored environment variables to process.env (default: the process's one). */
  envVars?: EnvVars;
  /** The caller already ran driver.init() (to read stored variables before loading the code). */
  driverReady?: boolean;
  /** Largest file confirmUpload() accepts unless told otherwise; the server's --max-upload (default 1 GB). */
  maxUploadBytes?: number;
};

/** ctx.storage.generateUploadUrl({ direct: true, ... }) */
export type DirectUploadOptions = { direct: true; contentType?: string; expiresIn?: number };

/** Where and how the client sends a file's bytes; then a mutation calls confirmUpload(storageId). */
export type DirectUploadUrl = {
  storageId: string;
  url: string;
  /** PUT: straight to the bucket. POST: this server's upload endpoint (a backend without presigned uploads, like local disk). */
  method: "PUT" | "POST";
  /** Headers to send with the request (Content-Type, when one was given). */
  headers: Record<string, string>;
  /** When the URL stops working, in ms since the epoch. */
  expiresAt: number;
  /** Whether the bytes go straight to storage, bypassing this server. */
  direct: boolean;
};

export type ConfirmUploadOptions = {
  /** Largest size accepted, in bytes (default: the server's --max-upload). */
  maxBytes?: number;
  /** Types accepted, exact ("image/png") or by family ("image/*"); default: any. */
  contentTypes?: string[];
};

const SWEEP_INTERVAL_MS = 10 * 60_000;
/** Deleted files looked up and noted down together. */
const FILES_AT_ONCE = 500;
/** How long a deleted file's note may outlast its bytes. */
const FORGET_AFTER_MS = 500;
/** A shutdown waits this long at most for the bytes of deleted files. The next start deletes the rest. */
const FINISH_MS = 2_000;
/** A vector search waits this often for its index to load beside other reads; if it still isn't there, the search loads it itself. */
const MAX_VECTOR_WAITS = 3;

/** What an environment variable change did. */
export type EnvChange = {
  /** Names whose stored value changed. */
  changed: string[];
  /** Changed names the server's own environment sets, so the stored value has no effect. */
  overridden: string[];
  /** How the code picked up the change: reloaded (a deployment), re-prepared (local code: values read at load need a restart), or nothing to do. */
  reload: "deployment" | "local" | "none";
  /** Set when the deployment failed to reload with the new values; the old code keeps running. */
  error?: string;
};

/** How long one call may run, in ms; 0 means no limit. */
export type TimeLimits = { queryMs: number; mutationMs: number; actionMs: number };
export const DEFAULT_TIME_LIMITS: TimeLimits = { queryMs: 10_000, mutationMs: 10_000, actionMs: 10 * 60_000 };

/**
 * A call's time limit. A function can't be stopped mid-await, so once the limit passes the call
 * is answered with an error, and whatever the function still tries afterwards fails here instead
 * of reaching the database (by then, another call's transaction).
 */
class Deadline {
  expired: OnebaseError | null = null;
  private listeners: (() => void)[] = [];

  /** Calls `fn` once the deadline passes. */
  onExpire(fn: () => void) {
    if (this.expired) fn();
    else this.listeners.push(fn);
  }

  expire(error: OnebaseError) {
    this.expired = error;
    for (const fn of this.listeners.splice(0)) fn();
  }

  check() {
    if (this.expired) throw this.expired;
  }

  /** `fn`, refused once the deadline has passed. */
  guard<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args) => {
      this.check();
      return fn(...args);
    };
  }

  /** `tx`, refused once the deadline has passed. */
  exec(tx: Exec): Exec {
    return { all: this.guard(tx.all.bind(tx)), get: this.guard(tx.get.bind(tx)), run: this.guard(tx.run.bind(tx)), early: tx.early && this.guard(tx.early.bind(tx)) };
  }
}

export function formatMs(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}m` : ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

export type CallOptions = {
  identity?: UserIdentity | null;
  allowInternal?: boolean;
  /** The component making the call (null: the app); by default the system for the scheduler, crons and dashboard. */
  caller?: Caller;
  /** Where the call came from, for the dashboard's call log (default: "function"). */
  source?: CallSource;
};

/** Documents that don't match the schema: how many, and the first few. */
type InvalidDocuments = { invalid: number; examples: string[] };
/**
 * A document check done ahead of a deploy's transaction: the schema it was for, the tables it read, and what was written during and after it.
 * `since`: when it began, where the database can tell what was written since (Driver.moment). Then nothing is in `touched`.
 */
type PrecheckedDocuments = { fingerprint: string; read: Set<string>; touched: Set<string>; overflowed: boolean; since?: string };
/**
 * _meta "schema:tables", next to "schema" (the fingerprint, all that older versions know): each
 * table's validator when its documents last matched. Void unless `schema` is the fingerprint
 * stored there, so a schema recorded by an older version makes the next change check everything.
 */
type CheckedSchema = {
  schema: string;
  /** The onebase that checked. Another one may have other rules, so it checks every table once more. */
  onebase: string;
  tables: Record<string, AnyValidator>;
  /** Tables whose validator refuses something it accepted before. Another server may have written under the old one after the check, so the next change reads them again. */
  again: string[];
  /** Whether every table has been read since, in the background (recheck). */
  rechecked: boolean;
};
/** How long after a schema change every document is checked once more. By then other servers run the new code. */
const RECHECK_AFTER_MS = 60_000;
/** How many documents that reads at a time: few, since they may be large and requests wait for them. */
const RECHECK_BATCH = 100;
/** Past this many documents written during a precheck, the deploy checks everything again in its transaction. */
const MAX_PRECHECK_WRITES = 100_000;
/** Past this many written while a deploy built its indexes, they're all checked again before its transaction. */
const MAX_WRITES_BEFORE_RECHECK = 500;
/** This many or fewer are left to the deploy's transaction. */
const FEW_WRITES = 500;
/** From this many documents on (about 10 ms to scan), the dashboard's scans of a table run on a query worker. */
const LARGE_TABLE = 20_000;

/** What changed in a commit: exact writes, or (when too large to broadcast) just the tables. `missed`: not even those are known. */
export type CommitEvent = ({ writes: Write[]; tables?: undefined } | { tables: string[]; missed?: boolean; writes?: undefined }) & { settle?: Settle };

/** `idle`: whether it has nothing to do about any commit at the moment. */
export type CommitListener = ((event: CommitEvent) => Promise<void>) & { idle?: () => boolean };

/**
 * Which live queries a write waits for before it returns: the ones subscribed by an owner (a
 * connection, so its client gets the result and its updates together), "all", or none.
 */
export type Settle = object | "all" | undefined;

export const consoleLogger: Logger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(`\x1b[33mwarn\x1b[0m ${m}`),
  error: (m) => console.error(`\x1b[31merror\x1b[0m ${m}`),
  debug: (m) => console.debug(`\x1b[2m${m}\x1b[0m`),
};

/** One JSON object per line, for log collectors: {"time","level","msg"}. */
export const jsonLogger: Logger = (() => {
  const line = (level: string) => (msg: string) => void process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, msg })}\n`);
  return { info: line("info"), warn: line("warn"), error: line("error"), debug: line("debug") };
})();

/** Errors whose message is safe and useful to show to callers. */
function isUserFacing(err: unknown): boolean {
  return err instanceof OneBaseError || err instanceof OnebaseError;
}

export class FunctionError extends Error {
  constructor(
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type TxState = {
  tx: Exec;
  db: DatabaseImpl;
  /** Whose turn it is to use the transaction, for the function it was opened for. */
  turns: Turns;
  /** Set when a nested mutation's writes couldn't be undone: the transaction must not commit. */
  lost?: { error: unknown };
  writes: Write[];
  scheduled: boolean;
  /** Of those jobs, the one that this instance runs as soon as this is saved (see Scheduler.reserve). */
  direct: DirectJob[];
  /** Whether a mutation that's due went into the queue. */
  queued: boolean;
  /** What confirmUpload() asks for the copies of direct uploads, made before the transaction. */
  confirming?: Confirming;
  /** The bytes to delete after the commit, in the background: see finish(). */
  afterCommit: Leftover[];
  /** Auth sessions ended in this transaction; connections using them are signed out after commit. */
  revoked: string[];
  /** Per table hook: how many of `writes` it has been given. */
  hookCursors: Map<string, number>;
};

/** Commit broadcasts take up to this many bytes: Postgres refuses a NOTIFY of 8000, and the write with it. A commit that needs more: see largeCommit(). */
const MAX_BROADCAST = 7000;
/** A commit with more writes than this, or that needs more messages, only lists its tables. */
const MAX_TOLD = 200;
const MAX_PARTS = 8;
/** Ended sessions per broadcast message; more go in extra messages, so the cap above holds. */
const REVOKED_PER_MESSAGE = 100;

export class Runtime {
  readonly driver: Driver;
  // The project's code. A deploy replaces it; calls already running finish with the old code.
  schema: SchemaDefinition<any> | null = null;
  /** The app's tables and every mounted component's. */
  catalog: Catalog | null = null;
  readonly functions = new Map<string, RegisteredFunction>();
  readonly mounts = new Map<string, MountRuntime>();
  private readonly componentFunctions = new Map<string, { mount: MountRuntime; internal: boolean }>();
  http: HttpRouter | null = null;
  /** Built-in sign-in, when auth.config.ts lists methods. */
  auth: AuthService | null = null;
  private authenticate: Authenticate | null = null;
  /** Device pairing codes, for built-in sign-in and MCP. */
  readonly device = new DeviceService(this);
  /** The MCP server, when onebase/mcp.ts defines one. */
  mcp: McpService | null = null;
  private crons: CronJob[] = [];
  /** The `onebase deploy` push being run, if any. */
  deployment: Deployment | null = null;
  readonly dev: boolean;
  readonly log: Logger;
  readonly files: FileStore;
  readonly instanceId = newId();
  readonly calls = new CallLog();
  readonly startedAt = Date.now();
  /** Live counts reported by the HTTP layer, for the dashboard. */
  readonly stats = {
    connections: 0,
    subscriptions: () => 0,
    /** Live-query work so far: runs, background re-runs, entries shared or split, and re-runs still waiting. */
    sync: () => ({ runs: 0, background: 0, shared: 0, split: 0, waiting: 0 }),
    /** Write transactions started, and the time they spent waiting for the writer before that. */
    writes: 0,
    writeWaitMs: 0,
    /** Connections turned away because memory was short, and clients let go because they had stopped reading. */
    refused: 0,
    droppedSlow: 0,
  };
  private storageFullLogged = -Infinity;
  siteUrl: string;
  private readonly customAuthenticate: Authenticate | null;
  private readonly loadCode: RuntimeOptions["loadCode"];
  private readonly loadTimeoutMs: number;
  readonly timeLimits: TimeLimits;
  readonly callLimits: CallLimits;
  private revokeListeners: ((sessionIds: string[]) => void)[] = [];
  private deployListeners: (() => Promise<void> | void)[] = [];
  private cronRunner: CronRunner | null = null;
  /** Runs the current code's actions on worker threads; null: they run on the main thread. */
  actionPool: ActionPool | null = null;
  private readonly actionWorkers: number;
  private readonly actionWorkerEntry: string | URL;
  /** Runs the current code's slow queries, and re-runs its live ones, on worker threads; null: on the main thread. */
  queryPool: QueryPool | null = null;
  private readonly queryWorkers: number;
  /** See RuntimeOptions.queryWorkersAfterMs. */
  readonly queryWorkersAfterMs: number;
  private readonly slowQueryMs: number;
  /** Queries answered by a query worker, for /api/metrics. */
  queryWorkerRuns = 0;
  /**
   * Goes up each time the code is replaced (deploy, rollback, environment variables). A query
   * result from an older generation ran old code and must not be delivered.
   */
  codeGeneration = 0;
  private schedulerStarted = false;
  /** Mutations from this process run one at a time; other instances are handled by the driver. */
  private readonly mutations: SerialQueue | Semaphore;
  /** Deploys and rollbacks, one at a time, so the code running is always the one recorded. */
  private readonly deploys = new SerialQueue();
  private commitListeners: CommitListener[] = [];
  /** Scheduled jobs: the timer, claims, leases and recovery (scheduler.ts). */
  private readonly scheduler = new Scheduler(this);
  private uploadSweeper: ReturnType<typeof setInterval> | null = null;
  private readonly afterCommit = new AfterCommit();
  private readonly copies: UploadCopies;
  private readonly readAhead = new ReadAhead();
  private readonly queriesAhead = new QueriesAhead();
  /** Calls of finish() still at it. */
  private finishing = 0;
  private sweeping = false;
  /** Deleted files whose bytes are gone, which the database doesn't know yet. */
  private removed: string[] = [];
  private forgetTimer: ReturnType<typeof setTimeout> | null = null;
  private leftoverLogged = -Infinity;
  readonly maxUploadBytes: number;
  private lastCreationTime = 0;
  private readonly warnedQueries = new Set<string>();
  /** Signs function handles; loaded from the database by init(). */
  private handleKey: Buffer | null = null;
  private stopped = false;
  /** A deploy's document check in progress: every write adds the ids it touched (see precheckDocuments). */
  private precheck: PrecheckedDocuments | null = null;
  /** The check of all documents that follows a schema change, waiting or running (see recheck); replaced or null: it stops. */
  private rechecking: { fingerprint: string } | null = null;
  /** Whether one is due once the server has started. */
  private recheckDue = false;
  private recheckAfterMs = RECHECK_AFTER_MS;
  /** Fills the indexes a deploy adds, before its transaction. Only for a SQLite file. */
  private readonly indexBuilds: IndexBuilds | null;
  /** Builds the indexes a new schema adds before its transaction (Postgres only). */
  private readonly indexes: PostgresIndexes | null;
  /** Runs queries that wait for a connection together (Postgres only). */
  readonly readGroups: ReadGroups | null;
  /** Set by the server: told which function starts, to name it if the thread gets stuck (watchdog.ts). */
  watchdog: Watchdog | null = null;
  private draining = false;
  /** True once a shutdown has begun. */
  get shuttingDown() {
    return this.draining || this.stopped;
  }
  private readonly envVars: EnvVars;
  private readonly driverReady: boolean;
  /** The code being run, so a change of environment variables can prepare it again. */
  private current!: PreparedCode;

  constructor(opts: RuntimeOptions) {
    installGuards();
    this.driver = opts.driver;
    this.indexBuilds = opts.driver instanceof SqliteDriver && opts.driver.path !== ":memory:" ? new IndexBuilds(opts.driver, () => this.log, () => this.shuttingDown) : null;
    this.indexes = opts.driver instanceof PostgresDriver && opts.driver.connect ? new PostgresIndexes(opts.driver, () => this.log, () => this.shuttingDown) : null;
    // Postgres decides which transactions conflict (and those are retried), so this process's
    // mutations needn't queue behind each other there: $ONEBASE_WRITE_CONCURRENCY run at once.
    const writers = this.driver.kind === "postgres" ? Math.max(1, Math.floor(envNumber("ONEBASE_WRITE_CONCURRENCY") ?? 1)) : 1;
    this.mutations = writers > 1 ? new Semaphore(writers) : new SerialQueue();
    // Without connect(), it's the Blood server's driver, which has the connections elsewhere.
    const together = this.driver instanceof PostgresDriver && this.driver.connect ? Math.floor(envNumber("ONEBASE_READ_GROUP") ?? MAX_READ_GROUP) : 1;
    this.readGroups = together > 1 ? new ReadGroups(this.driver, together) : null;
    this.customAuthenticate = opts.authenticate ?? null;
    this.dev = opts.dev ?? false;
    this.log = opts.log ?? consoleLogger;
    this.loadCode = this.dev ? null : opts.loadCode;
    this.envVars = opts.envVars ?? processEnvVars();
    this.driverReady = opts.driverReady ?? false;
    this.loadTimeoutMs = opts.loadTimeoutMs ?? 30_000;
    this.actionWorkers = opts.actionWorkers ?? envNumber("ONEBASE_ACTION_WORKERS") ?? defaultActionWorkers();
    this.actionWorkerEntry = opts.actionWorkerEntry ?? defaultWorkerEntry();
    this.queryWorkers = Math.floor(opts.queryWorkers ?? envNumber("ONEBASE_QUERY_WORKERS") ?? defaultQueryWorkers());
    this.queryWorkersAfterMs = opts.queryWorkersAfterMs ?? QUERY_WORKERS_AFTER_MS;
    this.slowQueryMs = opts.slowQueryMs ?? envNumber("ONEBASE_SLOW_QUERY_MS") ?? SLOW_QUERY_MS;
    this.timeLimits = { ...DEFAULT_TIME_LIMITS };
    for (const [key, ms] of Object.entries(opts.timeLimits ?? {}) as [keyof TimeLimits, number | undefined][]) {
      if (ms === undefined) continue; // unset: keep the default
      if (!(ms >= 0)) throw new Error(`timeLimits.${key} must be a number of ms (0 for no limit), got ${ms}.`);
      this.timeLimits[key] = ms;
    }
    this.callLimits = { ...DEFAULT_CALL_LIMITS };
    for (const [key, n] of Object.entries(opts.callLimits ?? {}) as [keyof CallLimits, number | undefined][]) {
      if (n === undefined) continue;
      if (!(n >= 0)) throw new Error(`callLimits.${key} must be a non-negative number (0 for no limit), got ${n}.`);
      this.callLimits[key] = n;
    }
    this.files = new FileStore(opts.blobs ?? new LocalBlobs(mkdtempSync(join(tmpdir(), "onebase-files-"))), () => this.nextCreationTime());
    this.copies = new UploadCopies(this.files.backend);
    this.siteUrl = (opts.siteUrl ?? "http://localhost:8090").replace(/\/$/, "");
    this.maxUploadBytes = opts.maxUploadBytes ?? DEFAULT_MAX_BODY_BYTES;
    const code = {
      schema: opts.schema,
      modules: opts.modules,
      http: opts.http ?? null,
      auth: opts.auth ?? null,
      crons: opts.crons ?? [],
      components: opts.components ?? null,
      source: opts.source ?? null,
    };
    this.setCode(this.prepare(code), null);
  }

  /**
   * Creates system tables and schema indexes, checks existing data, and starts listening to other
   * instances. A deployment pushed with `onebase deploy` replaces the code given to the constructor.
   */
  async init(): Promise<{ created: string[]; dropped: string[] }> {
    if (!this.driverReady) await this.driver.init();
    // First: an older onebase must not touch a database a newer one has migrated.
    const storage = await checkStorage(this.driver, { log: (m) => this.log.info(m) });
    if (storage.previous && compareVersions(storage.previous, VERSION) < 0) this.log.info(`Upgraded from onebase ${storage.previous} to ${VERSION}.`);
    if (storage.previous && compareVersions(storage.previous, VERSION) > 0) {
      this.log.warn(`This database was last opened by onebase ${storage.previous}, newer than this ${VERSION}. It runs, but go back to ${storage.previous} when you can.`);
    }
    await this.indexBuilds?.removeLeftovers();
    this.handleKey = await this.loadHandleKey();
    // Values saved before $ONEBASE_SECRET_KEY was set are encrypted now.
    if (secretKey()) {
      const sealed = await this.withWriter(encryptStoredEnvVars);
      if (sealed) this.log.info(`Encrypted ${sealed} stored environment variable(s) with $ONEBASE_SECRET_KEY.`);
    }
    // Before a deployment loads, so its top level sees them. Local code was loaded already
    // (startApp reads them first when it can); prepare it again in case they changed anything.
    if (this.envVars.apply(await this.driver.read(readEnvVars)).length) this.setCode(this.prepare(this.current.code), null);
    let applied: { result: { created: string[]; dropped: string[] }; warnings: string[]; recheck: boolean } | null = null;
    while (!applied) {
      const stored = this.loadCode ? await this.driver.read((tx) => activeDeployment(tx)) : null;
      if (stored) {
        try {
          const prepared = await this.load(stored);
          this.setCode(prepared, toDeployment(stored));
          const mismatch = versionWarning(prepared.code.builtWith);
          if (mismatch) this.log.warn(`Deployment ${stored.id}: ${mismatch}`);
          releaseModules(stored.id); // anything left from an earlier deployment is replaced
        } catch (err) {
          throw new OnebaseError(
            `Couldn't load deployment ${stored.id} (pushed ${new Date(stored.created).toISOString()}): ${err instanceof Error ? err.message : String(err)}\n` +
              `Fix what it needs (often an environment variable) and restart, or start with --no-deploy to run the local code instead.`,
          );
        }
      }
      this.auth?.check();
      // Null when another instance deployed in the meantime: start again with its code.
      applied = await this.applyStartupSchema(stored?.id ?? null);
    }
    for (const w of applied.warnings) this.log.warn(w);
    this.recheckDue = applied.recheck;
    const newest = await this.driver.read((tx) => newestCreationTime(tx, this.driver.dialect));
    this.lastCreationTime = Math.max(this.lastCreationTime, newest);
    if (this.driver.shared && this.driver.subscribe) {
      await this.driver.subscribe(
        (message) => void this.onRemoteCommit(message),
        () => void this.afterMissed(),
      );
      // A deploy that committed before we were listening was never announced to us.
      await this.syncDeployment();
    }
    this.startBackfills();
    return applied.result;
  }

  /** The key function handles are signed with: one per database, so handles work on every instance and after restarts. */
  private async loadHandleKey(): Promise<Buffer> {
    const value = await this.driver.write(async (tx) => {
      // Keeps the stored key if there is one (another instance may have just written it).
      await tx.run(`INSERT INTO _meta ("key", value) VALUES ('handles', ?) ON CONFLICT("key") DO UPDATE SET value = _meta.value`, [
        randomBytes(32).toString("base64"),
      ]);
      return (await tx.get(`SELECT value FROM _meta WHERE "key" = 'handles'`))!.value as string;
    });
    return Buffer.from(value, "base64");
  }

  /** Startup's index update and document check, unless the active deployment is no longer `expected`. */
  private async applyStartupSchema(expected: string | null) {
    // Other instances may be serving requests, which this shouldn't hold up. Checked before any index is built for nothing.
    const prechecked = this.indexes && (await this.precheckDocuments(this.catalog));
    const indexes = await this.indexes?.prepare(this.catalog);
    const applied = await this.driver
      .write(async (tx) => {
        // Applying this schema after another instance deployed would drop that deployment's indexes.
        if (this.loadCode && (await activeDeploymentId(tx)) !== expected) return null;
        const result = await applySchema(tx, this.driver.dialect, this.catalog, indexes?.built);
        const { warnings, recheck, record } = await this.checkDocuments(tx, this.catalog, prechecked);
        await record();
        return { result, warnings, recheck };
      })
      .finally(() => indexes?.done());
    if (applied?.result.created.length) await this.driver.optimize?.(); // new indexes need statistics too
    return applied;
  }

  /**
   * The tables whose documents are validated, and a fingerprint of their validators. With
   * schemaValidation off only component tables are checked; turning it back on changes the
   * fingerprint, so everything is checked again then.
   */
  private checkedTables(catalog: Catalog) {
    const tables = Object.entries(catalog.tables).filter(([t]) => validatesTable(catalog, t)) as [string, { validator: AnyValidator }][];
    const fingerprint = new Bun.CryptoHasher("sha256").update(JSON.stringify(tables.map(([t, d]) => [t, d.validator]))).digest("hex");
    return { tables, fingerprint };
  }

  private async checkedSchema(tx: Exec): Promise<{ fingerprint: string | null; checked: CheckedSchema | null }> {
    const rows = await tx.all(`SELECT "key", value FROM _meta WHERE "key" IN ('schema', 'schema:tables')`);
    const value = (key: string) => (rows.find((r) => r.key === key)?.value as string | undefined) ?? null;
    const fingerprint = value("schema");
    let checked: CheckedSchema | null = null;
    try {
      checked = JSON.parse(value("schema:tables") ?? "null");
    } catch {} // unreadable is as good as none: everything is checked
    return { fingerprint, checked: checked && checked.schema === fingerprint ? checked : null };
  }

  private async recordSchema(tx: Exec, checked: CheckedSchema) {
    const upsert = "INSERT INTO _meta (\"key\", value) VALUES (?, ?) ON CONFLICT(\"key\") DO UPDATE SET value = excluded.value";
    await tx.run(upsert, ["schema:tables", JSON.stringify(checked)]);
    await tx.run(upsert, ["schema", checked.schema]);
  }

  /**
   * Which of `tables` have to be read: all but those whose documents were checked against a
   * validator that the new one covers. The code running here has to agree, or it may have written
   * something else since. `narrowed` are the ones that aren't covered.
   */
  private tablesToCheck(tables: [string, { validator: AnyValidator }][], checked: CheckedSchema | null) {
    const before = new Map(Object.entries(checked?.tables ?? {}));
    const running = new Map(this.catalog ? this.checkedTables(this.catalog).tables : []);
    const covered = (t: string, now: AnyValidator) => {
      const [old, ours] = [before.get(t), running.get(t)?.validator];
      return Boolean(old && ours && covers(now, old) && covers(now, ours));
    };
    const narrowed = tables.filter(([t, def]) => !covered(t, def.validator)).map(([t]) => t);
    const again = new Set([...narrowed, ...(checked?.again ?? [])]);
    return { narrowed, unread: checked?.onebase === VERSION ? tables.filter(([t]) => again.has(t)) : tables };
  }

  private checkRows(table: string, def: { validator: AnyValidator }, rows: Row[], found: InvalidDocuments) {
    for (const row of rows) {
      const errors = validate(def.validator, this.driver.dialect.parseDoc(row.doc), "document");
      if (!errors.length) continue;
      found.invalid++;
      if (found.examples.length < 5) found.examples.push(`${table} ${row.id}: ${errors.slice(0, 3).join("; ")}`);
    }
  }

  /** Checks a table `size` documents at a time, read with `all`; `between` runs after each batch. */
  private async checkTable(
    table: string,
    def: { validator: AnyValidator },
    found: InvalidDocuments,
    all: (sql: string, params: unknown[]) => Promise<Row[]>,
    between?: () => Promise<void>,
    size = 500,
  ) {
    const d = this.driver.dialect;
    let after: [number, string] = [-1, ""];
    for (;;) {
      const next = besideCreation(d, ">", ...after);
      const rows = await all(`SELECT id, ct, doc FROM documents WHERE tbl = ? AND ${next.sql} ORDER BY ct, id LIMIT ${size}`, [table, ...next.params]);
      this.checkRows(table, def, rows, found);
      if (rows.length < size) break;
      after = [Number(rows[rows.length - 1]!.ct), rows[rows.length - 1]!.id as string];
      await between?.();
    }
  }

  /** Checks the documents with these ids, in the tables that are checked. */
  private async checkWritten(
    ids: string[],
    tables: [string, { validator: AnyValidator }][],
    found: InvalidDocuments,
    all: (sql: string, params: unknown[]) => Promise<Row[]>,
  ) {
    const byTable = new Map(tables);
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      for (const row of await all(`SELECT id, tbl, doc FROM documents WHERE id IN (${batch.map(() => "?").join(", ")})`, batch)) {
        const def = byTable.get(row.tbl as string);
        if (def) this.checkRows(row.tbl as string, def, [row], found);
      }
    }
  }

  /** What was written since a precheck began, or null when that's too much to look at one by one. */
  private async writtenSince(tx: Exec, prechecked: PrecheckedDocuments): Promise<string[] | null> {
    if (prechecked.overflowed) return null;
    if (prechecked.since === undefined) return [...prechecked.touched];
    const ids = await this.driver.writtenSince!(tx, prechecked.since, MAX_PRECHECK_WRITES + 1);
    return ids.length > MAX_PRECHECK_WRITES ? null : ids;
  }

  private mismatches({ invalid, examples }: InvalidDocuments) {
    return (
      `schema.ts doesn't match ${invalid} existing document${invalid === 1 ? "" : "s"}:\n  - ${examples.join("\n  - ")}` +
      (invalid > examples.length ? `\n  - … and ${invalid - examples.length} more` : "")
    );
  }

  private schemaMismatch(found: InvalidDocuments) {
    return new OnebaseError(
      this.mismatches(found) +
        `\nMake the schema accept the data (v.optional(...), v.union(...)), or fix the data: start with ` +
        `defineSchema({ ... }, { schemaValidation: false }), update the documents in a mutation (or the dashboard), then turn validation back on.`,
    );
  }

  /**
   * A deploy's document check, without the write lock. Checking documents inside the
   * deploy's transaction would hold up every write (and, with one thread, every request) for as
   * long as the scan takes. So the scan happens first, a batch at a time with requests served in
   * between, while the ids of documents written meanwhile are collected; the transaction then
   * only re-checks those (checkDocuments). Postgres can say itself what was written, by this
   * instance or another one.
   *
   * Returns null when there is nothing to gain: no schema, an unchanged one, or another shared
   * database, where other instances write too and their writes can't be collected in time. The
   * caller must call endPrecheck() once its transaction is over.
   */
  private async precheckDocuments(catalog: Catalog | null): Promise<PrecheckedDocuments | null> {
    if (!catalog || (this.driver.shared && !this.driver.moment)) return null;
    const { tables, fingerprint } = this.checkedTables(catalog);
    const stored = await this.driver.read((tx) => this.checkedSchema(tx));
    if (stored.fingerprint === fingerprint) return null;
    const { unread } = this.tablesToCheck(tables, stored.checked);
    const prechecked: PrecheckedDocuments = { fingerprint, read: new Set(unread.map(([t]) => t)), touched: new Set(), overflowed: false, since: await this.driver.moment?.() };
    if (prechecked.since === undefined) this.precheck = prechecked;
    const found: InvalidDocuments = { invalid: 0, examples: [] };
    const read = (sql: string, params: unknown[]) => this.driver.read((tx) => tx.all(sql, params));
    const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
    const check = async (all: typeof read) => {
      for (const [table, def] of unread) await this.checkTable(table, def, found, all, breathe);
    };
    try {
      // On Postgres in one transaction, which holds up nobody there: one for each batch would take four trips instead of one.
      if (prechecked.since === undefined) await check(read);
      else await this.driver.read((tx) => check((sql, params) => tx.all(sql, params)));
    } catch (err) {
      this.endPrecheck();
      throw err;
    }
    if (found.invalid) {
      this.endPrecheck();
      throw this.schemaMismatch(found);
    }
    await this.checkMeanwhile(prechecked, tables);
    return prechecked;
  }

  /**
   * Checks what was written since a precheck began, if that's more than a few documents: during a
   * long check, or while indexes were built. That takes a moment too, and less is written during
   * it. False if it was too much. Only for Postgres: elsewhere the transaction does it.
   */
  private async checkMeanwhile(prechecked: PrecheckedDocuments, tables: [string, { validator: AnyValidator }][]): Promise<boolean> {
    for (let round = 0; prechecked.since !== undefined && round < 5; round++) {
      const since = await this.driver.moment!();
      const ids = await this.driver.read((tx) => this.writtenSince(tx, prechecked));
      if (!ids) return false;
      if (ids.length <= FEW_WRITES) break;
      const found: InvalidDocuments = { invalid: 0, examples: [] };
      await this.checkWritten(ids, tables, found, (sql, params) => this.driver.read((tx) => tx.all(sql, params)));
      if (found.invalid) throw this.schemaMismatch(found);
      if (prechecked.since === since) break; // the same transaction is still open: it would be the same documents again
      prechecked.since = since;
    }
    return true;
  }

  private endPrecheck() {
    this.precheck = null;
  }

  /**
   * When schema.ts (or a component's schema) changes, stored documents are checked against it,
   * like a Convex deploy: those of every table whose validator might refuse something it accepted
   * before (tablesToCheck). Returns warnings about data the schema ignores, whether a recheck()
   * is due, and `record`, which saves that the data matches, so an unchanged schema costs nothing.
   * Call it last: MySQL commits what was written so far when it creates an index, and a deploy can
   * still fail after that.
   */
  private async checkDocuments(
    tx: Exec,
    catalog: Catalog | null,
    prechecked: PrecheckedDocuments | null = null,
  ): Promise<{ warnings: string[]; recheck: boolean; record: () => Promise<void> }> {
    if (!catalog) {
      return { warnings: [], recheck: false, record: async () => void (await tx.run(`DELETE FROM _meta WHERE "key" IN ('schema', 'schema:tables')`)) };
    }
    const { tables, fingerprint } = this.checkedTables(catalog);
    const stored = await this.checkedSchema(tx);
    const checked = (onebase: string, again: string[]): CheckedSchema => ({
      schema: fingerprint,
      onebase,
      tables: Object.fromEntries(tables.map(([t, d]) => [t, d.validator])),
      again,
      rechecked: false,
    });
    if (stored.fingerprint === fingerprint) {
      // Checked by an older version, which didn't keep the tables. Keep them now, as not checked by this one.
      const record = async () => void (stored.checked || (await this.recordSchema(tx, { ...checked("", []), rechecked: true })));
      return { warnings: [], recheck: stored.checked?.rechecked === false, record };
    }

    const found: InvalidDocuments = { invalid: 0, examples: [] };
    const { unread, narrowed } = this.tablesToCheck(tables, stored.checked);
    const written = prechecked?.fingerprint === fingerprint ? await this.writtenSince(tx, prechecked) : null;
    if (written) {
      // These tables were read a moment ago without the write lock (precheckDocuments). Only the
      // documents written since then need another look, which is what keeps this transaction short.
      await this.checkWritten(written, tables, found, (sql, params) => tx.all(sql, params));
    }
    for (const [table, def] of unread) {
      if (!written || !prechecked!.read.has(table)) await this.checkTable(table, def, found, (sql, params) => tx.all(sql, params));
    }
    if (found.invalid) throw this.schemaMismatch(found);
    const known = new Set(Object.keys(catalog.tables));
    const orphans = (await tx.all("SELECT DISTINCT tbl FROM documents"))
      .map((r) => r.tbl as string)
      .filter((t) => !known.has(t) && !(catalog.open && tableMount(t) === null));
    const unmounted = new Map<string, string[]>();
    for (const t of orphans) {
      const mount = tableMount(t);
      if (mount) unmounted.set(mount, [...(unmounted.get(mount) ?? []), t]);
    }
    const warnings = [
      ...orphans
        .filter((t) => tableMount(t) === null)
        .map((t) => `Table "${t}" has documents but isn't in schema.ts, so functions can't read them. Add it back to keep using them.`),
      ...[...unmounted].map(
        ([mount, ts]) =>
          `Component "${mount}" isn't mounted in components.ts anymore, but its tables (${ts.join(", ")}) keep their documents. ` +
          `Mount it again under the same name to use them, or delete them from the dashboard.`,
      ),
    ];
    return { warnings, recheck: true, record: () => this.recordSchema(tx, checked(VERSION, narrowed)) };
  }

  /**
   * Checks every document once more in the background after a schema change, whether the change
   * read its table or not. So a document that got past the validators is heard of: written by a
   * server that runs another schema, put into the database directly, or skipped by a mistake
   * here. Its table is then read at the next change, which refuses it. A server that stops before
   * it's through starts over the next time.
   */
  private recheckSoon() {
    if (!this.catalog || !this.schedulerStarted) return;
    const { tables, fingerprint } = this.checkedTables(this.catalog);
    if (this.rechecking?.fingerprint === fingerprint) return;
    const own = (this.rechecking = { fingerprint });
    const over = () => this.rechecking !== own || this.shuttingDown;
    const run = async () => {
      try {
        if (!over()) await this.recheck(tables, fingerprint, over);
      } catch (err) {
        if (!over()) this.log.warn(`Couldn't check the documents against schema.ts in the background: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (this.rechecking === own) this.rechecking = null;
      }
    };
    setTimeout(() => void run(), this.recheckAfterMs).unref?.();
  }

  private async recheck(tables: [string, { validator: AnyValidator }][], fingerprint: string, over: () => boolean) {
    const found: InvalidDocuments = { invalid: 0, examples: [] };
    const wrong: string[] = [];
    let from = performance.now();
    // Requests go first: it rests four times as long as it worked.
    const rest = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(10, 4 * (performance.now() - from))));
      if (over()) throw new Error("stopped");
      from = performance.now();
    };
    for (const [table, def] of tables) {
      const before = found.invalid;
      await this.checkTable(table, def, found, (sql, params) => this.driver.read((tx) => tx.all(sql, params)), rest, RECHECK_BATCH);
      if (found.invalid > before) wrong.push(table);
      await rest();
    }
    const current = await this.withWriter(async (tx) => {
      const { checked } = await this.checkedSchema(tx);
      // Another server has changed the schema meanwhile, so what was found may be right by now.
      if (checked?.schema !== fingerprint) return false;
      await this.recordSchema(tx, { ...checked, again: [...new Set([...checked.again, ...wrong])], rechecked: true });
      return true;
    });
    if (!current || !found.invalid) return;
    this.log.warn(
      `${this.mismatches(found)}\nThey got past the validators: written by a server that runs another schema, or directly in the database. ` +
        `Update or delete them in a mutation or the dashboard. Until then a change of schema.ts that doesn't accept them is refused.`,
    );
  }

  // ---- Code & deploys ----

  /** Collects a project's functions and components and builds its sign-in, without installing anything yet. */
  private prepare(code: ProjectCode): PreparedCode {
    const { functions, componentFunctions, mounts } = indexCode(code, (mount): MountRuntime => ({ ...mount, scope: TableScope.component(mount.name), hooks: [] }));
    for (const mount of mounts.values()) {
      mount.hooks = this.resolveHooks(mount, code.schema, functions);
      if (mount.httpPrefix && /^\/(api|_admin|_onebase)(\/|$)/.test(mount.httpPrefix)) {
        throw new OnebaseError(`Component "${mount.name}": httpPrefix "${mount.httpPrefix}" is taken by onebase itself; pick another.`);
      }
    }
    const crons = [...code.crons, ...[...mounts.values()].flatMap((mount) => this.componentCrons(mount))];
    const catalog = buildCatalog(code.schema, [...mounts.values()].map((m) => ({ mount: m.name, schema: m.definition.schema })));
    return {
      code,
      functions,
      componentFunctions,
      mounts,
      catalog,
      crons,
      auth: code.auth?.methods?.length ? new AuthService(this, code.auth) : null,
      authenticate: this.customAuthenticate ?? (code.auth ? createAuthenticate(code.auth) : null),
      mcp: this.prepareMcp(code, functions),
    };
  }

  /** onebase/mcp.ts's server, with every tool() in the app; null when the app serves no MCP. */
  private prepareMcp(code: ProjectCode, functions: Map<string, RegisteredFunction>): McpService | null {
    const definition = code.modules.mcp?.default as McpDefinition | undefined;
    const hasTools = [...functions].some(([name, fn]) => isMcpTool(fn) && !name.startsWith("components/"));
    if (definition?.__onebase !== "mcp") {
      if (hasTools) throw new OnebaseError('The app defines MCP tools, but onebase/mcp.ts has no `export default defineMcp({ name: "..." })` (from "onebase/mcp").');
      return null;
    }
    return new McpService(this, definition, functions);
  }

  /** A mount's cron jobs, named "components/<mount>/<name>" so they can't clash with the app's. */
  private componentCrons(mount: MountRuntime): CronJob[] {
    const where = `Component "${mount.name}" (${mount.definition.name})`;
    return (mount.definition.crons?.(mount.config) ?? []).map((cron) => {
      if (typeof cron?.name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(cron.name)) throw new OnebaseError(`${where}: cron jobs need a name (letters, digits, _ . -).`);
      const fn = mount.names.get(cron.fn);
      if (!fn) throw new OnebaseError(`${where}: cron "${cron.name}" must run one of the component's own functions.`);
      let schedule: CronJob["schedule"];
      if (typeof cron.schedule === "string") {
        parseCron(cron.schedule);
        schedule = { type: "cron", expression: cron.schedule };
      } else {
        const ms = ((cron.schedule?.hours ?? 0) * 3600 + (cron.schedule?.minutes ?? 0) * 60 + (cron.schedule?.seconds ?? 0)) * 1000;
        if (!(ms >= 1000)) throw new OnebaseError(`${where}: cron "${cron.name}" needs an interval of at least 1 second, e.g. { minutes: 5 }.`);
        schedule = { type: "interval", ms };
      }
      return { name: `components/${mount.name}/${cron.name}`, schedule, fn, args: cron.args ?? {} };
    });
  }

  /**
   * The handler for an HTTP request: an http.ts route first, then a component's route under its
   * prefix (so the app can always override one).
   */
  lookupHttp(method: string, pathname: string): { handler: HttpAction; mount: MountRuntime | null } | null {
    return lookupRoute(this.http, this.mounts.values(), method, pathname);
  }

  /** A mount's table hooks, checked: they follow app tables and run the component's own functions. */
  private resolveHooks(mount: MountRuntime, schema: SchemaDefinition<any> | null, functions: Map<string, RegisteredFunction>): ResolvedHook[] {
    const where = `Component "${mount.name}" (${mount.definition.name})`;
    const own = (fn: RegisteredFunction | undefined, what: string) => {
      const name = fn && mount.names.get(fn);
      if (!name || fn!.type !== "mutation") throw new OnebaseError(`${where}: a table hook's ${what} must be one of its own mutations, listed in its functions.`);
      return { name, fn: functions.get(name)! };
    };
    const hooks: ResolvedHook[] = [];
    for (const hook of mount.definition.hooks?.(mount.config) ?? []) {
      if (typeof hook?.table !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(hook.table)) {
        throw new OnebaseError(`${where}: a table hook needs the name of an app table.`);
      }
      if (schema && !(hook.table in schema.tables)) {
        throw new OnebaseError(`${where} follows table "${hook.table}", which isn't in schema.ts. Known tables: ${Object.keys(schema.tables).join(", ") || "(none)"}.`);
      }
      if (hooks.some((h) => h.table === hook.table)) throw new OnebaseError(`${where} has two hooks on "${hook.table}".`);
      hooks.push({
        mount: mount.name,
        table: hook.table,
        key: `hook:${mount.name}:${hook.table}`,
        onChange: own(hook.onChange, "onChange"),
        reset: hook.reset ? own(hook.reset, "reset") : null,
        fingerprint: hook.fingerprint ?? "",
      });
    }
    return hooks;
  }

  private setCode(prepared: PreparedCode, deployment: Deployment | null) {
    this.current = prepared;
    this.schema = prepared.code.schema;
    this.catalog = prepared.catalog;
    this.mounts.clear();
    for (const [name, mount] of prepared.mounts) this.mounts.set(name, mount);
    this.componentFunctions.clear();
    for (const [name, info] of prepared.componentFunctions) this.componentFunctions.set(name, info);
    this.http = prepared.code.http;
    this.auth = prepared.auth;
    this.authenticate = prepared.authenticate;
    this.mcp = prepared.mcp;
    this.crons = prepared.crons;
    this.functions.clear();
    for (const [name, fn] of prepared.functions) {
      this.functions.set(name, fn);
      // A call that long is stopped first, so the slow warning could never show.
      const limit = this.timeLimits[`${fn.type}Ms`];
      if (limit && fn.expectedMs !== undefined && Number.isFinite(fn.expectedMs) && fn.expectedMs > limit) {
        this.log.warn(`${name} expects calls to take ${formatMs(fn.expectedMs)}, more than the ${fn.type} time limit (${formatMs(limit)}). The dashboard can never flag it as slow.`);
      }
    }
    this.deployment = deployment;
    // Actions already running on the old code's workers finish there.
    this.actionPool?.retire();
    const source = prepared.code.source;
    this.actionPool =
      source && this.actionWorkers > 0 && !this.stopped
        ? new ActionPool({ size: this.actionWorkers, entry: this.actionWorkerEntry, source, log: this.log, functions: () => prepared.functions.keys() })
        : null;
    this.codeGeneration++;
    // Queries running on the old code's workers are dropped: their results would be old-code results.
    this.queryPool?.stop("the code was replaced");
    const driver = this.driver;
    this.queryPool =
      source && this.queryWorkers > 0 && !this.stopped && !this.dev && driver instanceof SqliteDriver && driver.reader !== driver.writer
        ? new QueryPool({
            size: this.queryWorkers,
            entry: this.actionWorkerEntry, // the same program serves both kinds of worker
            source,
            path: driver.path,
            siteUrl: () => this.siteUrl,
            callLimits: this.callLimits,
            slowMs: this.slowQueryMs,
            log: this.log,
            functions: () => prepared.functions.keys(),
          })
        : null;
    if (driver instanceof SqliteDriver) driver.onStatistics = () => this.queryPool?.reopen();
  }

  /** Swaps in new code, restarts crons, and lets the HTTP layer re-run live queries. */
  private install(prepared: PreparedCode, deployment: Deployment | null): Promise<void> {
    this.setCode(prepared, deployment);
    return this.installed(deployment);
  }

  /** What follows setCode(). It writes (crons, hooks), so never call it while holding the writer. */
  private async installed(deployment: Deployment | null) {
    // The replaced deployment's module is dropped from the module cache, so its memory can be
    // freed once the calls already running with it finish.
    releaseModules(deployment?.id ?? null);
    // Its documents may be written under another schema now.
    if (!this.catalog || this.checkedTables(this.catalog).fingerprint !== this.rechecking?.fingerprint) this.rechecking = null;
    if (this.schedulerStarted) {
      this.cronRunner?.stop();
      this.cronRunner = null;
      await this.startCrons();
      this.pokeScheduler();
    }
    this.startBackfills();
    await Promise.all(this.deployListeners.map((l) => l()));
  }

  /** Calls `listener` after a deploy or rollback has replaced the code (here or on another instance). */
  onDeploy(listener: () => Promise<void> | void): () => void {
    this.deployListeners.push(listener);
    return () => {
      this.deployListeners = this.deployListeners.filter((l) => l !== listener);
    };
  }

  private codeLoader() {
    if (this.loadCode) return this.loadCode;
    throw new OnebaseError(
      this.dev
        ? "This server runs in dev mode, which runs ./onebase from disk. Deploy to a server started with onebase serve."
        : "Deploys are turned off on this server (--no-deploy or ONEBASE_DEPLOY=off).",
    );
  }

  /**
   * Loads a stored deployment's code, refusing one that doesn't finish loading in time: a bundle
   * whose top level never settles (an awaited promise that never resolves) would otherwise block
   * this queue — and every later deploy — forever.
   */
  private loadStored(stored: StoredDeployment): Promise<ProjectCode> {
    const loader = this.codeLoader();
    return new Promise<ProjectCode>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new OnebaseError(
              `The deployed code didn't finish loading within ${Math.max(1, Math.round(this.loadTimeoutMs / 1000))}s. ` +
                `A module whose top level never settles (an import or awaited promise that never resolves) does this.`,
            ),
          ),
        this.loadTimeoutMs,
      );
      loader(stored.code, stored.id).then(
        (code) => {
          clearTimeout(timer);
          resolve(code);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /** The checks startup would do, so a deploy that can't start is refused while the old code keeps running. */
  private async load(stored: StoredDeployment): Promise<PreparedCode> {
    let code: ProjectCode;
    try {
      code = await this.loadStored(stored);
    } catch (err) {
      if (err instanceof OnebaseError) throw err;
      throw new OnebaseError(`The deployed code failed to load: ${err instanceof Error ? err.message : String(err)}`);
    }
    const prepared = this.prepare(code);
    prepared.auth?.check(code.schema);
    for (const job of code.crons) {
      if (!prepared.functions.has(getFunctionName(job.fn))) throw new OnebaseError(`crons.ts: "${job.name}" runs ${job.fn}, which doesn't exist.`);
    }
    return prepared;
  }

  /**
   * Replaces the running code with a bundle from `onebase deploy`, without a restart. Like a
   * Convex push, the new schema is checked against the documents first, in the same transaction
   * that updates indexes, and nothing changes if anything fails. Live queries re-run on the new code.
   *
   * A dry run only checks: it ships the schema as data (with the function count) and never runs
   * the pushed code, so checking a bundle is safe even when its top level has side effects.
   */
  async deploy(input: {
    code: string;
    assets?: Record<string, string> | null;
    dryRun?: boolean;
    schema?: unknown;
    functions?: unknown;
    /** The pushing CLI's onebase version. */
    onebaseVersion?: unknown;
  }): Promise<DeployResult> {
    if (typeof input.code !== "string" || !input.code) throw new OnebaseError("A deploy needs the bundle's code.");
    if (input.assets && Object.values(input.assets).some((v) => typeof v !== "string")) {
      throw new OnebaseError('assets must map paths to base64 strings: { "/index.html": "PCFkb2N0eXBl..." }.');
    }
    if (input.dryRun && (typeof input.schema !== "string" || typeof input.functions !== "number" || input.functions < 0)) {
      throw new OnebaseError(
        "A dry run needs the schema (as JSON) and the function count alongside the bundle, so the code is never run just to check it. Update the onebase CLI and try again.",
      );
    }
    const stored: StoredDeployment = {
      id: newId(),
      created: Date.now(),
      code: input.code,
      assets: input.assets && Object.keys(input.assets).length ? JSON.stringify(input.assets) : null,
    };
    const cli = typeof input.onebaseVersion === "string" ? input.onebaseVersion : null;
    return this.deploys.run(() =>
      this.activate(stored, { save: true, dryRun: input.dryRun === true, schema: input.schema as string | null, functions: Number(input.functions), cli }),
    );
  }

  /** Goes back to the deployment pushed before the current one. */
  async rollback(): Promise<DeployResult> {
    this.codeLoader();
    return this.deploys.run(async () => {
      const { current, previous } = await this.driver.read(async (tx) => {
        const current = await activeDeployment(tx);
        return { current, previous: current ? await previousDeployment(tx, current) : null };
      });
      if (!current) throw new OnebaseError("Nothing to roll back: this server isn't running a deployment.");
      if (!previous) throw new OnebaseError(`Nothing to roll back to: no deployment that was live before ${current.id} is kept.`);
      return this.activate(previous, { save: false, dryRun: false, schema: null, functions: 0 });
    });
  }

  /** The tables a dry run ships as JSON (app and components), checked against the data without running the bundle. */
  private dryRunSchema(input: string | null): Catalog | null {
    if (input === null || input === "") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      throw new OnebaseError("A dry run's schema must be JSON (as the onebase CLI sends it).");
    }
    const tables = (parsed as { tables?: unknown })?.tables;
    if (!parsed || typeof parsed !== "object" || !tables || typeof tables !== "object") {
      throw new OnebaseError("A dry run's schema must be { schemaValidation, tables: { name: { validator } } }.");
    }
    return { schemaValidation: true, open: false, ...(parsed as object), __isOnebaseSchema: true } as Catalog;
  }

  private async activate(
    stored: StoredDeployment,
    opts: { save: boolean; dryRun: boolean; schema: string | null; functions: number; cli?: string | null },
  ): Promise<DeployResult> {
    const prepared = opts.dryRun ? null : await this.load(stored);
    // A dry run doesn't load the bundle, so it goes by the version the CLI sent.
    const builtWith = opts.dryRun ? opts.cli : prepared!.code.builtWith;
    const mismatch =
      opts.save && !opts.cli
        ? `The onebase CLI that pushed this didn't send its version, so it's older than this server (${VERSION}). Update it, so a version mismatch can be caught.`
        : versionWarning(builtWith);
    const schema = opts.dryRun ? this.dryRunSchema(opts.schema) : prepared!.catalog;
    const deployment = toDeployment(stored);
    // The long part of a schema change, done before the transaction (and, for a dry run, instead of a long read).
    let prechecked = await this.precheckDocuments(schema);
    if (this.indexBuilds && !opts.dryRun) prechecked = await this.buildIndexes(this.indexBuilds, schema, prechecked);
    const changes = opts.dryRun ? null : await this.indexes?.prepare(schema);
    const apply = async (tx: Exec) => {
      const { warnings, recheck, record } = await this.checkDocuments(tx, schema, prechecked);
      if (opts.dryRun) return { indexes: { created: [], dropped: [] }, warnings, recheck };
      const indexes = await applySchema(tx, this.driver.dialect, schema, changes?.built ?? this.indexBuilds?.current);
      if (opts.save) await saveDeployment(tx, stored);
      await setActiveDeployment(tx, stored.id, opts.save ? "deploy" : "rollback");
      await record();
      if (this.driver.shared && this.driver.publish) await this.driver.publish(tx, JSON.stringify({ o: this.instanceId, d: stored.id }));
      return { indexes, warnings, recheck };
    };
    // The code is swapped before the writer moves on, so no mutation runs between the check and the
    // swap: the old code would write to indexes that are gone, or not to the new ones.
    const swap = () => {
      this.indexBuilds?.finished();
      this.setCode(prepared!, deployment);
    };
    let applied: Awaited<ReturnType<typeof apply>>;
    try {
      // Both can have taken minutes.
      if (changes?.waited) await this.followDeployment();
      if (changes && schema && prechecked && !(await this.checkMeanwhile(prechecked, this.checkedTables(schema).tables))) prechecked = await this.precheckDocuments(schema);
      applied = await (opts.dryRun ? this.driver.read(apply) : this.withWriterAlone(apply, swap));
    } finally {
      this.endPrecheck();
      await changes?.done();
      await this.indexBuilds?.abandon();
    }
    const { indexes, warnings, recheck } = applied;
    if (!opts.dryRun) {
      await this.installed(deployment);
      if (recheck) this.recheckSoon();
      this.log.info(`Deployment ${stored.id} is live: ${prepared!.functions.size} function(s).`);
    }
    if (!opts.dryRun && indexes.created.length) await this.driver.optimize?.();
    if (mismatch) warnings.unshift(mismatch);
    for (const w of warnings) this.log.warn(w);
    return {
      id: stored.id,
      created: stored.created,
      functions: opts.dryRun ? opts.functions : prepared!.functions.size,
      indexes,
      files: deployment.assets?.size ?? 0,
      warnings,
      dryRun: opts.dryRun,
    };
  }

  /**
   * Fills the search and vector indexes that `schema` adds (see index-build.ts). That can take
   * minutes. The deploy's transaction would have to look again at everything written meanwhile, so
   * if that's much, the documents are checked again now.
   */
  private async buildIndexes(builds: IndexBuilds, schema: Catalog | null, prechecked: PrecheckedDocuments | null): Promise<PrecheckedDocuments | null> {
    try {
      if (!(await builds.build(schema)) || !prechecked) return prechecked;
      if (!prechecked.overflowed && prechecked.touched.size <= MAX_WRITES_BEFORE_RECHECK) return prechecked;
      this.endPrecheck();
      return await this.precheckDocuments(schema);
    } catch (err) {
      this.endPrecheck();
      await builds.abandon();
      throw err;
    }
  }

  /** Another instance pushed a deployment: it already checked and stored it, so just run it. */
  private async onRemoteDeploy(id: string) {
    if (!this.loadCode) {
      this.log.warn(`Another instance deployed ${id}, but this one has deploys turned off and keeps its own code.`);
      return;
    }
    await this.syncDeployment();
  }

  /**
   * Runs the deployment the database says is active, if it isn't already running here. Not the
   * one a broadcast named: two instances deploying at once must both end up on the one that won.
   */
  private async syncDeployment() {
    if (this.loadCode) await this.deploys.run(() => this.followDeployment());
  }

  /** syncDeployment(), for a deploy that had to wait for another instance's. Never throws. */
  private async followDeployment() {
    let id: string | null = null;
    try {
      id = await this.driver.read((tx) => activeDeploymentId(tx));
      if (!id || id === this.deployment?.id) return;
      const stored = await this.driver.read((tx) => getDeployment(tx, id!));
      if (!stored) return;
      await this.install(await this.load(stored), toDeployment(stored));
      this.log.info(`Deployment ${id} is live (pushed to another instance).`);
    } catch (err) {
      this.log.error(`Couldn't load deployment ${id} from another instance: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Strictly increasing creation times keep ordering and cursors unambiguous. */
  // ---- Environment variables ----

  /** The stored variables, and whether the server's own environment overrides each one. */
  async listEnvVars(): Promise<{ name: string; value: string; updated: number; overridden: boolean }[]> {
    const stored = await this.driver.read(readEnvVars);
    return stored.map((v) => ({ ...v, overridden: this.envVars.overridden(v.name) }));
  }

  /**
   * Stores `set` and removes `remove` in one transaction, then applies them here and on every
   * other instance, without a redeploy: the running deployment loads again so code that reads a
   * variable when it loads sees the new value, and action threads restart.
   */
  async setEnvVars(set: Record<string, string>, remove: string[] = []): Promise<EnvChange> {
    for (const [name, value] of Object.entries(set)) checkEnvVar(name, value);
    for (const name of remove) checkEnvVar(name);
    const both = remove.filter((name) => Object.hasOwn(set, name));
    if (both.length) throw new OnebaseError(`${both.join(", ")}: set and removed at once. Pick one.`);
    const { changed, stored } = await this.withWriter(async (tx) => {
      const changed = await writeEnvVars(tx, set, remove, Date.now());
      if (changed.length && this.driver.shared && this.driver.publish) await this.driver.publish(tx, JSON.stringify({ o: this.instanceId, e: true }));
      return { changed, stored: await readEnvVars(tx) };
    });
    const overridden = changed.filter((name) => this.envVars.overridden(name));
    if (!changed.length) return { changed, overridden, reload: "none" };
    return { changed, overridden, ...(await this.refreshEnv(stored)) };
  }

  /**
   * Applies the stored variables (`stored`, as a write just left them, or read from the database)
   * to process.env and, if any changed, reloads the code with them.
   */
  private refreshEnv(stored?: StoredEnvVar[]): Promise<Pick<EnvChange, "reload" | "error">> {
    return this.deploys.run(async () => {
      if (!this.envVars.apply(stored ?? (await this.driver.read(readEnvVars))).length) return { reload: "none" as const };
      const running = this.deployment;
      if (running && this.loadCode) {
        try {
          const stored = await this.driver.read((tx) => getDeployment(tx, running.id));
          if (!stored) throw new OnebaseError(`deployment ${running.id} is no longer stored`);
          await this.install(await this.load(stored), toDeployment(stored)); // runs its top level again
          this.log.info(`Environment variables changed: deployment ${running.id} reloaded.`);
          return { reload: "deployment" as const };
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          this.log.error(`Environment variables changed, but deployment ${running.id} failed to reload with them; it keeps running as it was. ${error}`);
          return { reload: "deployment" as const, error };
        }
      }
      // Local code can't be imported again; preparing it again rebuilds sign-in and restarts action threads.
      await this.install(this.prepare(this.current.code), null);
      this.log.info("Environment variables changed. Code that read them when it loaded sees the new values after a restart.");
      return { reload: "local" as const };
    });
  }

  nextCreationTime(): number {
    const now = Date.now();
    this.lastCreationTime = now > this.lastCreationTime ? now : this.lastCreationTime + 0.001;
    return this.lastCreationTime;
  }

  /** Runs `fn` in a write transaction, queued behind this process's mutations. */
  withWriter<T>(fn: (tx: Exec) => Promise<T>, ahead?: Ahead): Promise<T> {
    const timed = this.timedWrite(fn);
    // A pipelined driver keeps the order itself, and lets queued writes share a commit.
    if (this.driver.pipelined) return this.driver.write(timed, undefined, ahead);
    return this.mutations.run(() => this.driver.write(timed, undefined, ahead));
  }

  /**
   * withWriter() with no other write of this process running meanwhile, and `committed` called
   * after the commit but before the next one starts. It must not write: the writer is still taken.
   */
  private withWriterAlone<T>(fn: (tx: Exec) => Promise<T>, committed: () => void): Promise<T> {
    const timed = this.timedWrite(fn);
    if (this.driver.pipelined) return this.driver.write(timed, committed);
    return this.mutations.runAlone(async () => {
      const result = await this.driver.write(timed);
      committed();
      return result;
    });
  }

  /** `fn`, counting the write and how long it was queued from now. */
  private timedWrite<T>(fn: (tx: Exec) => Promise<T>): (tx: Exec) => Promise<T> {
    const asked = performance.now();
    let counted = false;
    return (tx: Exec) => {
      // Once per write: a retry after a conflict isn't more time in the queue.
      if (!counted) {
        counted = true;
        this.stats.writes++;
        this.stats.writeWaitMs += performance.now() - asked;
      }
      return fn(tx);
    };
  }

  withReader<T>(fn: (tx: Exec) => Promise<T>): Promise<T> {
    return this.driver.read(fn);
  }

  /**
   * withReader(), maybe in one transaction with other reads of the same `name` (see read-groups.ts).
   * `fn` may run twice, and only its last run counts.
   */
  withSharedReader<T>(name: string, fn: (tx: Exec) => Promise<T>): Promise<T> {
    return this.readGroups ? this.readGroups.run(name, fn) : this.driver.read(fn);
  }

  /** Calls `listener` after every commit (local or from another instance); returns an unsubscribe function. */
  onCommit(listener: CommitListener): () => void {
    this.commitListeners.push(listener);
    return () => {
      this.commitListeners = this.commitListeners.filter((l) => l !== listener);
    };
  }

  get cronJobs(): readonly CronJob[] {
    return this.crons;
  }

  private async notifyCommit(event: CommitEvent) {
    await Promise.all(this.commitListeners.map((l) => l(event)));
  }

  private async onRemoteCommit(message: string) {
    let parsed: { o: string; w?: Write[]; c?: Write[]; t?: string[]; s?: boolean; r?: string[]; d?: string; e?: boolean };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed.o === this.instanceId) return;
    if (parsed.d) return this.onRemoteDeploy(parsed.d);
    if (parsed.e) return void this.refreshOthersEnv();
    if (parsed.s) this.othersScheduled();
    if (parsed.r?.length) this.notifyRevoked(parsed.r);
    const writes = parsed.w ?? parsed.c;
    if (writes || parsed.t) await this.notifyCommit(writes ? { writes } : { tables: parsed.t ?? [] });
  }

  private refreshOthersEnv() {
    return this.refreshEnv().catch((err) => this.log.error(`Couldn't apply environment variables from another instance: ${err instanceof Error ? err.message : String(err)}`));
  }

  private othersScheduled() {
    this.scheduler.unclear(); // so that what's scheduled here next doesn't overtake it
    this.pokeScheduler();
  }

  /** Catches up with whatever other instances said while nobody could hear it here (sessions are checked every minute anyway). */
  private async afterMissed() {
    this.othersScheduled();
    void this.refreshOthersEnv();
    void this.syncDeployment();
    await this.notifyCommit({ tables: Object.keys(this.catalog?.tables ?? {}), missed: true });
  }

  /** Calls `listener` with the ids of auth sessions that end (sign-out here or on another instance). */
  onSessionsRevoked(listener: (sessionIds: string[]) => void): () => void {
    this.revokeListeners.push(listener);
    return () => {
      this.revokeListeners = this.revokeListeners.filter((l) => l !== listener);
    };
  }

  private notifyRevoked(sessionIds: string[]) {
    for (const l of this.revokeListeners) l(sessionIds);
  }

  async identify(token: string | null | undefined): Promise<UserIdentity | null> {
    if (!token) return null;
    if (this.auth && token.startsWith(SESSION_PREFIX)) return this.auth.identifySession(token);
    // An agent's token is good for its tools at /mcp and nothing else.
    if (isMcpToken(token)) throw new AuthError("This is an MCP token: it only works at /mcp.", 401);
    if (!this.authenticate && this.auth) throw new AuthError("This isn't a valid session token. Sign in again.", 401);
    if (!this.authenticate) {
      throw new OnebaseError(
        "A client sent an auth token, but auth.config.ts has no sign-in methods, providers or authenticate(token, ctx) to check it.",
      );
    }
    return (await this.authenticate(token, this.authCtx)) ?? null;
  }

  /**
   * ctx for a custom authenticate(token, ctx): read-only database access. Each read runs in its
   * own snapshot, so no transaction stays open while authenticate() waits on anything else.
   */
  private readonly authCtx: AuthenticateCtx = (() => {
    const read = <T>(fn: (db: ReturnType<typeof readerView>) => Promise<T>) => this.withReader((tx) => fn(readerView(this.newDb(tx, {}))));
    const terminal = new Set(["collect", "count", "take", "first", "unique", "paginate"]);
    const query = (table: string) => {
      const steps: [string, unknown[]][] = [];
      const replay = (db: any) => steps.reduce((q, [method, args]) => q[method](...args), db.query(table));
      const builder: any = new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (prop === Symbol.asyncIterator) return async function* () { yield* (await read((db) => replay(db).collect())) as unknown[]; };
            if (typeof prop !== "string" || prop === "then") return undefined;
            if (terminal.has(prop)) return (...args: unknown[]) => read((db) => replay(db)[prop](...args));
            return (...args: unknown[]) => {
              steps.push([prop, args]);
              return builder;
            };
          },
        },
      );
      return builder;
    };
    return {
      db: {
        get: (...args: unknown[]) => read((db) => db.get(...args)),
        query,
        normalizeId: (table: string, id: string) => (isIdForTable(id, table) ? id : null),
      } as any,
    };
  })();

  // ---- Lookup & validation ----

  /**
   * Finds a function and checks that `caller` may call it: the app reaches components' public
   * functions, a component reaches only its own (passed as the function itself), and the system
   * (scheduler, crons, dashboard) reaches everything.
   */
  resolve(
    ref: FunctionLike | RegisteredFunction,
    expected: FunctionType | null,
    allowInternal: boolean,
    caller: Caller = null,
  ): { name: string; fn: RegisteredFunction; mount: MountRuntime | null } {
    const name = this.functionName(ref, caller);
    // A handle is a capability the app handed out: whoever holds it may call that function, but only
    // from server code (a client never calls through one).
    const viaHandle = isFunctionHandle(ref);
    if (viaHandle && !allowInternal) throw new OnebaseError("Function handles can only be called from other functions.");
    const { fn, mount: target } = lookupFunction(this.functions, this.componentFunctions, name, { expected, allowInternal, caller, viaHandle });
    return { name, fn, mount: target };
  }

  private handleSignature(name: string): string {
    if (!this.handleKey) throw new OnebaseError("Function handles work once the runtime has started (init()).");
    return createHmac("sha256", this.handleKey).update(name).digest("base64url").slice(0, 22);
  }

  /** A signed handle to a function `caller` may call: anyone holding it can then call that function. */
  createHandle(ref: unknown, caller: Caller): string {
    const { name } = this.resolve(ref as FunctionLike, null, true, caller);
    return `function://${name}#${this.handleSignature(name)}`;
  }

  /** The function a handle names, if its signature is right. */
  private handleName(handle: string): string {
    const [name, signature] = handle.slice("function://".length).split("#");
    const expected = name ? Buffer.from(this.handleSignature(name)) : null;
    if (!expected || !signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), expected)) {
      throw new OnebaseError("Invalid function handle: make handles with createFunctionHandle() rather than by hand.");
    }
    return name!;
  }

  /** A component names its own functions by passing the function itself. */
  private functionName(ref: FunctionLike | RegisteredFunction, caller: Caller): string {
    if (isFunctionHandle(ref)) return this.handleName(ref);
    if (!isRegisteredFunction(ref)) return getFunctionName(ref);
    const name = caller && caller !== "system" ? caller.names.get(ref) : undefined;
    if (!name) {
      throw new OnebaseError(
        caller && caller !== "system"
          ? `Component "${caller.name}" passed a function that isn't one of its own.`
          : `Pass a function reference (api.messages.list) or name ("messages:list"), not the function itself.`,
      );
    }
    return name;
  }

  private callerOf(opts: CallOptions): Caller {
    if (opts.caller !== undefined) return opts.caller;
    return opts.source && SYSTEM_SOURCES.has(opts.source) ? "system" : null;
  }

  private checkArgs(name: string, fn: RegisteredFunction, args: unknown): Record<string, unknown> {
    return checkArgs(name, fn, args, this.componentFunctions.get(name)?.mount.name ?? null);
  }

  private checkReturn(name: string, fn: RegisteredFunction, value: unknown): unknown {
    return checkReturn(name, fn, value);
  }

  /** Converts any thrown error into what a client may see. */
  /** Logs a failed call. A full disk fails every write alike, so that is logged once a minute, not once per write. */
  logFailure(where: string, err: unknown) {
    if (err instanceof StorageFullError) {
      if (performance.now() - this.storageFullLogged < 60_000) return;
      this.storageFullLogged = performance.now();
    }
    this.log.error(`${where}: ${err instanceof Error ? err.message : String(err)}`);
  }

  toClientError(err: unknown, name?: string): FunctionError {
    if (err instanceof OneBaseError) return new FunctionError(err.message, err.data);
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof OnebaseError && err.clientMessage && !this.dev) return new FunctionError(err.clientMessage);
    if (isUserFacing(err) || this.dev) return new FunctionError(message);
    return new FunctionError(`Server Error${name ? ` in ${name}` : ""}`);
  }

  // ---- Contexts ----

  /** `reads`: a query's read set, which records that the query asked who is calling. */
  private authFor(identity: UserIdentity | null, reads?: ReadSet) {
    return {
      getUserIdentity: async () => {
        if (reads) reads.identity = true;
        return identity && structuredClone(identity); // the connection's later calls run as this one too, so a function may change only its own copy
      },
    };
  }

  private builtInAuth(call: string): AuthService {
    if (!this.auth) throw new OnebaseError(`ctx.auth.${call} needs built-in sign-in: add methods: [password(), ...] to auth.config.ts.`);
    return this.auth;
  }

  /**
   * What ctx.auth has in the app's own mutations besides who is calling: signing a user out
   * everywhere, in the mutation's transaction, so it commits with the mutation's writes.
   */
  private authInMutation(state: TxState, turns: Turns) {
    const actionsOnly = (call: string) => async () => {
      throw new OnebaseError(`ctx.auth.${call} hashes a password, which is too slow for a mutation. Call it from an action.`);
    };
    const emailOnly = (call: string) => async () => {
      throw new OnebaseError(`ctx.auth.${call} sends or checks an emailed code, which a mutation can't do. Call it from an action.`);
    };
    return {
      endSessions: async (userId: string) => {
        const auth = this.builtInAuth("endSessions");
        return turns.write(() => auth.endSessions(userId, { tx: state.tx, revoke: (ids) => void state.revoked.push(...ids) }));
      },
      setPassword: actionsOnly("setPassword"),
      verifyPassword: actionsOnly("verifyPassword"),
      sendEmailChangeCode: emailOnly("sendEmailChangeCode"),
      changeEmail: emailOnly("changeEmail"),
    };
  }

  /** And in its actions: also setting and checking passwords, each call its own transaction. */
  private authInAction(identity: UserIdentity | null) {
    return {
      endSessions: async (userId: string) => this.builtInAuth("endSessions").endSessions(userId),
      // Someone changing their own password stays signed in where they did it; every other session ends.
      setPassword: async (userId: string, newPassword: string) =>
        this.builtInAuth("setPassword").setPassword(userId, newPassword, identity?.tokenIdentifier === `onebase|${userId}` ? (identity.sessionId as string | undefined) : undefined),
      verifyPassword: async (userId: string, password: string) => this.builtInAuth("verifyPassword").verifyPassword(userId, password),
      sendEmailChangeCode: async (userId: string, newEmail: string) => this.builtInAuth("sendEmailChangeCode").sendEmailChangeCode(userId, newEmail),
      changeEmail: async (userId: string, newEmail: string, code: string) => this.builtInAuth("changeEmail").changeEmail(userId, newEmail, code),
    };
  }

  private warn = (message: string) => this.log.warn(message);

  private newDb(tx: Exec, extra: { readSet?: ReadSet; writes?: Write[]; budget?: CallBudget; revokeSessions?: (ids: string[]) => void }, scope = TableScope.app) {
    return new DatabaseImpl({
      tx,
      dialect: this.driver.dialect,
      catalog: this.catalog,
      scope,
      nextCreationTime: () => this.nextCreationTime(),
      onWarning: this.dev ? this.warn : undefined,
      explain: this.driver.explain?.bind(this.driver),
      warned: this.warnedQueries,
      building: this.indexBuilds?.current,
      ...extra,
    });
  }

  /** `within`: the mutation scheduling, if it is one. */
  private schedulerFor(within: { state: TxState; turns: Turns } | null, caller: MountRuntime | null = null) {
    const schedule = async (runAt: number, ref: FunctionLike, args: unknown) => {
      const { name } = this.resolve(ref, null, true, caller);
      const id = newId();
      const json = JSON.stringify(args ?? {});
      const insert = (tx: Exec, at = runAt) => tx.run("INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES (?, ?, ?, ?, 'pending')", [id, name, json, at]);
      if (within) {
        const { state, turns } = within;
        await turns.write(async () => {
          // One at most: when there are more, instances share them.
          const due = runAt <= Date.now();
          const job = due && !state.direct.length ? this.scheduler.reserve(id, name, json) : null;
          // Before the insert: should the mutation fail meanwhile, its slot is given back with the others.
          if (job) state.direct.push(job);
          else if (due && this.scheduler.queued(name)) state.queued = true;
          await insert(state.tx, job?.until);
          if (!job) state.scheduled = true;
        });
      } else {
        await this.withWriter(insert);
        this.pokeScheduler();
      }
      return id;
    };
    return {
      runAfter: (delayMs: number, ref: FunctionLike, args?: unknown) => schedule(Date.now() + Math.max(0, delayMs), ref, args),
      runAt: (ts: number | Date, ref: FunctionLike, args?: unknown) => schedule(ts instanceof Date ? ts.getTime() : ts, ref, args),
      cancel: async (id: string) => {
        const cancel = async (tx: Exec) => {
          // A component cancels only its own jobs.
          if (caller) {
            const job = await tx.get("SELECT fn FROM _scheduled WHERE id = ?", [id]);
            const own = `components/${caller.name}`;
            if (!job || !(job.fn.startsWith(own + ":") || job.fn.startsWith(own + "/"))) return;
          }
          await tx.run("UPDATE _scheduled SET state = 'canceled' WHERE id = ? AND state = 'pending'", [id]);
        };
        if (within) await within.turns.write(() => cancel(within.state.tx));
        else await this.withWriter(cancel);
      },
    };
  }

  private fileUrl(id: string) {
    return `${this.siteUrl}/api/storage/${id}`;
  }

  private storageReader(tx: Exec, readSet?: ReadSet) {
    const metadata = (id: string) => {
      readSet?.ids.add(id);
      return this.files.metadata(tx, id);
    };
    return {
      getUrl: async (id: string) => ((await metadata(id)) ? this.fileUrl(id) : null),
      getMetadata: metadata,
    };
  }

  /** Deletes a file's metadata as a write, so queries that read the file see it go; the bytes go once it commits. */
  private async removeFile(state: TxState, id: string) {
    // Noted down with S3, which may be slow or down. Files on disk are gone at once, and a full disk has no room for a note.
    const noted = this.files.backend.remote === true && !this.driver.storageFull?.();
    await this.files.deleteMetadata(state.tx, id);
    if (noted) await this.files.noteDeleted(state.tx, id);
    state.writes.push({ table: "_storage", id, before: null, after: null });
    state.afterCommit.push({ id, noted });
  }

  /**
   * Deletes the bytes that committed writes left behind, in the background: nobody waits for it or gets its errors.
   * Resolves to how many it's done with; the sweep does the others. `sweeping`: these are the sweep's.
   */
  private async finish(files: Leftover[], sweeping = false): Promise<number> {
    this.finishing++;
    const left: Leftover[] = [];
    let error: unknown;
    try {
      for (let i = 0, down = false; i < files.length; i += FILES_AT_ONCE) {
        const some = files.slice(i, i + FILES_AT_ONCE);
        const result: { left: Leftover[]; error?: unknown } = down ? { left: some } : await this.deleteBytes(some, sweeping);
        left.push(...result.left);
        error ??= result.error;
        down = result.left.length === some.length; // the rest needn't try
      }
      const unnoted = left.filter((f) => f.noted === false);
      if (unnoted.length && !this.stopped) {
        await this.withWriter(async (tx) => {
          for (const { id } of unnoted) await this.files.noteDeleted(tx, id);
        });
      }
    } catch (err) {
      error ??= err;
    } finally {
      this.finishing--;
    }
    // While S3 is down that's true of every mutation that deletes a file: one line a minute says it.
    if (left.length && error && performance.now() - this.leftoverLogged > 60_000) {
      this.leftoverLogged = performance.now();
      this.log.warn(
        `Files: couldn't delete the bytes of ${left.length} deleted file(s) from ${this.files.backend.description} (${error instanceof Error ? error.message : String(error)}). ` +
          `Trying again within ${SWEEP_INTERVAL_MS / 60_000} minutes.`,
      );
    }
    return files.length - left.length;
  }

  private async deleteBytes(files: Leftover[], sweeping: boolean): Promise<{ left: Leftover[]; error?: unknown }> {
    const { backend } = this.files;
    let live = new Set<string>();
    const ids = files.filter((f) => !f.staged).map((f) => f.id);
    if (backend.remote && ids.length) {
      // The last look before something that can't be undone. A file is there again if the database lost the commit, say to a failover.
      try {
        live = await this.withReader((tx) => this.files.existing(tx, ids));
      } catch (error) {
        return { left: files, error };
      }
    }
    const done = new Set<Leftover>();
    const { error } = await this.afterCommit.run(
      files
        .filter((f) => f.staged || !live.has(f.id))
        .map((file) => async () => {
          if (file.staged) await backend.direct?.remove(file.id);
          else await backend.remove(file.id);
          done.add(file);
          if (file.noted) this.forgetSoon(file.id);
        }),
    );
    // A note about a file that exists is wrong. Only the sweep says so: until then, that read may have been behind the commit.
    if (sweeping) for (const f of files) if (live.has(f.id)) (done.add(f), this.forgetSoon(f.id));
    return { left: files.filter((f) => !done.has(f) && !f.staged), error };
  }

  /** Many together, since each write costs the same. After a crash meanwhile, the sweep deletes the same bytes again, which does no harm. */
  private forgetSoon(id: string) {
    this.removed.push(id);
    if (this.removed.length >= FILES_AT_ONCE) void this.forgetRemoved();
    else this.forgetTimer ??= setTimeout(() => void this.forgetRemoved(), FORGET_AFTER_MS);
  }

  private async forgetRemoved() {
    if (this.forgetTimer) clearTimeout(this.forgetTimer);
    this.forgetTimer = null;
    const ids = this.removed.splice(0);
    if (!ids.length || this.stopped) return;
    try {
      await this.withWriter((tx) => this.files.forgetDeleted(tx, ids));
    } catch {}
  }

  /** generateUploadUrl(): the Convex-style POST URL; with { direct: true }, a DirectUploadUrl. */
  private async uploadUrl(tx: Exec, opts: unknown): Promise<string | DirectUploadUrl> {
    if (opts === undefined || opts === null || (isPlainObject(opts) && !opts.direct)) {
      return `${this.siteUrl}/api/storage/upload?token=${await this.files.createUploadToken(tx)}`;
    }
    if (!isPlainObject(opts)) throw new OnebaseError("generateUploadUrl() takes no argument, or { direct: true, contentType?, expiresIn? }.");
    const { contentType, expiresIn = DIRECT_UPLOAD_DEFAULT_SECONDS } = opts as Partial<DirectUploadOptions>;
    if (contentType !== undefined && (typeof contentType !== "string" || /[\r\n]/.test(contentType))) {
      throw new OnebaseError("generateUploadUrl(): contentType must be a string like \"image/png\".");
    }
    if (typeof expiresIn !== "number" || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > DIRECT_UPLOAD_MAX_SECONDS) {
      throw new OnebaseError(`generateUploadUrl(): expiresIn must be a whole number of seconds from 1 to ${DIRECT_UPLOAD_MAX_SECONDS} (7 days).`);
    }
    const r = await this.files.reserve(tx, expiresIn);
    const headers: Record<string, string> = contentType ? { "Content-Type": contentType } : {};
    const direct = this.files.backend.direct;
    if (direct) return { storageId: r.id, url: direct.presign(r.id, expiresIn), method: "PUT", headers, expiresAt: r.expires, direct: true };
    const url = `${this.siteUrl}/api/storage/upload?id=${r.id}&token=${r.token}`;
    return { storageId: r.id, url, method: "POST", headers, expiresAt: r.expires, direct: false };
  }

  /** What the client uploaded for a reservation: recorded by our own endpoint, else asked of the backend. */
  private async uploadedStat(id: string, recorded: { size: number | null; contentType: string | null }): Promise<BlobStat | null> {
    const stat = await this.files.backend.stat(id);
    // A rejected upload's bytes are gone even when its record was rolled back with the mutation.
    if (!stat || recorded.size === null) return stat;
    return { size: recorded.size, contentType: recorded.contentType };
  }

  /**
   * ctx.storage.confirmUpload(): turns a reservation into a file once its bytes check out. A file
   * already confirmed is returned if it meets these limits too, so calling it again is safe. `stat`
   * is passed in when it was looked up before the transaction (actions, with files on disk).
   */
  private async confirmUpload(state: TxState, id: unknown, opts: unknown, stat?: BlobStat | null): Promise<FileMetadata> {
    if (typeof id !== "string" || !/^[0-9a-z]+$/.test(id)) throw new OnebaseError(`confirmUpload(): expected a storage id, got ${describeValue(id)}.`);
    if (opts !== undefined && !isPlainObject(opts)) throw new OnebaseError("confirmUpload(): options must be { maxBytes?, contentTypes? }.");
    const { maxBytes = this.maxUploadBytes, contentTypes } = (opts ?? {}) as ConfirmUploadOptions;
    if (typeof maxBytes !== "number" || !(maxBytes >= 0)) throw new OnebaseError("confirmUpload(): maxBytes must be a number of bytes.");
    if (contentTypes !== undefined && (!Array.isArray(contentTypes) || contentTypes.some((t) => typeof t !== "string"))) {
      throw new OnebaseError("confirmUpload(): contentTypes must be an array of types like \"image/*\".");
    }
    const problem = (found: BlobStat) =>
      found.size > maxBytes
        ? `the file is ${found.size} bytes, more than the ${maxBytes} allowed.`
        : contentTypes && !typeAllowed(found.contentType, contentTypes)
          ? `the file's type ${found.contentType ? `"${found.contentType}"` : "(none)"} isn't one of ${contentTypes.join(", ")}.`
          : null;
    const existing = await this.files.metadata(state.tx, id);
    if (existing) {
      // Any existing id can be passed in (another feature's upload, someone else's file), so it has
      // to meet these limits too. It isn't deleted: it was accepted before, possibly elsewhere.
      const why = problem(existing);
      if (why) throw new OnebaseError(`confirmUpload(): ${why}`);
      return existing;
    }
    const r = await this.files.reservation(state.tx, id);
    if (!r || r.size === CONFIRMED || r.size === DELETED) {
      throw new OnebaseError(`confirmUpload(): no upload "${id}". Its URL may have expired; get a new one from generateUploadUrl({ direct: true }).`);
    }
    if (r.size === -1) throw new OnebaseError(`confirmUpload(): upload "${id}" is still in progress.`);
    if (r.expires + RESERVATION_GRACE_MS < Date.now()) {
      await this.files.dropReservation(state.tx, id);
      await this.copies.remove(id).catch(() => {});
      throw new OnebaseError(`confirmUpload(): upload "${id}" expired. Get a new URL from generateUploadUrl({ direct: true }).`);
    }
    const direct = this.files.backend.direct;
    const found = direct
      ? await (state.confirming ? state.confirming.copied(id) : this.copies.now(id))
      : stat !== undefined && r.size === null
        ? stat
        : await this.uploadedStat(id, r);
    // Nothing there (yet, or any more after a rejection): the reservation stays, so the client can
    // still send a file before the URL expires.
    if (!found) throw new OnebaseError(`confirmUpload(): nothing was uploaded for "${id}" yet.`);
    const why = problem(found);
    if (why) {
      await this.files.dropReservation(state.tx, id);
      await this.copies.remove(id).catch(() => {});
      throw new OnebaseError(`confirmUpload(): ${why} The upload was deleted.`);
    }
    const meta: FileMetadata = { _id: id, _creationTime: this.nextCreationTime(), sha256: r.sha256, size: found.size, contentType: found.contentType };
    await this.files.insert(state.tx, meta);
    if (direct) {
      // The staging URL can't be revoked; the reservation stays (marked) so the sweep deletes
      // whatever is PUT there later. The file itself is only ever read from its own key.
      await this.files.markConfirmed(state.tx, id);
      state.afterCommit.push({ id, staged: true });
    } else {
      await this.files.dropReservation(state.tx, id);
    }
    state.writes.push({ table: "_storage", id, before: null, after: null });
    return meta;
  }

  /**
   * Deletes the bytes of direct uploads nobody confirmed, once their URL and grace period are long
   * gone. Runs at startup and every 10 minutes; needs no bucket lifecycle rule.
   */
  async sweepUploads(now = Date.now()): Promise<number> {
    let removed = 0;
    for (;;) {
      const rows = await this.withReader((tx) => this.files.expiredReservations(tx, now));
      if (!rows.length) return removed;
      const ids = rows.map((r) => r.id);
      const gone: string[] = [];
      for (const { id, confirmed } of rows) {
        try {
          // A confirmed file stays; only what was PUT to its staging object since goes.
          if (confirmed) await this.files.backend.direct?.remove(id);
          else await this.copies.remove(id);
          gone.push(id);
        } catch (err) {
          this.log.warn(`Uploads: couldn't delete unconfirmed upload ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (gone.length) await this.withWriter((tx) => this.files.dropExpiredReservations(tx, gone, now));
      removed += gone.length;
      if (gone.length < ids.length || this.stopped) return removed;
    }
  }

  /** Deletes the bytes of deleted files that are still there: S3 couldn't be reached then, or the server stopped. */
  async sweepDeleted(): Promise<void> {
    if (this.sweeping) return; // S3 may take longer than until the next one
    this.sweeping = true;
    try {
      for (let after = ""; !this.stopped && !this.draining; ) {
        const ids = await this.withReader((tx) => this.files.deletedFiles(tx, after));
        // One that can't be deleted doesn't keep the others; when none can, it's S3.
        if (!ids.length || !(await this.finish(ids.map((id) => ({ id, noted: true })), true))) return;
        after = ids[ids.length - 1]!;
      }
    } finally {
      await this.forgetRemoved();
      this.sweeping = false;
    }
  }

  private storageWriter(state: TxState, turns: Turns, reads: Exec) {
    return {
      ...this.storageReader(reads),
      generateUploadUrl: (opts?: unknown) => turns.write(() => this.uploadUrl(state.tx, opts)),
      confirmUpload: (id: unknown, opts?: unknown) => turns.write(() => this.confirmUpload(state, id, opts)),
      delete: (id: string) => turns.write(() => this.removeFile(state, id)),
    };
  }

  private storageForActions() {
    const read = <T>(fn: (tx: Exec) => Promise<T>) => this.withReader(fn);
    return {
      getUrl: async (id: string) => ((await read((tx) => this.files.metadata(tx, id))) ? this.fileUrl(id) : null),
      getMetadata: (id: string) => read((tx) => this.files.metadata(tx, id)),
      generateUploadUrl: (opts?: unknown) => this.withWriter((tx) => this.uploadUrl(tx, opts)),
      confirmUpload: async (id: unknown, opts?: unknown) => {
        // S3 is asked without the write lock: see upload-copies.ts.
        if (this.files.backend.direct) return this.copies.run(undefined, (confirming) => this.transact((state) => this.confirmUpload(state, id, opts), { confirming }));
        const pending = typeof id === "string" && /^[0-9a-z]+$/.test(id) ? await read((tx) => this.files.reservation(tx, id)) : null;
        const waiting = pending && pending.size === null;
        const stat = waiting ? await this.files.backend.stat(id as string) : undefined;
        return this.transact((state) => this.confirmUpload(state, id, opts, stat));
      },
      delete: (id: string) => this.transact((state) => this.removeFile(state, id)),
      /** Saves a Blob (e.g. from fetch) and returns its storage id. */
      store: async (blob: Blob) => {
        const meta = await this.files.write(blob.stream(), blob.type);
        await this.withWriter((tx) => this.files.insert(tx, meta));
        return meta._id;
      },
      /** Returns the file as a Blob, or null. */
      get: async (id: string) => {
        const meta = await read((tx) => this.files.metadata(tx, id));
        return meta ? this.files.backend.get(id, meta.contentType) : null;
      },
    };
  }

  /** Handles POST /api/storage/upload?token=... (and ?id=...&token=... for a direct upload without presigned URLs). */
  async upload(token: string | null, request: Request, reservedId: string | null = null): Promise<string> {
    if (reservedId !== null) {
      if (!token) throw new OnebaseError("Upload URL is invalid: it has no token.");
      if (!request.body) throw new OnebaseError("Upload body is empty. POST the file as the request body.");
      await this.files.writeReserved((fn) => this.withWriter(fn), reservedId, token, request.body, request.headers.get("Content-Type"));
      return reservedId;
    }
    if (!token || !(await this.withWriter((tx) => this.files.consumeToken(tx, token)))) {
      throw new OnebaseError("Upload URL is invalid or expired. Get a fresh one from ctx.storage.generateUploadUrl() (each works once, for 1 hour).");
    }
    if (!request.body) throw new OnebaseError("Upload body is empty. POST the file as the request body.");
    // Set by the client or by nobody: without it the body comes in chunks. The server takes no more bytes than it says.
    const length = Number(request.headers.get("Content-Length")) || undefined;
    const meta = await this.files.write(request.body, request.headers.get("Content-Type"), undefined, length);
    await this.withWriter((tx) => this.files.insert(tx, meta));
    return meta._id;
  }

  /** Handles GET /api/storage/<id>. */
  async serveFile(id: string, request: Request): Promise<Response | null> {
    if (!/^[0-9a-z]+$/.test(id)) return null;
    const meta = await this.withReader((tx) => this.files.metadata(tx, id));
    if (!meta) return null;
    if (meta.sha256 && request.headers.get("If-None-Match") === `"${meta.sha256}"`) return new Response(null, { status: 304 });
    return this.files.backend.serve(id, meta, request);
  }

  /** A component sees the caller's identity only when mounted with `auth: true`. */
  private identityFor(mount: MountRuntime | null, identity: UserIdentity | null) {
    return mount && !mount.options.auth ? null : identity;
  }

  /** What a component's functions get besides their database. */
  private componentBase(mount: MountRuntime, identity: UserIdentity | null, tx: Exec | null, reads?: ReadSet) {
    const status = async (table?: string) => {
      const hook = table === undefined ? mount.hooks[0] : mount.hooks.find((h) => h.table === table);
      if (!hook) throw new OnebaseError(`Component "${mount.name}" has no table hook${table === undefined ? "" : ` on "${table}"`}.`);
      const progress = tx ? await readProgress(tx, hook.key) : await this.withReader((t) => readProgress(t, hook.key));
      const state = hookState(progress, hook.fingerprint);
      return { table: hook.table, state, ready: state === "ready" };
    };
    return { auth: this.authFor(identity, reads), config: mount.config, component: { mount: mount.name, codePointOrder: this.driver.dialect.name !== "postgres" }, hooks: { status } };
  }

  /**
   * `within` is set for a query run inside a mutation: before the app calls into a component, the
   * component's table hooks get the mutation's writes so far, so it reads its own data up to date.
   */
  private queryCtx(db: DatabaseImpl, identity: UserIdentity | null, mount: MountRuntime | null = null, within: { state: TxState; turns: Turns } | null = null): any {
    const id = this.identityFor(mount, identity);
    // Nested queries read in the same snapshot and into the same read set, so they stay reactive.
    const runQuery = async (ref: FunctionLike, args?: unknown) => {
      const { name, fn, mount: target } = this.resolve(ref, "query", true, mount);
      if (within && target && target !== mount) await this.catchUp(within.state, within.turns, target);
      return this.invoke(name, fn, this.queryCtx(db, id, target, within), args, db.readSet);
    };
    const scoped = readerView(db.withScope(mount?.scope ?? TableScope.app));
    if (mount) return { db: scoped, totals: totalsReader(db.withScope(mount.scope)), ...this.componentBase(mount, id, db.tx, db.readSet), runQuery };
    return { db: scoped, auth: this.authFor(id, db.readSet), storage: this.storageReader(db.tx, db.readSet), runQuery, components: this.componentsProxy("query", { runQuery }) };
  }

  /** Everything in it waits its turn (see turns.ts), so that nested mutations never overlap with each other or with this one's own calls. */
  private mutationCtx(state: TxState, turns: Turns, identity: UserIdentity | null, mount: MountRuntime | null = null): any {
    const id = this.identityFor(mount, identity);
    const { tx } = state;
    const reads: Exec = {
      all: (sql, params, choose) => turns.read(() => tx.all(sql, params, choose)),
      get: (sql, params) => turns.read(() => tx.get(sql, params)),
      run: (sql, params) => turns.write(() => tx.run(sql, params)),
    };
    const reader = state.db.withTx(reads);
    const within = { state, turns };
    const runQuery = async (ref: FunctionLike, args?: unknown) => {
      const { name, fn, mount: target } = this.resolve(ref, "query", true, mount);
      if (target && target !== mount) await this.catchUp(state, turns, target);
      return this.invoke(name, fn, this.queryCtx(reader, id, target, within), args);
    };
    const runMutation = async (ref: FunctionLike, args?: unknown) => {
      const { name, fn, mount: target } = this.resolve(ref, "mutation", true, mount);
      return turns.nest(async () => {
        if (target && target !== mount) await this.flushHooks(state, turns, target);
        return this.nestedMutation(state, turns, name, fn, id, target, args);
      });
    };
    const scope = mount?.scope ?? TableScope.app;
    const db = writerView(reader.withScope(scope), state.db.withScope(scope), (write) => turns.write(write));
    const scheduler = this.schedulerFor(within, mount);
    if (mount) {
      const totals = { patch: (id: string, value: unknown, items: ItemChange | ItemChange[]) => turns.write(() => state.db.withScope(scope).patchTotals(id, value, items)) };
      return { db, totals, ...this.componentBase(mount, id, reads), scheduler, runQuery, runMutation };
    }
    return {
      db,
      auth: { ...this.authFor(id), ...this.authInMutation(state, turns) },
      storage: this.storageWriter(state, turns, reads),
      scheduler,
      runQuery,
      runMutation,
      components: this.componentsProxy("mutation", { runQuery, runMutation }),
    };
  }

  /**
   * Nested mutations share the transaction; a savepoint rolls back just this call on error. It has
   * its caller's turn (`outer`), so nothing but this call writes, or adds to the lists cut back
   * here, until it's done.
   */
  private async nestedMutation(state: TxState, outer: Turns, name: string, fn: RegisteredFunction, identity: UserIdentity | null, mount: MountRuntime | null, args: unknown) {
    const mark = state.writes.length;
    const commitMark = state.afterCommit.length;
    const revokedMark = state.revoked.length;
    const scheduled = state.scheduled;
    const direct = state.direct.length;
    const cursors = new Map(state.hookCursors);
    const turns = outer.begin();
    const run = async () => {
      try {
        const value = await this.invoke(name, fn, this.mutationCtx(state, turns, identity, mount), args);
        await turns.close();
        return value;
      } catch (err) {
        turns.abort();
        await turns.close(); // what it still had running is over before its writes are undone
        throw err;
      }
    };
    const lost = (error: unknown) => {
      state.lost ??= { error };
      state.turns.abort(error);
    };
    try {
      return await savepoint(state.tx, run, lost);
    } catch (err) {
      state.writes.length = mark;
      state.afterCommit.length = commitMark;
      state.revoked.length = revokedMark; // those sessions are back, so nobody is signed out
      state.scheduled = scheduled;
      this.scheduler.release(state.direct.splice(direct));
      // What table hooks wrote inside this savepoint went too, also about writes from before it: they get those again.
      state.hookCursors = cursors;
      throw err;
    }
  }

  /** Gives a component's table hooks what they haven't seen, before a query of the component runs. */
  private async catchUp(state: TxState, turns: Turns, mount: MountRuntime) {
    if (mount.hooks.length) await turns.nest(() => this.flushHooks(state, turns, mount));
  }

  /**
   * Gives table hooks the writes they haven't seen, coalesced per document, in a savepoint of the
   * writing transaction (`only`: just one mount's). Documents the backfill hasn't reached yet are
   * left out: it will read their current state. A hook that throws fails the call. The hooks run as
   * mutations nested in the one `turns` belongs to, which must have given this its turn.
   */
  private async flushHooks(state: TxState, turns: Turns, only?: MountRuntime) {
    for (const mount of only ? [only] : this.mounts.values()) {
      for (const hook of mount.hooks) {
        const from = state.hookCursors.get(hook.key) ?? 0;
        const to = state.writes.length;
        if (from >= to) continue;
        state.hookCursors.set(hook.key, to);
        const writes = state.writes.slice(from, to).filter((w) => w.table === hook.table);
        if (!writes.length) continue;
        const progress = await readProgress(state.tx, hook.key);
        const changes = coalesce(writes).filter((c) => backfilled(progress, hook.fingerprint, c));
        if (!changes.length) continue;
        try {
          await this.nestedMutation(state, turns, hook.onChange.name, hook.onChange.fn, null, mount, { changes });
        } catch (err) {
          state.hookCursors.set(hook.key, from);
          throw err;
        }
      }
    }
  }

  /** `deadline`: once the action's time limit passes, what it still tries to do is refused. */
  actionCtx(identity: UserIdentity | null, mount: MountRuntime | null = null, deadline = new Deadline()): any {
    const id = this.identityFor(mount, identity);
    const opts: CallOptions = { identity: id, allowInternal: true, caller: mount };
    const guardAll = <T extends Record<string, any>>(obj: T): T =>
      Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === "function" ? deadline.guard(v) : v])) as T;
    const runQuery = deadline.guard((ref: FunctionLike, args?: unknown) => this.runQuery(ref, args, opts).then((r) => r.value));
    const runMutation = deadline.guard((ref: FunctionLike, args?: unknown) => this.runMutation(ref, args, { ...opts, settle: "none" }));
    const runAction = deadline.guard((ref: FunctionLike, args?: unknown) => this.runAction(ref, args, opts));
    const vectorSearch = deadline.guard(async (table: string, index: string, query: VectorSearchQuery) => {
      for (let turn = 1; ; turn++) {
        const found = await this.driver.read((tx) => this.newDb(tx, {}, mount?.scope).vectorSearch(table, index, query, turn > MAX_VECTOR_WAITS));
        if ("waiting" in found) await found.waiting;
        else {
          const hits = await found.results;
          if (hits) return hits;
        }
      }
    });
    const ctx: Record<string, unknown> = mount
      ? { ...this.componentBase(mount, id, null), scheduler: guardAll(this.schedulerFor(null, mount)), runQuery, runMutation, runAction, vectorSearch }
      : {
          auth: { ...this.authFor(id), ...guardAll(this.authInAction(id)) },
          storage: guardAll(this.storageForActions()),
          scheduler: guardAll(this.schedulerFor(null)),
          runQuery,
          runMutation,
          runAction,
          vectorSearch,
          components: this.componentsProxy("action", { runQuery, runMutation, runAction }),
        };
    Object.defineProperty(ctx, "db", {
      get() {
        throw new OnebaseError(
          "ctx.db isn't available in actions. Read with ctx.runQuery(internal.x.y, args) and write with ctx.runMutation(...).",
        );
      },
    });
    return ctx;
  }

  /**
   * Function references in a component call's arguments (`{ fn: internal.emails.send }`, however
   * deeply nested) become signed handles, so the component can call them back or schedule them.
   */
  private referencesToHandles(args: unknown, depth = 0): unknown {
    if (depth > 8 || (typeof args !== "object" && !Array.isArray(args))) return args;
    if (Array.isArray(args)) return args.map((value) => this.referencesToHandles(value, depth + 1));
    if (!isPlainObject(args)) return args;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      let path: unknown;
      try {
        path = typeof value === "object" && value !== null ? (value as any)[functionPathSymbol] : undefined;
      } catch {}
      out[key] = typeof path === "string" ? this.createHandle(value, null) : this.referencesToHandles(value, depth + 1);
    }
    return out;
  }

  /**
   * `ctx.components.<mount>.<fn>(args)`: calls a component's public function through the
   * context's own runQuery / runMutation / runAction, so it shares their transaction rules.
   */
  private componentsProxy(kind: FunctionType, run: Partial<Record<"runQuery" | "runMutation" | "runAction", (ref: FunctionLike, args?: unknown) => Promise<unknown>>>) {
    const mounts = this.mounts;
    const node = (mount: MountRuntime, tree: Record<string, unknown>, path: string[]): unknown =>
      new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (typeof prop !== "string" || prop === "then") return undefined;
            const value = tree[prop];
            const where = `ctx.components.${[mount.name, ...path, prop].join(".")}`;
            if (value === undefined) {
              throw new OnebaseError(`${where} doesn't exist. Component "${mount.name}" has: ${Object.keys(tree).join(", ") || "(nothing)"}.`);
            }
            if (!isRegisteredFunction(value)) return node(mount, value as Record<string, unknown>, [...path, prop]);
            if (value.visibility === "internal") throw new OnebaseError(`${where} is internal to the component.`);
            const call = run[`run${cap(value.type)}` as "runQuery"];
            if (!call) {
              throw new OnebaseError(
                `${where} is a ${value.type}; a ${kind} can only call component ${kind === "query" ? "queries" : "queries and mutations"}.`,
              );
            }
            const name = mount.names.get(value)!;
            return (args?: unknown) => call(name, this.referencesToHandles(args));
          },
        },
      );
    return new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== "string" || prop === "then") return undefined;
          const mount = mounts.get(prop);
          if (!mount) throw new OnebaseError(`No component "${prop}" in components.ts. Mounted: ${[...mounts.keys()].join(", ") || "(none)"}.`);
          return node(mount, mount.definition.functions, []);
        },
      },
    );
  }

  private async invoke(name: string, fn: RegisteredFunction, ctx: unknown, args: unknown, reads?: ReadSet) {
    const checked = this.checkArgs(name, fn, args);
    const caller = this.componentFunctions.get(name)?.mount ?? null;
    const handle = (ref: unknown) => this.createHandle(ref, caller);
    this.watchdog?.enter(name);
    const result = await currentFunction.run({ type: fn.type, name, handle, reads }, () => fn.handler(ctx, checked));
    return this.checkReturn(name, fn, result);
  }

  /**
   * Runs `body` under the time limit for `kind`. It gets the call's deadline, to fence the
   * transaction and context it hands the function.
   */
  private async withinLimit<T>(kind: FunctionType, name: string, body: (deadline: Deadline) => Promise<T>): Promise<T> {
    const deadline = new Deadline();
    const ms = this.timeLimits[`${kind}Ms`];
    if (!ms) return body(deadline);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new TimeLimitError(`${name} didn't finish within the ${kind} time limit (${formatMs(ms)}).`);
        reject(error);
        deadline.expire(error);
      }, ms);
    });
    try {
      return await Promise.race([body(deadline), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs an http.ts route handler. */
  async runHttpAction(
    handler: (ctx: any, request: Request) => Promise<Response> | Response,
    request: Request,
    identity: UserIdentity | null,
    mount: MountRuntime | null = null,
    /** The route's declared normal duration, if any. */
    expectedMs?: number,
  ) {
    const name = `${request.method} ${new URL(request.url).pathname}`;
    const handle = (ref: unknown) => this.createHandle(ref, mount);
    const pool = this.actionPool;
    return this.calls.track(name, "http", "http", async () => {
      // The limit starts once a worker is ready: starting one isn't the action's fault.
      const thread = pool && (await pool.acquire());
      if (thread) {
        const call = { identity: this.identityFor(mount, identity), mount: mount?.name ?? null };
        return this.withinLimit("action", name, (deadline) =>
          pool!.runHttp(thread, request, call, { ctx: this.actionCtx(identity, mount, deadline), handle }, deadline),
        );
      }
      return this.withinLimit("action", name, (deadline) =>
        currentFunction.run({ type: "action", name, handle }, async () => handler(this.actionCtx(identity, mount, deadline), request)),
      );
    }, expectedMs);
  }

  // ---- Entry points ----

  /** Runs a query against a committed snapshot and reports what it read. */
  async runQuery(
    ref: FunctionLike,
    args: unknown,
    opts: CallOptions & { /** Filled in as the query runs, so it's known even if the query throws. */ readSet?: ReadSet; /** What the same query read the last time. */ before?: ReadSet | null } = {},
  ): Promise<{ value: unknown; readSet: ReadSet }> {
    const { name, fn, mount } = this.resolve(ref, "query", opts.allowInternal ?? false, this.callerOf(opts));
    return this.calls.track(name, "query", opts.source ?? "function", () => this.queryHere(name, fn, mount, args, opts), fn.expectedMs);
  }

  /** runQuery() without the call record, on this thread's reader connection. */
  private queryHere(name: string, fn: RegisteredFunction, mount: MountRuntime | null, args: unknown, opts: CallOptions & { readSet?: ReadSet; before?: ReadSet | null }) {
    const lines = callLines();
    const before = lines?.length;
    let early: EarlyReads | null = null;
    // The limit starts once the query has a snapshot: time spent waiting for one isn't its fault.
    const run = (tx: Exec, ahead: boolean) =>
      this.withinLimit("query", name, async (deadline) => {
        if (lines) lines.length = before!; // a second run's lines replace the first's
        const started = performance.now();
        try {
          const readSet: ReadSet = opts.readSet ?? { ids: new Set(), ranges: [] };
          const budget = new CallBudget(name, "query", this.callLimits);
          const own = deadline.exec(tx);
          early = ahead ? this.queriesAhead.start(own, name, args, opts.identity?.subject, opts.before?.ids) : null;
          const db = this.newDb(early?.exec ?? own, { readSet, budget });
          const value = await this.invoke(name, fn, this.queryCtx(db, opts.identity ?? null, mount), args, readSet);
          budget.check(); // a limit error the function caught still fails the query
          return { value, readSet };
        } finally {
          early?.done();
          this.queryPool?.took(name, performance.now() - started);
        }
      });
    if (!this.driver.readsAhead || !this.queriesAhead.worth(name)) return this.withSharedReader(name, (tx) => run(tx, false));
    // What was asked early must never be why a query fails. Should it be, it runs again without.
    const alone = () => this.driver.read((tx) => run(tx, false));
    return this.withSharedReader(name, (tx) => run(tx, true)).then(
      (result) => (early?.failed ? alone() : result),
      (err) => {
        if (early?.failed || (early?.unasked.size && err instanceof TimeLimitError)) return alone();
        throw err;
      },
    );
  }

  /** Whether this query has proved slow, so that its next run goes to a query worker. */
  isSlow(path: string): boolean {
    return !!this.queryPool?.size && this.queryPool.isSlow(getFunctionName(path));
  }

  /**
   * Runs a query that has proved slow on a query worker, so that it doesn't hold up everything else
   * on the main thread. Null for any other: it runs on the main thread. As runQueryOnWorker().
   */
  runSlowQuery(name: string, args: unknown, opts: CallOptions & { readSet?: ReadSet }) {
    if (this.draining) return null; // clients that keep asking would keep a stopping server waiting
    const patience = this.queryPool?.patience(name) ?? null;
    return patience === null ? null : this.runQueryOnWorker(name, args, { ...opts, readSet: opts.readSet ?? { ids: new Set(), ranges: [] } }, patience);
  }

  /**
   * Runs a query on a query worker (see query-pool.ts): a live query's background re-run, or a slow
   * one (`patience`: see QueryPool.run). Answers with its value as JSON, or with null if the code was
   * replaced while it ran. Null right away when it runs on the main thread instead: there are no
   * query workers, or this query was seen needing the main thread. `opts.readSet` is filled in as by
   * runQuery().
   */
  runQueryOnWorker(name: string, args: unknown, opts: CallOptions & { readSet: ReadSet }, patience: number | null = null): Promise<{ json: string; readSet: ReadSet } | null> | null {
    const pool = this.queryPool;
    if (!pool || !pool.accepts(name)) return null;
    // Loading the code takes a worker tens of milliseconds. Unless told to always use workers,
    // the main thread carries on meanwhile instead of making subscribers wait for that.
    if (this.queryWorkersAfterMs > 0 && !pool.warm) {
      pool.warmUp();
      return null;
    }
    const generation = this.codeGeneration;
    const { fn, mount } = this.resolve(name, "query", opts.allowInternal ?? false, this.callerOf(opts));
    return this.calls.track(name, "query", opts.source ?? "function", async () => {
      const outcome = await pool.run({ name, args, identity: opts.identity ?? null }, this.timeLimits.queryMs, patience);
      const lines = callLines();
      if (lines) for (const line of outcome.lines) addLine(lines, line.level, line.text);
      if ("mainThread" in outcome) {
        if (generation !== this.codeGeneration) return null;
        const { value, readSet } = await this.queryHere(name, fn, mount, args, opts);
        return { json: JSON.stringify(value) ?? "null", readSet };
      }
      const into = opts.readSet;
      for (const id of outcome.readSet.ids) into.ids.add(id);
      into.ranges.push(...outcome.readSet.ranges);
      if (outcome.readSet.impure) into.impure = true;
      if (outcome.readSet.identity) into.identity = true;
      if (!outcome.ok) throw outcome.error;
      this.queryWorkerRuns++;
      return { json: outcome.json, readSet: into };
    }, fn.expectedMs);
  }

  /** Background re-runs to keep in flight at once on query workers (0: there are none). */
  get queryWorkerSlots(): number {
    return this.queryPool?.slots ?? 0;
  }

  async runMutation(
    ref: FunctionLike,
    args: unknown,
    opts: CallOptions & {
      inTransaction?: (tx: Exec) => Promise<unknown>;
      /** Called just before the transaction commits (again if it's retried). */
      beforeCommit?: () => void;
      /**
       * The live queries to wait for before returning. Default "all": when this resolves, every
       * subscriber has the new results. The server's own callers pass a connection or "none".
       */
      settle?: object | "all" | "none";
    } = {},
  ): Promise<unknown> {
    const generation = this.codeGeneration;
    const called = this.resolve(ref, "mutation", opts.allowInternal ?? false, this.callerOf(opts));
    const { name } = called;
    const once = (confirming?: Confirming) =>
      this.transact(
        async (state) => {
          if (confirming) callLines()?.splice(0); // a second run's lines replace the first's
          // A deploy went first while this was queued: the new code runs on the new tables.
          const { fn, mount } = generation === this.codeGeneration ? called : this.resolveAgain(ref, name, opts);
          const value = await this.invoke(name, fn, this.mutationCtx(state, state.turns, opts.identity ?? null, mount), args);
          await state.turns.close();
          await opts.inTransaction?.(state.tx);
          return value;
        },
        { beforeCommit: opts.beforeCommit, limit: name, ahead: this.driver.readsAhead ? this.readAhead.for(name, args) : undefined, settle: opts.settle === "none" ? undefined : (opts.settle ?? "all"), confirming },
      );
    // With S3, one that confirms uploads runs again once they're copied: see upload-copies.ts.
    const run = this.files.backend.direct ? () => this.copies.run(typeof opts.settle === "object" ? opts.settle : undefined, once) : () => once();
    return this.calls.track(name, "mutation", opts.source ?? "function", run, called.fn.expectedMs);
  }

  /** The mutation resolve() found before the code was replaced, in the code running now. */
  private resolveAgain(ref: FunctionLike, name: string, opts: CallOptions) {
    // A component may call it: that was checked already, against the mount it had in the old code.
    const caller = this.callerOf(opts) && "system";
    return this.resolve(isFunctionHandle(ref) ? ref : name, "mutation", opts.allowInternal ?? false, caller);
  }

  /**
   * Runs `body` in a write transaction with everything a mutation gets: commit broadcast,
   * post-commit hooks, scheduler wake-up and live-query invalidation.
   */
  private async transact<T>(
    body: (state: TxState) => Promise<T>,
    opts: {
      beforeCommit?: () => void;
      scope?: TableScope;
      /** The function this runs, under the mutation time limit; none for the system's own writes. */
      limit?: string;
      ahead?: Ahead;
      settle?: Settle;
      confirming?: Confirming;
    } = {},
  ): Promise<T> {
    const { beforeCommit, scope = TableScope.app, limit, confirming } = opts;
    // The driver may run this more than once if another instance conflicts; each attempt starts fresh.
    const direct: DirectJob[] = [];
    const attempt = async (tx: Exec) => {
      this.scheduler.release(direct.splice(0));
      const state: TxState = { tx, db: undefined as any, turns: new Turns(), writes: [], scheduled: false, direct, queued: false, confirming, afterCommit: [], revoked: [], hookCursors: new Map() };
      // The system's own writes (dashboard, auth) have no budget; a function's count from scratch on each attempt.
      const budget = limit ? new CallBudget(limit, "mutation", this.callLimits) : undefined;
      state.db = this.newDb(tx, { writes: state.writes, budget, revokeSessions: (ids) => void state.revoked.push(...ids) }, scope);
      let value: T;
      try {
        confirming?.begin();
        value = await body(state);
        // Nothing commits before every table hook has seen every write.
        await this.flushHooks(state, state.turns);
      } catch (err) {
        // It may confirm several uploads together: the others say what they lack too, so that they're copied at the same time.
        if (confirming?.early) await state.turns.close();
        state.turns.abort();
        throw state.lost ? state.lost.error : err;
      }
      if (state.lost) throw state.lost.error;
      budget?.check(); // a limit error the function caught still rolls the mutation back
      confirming?.check(); // likewise when an upload has to be copied first
      // Before the commit, in the writer: a deploy's transaction, queued behind this one, sees every id.
      const precheck = this.precheck;
      if (precheck && state.writes.length) {
        if (precheck.touched.size + state.writes.length > MAX_PRECHECK_WRITES) precheck.overflowed = true;
        else for (const w of state.writes) precheck.touched.add(w.id);
      }
      if (this.driver.shared && this.driver.publish && (state.writes.length || state.scheduled || direct.length || state.revoked.length)) {
        for (const message of this.broadcastMessages(state)) await this.driver.publish(tx, message);
      }
      beforeCommit?.();
      return { value, writes: state.writes, scheduled: state.scheduled, queued: state.queued, afterCommit: state.afterCommit, revoked: state.revoked };
    };
    const { value, writes, scheduled, queued, afterCommit, revoked } = await this.withWriter((tx) =>
      // Each attempt gets the whole time limit, counted from when it has the write lock.
      limit ? this.withinLimit("mutation", limit, (deadline) => attempt(deadline.exec(tx))) : attempt(tx),
      opts.ahead,
    ).catch((err) => {
      this.scheduler.release(direct);
      throw err;
    });
    this.scheduler.runDirect(direct);
    if (queued) this.scheduler.unclear(); // what was looked up before this was saved doesn't have it
    if (revoked.length) this.notifyRevoked(revoked);
    if (scheduled) this.pokeScheduler();
    const told = writes.length ? this.notifyCommit({ writes, settle: opts.settle }) : null;
    // Everyone has heard of it, whatever happens now.
    if (afterCommit.length) void this.finish(afterCommit);
    if (told) await told;
    return value;
  }

  /**
   * Dashboard edits: a schema-validated write that live queries see like any mutation.
   * `db` can read and write any table (components' too), including ones no longer in schema.ts.
   */
  adminWrite<T>(body: (db: DatabaseImpl, state: { tx: Exec; deleteFile(id: string): Promise<void> }) => Promise<T>): Promise<T> {
    return this.calls.track("dashboard edit", "mutation", "dashboard", () =>
      this.transact(
        (state) => body(state.db, { tx: state.tx, deleteFile: (id) => this.removeFile(state, id) }),
        { scope: TableScope.admin },
      ),
    );
  }

  /**
   * Built-in auth: one transaction over the system tables and the users table, which live
   * queries see like any mutation. `revoke` signs out connections using those sessions.
   */
  authWrite<T>(body: (ctx: { db: DatabaseImpl; tx: Exec; revoke(sessionIds: string[]): void }) => Promise<T>): Promise<T> {
    return this.calls.track("auth", "mutation", "auth", () =>
      this.transact((state) => body({ db: state.db, tx: state.tx, revoke: (ids) => state.revoked.push(...ids) })),
    );
  }

  /** Dashboard reads: a snapshot `db` that can read any table, including ones no longer in schema.ts. */
  adminRead<T>(body: (db: DatabaseImpl, tx: Exec) => Promise<T>): Promise<T> {
    return this.driver.read((tx) => body(this.newDb(tx, {}, TableScope.admin), tx));
  }

  /** A count that reads a whole table, for the dashboard: on a thread of its own where that's worth one. */
  async adminCount(sql: string): Promise<Record<string, any>[]> {
    return (await this.driver.countAside?.(sql)) ?? this.adminRead((_db, tx) => tx.all(sql));
  }

  /** adminRead(), as withSharedReader(). */
  adminReadShared<T>(name: string, body: (db: DatabaseImpl, tx: Exec) => Promise<T>): Promise<T> {
    return this.withSharedReader(name, (tx) => body(this.newDb(tx, {}, TableScope.admin), tx));
  }

  /**
   * A page of a table for the dashboard. One that may read all of a large table is read on a query
   * worker, if there are any, so the app isn't held up meanwhile.
   */
  async adminDocuments(args: DocumentsArgs): Promise<unknown> {
    if (this.queryPool && readsWholeTable(args) && (await this.isLarge(args.table))) {
      const outcome = await this.scan(args);
      if (outcome?.ok) return JSON.parse(outcome.json);
      if (outcome && "error" in outcome) throw outcome.error;
    }
    return this.adminRead((db) => documentsPage(db, args));
  }

  private isLarge(table: string): Promise<boolean> {
    return this.adminRead(async (_db, tx) => {
      const row = await tx.get(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM documents WHERE tbl = ? LIMIT ${LARGE_TABLE})`, [table]);
      return Number(row?.n) === LARGE_TABLE;
    });
  }

  /** The dashboard's scan in progress, and those after it by what they read. */
  private scanning: Promise<unknown> = Promise.resolve();
  private readonly scansWaiting = new Map<string, Promise<QueryOutcome | undefined>>();

  /**
   * Reads a page on a query worker, one at a time however many dashboards are open. Equal pages that
   * haven't started are read once: they'll see every commit made before they were asked for.
   */
  private scan(args: DocumentsArgs): Promise<QueryOutcome | undefined> {
    const key = JSON.stringify(args);
    let scan = this.scansWaiting.get(key);
    if (!scan) {
      scan = this.scanning.then(() => {
        this.scansWaiting.delete(key);
        return this.queryPool?.run({ name: "The dashboard's page", args, identity: null, documents: true }, 0);
      });
      this.scansWaiting.set(key, scan);
      this.scanning = scan.catch(() => {});
    }
    return scan;
  }

  private broadcastMessages(state: TxState): string[] {
    const revoked: string[][] = [];
    for (let i = 0; i < state.revoked.length; i += REVOKED_PER_MESSAGE) revoked.push(state.revoked.slice(i, i + REVOKED_PER_MESSAGE));
    const extra = { s: state.scheduled || state.direct.length > 0 || undefined, r: revoked[0] };
    const full = JSON.stringify({ o: this.instanceId, w: state.writes, ...extra });
    const commit = Buffer.byteLength(full) <= MAX_BROADCAST ? [full] : this.largeCommit(state.writes, extra);
    // Signing out a user with many sessions ends them all; the rest of the ids follow on their own.
    return [...commit, ...revoked.slice(1).map((r) => JSON.stringify({ o: this.instanceId, r }))];
  }

  /**
   * The messages for a commit that doesn't fit in one as it is. The first lists its tables (`t`): that's
   * all an older version reads, and it re-runs every query on them. On Postgres they also have the
   * writes (`c`), without their long fields. Each write is whole in one message, so a message means
   * the same whatever comes before or after it, or doesn't come. Older versions ignore the further ones.
   */
  private largeCommit(writes: Write[], extra: object): string[] {
    const tables = JSON.stringify({ o: this.instanceId, t: [...new Set(writes.map((w) => w.table))], ...extra });
    if (this.driver.kind !== "postgres" || writes.length > MAX_TOLD) return [tables];
    const parts: string[] = [];
    let part = `${tables.slice(0, -1)},"c":[`;
    let empty = true;
    for (const w of writes) {
      const text = JSON.stringify(shortWrite(w));
      if (!empty && Buffer.byteLength(part) + Buffer.byteLength(text) + 3 > MAX_BROADCAST) {
        parts.push(`${part}]}`);
        part = `{"o":${JSON.stringify(this.instanceId)},"c":[`;
        empty = true;
      }
      part += empty ? text : `,${text}`;
      empty = false;
      if (Buffer.byteLength(part) + 2 > MAX_BROADCAST || parts.length === MAX_PARTS) return [tables];
    }
    return [...parts, `${part}]}`];
  }

  async runAction(ref: FunctionLike, args: unknown, opts: CallOptions = {}): Promise<unknown> {
    const { name, fn, mount } = this.resolve(ref, "action", opts.allowInternal ?? false, this.callerOf(opts));
    const identity = opts.identity ?? null;
    const pool = this.actionPool;
    return this.calls.track(name, "action", opts.source ?? "function", async () => {
      if (!pool) return this.withinLimit("action", name, (deadline) => this.invoke(name, fn, this.actionCtx(identity, mount, deadline), args));
      const checked = this.checkArgs(name, fn, args);
      // The limit starts once a worker is ready: starting one isn't the action's fault.
      const thread = await pool.acquire();
      if (!thread) return this.withinLimit("action", name, (deadline) => this.invoke(name, fn, this.actionCtx(identity, mount, deadline), checked));
      const call = { name, args: checked, identity: this.identityFor(mount, identity), mount: mount?.name ?? null };
      const handle = (ref: unknown) => this.createHandle(ref, mount);
      const value = await this.withinLimit("action", name, (deadline) =>
        pool.runAction(thread, call, { ctx: this.actionCtx(identity, mount, deadline), handle }, deadline),
      );
      return this.checkReturn(name, fn, value);
    }, fn.expectedMs);
  }

  /** Runs any function by name, whatever its type. */
  async call(ref: FunctionLike, args: unknown, opts: CallOptions & { settle?: object | "all" | "none" } = {}): Promise<unknown> {
    const { fn } = this.resolve(ref, null, opts.allowInternal ?? false, this.callerOf(opts));
    if (fn.type === "query") return (await this.runQuery(ref, args, opts)).value;
    if (fn.type === "mutation") return this.runMutation(ref, args, opts);
    return this.runAction(ref, args, opts);
  }

  // ---- Table hook backfills ----

  private backfills: Promise<void> = Promise.resolve();

  /** Resolves once every table hook has caught up with the documents written before it existed. */
  hooksReady(): Promise<void> {
    return this.backfills;
  }

  /** Feeds existing documents to new (or changed) table hooks, in batches queued with mutations. */
  private startBackfills() {
    const hooks = [...this.mounts.values()].flatMap((mount) => mount.hooks.map((hook) => ({ mount, hook })));
    this.backfills = this.backfills.then(async () => {
      if (this.stopped) return;
      await this.withWriter(async (tx) => {
        const keep = new Set(hooks.map((h) => h.hook.key));
        for (const row of await tx.all(`SELECT "key" FROM _meta WHERE "key" LIKE 'hook:%'`)) {
          if (!keep.has(row.key as string)) await tx.run(`DELETE FROM _meta WHERE "key" = ?`, [row.key]);
        }
      });
      for (const { mount, hook } of hooks) {
        try {
          while (!this.stopped && !(await this.transact((state) => this.backfillStep(state, mount, hook), { limit: hook.onChange.name }))) {}
        } catch (err) {
          this.log.error(`Component "${mount.name}" couldn't catch up with table "${hook.table}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }).catch((err) => this.log.error(`Table hooks: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** One batch of a hook's backfill; true once it has caught up. */
  private async backfillStep(state: TxState, mount: MountRuntime, hook: ResolvedHook): Promise<boolean> {
    let progress = await readProgress(state.tx, hook.key);
    if (progress?.fingerprint === hook.fingerprint && progress.state === "ready") return true;
    if (!progress || progress.fingerprint !== hook.fingerprint) {
      progress = { fingerprint: hook.fingerprint, state: hook.reset ? "resetting" : "backfilling", cursor: null };
    }
    if (progress.state === "resetting") {
      const result = (await this.nestedMutation(state, state.turns, hook.reset!.name, hook.reset!.fn, null, mount, {})) as { done?: boolean } | null;
      if (result?.done) progress = { ...progress, state: "backfilling" };
      await writeProgress(state.tx, hook.key, progress);
      return false;
    }
    const d = this.driver.dialect;
    const after = besideCreation(d, ">", ...(progress.cursor ?? ([-1, ""] as const)));
    const rows = await state.tx.all(
      `SELECT id, ct, doc FROM documents WHERE tbl = ? AND ${after.sql} ORDER BY ct, id LIMIT ${BACKFILL_BATCH}`,
      [hook.table, ...after.params],
    );
    const changes = rows.map((row) => ({
      op: "insert",
      id: row.id,
      before: null,
      after: { _id: row.id, _creationTime: Number(row.ct), ...d.parseDoc(row.doc) },
    }));
    if (changes.length) await this.nestedMutation(state, state.turns, hook.onChange.name, hook.onChange.fn, null, mount, { changes });
    const last = rows[rows.length - 1];
    const next: HookProgress = {
      fingerprint: hook.fingerprint,
      state: rows.length < BACKFILL_BATCH ? "ready" : "backfilling",
      cursor: last ? [Number(last.ct), last.id as string] : progress.cursor,
    };
    await writeProgress(state.tx, hook.key, next);
    return next.state === "ready";
  }

  // ---- Scheduler ----

  async startScheduler() {
    // On each heartbeat (shared databases), also catch up on a deploy whose broadcast was missed (say, while reconnecting).
    await this.scheduler.start(() => void this.syncDeployment());
    this.schedulerStarted = true;
    if (this.recheckDue) this.recheckSoon();
    // Old jobs and unconfirmed direct uploads: at startup, then every 10 minutes. Never fails startup.
    const sweep = () => {
      void this.scheduler.forgetOld();
      void this.sweepUploads()
        .then((n) => n && this.log.info(`Uploads: deleted ${n} unconfirmed upload(s).`))
        .catch((err) => this.log.error(`Uploads: ${err instanceof Error ? err.message : String(err)}`));
    };
    const sweepDeleted = () => void this.sweepDeleted().catch((err) => this.log.error(`Files: ${err instanceof Error ? err.message : String(err)}`));
    sweep();
    sweepDeleted();
    this.uploadSweeper = setInterval(() => (sweep(), sweepDeleted()), SWEEP_INTERVAL_MS);
    this.uploadSweeper.unref?.();
    await this.startCrons();
  }

  private async startCrons() {
    if (!this.crons.length || this.stopped) return;
    this.cronRunner = new CronRunner(this, this.crons);
    await this.cronRunner.start().catch((err) => this.log.error(`Crons: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * Before a shutdown: starts no more scheduled jobs or crons, then waits for the calls and jobs
   * already running, up to `ms`, or only up to `othersMs` while no mutation is among them.
   * Resolves to whether everything finished.
   */
  async drain(ms: number, othersMs = ms): Promise<boolean> {
    this.draining = true;
    this.cronRunner?.stop();
    this.scheduler.drain();
    const from = Date.now();
    while (this.calls.active > 0 || this.scheduler.busy) {
      if (Date.now() - from >= (this.calls.mutating > 0 ? ms : othersMs)) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
    const until = Math.min(from + othersMs, Date.now() + FINISH_MS);
    while (this.finishing > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    if (this.removed.length) await Promise.race([this.forgetRemoved(), new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())))]);
    return true;
  }

  /** Re-arms the scheduler's timer: call it after a job was added or made due. */
  pokeScheduler() {
    this.scheduler.poke();
  }

  /** Deletes what sign-in no longer needs (see `expired`), in the background: nobody waits for it, not even whoever asks. */
  forgetExpired() {
    void this.scheduler.forget("expired sessions and codes", [expired()]);
  }

  /** Puts jobs a stopped server left running back in the queue (see Scheduler.recoverInterrupted). */
  recoverInterruptedJobs(now = Date.now()) {
    return this.scheduler.recoverInterrupted(now);
  }

  stop() {
    this.stopped = true;
    this.afterCommit.stop();
    if (this.forgetTimer) clearTimeout(this.forgetTimer);
    this.actionPool?.stop();
    this.queryPool?.stop();
    this.cronRunner?.stop();
    this.scheduler.stop();
    if (this.uploadSweeper) clearInterval(this.uploadSweeper);
  }
}

function cap(s: string) {
  return s[0]!.toUpperCase() + s.slice(1);
}

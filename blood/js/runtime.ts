// The JavaScript half of the server: onebase's own Runtime, with this server around it in place of Bun. The
// Blood half passes messages in and reads what's emitted. One engine runs everything that writes; the
// others hold the same app and only answer queries.

import { startupEnv, env, memory, FileBlob, served } from "./shims"; // first: it sets up what the rest expects
import type { FunctionType } from "../../src/api";
import { createAdmin, loadAdminKey, type DashboardAssets } from "../../src/engine/admin";
import { AuthError, identityFor, sha256 } from "../../src/engine/auth";
import { reasonOf } from "../../src/engine/calllog";
import { indexIdent } from "../../src/engine/catalog";
import { isCut, getPath, OnebaseError, type ReadRange, type ReadSet, type Write } from "../../src/engine/database";
import * as deployments from "../../src/engine/deployments";
import { EnvVars } from "../../src/engine/env-vars";
import { LocalBlobs, parseS3Url, S3Blobs, type BlobBackend } from "../../src/engine/files";
import { currentFunction } from "../../src/engine/guard";
import { CALL_LIMIT_ENV } from "../../src/engine/limits";
import { DEFAULT_MAX_BODY_BYTES, parseSize, serve as serveHttp } from "../../src/engine/http";
import { TokenRejected } from "../../src/engine/jwt";
import { formatMs, Runtime, type ProjectCode } from "../../src/engine/runtime";
import type { UserIdentity } from "../../src/server";
import { DATABASE_AWAY } from "../../src/engine/query-wire";
import { VERSION } from "../../src/version";
import { action, answer, type Answer, type Asking } from "./acts";
import { AsyncLocalStorage } from "./async_hooks";
import { checkImports, load } from "./deploy";
import { HostDriver, HURRY_MS, PUT_OFF, type Tx } from "./driver";
import { HostPostgres, Unreachable, unreachable } from "./driver-postgres";
import { answerTried, Change, find, forgetSearches, keyValue, mutationToTry, noticesOf, setUp, type Again, type Call } from "./fast";
import * as notes from "./log";
import { native } from "./native";
import { basename, extname, join } from "./node/path";
import { format } from "./node/util";
import { heavyPool, queryInBun, tellBun } from "./heavy";
import { hooks } from "./postgres";
import { identifyFaster, query as queryThere, statementsTake, type Reading } from "./remote";
import { beginTurn, clearTimeout, enqueue, here, later, resumes, runNext, sayWhen, setInterval, setTimeout, since, turn, whenFinished } from "./tasks";
import { AbortController, type AbortSignal, Headers, ReadableStream, Request, Response } from "./web";
import { act, HEAVY_MS, isHeavy, isQuick, tellLong, tellVariables, tookLong, turns } from "./workers";
import { WRITER } from "./writes";

// ---------- Messages ----------

type Identity = UserIdentity | null;
/** `ms` and `mb`: the limits on one turn. */
/** `long`: no call takes the way of fast.ts. For engines/train.c. */
type Options = { path: string; site: string; public: string; hops: number; cores: number; reader: boolean; ms: number; mb: number; long?: boolean; limits: Limits };
/** What ONEBASE_QUERY_TIMEOUT and the other two say, in ms: 0 for no limit, null if they aren't there. */
type Limits = Record<FunctionType, number | null>;

/** A mutation that is only tried, in an engine of its own: see `rehearse`. `inside`: the app or its scheduler called it, not a client. */
type Rehearsal = { rehearse: string; args: unknown; who: Identity; inside: boolean };

type Message =
  /** `deployment`: for a reader, the one whose code it runs. That's in the database, or comes along if it isn't yet. `mb`: all the memory it has. */
  | { boot: Options; deployment?: string | null; mb?: number; rehearses?: boolean; acts?: number }
  | Rehearsal
  | { drop: 1 }
  /** `from`: "client" if it isn't there. `last`: nobody runs it again if it takes too long (1), or if it wants too much memory (2). */
  /** `who`: with Postgres it may be the token of a session. Then the answer may be `again`, for onebase's own code to find out who that is. */
  | { id: number; query: string; as: FunctionType | null; args: unknown; who: Identity | string; from?: "http" | "subscription"; last?: 1 | 2 }
  /** A query that computes for long, for Bun: see heavy.ts. The answer says how long that took, or that it `cannot` run there now, or `never`. */
  | { id: number; there: string; as: FunctionType | null; args: unknown; who: Identity | string; from?: "http" | "subscription" }
  /** To hear what queries it has run, or with a body, what others have: see log.ts. */
  | { log: 1 }
  | { id: number; call: string; kind: "mutation" | "action"; args: unknown; who: Identity; from: "client" | "http" }
  | { id: number; token: string }
  /** For an engine of the event loop: who that is, if there's nothing special about it. See people.blood. */
  | { whose: string }
  /** `arrives`: its body comes later, in pieces. */
  /** `headers`: one after another as for Headers.received(), or in pairs if something is wrong with one. */
  | { id: number; method: string; url: string; ip: string; headers: string | [string, string][]; arrives?: 1 }
  | { piece: number; last?: 1 }
  | { more: number; bytes: number }
  | { gone: number }
  | { here: number; subscriptions: number; mb: number }
  | { commit: 1 }
  /** The server is about to stop: how long jobs that run may still take, in ms. */
  | { drain: number }
  | { wake: 1 };

const emit = (about: object, value: unknown = null) => native.emit(JSON.stringify(about), value);

let runtime: Runtime;
let driver: HostDriver | HostPostgres;
/** Whether calls may take the way of fast.ts, which needs SQLite. */
let short = false;
let options: Options;
/** How large a request's body may be. */
let maxBody = 0;
/** This engine is for rehearsal.blood: it only tries mutations. */
let rehearses = false;
/** This one runs actions, and where the first engine listens for it. */
let acts = 0;
/**
 * The most of those at once. There are two at least, so that an endless action doesn't hold up all others. And there are twice as
 * many threads: after a deploy, what still runs is left to finish.
 */
const MOST_WORKERS = 8;

/** As in cli.ts: a number (`mb`: of megabytes), or off (0). Unset: the default. */
function callLimit(name: string, mb: boolean): number | undefined {
  const value = startupEnv[name]?.trim();
  if (!value) return undefined;
  if (["0", "off", "none"].includes(value.toLowerCase())) return 0;
  const n = Number(value.replace(/_/g, ""));
  if (!Number.isFinite(n) || n <= 0 || (!mb && !Number.isInteger(n))) throw new Error(`${name}=${value} isn't understood: use ${mb ? "a number of megabytes, e.g. 16" : "a whole number, e.g. 100000"}, or off.`);
  return mb ? Math.round(n * 2 ** 20) : n;
}

/** Under `onebase dev`: errors are told as they are, and the app is always the one that came along, never a deployed one. */
const dev = startupEnv.ONEBASE_DEV === "1";

// ---------- Calls under way, and their limits ----------

/** Something a client waits for. `expired`: why it no longer does. `saved`: a Postgres database has what it wrote. `heard`: when that last answered. */
/** `lost`, `job`: see `turns` in workers.ts. `fn`: an action or HTTP route that runs in the first engine. `again`: a mutation that can be put off, and what it takes to run it again. `tried`: one that ends, as was seen in another engine. `elsewhere`: a query that runs once more, in Bun, if its time is up here. `worked`: how long it computed in earlier turns, in ms. */
type Scope = { id: number; name: string; kind: FunctionType | "other"; over: boolean; expired?: Error; saved?: boolean; heard?: number; again?: Again; tried?: boolean; unlogged?: boolean; elsewhere?: boolean; worked?: number; lost?: (err: Error) => void; job?: number; fn?: object };
const scopes = new AsyncLocalStorage<Scope>();

function begin(id: number, name: string, kind: Scope["kind"]): Scope {
  const scope = { id, name, kind, over: false };
  scopes.enterWith(scope);
  beginTurn();
  return scope;
}

function done(scope: Scope, value: unknown, about: object = {}) {
  if (scope.over) return;
  if (rehearses) return rehearsed(scope);
  // Bytes go as they are, which only an HTTP answer's should.
  if (!("status" in about) && ArrayBuffer.isView(value)) value = { ...value };
  try {
    emit({ id: scope.id, ...about, ...tired(scope) }, value);
    scope.over = true;
  } catch (err) {
    failed(scope, err, about);
  }
}
function failed(scope: Scope, err: unknown, about: object = {}) {
  if (scope.over) return;
  // onebase's own errors, as for writing too much. Others may have to do with this engine, and arguments that don't fit are refused again.
  if (rehearses) return rehearsed(scope, (err as Error)?.constructor === OnebaseError && !(err as OnebaseError).argumentsOf ? (err as Error).message : undefined);
  scope.over = true;
  // Not one that runs again in another engine: see `stopped`.
  if (!scope.unlogged) runtime.logFailure(scope.name, err);
  const { message, data } = runtime.toClientError(err, scope.name);
  emit({ id: scope.id, ...about, ...tired(scope), late: (scope.elsewhere && scope.unlogged) || undefined, failed: message, data });
}
/** With Postgres, where no engine waits for a query: how long it has computed, if that was long. See heavy.blood. */
function tired(scope: Scope): object | undefined {
  const ms = scope.kind === "query" && driver instanceof HostPostgres ? (scope.worked ?? 0) + native.worked() : 0;
  return ms >= HEAVY_MS ? { worked: ms } : undefined;
}

/** A function that's running. This takes the place of onebase's Deadline, whose timer can't stop a loop: here the engine does. */
class Running {
  tx: { dead: Error | null } | null = null;
  expired: Error | null = null;
  private last: (() => void) | null = null;
  timer: ReturnType<typeof setTimeout> | null = null;
  constructor(readonly kind: FunctionType, readonly name: string, readonly scope: Scope | undefined, private readonly reject: (err: Error) => void) {}

  end(err: Error) {
    this.expired = err;
    if (this.tx) this.tx.dead = err;
    this.reject(err);
    this.last?.();
  }
  /** For the action pool. */
  onExpire(fn: () => void) {
    this.last = fn;
  }
  check() {
    if (this.expired) throw this.expired;
  }
  exec(tx: Tx) {
    tx.rounds = 2;
    return (this.tx = tx);
  }
  guard(fn: (...args: unknown[]) => Promise<unknown>) {
    return async (...args: unknown[]) => {
      this.check();
      return fn(...args);
    };
  }
}
/** Those that idle() has yet to look at: they have no time limit, or are queries, which may have nothing left to wait for. */
let fresh: Running[] = [];
/** Also the calls in fast.ts, which are like it. */
const running = new (class extends Set<Running> {
  override add(r: Running) {
    fresh.push(r);
    return super.add(r);
  }
})();

function withinLimit(kind: FunctionType, name: string, body: (limit: Running) => Promise<unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // How long this turn may take depends on what it began with, which may have been an action.
    const left = kind === "action" ? null : beginLimit(kind);
    const r = new Running(kind, name, scopes.getStore(), reject);
    running.add(r);
    if (kind === "action") startTimer(r);
    const end = () => {
      running.delete(r);
      if (left !== null) native.patience(left);
      if (r.timer) clearTimeout(r.timer);
      if (kind === "action") r.expired ??= new OnebaseError("ctx was called after its action had returned. Await its calls before returning.");
    };
    body(r).then((value) => (end(), resolve(value)), (err) => (end(), reject(err)));
  });
}
/** A query's own is for one that no client waits for by itself, like an action's: see limitWait() for the others. */
const LIMIT_MS = { query: 10_000, mutation: 10_000, action: 10 * 60_000 };
const outOfTime = (name: string, kind: FunctionType, ms: number) => new OnebaseError(`${name} didn't finish within the ${kind} time limit (${formatMs(ms)}).`);
function startTimer(r: Running, again = false) {
  const ms = LIMIT_MS[r.kind];
  if (!ms) return;
  r.timer = setTimeout(() => {
    // If it's the database that doesn't answer, the statement has a limit, and says so.
    if (r.kind === "query" && !again && waiting.has(r.scope) && r.scope && native.now() - (r.scope.heard ?? 0) >= LATELY_MS) return startTimer(r, true);
    running.delete(r);
    r.end(outOfTime(r.name, r.kind, ms));
  }, ms);
}

/** How many answers from a Postgres database each call waits for. */
const waiting = new Map<Scope | undefined, number>();
hooks.waiting = (by) => {
  const scope = scopes.getStore();
  const n = (waiting.get(scope) ?? 0) + by;
  if (by < 0 && scope) scope.heard = native.now();
  if (n) waiting.set(scope, n);
  else waiting.delete(scope);
};

/** How long a client waits at most when a Postgres database doesn't answer. That includes waiting for the writes before it. */
const PATIENCE_MS = { query: 10_000, mutation: 30_000 };
let patienceCheckMs = 1000;
/** A database that has answered this query so lately isn't what it has waited for. */
const LATELY_MS = 5000;
/** How long one statement may take, in seconds, and one that no client waits for. */
let statementS = 10;
let ownStatementS = 60;
/** With limits of one's own: these take the place of the numbers above. What a client waits for behind other writes isn't in its limit. */
function setLimits(limits: Limits) {
  const { query, mutation } = limits;
  for (const kind of ["query", "mutation", "action"] as const) LIMIT_MS[kind] = limits[kind] ?? LIMIT_MS[kind];
  if (query !== null) {
    PATIENCE_MS.query = query || Infinity;
    if (query) patienceCheckMs = Math.min(patienceCheckMs, Math.max(50, query / 4));
  }
  if (mutation !== null) PATIENCE_MS.mutation = mutation ? Math.max(PATIENCE_MS.mutation, mutation + 20_000) : Infinity;
  const longest = Math.max(...[query, mutation].map((ms) => (ms === 0 ? Infinity : (ms ?? 0))));
  statementS = longest === Infinity ? 0 : Math.max(statementS, Math.ceil(longest / 1000));
  ownStatementS = statementS && Math.max(ownStatementS, statementS);
  statementsTake(statementS);
}
/** If it has a limit of its own, that goes for the rest of this turn. Returns how long the turn had left before, for native.patience(), or null. */
function beginLimit(kind: "query" | "mutation"): number | null {
  if (turn === WRITER) return null; // the function begins in another
  const own = options.reader ? null : options.limits[kind]; // the others have it from the start, or on the event loop much less
  return own === null ? null : native.patience(own);
}
/** What to say if it computed for too long. It's its own limit, or in the first engine, where actions run too, no less than usual. */
function tooLong(name: string, kind: FunctionType | undefined): OnebaseError {
  const { ms, limits, reader } = options;
  const own = kind && (kind !== "action" || acts) ? limits[kind] : null;
  if (own) return outOfTime(name, kind!, own);
  return new OnebaseError(`${name} ran for more than ${formatMs(reader ? ms : Math.max(ms, limits.mutation ?? 0))}, the limit for one call.`);
}
/** The calls clients wait for, and until when. */
const waited = { query: new Map<Scope, number>(), mutation: new Map<Scope, number>() };

const patient = (scope: Scope, waits: boolean) => void (waits ? waited.query.set(scope, native.now() + PATIENCE_MS.query) : waited.query.delete(scope));
function limitWait(scope: Scope, kind: "query" | "mutation", result: Promise<unknown>) {
  if (!(driver instanceof HostPostgres)) return;
  waited[kind].set(scope, native.now() + PATIENCE_MS[kind]);
  const end = () => void waited[kind].delete(scope);
  result.then(end, end);
}

function losePatience() {
  for (const kind of ["query", "mutation"] as const) {
    for (const [scope, until] of waited[kind]) {
      if (!scope.over && until > native.now()) break;
      waited[kind].delete(scope);
      if (!scope.over) expire(scope, driver as HostPostgres);
    }
  }
}

function expire(scope: Scope, database: HostPostgres) {
  const mine = (context: unknown) => scopes.within(context) === scope;
  const long = scope.kind === "query" && takesLong(scope);
  if (long) {
    const err = outOfTime(long, "query", PATIENCE_MS.query);
    endAll(scope, err); // whoever began it hears of that, and answers
    return database.stop(mine, err);
  }
  const unsure = database.committing(mine);
  if (unsure) database.doubt();
  const err = unreachable("The database didn't answer in time", true, scope.kind === "query" ? null : { unsure: unsure || !!scope.saved });
  endAll(scope, err);
  database.stop(mine, err);
  failed(scope, err, { reads: [], lost: true });
}
/** The name of the query, if it isn't done though the database answers. */
function takesLong(scope: Scope): string | null {
  for (const r of running) {
    if (r.scope !== scope) continue;
    const { heard = 0, asked = 0 } = (r.tx ?? {}) as Partial<Reading>; // in remote.ts they know it themselves
    if (native.now() - Math.max(heard, scope.heard ?? 0) < LATELY_MS || !(asked || waiting.has(scope))) return r.name;
  }
  return null;
}
function endAll(scope: Scope, err: Error) {
  scope.expired = err;
  for (const r of running) {
    if (r.scope !== scope) continue;
    running.delete(r);
    if (r.timer) clearTimeout(r.timer);
    r.end(err);
  }
}

hooks.seconds = () => (!ready ? 0 : scopes.getStore()?.id ? statementS : ownStatementS);
// As `computes` in src/times.blood has it, for the first engine.
hooks.turn = () => (options.limits.mutation === 0 ? 0 : Math.max(options.ms, options.limits.mutation ?? 0));
hooks.saved = () => {
  const scope = scopes.getStore();
  if (scope) scope.saved = true;
};
hooks.check = () => {
  const why = scopes.getStore()?.expired;
  if (why) throw why;
};

/** As surviveStrayErrors() in guard.ts. `context`: what AsyncLocalStorage held then. */
function logStray(err: unknown, context: unknown) {
  const name = (currentFunction as unknown as AsyncLocalStorage<{ name: string }>).within(context)?.name;
  runtime.log.error(`${name ? `${name}: ` : ""}an error nobody handled (is an await missing?): ${err instanceof OnebaseError ? err.message : format(err)}`);
}

/** A function has computed for this long. It may have to run elsewhere from now on. */
function sayLong(scope: Scope | undefined, ms: number) {
  if (scope?.job) tellLong(scope.job, ms);
  else if (scope?.fn) tookLong(scope.fn, ms);
  else if (scope?.kind === "query" && !scope.over) scope.worked = (scope.worked ?? 0) + native.worked();
}

/** Nothing is left to do in this turn: whatever hasn't ended waits for something outside. Returns whether that led to more. */
function idle(): boolean {
  const took = native.now() - since;
  if (took > HEAVY_MS) sayLong(scopes.within(turn), took);
  const strays = ready ? native.strays() : undefined;
  for (let i = 0; strays && i < strays.length; i += 2) logStray(strays[i], strays[i + 1]);
  let more = false;
  if (fresh.length) {
    const queries: Running[] = [];
    for (const r of fresh) {
      if (!running.has(r)) continue;
      if (r.kind !== "query") {
        if (!r.timer) startTimer(r);
        continue;
      }
      if (waiting.has(r.scope) || (r.tx as { asked?: number } | null)?.asked) { // the second: see remote.ts
        if (!r.timer && r.scope?.kind !== "query") startTimer(r);
        queries.push(r);
        continue;
      }
      running.delete(r);
      r.end(new OnebaseError(`${r.name} waits for something that doesn't come from the database, like a timer. A query can't: do it in an action.`));
      more = true;
    }
    fresh = queries;
  }
  if (more) return true;
  if (written.length) {
    const writes = written;
    written = []; // first: if this fails, it shouldn't fail in every turn from now on
    native.emit('{"wrote":1}', native.encode(writeKeys(writes)));
  }
  sayWhen();
  return false;
}

/** This turn went over a limit, and what it still had to do is gone. `why`: 2, its time was up; 3, it wanted too much memory. */
function stopped(why: number) {
  if (why === 5) return stoppedForOthers();
  const over = why === 2 ? `ran for more than ${formatMs(options.ms)}` : `needed more than ${options.mb} MB of memory`;
  if (!ready) return emit({ broken: `The deployed code ${over} while it was loading.`, plain: true });
  const deploy = deploying.within(turn);
  if (deploy && !deploy.over) return stopDeploy(deploy, new OnebaseError(`The deploy ${over}, the limit for one call.`));
  const scope = scopes.within(turn);
  sayLong(scope, Infinity);
  const mine = [...running].filter((r) => r.scope === scope);
  const name = mine.at(-1)?.name ?? scope?.name ?? "A background task";
  const kind = mine.at(-1)?.kind ?? (acts ? "action" : scope?.kind === "other" ? undefined : scope?.kind);
  const err = why === 2 ? tooLong(name, kind) : new OnebaseError(`${name} ${over}, the limit for one call.`);
  if (rehearses) return rehearsed(scope, err.message);
  // On the event loop's engines a query gets little time, and then runs again in another.
  // And where it computes for too long, there may still be Bun.
  if (scope?.kind === "query" && (driver instanceof HostDriver ? !final || (final === 2 && why === 2) : scope.elsewhere && why === 2)) scope.unlogged = true;
  for (const r of mine) {
    if (r.kind === "mutation") slow.add(r.name);
    running.delete(r);
    if (r.timer) clearTimeout(r.timer);
    r.end(err);
  }
  driver.stop((context) => scopes.within(context) === scope, err);
  if (scope?.lost && !mine.length) return scope.lost(err);
  // Not left to the function's promise: if it was stopped before its first `await`, nobody is listening to that yet.
  if (scope) failed(scope, err);
}

// ---------- Mutations that others would have to wait for ----------

/**
 * Those that computed for more than HURRY_MS while others waited, or went over a limit, by their names. Writes run one after
 * another, so before one of these runs it's tried in another engine, on a thread of its own: see rehearsal.blood. If it doesn't
 * end there, it never gets to hold up anybody here.
 */
const slow = new Set<string>();
/** The code and variables that run now have this number. */
let version = 0;
let rehearsals = 0;
/** So many may wait for that at most. How long, is in rehearsal.blood. */
const MOST_REHEARSALS = 1024;

/** Fails if the mutation doesn't end within its limits. */
function rehearse(name: string, args: unknown, who: Identity, inside: boolean): Promise<void> {
  if (rehearsals >= MOST_REHEARSALS) return Promise.reject(new OnebaseError("Too many slow mutations are waiting. Try again in a moment."));
  rehearsals++;
  return new Promise((resolve, reject) => {
    const n = enqueue((_, said) => {
      rehearsals--;
      const { over, lines, ms } = JSON.parse(said);
      if (over) return reject(Object.assign(new OnebaseError(over), { lines }));
      if (ms < HURRY_MS / 2) slow.delete(name);
      resolve();
    });
    const m: Rehearsal = { rehearse: name, args, who, inside };
    emit({ rehearse: n, version, deployment: runtime.deployment?.id ?? null }, native.encode(JSON.stringify(m)));
  });
}

/** Runs a client's mutation after a rehearsal. */
function runLater(call: Again) {
  const { id, name, args, who, source } = call;
  const at = Date.now(), start = native.now();
  const scope = begin(id, name, "mutation");
  rehearse(name, args, who, false).then(
    () => whole(id, name, args, who, source, false),
    (err) => {
      const log = runtime.calls as any;
      log.add({ id: log.nextId++, at, name, type: "mutation", source, ms: native.now() - start, ok: false, error: err.message, reason: reasonOf(err, name, source), lines: err.lines ?? [] }, false);
      failed(scope, err);
    },
  );
}

/** This turn was stopped for those that wait, and what it still had to do is gone. */
function stoppedForOthers() {
  const write = driver instanceof HostDriver ? driver.running : null;
  // One of fast.ts's says so itself.
  if (write?.light) return (driver as HostDriver).undo(write, PUT_OFF);
  const scope = scopes.within(write ? write.context : turn);
  if (!scope?.again) return;
  scope.over = true;
  for (const r of running) {
    if (r.scope !== scope) continue;
    running.delete(r);
    if (r.timer) clearTimeout(r.timer);
    r.end(PUT_OFF);
  }
  driver.stop((context) => scopes.within(context) === scope, PUT_OFF);
  putOff(scope.again);
}
function putOff(call: Again) {
  slow.add(call.name);
  runLater(call);
}

/** Those that the app or its scheduler calls can't be put off once they run: what else the turn had to do would be gone. */
function rehearseInside() {
  const run = runtime.runMutation.bind(runtime);
  runtime.runMutation = async (ref, args, opts = {}) => {
    if (slow.size && !scopes.getStore()?.again && !scopes.getStore()?.tried) {
      let name = "";
      try {
        name = runtime.resolve(ref, "mutation", opts.allowInternal ?? false, (runtime as any).callerOf(opts)).name;
      } catch {} // it says so itself
      if (slow.has(name)) await rehearse(name, args, opts.identity ?? null, true);
    }
    return run(ref, args, opts);
  };
}

/** In the engine that tries it: it's over. `why`: it went over a limit, and would again. */
function rehearsed(scope: Scope | undefined, why?: string) {
  if (scope) scope.over = true;
  emit({ rehearsed: 1, over: why, lines: why && (notes.lines.within(turn) ?? []) });
}
function tryOut({ rehearse: name, args, who, inside }: Rehearsal) {
  const scope = begin(0, name, "mutation");
  runtime.runMutation(name, args, { identity: who, allowInternal: inside, settle: "none" }).then(() => done(scope, null), (err) => failed(scope, err));
}

// ---------- What was read and written, as keys the Blood half can match ----------

type Index = { name: string; fields: string[] };
const indexesOf = (table: string) => ((runtime.catalog?.tables[table] as any)?.indexes ?? []) as Index[];

/** Those of a table whose order is known here: by their fields and then the creation time. The first is the one that every table has. */
type Ordered = { token: string; fields: string[] };
const ordered = new Map<string, { indexes: Index[]; all: Ordered[] }>();
function orderedOf(table: string): Ordered[] {
  const indexes = indexesOf(table), known = ordered.get(table);
  if (known?.indexes === indexes) return known.all;
  const all: Ordered[] = [{ token: native.token(`@${table}`), fields: [] }];
  for (const { name, fields } of indexes) {
    const own = fields.at(-1) === "_creationTime" ? fields.slice(0, -1) : fields;
    if (!own.some((f) => f.startsWith("_"))) all.push({ token: native.token([indexIdent("cl", table, name), ...own].join()), fields: own });
  }
  ordered.set(table, { indexes, all });
  return all;
}

/**
 * Which part of an index was read, to go before the read's key: `w|`, the index's token, `|`, where it begins and `!|`, where it ends and `!|`.
 * "": all that has that key. The engine does the same for the queries it takes: see read_part() in hot.blood, and hot.c for how places are
 * told. Wherever one can't be, the part is larger: it decides no more than inRange() in database.ts.
 */
function partRead({ table, bounds, window: w }: ReadRange, values: Map<string, unknown>): string {
  if (!w) return "";
  const postgres = driver instanceof HostPostgres;
  // What it's in order of: fields, the creation time and the id. Those with q.eq() are left out, and come first in the index.
  const own = w.keys.slice(0, -2);
  let index: Ordered | undefined;
  for (const i of orderedOf(table)) {
    const first = i.fields.length - own.length;
    if (first >= 0 && (!index || i.fields.length > index.fields.length) && i.fields.every((f, at) => (at < first ? values.has(f) : f === own[at - first]))) index = i;
  }
  if (!index) return "";
  const all = native.order(index.fields.slice(0, index.fields.length - own.length).map((f) => values.get(f)), false, postgres);
  if (all === undefined) return "";
  let from = all, to = `${all}~`;
  const begin = (place: string) => void (from = place > from ? place : from);
  const end = (place: string) => void (to = place < to ? place : to);
  for (const { field, op, value } of bounds ?? []) {
    // In a column of its own SQLite takes a text for the number it looks like.
    if (field !== w.keys[0] || (field === "_creationTime" && typeof value !== "number")) continue;
    const place = native.order([value], true, postgres);
    if (!place) continue;
    if (op === "gt") begin(`${all}${place}~`);
    else if (op === "gte") begin(all + place);
    else if (op === "lt") end(all + place);
    else end(`${all}${place}~`);
  }
  // Without the id: whatever was created at the same moment counts too.
  const edge = (key: unknown[]) => all + native.order(key.slice(0, typeof key[own.length] === "number" ? -1 : -2), true, postgres);
  const [low, high] = w.order === "asc" ? [w.after, w.until] : [w.until, w.after];
  if (low) begin(edge(low));
  if (high) end(`${edge(high)}~`);
  return from === all && to === `${all}~` ? "" : `w|${index.token}|${from}!|${to}!|`;
}

/** After as many reads, a call only tells their keys, so what's kept of it stays small. As in engines/call.c. */
const MOST_PARTS = 200;

/**
 * A read is one document, everything with some values in the first fields of an index, a part of that, or a whole table.
 * That may be coarser than onebase's own check, so a live query may re-run for nothing, but never misses a change.
 */
function readKeys(reads: ReadSet): string[] {
  const keys = new Set<string>();
  // Those of queries that the engine took.
  for (const key of (reads as { keys?: string[] }).keys ?? []) keys.add(keys.size < MOST_PARTS || !key.startsWith("w|") ? key : key.slice(key.indexOf("!|", key.indexOf("!|") + 2) + 2));
  for (const id of reads.ids) keys.add(`i|${id}`);
  for (const range of reads.ranges) {
    const { table, eq } = range;
    const values = new Map(eq);
    let best: string[] = [];
    for (const { fields } of indexesOf(table)) {
      let n = 0;
      while (n < fields.length && values.has(fields[n]!)) n++;
      if (n > best.length) best = fields.slice(0, n);
    }
    keys.add((keys.size < MOST_PARTS ? partRead(range, values) : "") + (best.length ? `k|${table}|${best.map((f) => `${f}=${keyValue(values.get(f))}`).join("|")}` : `t|${table}`));
  }
  // Read the clock or a random number: the result can't be used again.
  if (reads.impure) keys.add("!");
  // Asked who is calling: the result is only for them.
  if (reads.identity) keys.add("@");
  return [...keys];
}

/** Whether another server has left out what's in an index, for being too long: see shortWrite() in database.ts. Then nobody can say what read it. */
const hides = (write: Write) => !!write.cut && indexesOf(write.table).some(({ fields }) => fields.some((f) => isCut(write, f)));

let written: Write[] = [];
/** Without the gaps that onebase leaves in the list when nested mutations side by side fail in the order they began. */
function wrote(writes: Write[]) {
  for (let i = 0; i < writes.length; i++) if (writes[i]) written.push(writes[i]!);
}
let ready = false;
/** Any result may be another now: every live query runs again. */
const changedAnywhere = () => void (ready && ++version && emit({ functions: functionTypes(), deployment: runtime.deployment?.id ?? null, same: true }));

/** As the database sees it: a field of a list is none. */
function storedAt(doc: Record<string, unknown>, path: string): unknown {
  let value: any = doc;
  for (const part of path.split(".")) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = value[part];
  }
  return value;
}

/** Where a written document stood and stands in the indexes of which a live query has read a part: see places() in hot.blood. Returns whether there are any. */
function addPlaces(keys: Set<string>, { table, before, after }: Write): boolean {
  if (!native.asks()) return false;
  const indexes = orderedOf(table);
  if (!indexes.some(({ token }) => native.asks(token))) return false;
  for (const { token, fields } of indexes) {
    const asked = native.asks(token);
    for (const doc of [before, after]) {
      if (doc) keys.add(`p|${token}|${(asked && native.order([...fields.map((f) => storedAt(doc, f)), doc._creationTime], false, driver instanceof HostPostgres)) || "*"}`);
    }
  }
  return true;
}

/** Each on a line. */
function writeKeys(writes: Write[]): string {
  const keys = new Set<string>();
  for (const write of writes) {
    if (write instanceof Change && write.keys !== null) {
      keys.add(write.keys);
      continue;
    }
    const { table, id, before, after } = write;
    keys.add(`i|${id}`);
    keys.add(`${addPlaces(keys, write) ? "T" : "t"}|${table}`);
    for (const doc of [before, after]) {
      if (!doc) continue;
      for (const { fields } of indexesOf(table)) {
        let key = `k|${table}`;
        for (const field of fields) {
          key += `|${field}=${keyValue(getPath(doc, field))}`;
          keys.add(key);
        }
      }
    }
  }
  return [...keys].join("\n");
}

// ---------- Startup ----------

let code: ProjectCode;
/** ONEBASE_APP's code, which src/main.blood puts before the script. */
const given = globalThis as { onebaseApp?: string };
/** The function each scheduled job runs in: see `runJob` below. */
type Job = { fn: string };

const isPlain = (context: unknown) => scopes.within(context)?.kind === "mutation";

async function boot(deployment: string | null, pushed?: Uint8Array) {
  const postgres = /^postgres(ql)?:/.test(options.path);
  // Pushed code is only loaded, to see whether it can be.
  driver = postgres && !pushed ? new HostPostgres(options.path) : new HostDriver(options.path, {
    opened: () => emit({ opened: true }),
    isPlain,
    isDeploy,
    canWait: (context) => !!scopes.within(context)?.again,
    beginLimit: () => beginLimit("mutation"),
    vectors: (changed, made) => {
      if (made.length) emit({ made });
      if (changed.length) emit({ vectors: changed });
    },
    search: (index, select, dimensions, vector, limit, tag) =>
      new Promise((resolve, reject) => {
        const id = enqueue((ok, text) => (ok ? resolve(JSON.parse(text)) : reject(new Error(text))));
        emit({ search: id, index, select, dimensions, limit, tag }, vector);
      }),
    tableOf: (index) => Object.keys(runtime.catalog!.tables).find((t) => ((runtime.catalog!.tables[t] as any).vectorIndexes ?? []).includes(index))!,
  }, options.reader && !rehearses, rehearses);
  if (driver instanceof HostPostgres) {
    notes.notes.first = () => void (rehearses || setTimeout(tellNotes, LOG_MS));
    const database = driver;
    database.rehearses = rehearses;
    // A mutation goes on in many turns here. Until it's being saved, each of them may be too long.
    resumes.call = (context) => {
      // None of the app's code, and if it were stopped nothing would ever be saved again.
      if (context === WRITER) return native.hurry(0, false), void native.patience(0);
      const scope = scopes.within(context);
      const may = !!scope?.again && !scope.over && database.writing((c) => scopes.within(c) === scope);
      native.hurry(may ? HURRY_MS : 0, may && database.others);
      if (options.limits.query === null && options.limits.mutation === null) return;
      let last: Running | undefined;
      for (const r of running) if (r.scope === scope) last = r;
      if (last && last.kind !== "action") beginLimit(last.kind);
    };
  }
  hooks.resumed = () => {
    changedAnywhere();
    void (runtime as any).syncDeployment(); // another server may have deployed meanwhile
  };
  hooks.isPlain = isPlain;
  hooks.isDeploy = isDeploy;
  hooks.isOf = (context, id) => scopes.within(context)?.id === id;
  hooks.answer = (all) => {
    answerTried(all);
    for (const { message } of all) waited.mutation.delete((message as unknown as { scope: Scope }).scope);
  };
  hooks.notices = noticesOf;
  hooks.forget = forgetSearches;
  const data = env.ONEBASE_DATA || (postgres ? "./onebase_data" : "");
  const dir = data ? `${data.replace(/\/$/, "")}/` : options.path.replace(/[^/]*$/, "") || "./";
  if (data && !options.reader) native.file(dir, 2);
  if (options.reader && deployment) {
    const source = pushed ? native.decode(pushed) : (await driver.read((tx) => tx.get("SELECT code FROM _deployments WHERE id = ?", [deployment])))?.code;
    if (!source) throw new Error(`Deployment ${deployment} isn't stored any more.`);
    code = await load(source, deployment, options.ms);
  } else if (!pushed && typeof given.onebaseApp === "string") {
    // Stored code takes its place, if there is any and deploys aren't off. Then `init` loads that.
    code = { ...(await load(given.onebaseApp, "app", options.ms)), source: { embedded: true } };
  }
  delete given.onebaseApp;
  const blobs = options.reader ? ({} as BlobBackend) : env.ONEBASE_FILES ? new S3Blobs(parseS3Url(env.ONEBASE_FILES)) : new LocalBlobs(join(dir, "files"));
  if (blobs instanceof LocalBlobs && !rehearses) native.file(join(dir, "files"), 7);
  // What came from the database is in `env` already, and mustn't count as the server's own.
  let first = true;
  const envVars = new EnvVars(() => (first ? ((first = false), startupEnv) : env));
  const maxUpload = startupEnv.ONEBASE_MAX_UPLOAD?.trim() ? parseSize(startupEnv.ONEBASE_MAX_UPLOAD) : undefined;
  maxBody = maxUpload ?? DEFAULT_MAX_BODY_BYTES;
  runtime = new Runtime({
    driver, ...code, blobs, envVars, siteUrl: options.site, dev, loadCode: off(startupEnv.ONEBASE_DEPLOY) ? null : loadCode, actionWorkers: options.reader ? 0 : Math.min(callLimit("ONEBASE_ACTION_WORKERS", false) ?? Math.max(2, options.cores), MOST_WORKERS), queryWorkers: 0, timeLimits: { queryMs: 0, mutationMs: 0 },
    maxUploadBytes: maxUpload,
    callLimits: Object.fromEntries(Object.entries(CALL_LIMIT_ENV).map(([limit, name]) => [limit, callLimit(name, /_MB$/.test(name))])),
    log: rehearses ? { info() {}, warn() {}, error() {} } : { info: (m) => native.log(m, false), warn: (m) => native.log(`warn ${m}`, true), error: (m) => native.log(`error ${m}`, true) },
  });
  (runtime as any).withinLimit = withinLimit;
  turns.begin = (name, lost, job) => {
    native.context(undefined);
    Object.assign(begin(0, name, "other"), { over: true, lost, job });
  };
  (runtime as any).poolFor = (fn: object) => {
    const scope = scopes.getStore();
    if (isHeavy(fn) && !options.reader && startupEnv.ONEBASE_BUN) {
      const other = runtime.actionPool;
      const bun = other && heavyPool(runtime.codeGeneration, () => ({ ...bunFor(), other }));
      if (bun) return bun;
    }
    if (!isQuick(fn) || !scope) return runtime.actionPool;
    scope.fn = fn;
    return null;
  };
  const isHere = (fn: object, scope: Scope) => (isQuick(fn) ? ((scope.fn = fn), true) : !runtime.actionPool);
  short = driver instanceof HostDriver && !options.long;
  // For Postgres, the one engine that writes tries mutations of clients.
  const tries = driver instanceof HostPostgres && !options.long && !options.reader && !rehearses && !acts;
  const tried = tries ? (driver as HostPostgres).pool.tried : () => {};
  setUp({ runtime, driver: driver as HostDriver, short, tries, tried, scopes, running, done, failed, wrote, readKeys, putOff, slow, isHere, beginLimit, last: (is) => void (final = is), patient });
  if (postgres) identifyFaster();
  if (postgres) (runtime as any).queriesAhead.worth = () => false; // a database for that is one trip away here: see remote.ts
  if (options.reader) {
    if (postgres && pushed) return;
    const key = await driver.read((tx) => tx.get(`SELECT value FROM _meta WHERE "key" = 'handles'`));
    (runtime as any).handleKey = Buffer.from(key!.value, "base64");
    if (acts) return act(acts, code);
    if (postgres) setInterval(losePatience, patienceCheckMs);
    return;
  }

  const apply = envVars.apply.bind(envVars);
  envVars.apply = (stored) => {
    const changed = apply(stored);
    if (changed.length) tellBun(tellVariables(changed));
    return changed;
  };
  watchDeploys();
  rehearseInside();
  await runtime.init();
  // Another server may say only which tables it wrote to.
  runtime.onCommit(Object.assign(async ({ writes }: { writes?: Write[] }) => (writes && !writes.some(hides) ? wrote(writes) : changedAnywhere()), { idle: () => true }));
  runtime.onSessionsRevoked((ids) => emit({ revoked: ids }));
  // So that a job stopped by a limit is known by itself, and not taken for others.
  const scheduler = (runtime as any).scheduler;
  const runJob = scheduler.runJob.bind(scheduler);
  scheduler.runJob = (job: Job) => scopes.run({ id: 0, name: job.fn, kind: "other", over: true }, () => runJob(job));

  const folder = options.public ? assets(options.public) : null;
  const admin = off(startupEnv.ONEBASE_DASHBOARD) ? null : loadAdminKey(dir, { dev });
  serveHttp({
    runtime,
    maxBodyBytes: maxBody,
    memoryUse: null, // the Blood half looks after that
    clientBundle: clientBundle(),
    assets: (path) => (runtime.deployment?.assets ? deployments.serveAsset(runtime.deployment.assets, path) : (folder?.(path) ?? null)),
    trustProxy: options.hops,
    cors: startupEnv.ONEBASE_CORS?.split(",").map((o) => o.trim()).filter(Boolean),
    adminHost: startupEnv.ONEBASE_ADMIN_HOST,
    admin: admin ? (createAdmin({ runtime, key: admin.key, assets: dashboard, version: VERSION }) as any) : null,
  });
  if (postgres) setInterval(losePatience, patienceCheckMs);
  await runtime.startScheduler();
  if (admin && !dev && !runtime.functions.size && !runtime.deployment && !off(startupEnv.ONEBASE_DEPLOY)) {
    native.log(`There's no app here yet. Push one from its folder: ONEBASE_DEPLOY_KEY=<key> onebase deploy --url ${options.site}\nThe key: ${admin.source}`, false);
  }
}

const off = (value = "") => ["0", "false", "no", "off"].includes(value.toLowerCase());

// ---------- Deploys ----------

/**
 * A deploy, rollback or change of variables, and how to end it from outside. Timers it has started, as for crons, still have
 * this when it's long over. `placed`: its code is what runs now.
 */
type Deploy = { reject(err: Error): void; again: boolean; placed: boolean; over: boolean };
const deploying = new AsyncLocalStorage<Deploy>();
/** Whether something belongs to a deploy whose code isn't in place yet. */
const isDeploy = (context: unknown) => {
  const deploy = deploying.within(context);
  return !!deploy && !deploy.placed && !deploy.over;
};
/** Whoever waits to write may go on, in a turn that belongs to nobody. */
function letWrite() {
  const before = native.context(undefined);
  later(() => driver.resume());
  native.context(before);
}
/** The number of the engine that has loaded the code before this one did. Queries go on in it once the code is in place. */
let tried = 0;
/** How many deploys are over, one way or another. */
let over = 0;

const functionTypes = () => Object.fromEntries([...runtime.functions].map(([name, fn]) => [name, fn.type]));

/** For the Blood half: which functions there are, whose code that is, and the engine that has it already, or 0. */
function whatRuns() {
  const engine = tried;
  tried = 0;
  return { functions: functionTypes(), deployment: runtime.deployment?.id ?? null, engine };
}

/**
 * Loads what was pushed, first in another engine on a thread of its own: code that runs forever, takes all memory or never
 * finishes does no harm there.
 */
async function loadCode(source: string, id: string): Promise<ProjectCode> {
  checkImports(source);
  const at = over;
  await new Promise<void>((resolve, reject) => {
    const n = enqueue((fine, said) => {
      if (fine) {
        if (at !== over) return emit({ unused: n }); // given up meanwhile
        tried = n;
        return resolve();
      }
      const { broken, plain, never } = JSON.parse(said);
      if (never) return; // onebase gives up on it, and says why
      reject(plain ? new OnebaseError(broken) : new Error(broken));
    });
    emit({ try: n, deployment: id }, native.encode(source));
  });
  return load(source, id, options.ms);
}

let resync = () => {};
/** Puts this server's side of it around what onebase does for a deploy. */
function watchDeploys() {
  const { deploys } = runtime as any;
  const run = deploys.run.bind(deploys);
  let again = false;
  deploys.run = (fn: () => Promise<unknown>) => {
    const store: Deploy = { again, reject: () => {}, placed: false, over: false };
    return run(() =>
      new Promise((resolve, reject) => {
        store.reject = reject;
        deploying.run(store, fn).then(resolve, reject);
      }).finally(() => {
        over++;
        store.over = true;
        letWrite();
        (runtime as any).precheck = null;
        if (tried) emit({ unused: tried });
        tried = 0;
      }),
    );
  };
  // If it was stopped after it was saved, what's saved has to run.
  resync = () => {
    again = true;
    void (runtime as any).syncDeployment();
    again = false;
  };
  // At once: whoever has an answer from the new code mustn't get one from the old code after it.
  const setCode = (runtime as any).setCode.bind(runtime);
  (runtime as any).setCode = (...with_: unknown[]) => {
    setCode(...with_);
    const deploy = deploying.getStore();
    if (deploy) deploy.placed = true;
    slow.clear();
    version++;
    if (ready) emit(whatRuns());
    letWrite();
  };
  const activate = (runtime as any).activate.bind(runtime);
  (runtime as any).activate = (stored: deployments.StoredDeployment, how: { dryRun: boolean }) => {
    if (!how.dryRun) (deployments as any).made.set(stored, deployments.toDeployment(stored));
    return activate(stored, how);
  };
}

function stopDeploy(deploy: Deploy, err: Error) {
  driver.stop((context) => deploying.within(context) === deploy, err);
  deploy.reject(err);
  if (!deploy.again) later(resync);
}

/** The dashboard's files, from build.ts. */
let dashboard: DashboardAssets;
/** build.ts puts the browser's client in the bundle, for /_onebase/client.js. */
let client = "";
const clientBundle = () => client;

/** Files of a folder, as directoryAssets() in src/app.ts serves them. */
function assets(root: string) {
  return (path: string) => {
    const wanted = decodeURIComponent(path);
    if (wanted.split("/").includes("..") || wanted.includes("\0")) return null;
    const names = [join(root, wanted), join(root, wanted, "index.html"), ...(extname(basename(wanted)) ? [] : [join(root, "index.html")])];
    const name = names.find((n) => native.file(n, 0) >= 0);
    return name ? (new Response(Bun.file(name) as any) as any) : null;
  };
}

/** What a Range header asks for, as Bun serves it from a file: one part, or all of it (null) if it isn't understood. */
function partOf(size: number, header: string | null) {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (!from && !to) return null;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to) + 1, size) : size;
  if (start >= size) return { start: 0, end: 0, range: `bytes */${size}` };
  if (start >= end) return null;
  return { start, end, range: `bytes ${start}-${end - 1}/${size}` };
}

/** Files up to this size are sent with the answer. The Blood half sends larger ones from the disk. */
const SMALL_FILE = 65_536;

// ---------- Uploads, as they arrive ----------

/** The bodies still arriving. */
const arriving = new Map<number, (bytes: Uint8Array | undefined, last: boolean) => void>();

/** A body that comes in pieces. The Blood half hears when one has been taken, and lets the client send more. */
function arrivingBody(id: number, gone: AbortSignal) {
  const pieces: Uint8Array[] = [];
  let over = false;
  let wake: (() => void) | undefined;
  arriving.set(id, (bytes, last) => {
    if (bytes?.length) pieces.push(bytes);
    if (last) over = true;
    wake?.();
  });
  gone.addEventListener("abort", () => wake?.());
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      while (!pieces.length && !over && !gone.aborted) await new Promise<void>((resolve) => (wake = resolve));
      if (gone.aborted) throw new Error("The client left before it had sent everything.");
      const next = pieces.shift();
      if (!next) return c.close();
      emit({ id, part: "took", bytes: next.length });
      c.enqueue(next);
    },
  });
}

// ---------- Answers in parts ----------

/** A request being answered. */
class Waits {
  /** What's on its way to the client, in bytes, and who waits until that's less. */
  sent = 0;
  go: (() => void) | undefined = undefined;
  private left = false;
  private gone: AbortController | null = null;
  /** Says that the client has left. */
  get signal(): AbortSignal {
    if (!this.gone) {
      this.gone = new AbortController();
      if (this.left) this.gone.abort();
    }
    return this.gone.signal;
  }
  leave() {
    this.left = true;
    this.gone?.abort();
  }
}
const answering = new Map<number, Waits>();
/** This much may be on its way to a client before the next part waits. The Blood half says what has arrived. */
const WINDOW = 262_144;
/** A part that's larger goes in several. */
const PART = 65_536;

/** Sends what a stream gives as it comes. Whoever reads it finds out from the connection's end if it breaks off. */
async function sendParts(scope: Scope, answer: Waits, about: object, body: ReadableStream<Uint8Array | string>) {
  const reader = body.getReader();
  const leave = () => {
    if (scope.over) return;
    scope.over = true;
    emit({ id: scope.id, part: "end" });
    reader.cancel(answer.signal.reason).catch(() => {});
    answer.go?.();
  };
  if (answer.signal.aborted) return leave();
  answer.signal.addEventListener("abort", leave);
  emit({ id: scope.id, part: "head", ...about });
  while (true) {
    const { done: last, value } = await reader.read();
    if (scope.over) return;
    if (last) break;
    const bytes = typeof value === "string" ? Buffer.from(value) : new Uint8Array((value as any).buffer ?? value, (value as any).byteOffset ?? 0, (value as any).byteLength);
    for (let at = 0; at < bytes.length; at += PART) {
      while (answer.sent >= WINDOW && !scope.over) await new Promise<void>((resolve) => (answer.go = resolve));
      if (scope.over) return;
      const part = bytes.slice(at, at + PART);
      answer.sent += part.length;
      emit({ id: scope.id, part: "more" }, part);
    }
  }
  scope.over = true;
  emit({ id: scope.id, part: "end" });
}

type Asks = { id: number; method: string; url: string };
/** Sends an answer. */
function send(m: Asks, scope: Scope, waits: Waits, req: Request, res: Response): void | Promise<void> {
  const headers = res.headers.lines();
  if (res.streams) {
    const about = { status: res.status, headers };
    if (req.method !== "HEAD" && res.status !== 204 && res.status !== 304) return sendParts(scope, waits, about, res.body as any);
    res.body!.cancel().catch(() => {});
    return done(scope, new Uint8Array(0), about);
  }
  const { whole } = res;
  // Nearly always it's all here.
  if (whole === null || whole instanceof Uint8Array) return done(scope, whole ?? new Uint8Array(0), { status: res.status, headers });
  return sendFile(m, scope, req, res, headers);
}
async function sendFile(m: Asks, scope: Scope, req: Request, res: Response, headers: [string, string][]) {
  const file = req.method === "GET" && res.status === 200 && res.file instanceof FileBlob ? res.file : null;
  if (file && native.file(file.name, 0) < 0) {
    native.log(`${m.url.replace(/\?.*/, "")}: ${file.name} is missing on the disk.`, true);
    return done(scope, new Uint8Array(0), { status: 404, headers: [] });
  }
  const size = file?.size ?? 0;
  const part = file && partOf(size, req.headers.get("range"));
  const about = part ? { status: part.end ? 206 : 416, headers: [...headers, ["content-range", part.range]] } : { status: res.status, headers };
  const { start, end } = part ?? { start: 0, end: size };
  if (file && end - start > SMALL_FILE) return done(scope, new Uint8Array(0), { ...about, file: file.name, from: file.from + start, length: end - start });
  done(scope, part ? await file!.slice(start, end).bytes() : await res.bytes(), about);
}

/** For a route that runs in acts.ts. What goes wrong with one is answered as onebase does in http.ts. */
function askedHere(m: Asks, waits: Waits): Answer {
  const ok = (scope: Scope, req: Request, res: Response) => {
    let sending: void | Promise<void> = undefined;
    try {
      sending = send(m, scope, waits, req, res);
    } catch (err) {
      failed(scope, err);
    }
    if (!sending) return void answering.delete(m.id);
    sending.catch((err) => failed(scope, err)).finally(() => answering.delete(m.id));
  };
  return {
    signal: () => waits.signal,
    ok,
    failed(scope, req, path, err) {
      if (err instanceof AuthError) return ok(scope, req, new Response(err.message, { status: err.status }));
      runtime.logFailure(`HTTP ${m.method} ${path}`, err);
      ok(scope, req, new Response(runtime.toClientError(err).message, { status: 500 }));
    },
  };
}

// ---------- One turn ----------

const endsSession = (err: unknown) => (err instanceof AuthError || err instanceof TokenRejected) && err.status === 401;

const DAY = 86_400_000;
/** What onebase's identifySession() finds. It isn't told if the session or the user is gone, or if it's to be prolonged. `ms`: for how long that's good. */
async function whose(token: string) {
  if (!runtime.auth) return;
  const row = await runtime.withReader((tx) => tx.get("SELECT id, user_id, expires, last_used FROM _auth_sessions WHERE token_hash = ?", [sha256(token)]));
  const user = row && (await runtime.adminRead((db) => db.get(row.user_id)));
  if (!user) return;
  const ms = Math.min(Number(row.expires), Number(row.last_used) + DAY) - Date.now();
  if (ms > 0) emit({ session: row.id, user: row.user_id, ms: Math.floor(ms) }, identityFor(user, row.id as string));
}

/** A mutation, run by onebase's own code. */
function whole(id: number, name: string, args: unknown, who: Identity, source: any, canWait = true) {
  const scope = begin(id, name, "mutation");
  if (canWait) scope.again = { id, name, args, who, source };
  else scope.tried = true;
  const result = runtime.runMutation(name, args, { identity: who, source, settle: "none" });
  limitWait(scope, "mutation", result);
  result.then((value) => done(scope, value), (err) => failed(scope, err));
}

/** With Postgres: the same, if the engine may be able to run it: see attempt() in engines/call.c. */
function writeThere(name: string, id: number, args: unknown, who: Identity, source: any): boolean {
  const scope = begin(id, name, "mutation");
  const call = mutationToTry(name, { id, args, who, from: source, scope }, () => {
    waited.mutation.delete(scope);
    scope.over = true;
    whole(id, name, args, who, source);
    return Promise.resolve();
  });
  if (!call) return false;
  waited.mutation.set(scope, native.now() + PATIENCE_MS.mutation);
  (driver as HostPostgres).try(call);
  return true;
}

/** How Bun gets this app's code. */
function bunFor() {
  const code = async (id: string) => {
    if (!runtime.deployment) return native.decode(native.readFile(startupEnv.ONEBASE_APP!) as any);
    return (await driver.read((tx) => tx.get("SELECT code FROM _deployments WHERE id = ?", [id])))!.code as string;
  };
  return { command: startupEnv.ONEBASE_BUN!, id: runtime.deployment?.id ?? "app", size: Math.min(options.cores, MOST_WORKERS), log: runtime.log, functions: () => runtime.functions.keys(), code };
}

/** Has Bun run a query: onebase's own code, on a connection of its own. */
async function thereIn(m: Extract<Message, { there: string }>, scope: Scope) {
  const not = (why: "cannot" | "never") => {
    scope.over = true;
    emit({ id: m.id, there: why });
  };
  const readSet: ReadSet = { ids: new Set(), ranges: [] };
  let name = m.there, answered: { ms: number } | null = null;
  const start = native.now(), lines: any[] = [];
  const noted = (ok: boolean, expectedMs?: number, err?: Error) => {
    const log = runtime.calls as any, source = m.from ?? "client", ms = native.now() - start;
    log.add({ id: log.nextId++, at: Date.now() - Math.round(ms), name, type: "query", source, ms, ok, error: err?.message, reason: ok ? undefined : reasonOf(err, name, source), lines }, false, expectedMs);
  };
  try {
    const identity = typeof m.who === "string" ? await runtime.identify(m.who) : m.who;
    const found = runtime.resolve(m.there, m.as, false);
    name = found.name;
    const outcome = await queryInBun(runtime.codeGeneration, () => ({ ...bunFor(), path: options.path, siteUrl: () => runtime.siteUrl, callLimits: runtime.callLimits }), { name, args: m.args, identity }, LIMIT_MS.query);
    if (typeof outcome === "string") return not(outcome);
    lines.push(...outcome.lines);
    answered = { ms: Math.ceil(native.now() - start) };
    Object.assign(readSet, outcome.readSet);
    // The engines here say what it means if the database is away.
    if (!outcome.ok && outcome.error.message === DATABASE_AWAY) return not("cannot");
    if (!outcome.ok) throw outcome.error;
    noted(true, found.fn.expectedMs);
    scope.over = true;
    native.emit(JSON.stringify({ id: m.id, there: answered.ms, reads: readKeys(readSet) }), native.encode(outcome.json));
  } catch (err) {
    // The session is over, or the database is away: whoever asks the usual way finds that out, too.
    if (!answered && typeof m.who === "string") return (scope.over = true), emit({ id: m.id, again: 1 });
    noted(false, undefined, err as Error);
    failed(scope, err, { there: answered?.ms ?? 0, reads: readKeys(readSet) });
  }
}

/** The query that runs now won't run again: see `last` in Message. */
let final = 0;

/** With a Postgres database, engines tell of the queries they've run by themselves, this often. */
const LOG_MS = 250;
function tellNotes() {
  const all = notes.take();
  if (!all) return;
  if (options.reader) emit({ logs: 1 }, native.encode(JSON.stringify(all)));
  else notes.merge(runtime.calls, all);
}

function step(m: Message, body?: Uint8Array<ArrayBuffer>) {
  beginTurn(undefined);
  if ("query" in m) {
    final = m.last ?? 0;
    // null, from /api/run: whatever it is. It gets here only if it isn't a mutation or an action.
    if (!short && (m.as === "query" || m.as === null) && driver instanceof HostPostgres && queryThere(m.query, m)) return;
    if (short) find(m.query, "query"); // the engine takes the next one
    // Who that is comes first, also for what isn't called right.
    if (typeof m.who === "string") return emit({ id: m.id, again: 1 });
    const scope = begin(m.id, m.query, "query");
    scope.elsewhere = m.last === 2;
    const readSet: ReadSet = { ids: new Set(), ranges: [] };
    try {
      const { name, fn, mount } = runtime.resolve(m.query, m.as, false);
      const start = native.now(), lines: any[] = [];
      const result: Promise<{ value: unknown }> = notes.lines.run(lines, () => (runtime as any).queryHere(name, fn, mount, m.args, { identity: m.who, readSet }));
      const noted = (bad: boolean, err?: unknown) => void (scope.unlogged || notes.note(name, m.from ?? "client", start, lines, fn.expectedMs, bad, err));
      result.then(() => noted(false), (err) => noted(true, err));
      limitWait(scope, "query", result);
      result.then(
        ({ value }: { value: unknown }) => done(scope, value, { reads: readKeys(readSet) }),
        // `lost`: it isn't the query's answer, only the database that's away.
        (err: unknown) => failed(scope, err, { reads: readKeys(readSet), lost: err instanceof Unreachable || undefined }),
      );
    } catch (err) {
      failed(scope, err, { reads: [] });
    }
  } else if ("there" in m) {
    void thereIn(m, begin(m.id, m.there, "query"));
  } else if ("call" in m) {
    if (m.kind === "mutation" && slow.size && slow.has(m.call)) return runLater({ id: m.id, name: m.call, args: m.args, who: m.who, source: m.from });
    if (m.kind === "mutation" && short) find(m.call, "mutation"); // the engine takes the next one
    if (m.kind === "mutation" && driver instanceof HostPostgres && writeThere(m.call, m.id, m.args, m.who, m.from)) return;
    if (m.kind === "mutation") return whole(m.id, m.call, m.args, m.who, m.from);
    if (!options.long && action(m.call, m, m.from)) return;
    const scope = begin(m.id, m.call, m.kind);
    runtime.runAction(m.call, m.args, { identity: m.who, source: m.from }).then((value) => done(scope, value), (err) => failed(scope, err));
  } else if ("rehearse" in m) {
    tryOut(m);
  } else if ("drop" in m) {
    beginTurn(undefined);
    running.clear();
    driver.drop();
  } else if ("log" in m) {
    const told = body && JSON.parse(native.decode(body));
    if (told) notes.merge(runtime.calls, "known" in told ? notes.fromKnown(told) : told);
    else tellNotes();
  } else if ("drain" in m) {
    beginTurn(undefined);
    // Starts no more jobs, and waits for those that run. The Blood half knows of all other calls, and how long they may take.
    void runtime.drain(m.drain).then((all) => all && emit({ drained: 1 }));
  } else if ("commit" in m) {
    beginTurn();
    driver.commit();
  } else if ("wake" in m) {
    try {
      runNext();
    } catch (err) {
      logStray(err, native.context()); // thrown in a timer
    }
  } else if ("token" in m) {
    const scope = begin(m.id, "auth", "other");
    runtime.identify(m.token).then(
      (who) => done(scope, who, { session: who?.sessionId ?? null, subject: who?.subject ?? null }),
      (err) => !scope.over && ((scope.over = true), emit({ id: m.id, failed: runtime.toClientError(err).message, ended: endsSession(err) })),
    );
  } else if ("whose" in m) {
    whose(m.whose).catch(() => {}); // it isn't told, and the first engine finds out what's wrong
  } else if ("method" in m) {
    const waits = new Waits();
    answering.set(m.id, waits);
    if (typeof m.headers === "string" && !m.arrives && !options.long && answer(m as Asking, body ?? null, maxBody, askedHere(m, waits))) return;
    const scope = begin(m.id, `HTTP ${m.method} ${m.url}`, "other");
    const respond = async () => {
      const headers = typeof m.headers === "string" ? Headers.received(m.headers) : m.headers;
      const req = new Request(m.url, { method: m.method, headers, body: m.arrives ? (arrivingBody(m.id, waits.signal) as any) : (body ?? null), signal: waits.signal });
      const server = { requestIP: () => ({ address: m.ip }), timeout() {}, upgrade: () => false };
      await send(m, scope, waits, req, (await served.fetch(req, server))!);
    };
    respond().catch((err) => failed(scope, err)).finally(() => (answering.delete(m.id), arriving.delete(m.id)));
  } else if ("piece" in m) {
    arriving.get(m.piece)?.(body, !!m.last);
  } else if ("more" in m) {
    const answer = answering.get(m.more);
    if (answer) (answer.sent -= m.bytes), answer.go?.();
  } else if ("here" in m) {
    runtime.stats.connections = m.here;
    runtime.stats.subscriptions = () => m.subscriptions;
    memory.rss = m.mb * 2 ** 20;
  } else if ("gone" in m) {
    beginTurn();
    answering.get(m.gone)?.leave();
  } else {
    const scope = begin(0, "startup", "other");
    options = { ...m.boot, mb: m.mb ?? m.boot.mb };
    setLimits(options.limits);
    rehearses = !!m.rehearses;
    acts = m.acts ?? 0;
    boot(m.deployment ?? null, body).then(
      () => ((ready = true), emit({ ready: VERSION, ...whatRuns() })),
      (err) => ((scope.over = true), emit({ broken: err instanceof Error ? err.message : String(err), plain: err instanceof OnebaseError })),
    );
  }
}

/** Called by the bundle's entry file. */
export function serve(app: Omit<ProjectCode, "auth" | "crons"> & { authConfig: ProjectCode["auth"]; crons: { jobs: ProjectCode["crons"] } | null }, browserClient: string, adminPage: DashboardAssets) {
  const { authConfig, crons, ...rest } = app;
  code = { ...rest, source: { embedded: true }, auth: authConfig, crons: crons?.jobs ?? [] };
  client = browserClient;
  dashboard = adminPage;
  Object.assign(globalThis, { step, idle, stopped });
}


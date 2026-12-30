// Actions and the app's own HTTP routes that run in the first engine: see `isQuick` in workers.ts. As in fast.ts, this does in one
// go what onebase does around them, and makes what's in `ctx` when somebody asks for it. Queries and mutations they call go
// the way of fast.ts too. What's out of the ordinary goes to onebase's own code.

import type { CallSource } from "../../src/engine/calllog";
import { functionPathSymbol } from "../../src/api";
import { OnebaseError } from "../../src/engine/database";
import type { HttpAction } from "../../src/server";
import { Asked, checkReturn, enter, find, handle, host, type Identity, type Known, mutateInside, queryInside, record, runtime, type Scope, template } from "./fast";
import { native } from "./native";
import { beginTurn, clearTimeout, type setTimeout } from "./tasks";
import { type AbortSignal, Headers, Request, Response } from "./web";

/** The clock without onebase's guard. */
const now = Date.now;

/** An action or a route that's running. For onebase's `ctx` it's what Running is in runtime.ts. */
class Act {
  readonly kind = "action";
  readonly name: string;
  expired: Error | null = null;
  timer: ReturnType<typeof setTimeout> | null = null;
  made: Record<string, unknown> | null = null;
  readonly lines: unknown[] = [];
  private over = false;
  private all: any = null;
  private readonly at = now();
  private readonly start = native.now();

  /** `ok` and `failed`: called once, one of them, when it's over. */
  constructor(private readonly known: Known, readonly scope: Scope, readonly who: Identity, private readonly source: CallSource, private readonly ok: (value: any) => void, private readonly failed: (err: unknown) => void) {
    this.name = known.name;
    runtime.calls.active++;
    host.running.add(this);
  }

  run(handler: (ctx: any) => void) {
    try {
      handler(native.copy((actionCtx ??= makeCtx()), this));
    } catch (err) {
      this.fail(err);
    }
  }
  /** The function has returned. */
  readonly returned = (value: unknown) => void (native.wait(1, () => this.finish(value)) || this.finish(value));
  private finish(value: unknown) {
    if (this.over) return;
    try {
      if (this.known.type === "action") value = checkReturn(this.known, value);
      else if (!(value instanceof Response)) throw new OnebaseError(`The HTTP action for ${this.name} must return a Response.`);
    } catch (err) {
      return this.fail(err);
    }
    this.leave(false);
    this.ok(value);
  }
  readonly fail = (err: unknown) => {
    if (this.over) return;
    this.leave(true, err);
    this.failed(err);
  };
  private leave(failed: boolean, err?: unknown) {
    this.over = true;
    host.running.delete(this);
    if (this.timer) clearTimeout(this.timer);
    record(this.known, this.source, this.at, this.start, this.lines, failed, err);
    runtime.calls.active--;
    // These point back here: see leave() in fast.ts.
    this.made = this.all = null;
  }
  /** It went over a limit. */
  end(err: Error) {
    this.expired = err;
    Promise.reject(err).catch(this.fail);
  }

  /** Why it can't use `ctx` any more. */
  private get closed(): Error | null {
    return this.expired ?? (this.over ? new OnebaseError("ctx was called after its action had returned. Await its calls before returning.") : null);
  }
  check() {
    const why = this.closed;
    if (why) throw why;
  }
  guard(fn: (...args: unknown[]) => Promise<unknown>) {
    return async (...args: unknown[]) => {
      this.check();
      return fn(...args);
    };
  }
  /** Each function of `parts`, only for as long as this runs. */
  guarded(parts: Record<string, any>) {
    for (const name of Object.keys(parts)) if (typeof parts[name] === "function") parts[name] = this.guard(parts[name]);
    return parts;
  }
  /** ctx as onebase makes it. */
  whole() { return (this.all ??= runtime.actionCtx(this.who, null, this)); }

  readonly runQuery = (ref: unknown, args?: unknown) => this.call(queryInside, "runQuery", ref, args);
  readonly runMutation = (ref: unknown, args?: unknown) => this.call(mutateInside, "runMutation", ref, args);
  readonly runAction = (ref: unknown, args?: unknown) => this.call(actInside, "runAction", ref, args);
  private call(inside: typeof queryInside, how: "runQuery" | "runMutation" | "runAction", ref: any, args: unknown): Promise<unknown> {
    const why = this.closed;
    if (why) return Promise.reject(why);
    const name = typeof ref === "string" ? ref : ref?.[functionPathSymbol];
    return (typeof name === "string" && inside(name, args, this.scope, this.who)) || this.whole()[how](ref, args);
  }
}

let actionCtx: any = null;
/** What there is in it, and in which order, is up to onebase. */
function makeCtx() {
  const plain = runtime.actionCtx(null);
  const { db } = Object.getOwnPropertyDescriptors(plain);
  const auth = template<Act>({}, Object.fromEntries(Object.keys(plain.auth).map((name) => [name, (a: Act) => a.whole().auth[name]])));
  const parts: Record<string, (a: Act) => unknown> = {
    auth: (a) => native.copy(auth, a),
    storage: (a) => a.guarded(runtime.storageForActions()),
    scheduler: (a) => a.guarded(runtime.schedulerFor(null)),
    runQuery: (a) => a.runQuery,
    runMutation: (a) => a.runMutation,
    runAction: (a) => a.runAction,
  };
  return template<Act>({}, Object.fromEntries(Object.keys(plain).map((name) => [name, parts[name] ?? ((a: Act) => a.whole()[name])])), { db: db! });
}

// ---------- Calls ----------

/** A client's call of an action. Returns false if onebase has to do it. */
export function action(name: string, call: { id: number; args: unknown; who: Identity }, source: CallSource): boolean {
  const k = find(name, "action");
  if (!k) return false;
  const scope: Scope = { id: call.id, name, kind: "action", over: false };
  if (!host.isHere(k.fn, scope)) return false;
  const a = new Act(k, scope, call.who, source, (value) => host.done(scope, value), (err) => host.failed(scope, err));
  beginTurn(enter(scope, a.lines, k.frame));
  a.run((ctx) => handle(k, ctx, call.args ?? {}, a.returned, a.fail));
  return true;
}

function actInside(name: string, args: unknown, scope: Scope, who: Identity): Promise<unknown> | null {
  const k = find(name, "action", true);
  if (!k || !host.isHere(k.fn, scope)) return null;
  const asked = new Asked();
  const a = new Act(k, scope, who, "function", (value) => asked.answer(value, false), (err) => asked.answer(err, true));
  enter(scope, a.lines, k.frame);
  a.run((ctx) => handle(k, ctx, args ?? {}, a.returned, a.fail));
  native.context(asked.context);
  return asked.promise;
}

// ---------- HTTP routes ----------

type Route = Known & { handler: HttpAction["handler"] };
/** By method and path. */
let routes = new Map<string, Route>();
let generation = -1;
/** Clients choose the paths, if a route takes all that begin with something. */
const MOST_ROUTES = 500;

/** A request to one of the app's routes. `headers`: see Headers.received(). */
export type Asking = { id: number; method: string; url: string; headers: string };
/** What becomes of it. `failed`: the route did, and `path` is where. */
export type Answer = { signal(): AbortSignal; ok(scope: Scope, req: Request, res: Response): void; failed(scope: Scope, req: Request, path: string, err: unknown): void };

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

function routeOf(method: string, path: string): Route | null {
  if (generation !== runtime.codeGeneration) {
    generation = runtime.codeGeneration;
    routes = new Map();
  }
  const name = `${method} ${path}`;
  const before = routes.get(name);
  if (before) return before;
  const found = runtime.lookupHttp(method, path) as { handler: HttpAction; mount: unknown } | null;
  if (!found || found.mount) return null;
  const { handler, expectedMs } = found.handler;
  const frame = { type: "action" as const, name, handle: (ref: unknown) => runtime.createHandle(ref, null) };
  const route: Route = { name, type: "http", inside: false, fn: { expectedMs } as Known["fn"], handler, frame, budget: null };
  if (routes.size < MOST_ROUTES) routes.set(name, route);
  return route;
}

/** Returns false if onebase has to answer. `most`: how large a body may be. */
export function answer(m: Asking, body: Uint8Array<ArrayBuffer> | null, most: number, by: Answer): boolean {
  const path = native.url(m.url)?.[3];
  // What begins like this is onebase's, or may be.
  if (path === undefined || !METHODS.has(m.method) || path.startsWith("/_") || path.startsWith("/api/") || path === "/mcp") return false;
  const k = routeOf(m.method, path);
  if (!k) return false;
  const headers = Headers.received(m.headers);
  if (body && (m.method === "GET" || !(Number(headers.get("content-length") ?? NaN) <= most))) return false;
  const scope: Scope = { id: m.id, name: `HTTP ${m.method} ${m.url}`, kind: "other", over: false };
  if (!host.isHere(k.handler, scope)) return false;
  const req = Request.received(m.url, m.method, headers, body, by.signal);
  const run = (who: Identity) => {
    const a = new Act(k, scope, who, "http", (res) => by.ok(scope, req, res), (err) => by.failed(scope, req, path, err));
    beginTurn(enter(scope, a.lines, k.frame));
    a.run((ctx) => {
      const result = k.handler(ctx, req as any);
      if (!native.settled(result, a.returned, a.fail)) Promise.resolve(result).then(a.returned, a.fail);
    });
  };
  const token = headers.get("authorization");
  if (!token?.startsWith("Bearer ")) run(null);
  else {
    host.scopes.enterWith(scope);
    beginTurn();
    runtime.identify(token.slice(7)).then(run, (err: unknown) => by.failed(scope, req, path, err));
  }
  return true;
}

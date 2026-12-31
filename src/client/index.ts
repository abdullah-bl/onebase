// Browser / Bun client (imported as "onebase/browser").
// One WebSocket carries live query subscriptions, mutations and actions.

import {
  getFunctionName,
  type ArgsAndOptions,
  type FunctionArgs,
  type FunctionLike,
  type FunctionReference,
  type FunctionReturnType,
  type OptionalRestArgs,
} from "../api";

export { anyApi, getFunctionName } from "../api";
export type { FunctionArgs, FunctionReference, FunctionReturnType } from "../api";

export class OneBaseError<Data = unknown> extends Error {
  constructor(
    message: string,
    readonly data: Data,
  ) {
    super(message);
    this.name = "OneBaseError";
  }
}

export type QueryResult = { ok: true; value: unknown } | { ok: false; error: Error };
type Listener = (result: QueryResult) => void;
/** Also told when a result goes back to loading (an optimistic update can do that). */
type Watcher = (result: QueryResult | null) => void;
type Sub = {
  id: number;
  /** Subscription key (path + args), also the offline cache key. */
  key: string;
  path: string;
  args: unknown;
  /** Sent on the current connection. */
  sent: boolean;
  /** When it was opened. */
  since: number;
  listeners: Set<Watcher>;
  /** What the server last sent. */
  server: QueryResult | null;
  /** What callers see: the server result with pending optimistic updates applied. */
  last: QueryResult | null;
  /**
   * The server's last result as JSON, which the next delta edits, the tag that names it, and what
   * callers got for it. The delta needs the text, because an app may have changed the value in place.
   */
  base?: { tag: string; text: string; result: QueryResult } | null;
  /** The result it has came over HTTP, and the WebSocket's is still to come. */
  overHttp?: boolean;
  /** Offline cache for this query, held until the server confirms who is asking. */
  pendingHydration?: { value: unknown; subject: string | null };
};

/** The client's local query results, as an optimistic update sees and changes them. */
export interface OptimisticLocalStore {
  /** The current result of a subscribed query, or undefined if it isn't subscribed or is loading. */
  getQuery<Q extends FunctionReference<"query">>(query: Q | string, ...args: OptionalRestArgs<Q>): FunctionReturnType<Q> | undefined;
  /** Every subscribed instance of a query (one per set of args). */
  getAllQueries<Q extends FunctionReference<"query">>(query: Q | string): { args: FunctionArgs<Q>; value: FunctionReturnType<Q> | undefined }[];
  /** Replaces a subscribed query's result until the mutation finishes; undefined shows it as loading. */
  setQuery<Q extends FunctionReference<"query">>(query: Q | string, args: FunctionArgs<Q>, value: FunctionReturnType<Q> | undefined): void;
}

/**
 * Runs as soon as the mutation is called, and again whenever new results arrive while it's in
 * flight. Treat results as immutable: build new arrays and objects instead of changing them.
 */
export type OptimisticUpdate<Args> = (localStore: OptimisticLocalStore, args: Args) => void;

export type MutationOptions<Args> = { optimisticUpdate?: OptimisticUpdate<Args> };

type Layer = { update: OptimisticUpdate<any>; args: unknown };
type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  message: string;
  sent: boolean;
  layer?: Layer;
  /** Present while this call is persisted as a queued mutation (offline). */
  outbox?: object;
  /** True when restored from a previous session's outbox: no caller is waiting for it. */
  restored?: boolean;
};
/** A connection request, as the consent page shows it. */
export type McpRequest = {
  server: { name: string };
  /** `name` is whatever the agent registered with; `redirectHost` is where approval sends the user, which it can't fake. */
  client: { id: string; name: string; redirectHost: string };
  scopes: { scope: string; description: string }[];
};

/** A device waiting for approval, as the approval page shows it. */
export type DeviceRequest = {
  kind: "session" | "mcp";
  /** What the device calls itself; it can claim any name. */
  name: string;
  scopes: { scope: string; description: string }[];
  created: number;
};

/** A connected agent (OAuth) or an API key. */
export type McpConnection = { id: string; kind: "oauth" | "key"; name: string; clientName: string; scopes: string[]; created: number; lastUsed: number };

type TokenFetcher = () => Promise<string | null | undefined> | string | null | undefined;
/** `subject` is who made the call; absent while unknown (made before the server confirmed who is asking). */
type OutboxEntry = { path: string; args: unknown; subject?: string | null; ref?: object };

export type ClientOptions = {
  /** Provide for environments without a global WebSocket. */
  webSocketConstructor?: typeof WebSocket;
  /**
   * Where built-in auth keeps the session token: localStorage in browsers by default. Pass null
   * to keep it in memory only, or any object with getItem / setItem / removeItem.
   */
  authStorage?: AuthStorage | null;
  /**
   * How long a query stays live after the last component that used it with useQuery or
   * usePaginatedQuery is gone, so that going back to a screen shows it at once (default 10,000 ms).
   * 0 ends it right away.
   */
  keepQueriesMs?: number;
  /**
   * In a browser, the client remembers which queries a page used when it opened, and asks for them
   * right behind the sign-in the next time, instead of one step after another (default true). It
   * keeps function names and arguments next to the session token (`authStorage`), never results,
   * and leaves out queries whose arguments could be text someone typed. Forgotten on sign-out.
   */
  rememberQueries?: boolean;
  /**
   * In a browser, while the WebSocket is being opened, a page's first queries are also asked over the
   * HTTP connection it already has (POST /api/query), which takes fewer round trips (default true).
   * Live updates come over the WebSocket as always. Only for pages on the server's own address. Not
   * used with `offline`, or with a token from setAuth().
   */
  firstOverHttp?: boolean;
  /**
   * Offline support (default off): the newest query results are cached and served stale while
   * disconnected (and after a reload), and mutations made while disconnected are queued and sent
   * in order once the connection returns. Set to true for localStorage, or pass options.
   */
  offline?: boolean | OfflineOptions;
};

/** Tunes offline support; `offline: true` uses the defaults. */
export type OfflineOptions = {
  /** Where the query cache and queued mutations persist (localStorage in browsers by default). */
  storage?: AuthStorage | null;
  /** How many of the newest query results to keep (default 100). */
  maxCachedQueries?: number;
};

export type AuthStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
/** Storage that can list its keys, as localStorage can: cached results then have a key each, so only those that changed are written. */
type KeyedStorage = AuthStorage & { readonly length: number; key(index: number): string | null };
const isKeyed = (storage: AuthStorage): storage is KeyedStorage => typeof (storage as KeyedStorage).key === "function" && typeof (storage as KeyedStorage).length === "number";

export type AuthState = {
  /** True until the server has confirmed (or rejected) the current token. */
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Why the last sign-in failed, e.g. when an OAuth provider sends the browser back with an error. */
  error: string | null;
};

export type ConnectionState = "connecting" | "open" | "closed";

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Whether stableStringify() gives the same text for both, without building it: stops at the first
 * difference, and skips parts that are the same object in both.
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a).filter((k) => a[k] !== undefined);
    const others = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keys.length !== others.length) return false;
    // Nearly always in the same order already.
    if (keys.some((k, i) => k !== others[i])) {
      keys.sort();
      others.sort();
      if (keys.some((k, i) => k !== others[i])) return false;
    }
    return keys.every((k) => sameJson(a[k], b[k]));
  }
  if ((a && typeof a === "object") || (b && typeof b === "object")) return false;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); // e.g. NaN is null as JSON
}

const sameItems = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]);

const subKey = (path: string, args: unknown) => `${path}|${stableStringify(args ?? {})}`;

/** The server's checksum() in src/engine/delta.ts. */
function checksum(text: string): number {
  let h = text.length;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** The text a delta makes of the last one: two numbers copy the characters between them, a string is added. */
function edited(text: string, delta: unknown[]): string {
  let out = "";
  for (let i = 0; i < delta.length; i++) {
    const part = delta[i];
    out += typeof part === "string" ? part : text.slice(part as number, delta[++i] as number);
  }
  return out;
}

/**
 * `next`, just parsed, with the parts that are exactly the same in `prev` taken from there, so that a
 * document nobody changed stays the same object from one result to the next (React.memo and the like
 * go by that). Documents in a list are found by their _id. No part of `prev` is used twice.
 */
function reuse(prev: any, next: any): any {
  if (typeof prev !== "object" || typeof next !== "object" || !prev || !next) return Object.is(prev, next) ? prev : next;
  // Not the same kind of thing: a list and an object, or something the app put there.
  if (Object.getPrototypeOf(prev) !== Object.getPrototypeOf(next)) return next;
  let same: boolean;
  if (Array.isArray(next)) {
    same = prev.length === next.length;
    // From the first document that isn't where it was: all documents from there on, until each is used.
    let moved: Map<unknown, unknown> | undefined;
    for (let i = 0; i < next.length; i++) {
      const id = next[i]?._id;
      let old = prev[i];
      if (moved || old?._id !== id) {
        moved ??= new Map(prev.slice(i).map((d: any) => [d?._id, d]));
        if (id !== undefined) {
          old = moved.get(id);
          moved.delete(id);
        } else if (old?._id !== undefined) old = undefined;
      }
      next[i] = reuse(old, next[i]);
      if (!Object.is(next[i], prev[i])) same = false;
    }
  } else {
    const keys = Object.keys(next);
    const before = Object.keys(prev);
    same = keys.length === before.length;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (Object.prototype.hasOwnProperty.call(prev, k)) next[k] = reuse(prev[k], next[k]);
      if (k !== before[i] || !Object.is(next[k], prev[k])) same = false;
    }
  }
  return same ? prev : next;
}

/** Whether a value is exactly what this JSON says. What can't be written as JSON isn't: an app changed it. */
function isStill(value: unknown, json: string): boolean {
  try {
    return JSON.stringify(value) === json;
  } catch {
    return false;
  }
}

const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

function toError(msg: { error: string; data?: unknown }): Error {
  return msg.data !== undefined && msg.data !== null ? new OneBaseError(msg.error, msg.data) : new Error(msg.error);
}

const browserLocation = (globalThis as { location?: { href: string; origin: string } }).location;
/** What only a page has. Workers have no document, and Node and React Native no such events either. */
const browserEvents = globalThis as Partial<EventTarget> & { document?: Partial<EventTarget> & { visibilityState?: string } };

function httpUrl(address: string): string {
  const url = new URL(address, browserLocation?.href);
  return url.origin + url.pathname.replace(/\/$/, "");
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text: string) => base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

function defaultStorage(): AuthStorage | null {
  try {
    return (globalThis as { localStorage?: AuthStorage }).localStorage ?? null;
  } catch {
    return null; // e.g. blocked by the browser
  }
}

function syncUrl(address: string): string {
  const url = new URL(address, browserLocation?.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/$/, "") + "/api/sync";
  return url.toString();
}

/** Clients behind one router all hear at the same moment that the network is back: they reconnect spread over this long. */
const ONLINE_SPREAD_MS = 250;
/**
 * How long a connection from before an outage may stay silent when asked. Long, because the answer
 * comes after whatever is already on its way: 5 MB take half a minute at 1.6 Mbit/s.
 */
const ONLINE_SILENCE_MS = 60_000;

/** A token fetched while connecting is used if the connection opens within this long. */
const AHEAD_MS = 10_000;

/** Renewing a token from setAuth() before it runs out. */
const RENEW = {
  /** At its end, the server still takes it for a minute. Tabs and devices that got theirs together ask spread over this long. */
  spreadMs: 5_000,
  /** Never sooner than this after the last one, whatever the token says. */
  soonestMs: 10_000,
  /** No new token to be had: asks again after this long, then twice as long each time up to the longest, this many times. */
  retryMs: 5_000,
  longestMs: 300_000,
  tries: 10,
  /** When the server has already let go of the old token: how long to wait for a new one before showing signed out. */
  patienceMs: 10_000,
};

/**
 * How long a token the server has just accepted is good for, in ms; null when it doesn't say (not a
 * JWT). A clock that is off by more than the token lasts would make every token look finished, or
 * not begun: then it counts as new.
 */
function tokenLife(token: string): number | null {
  try {
    const { iat, exp } = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { iat?: number; exp?: number };
    const now = Date.now() / 1000;
    let left = exp! - now;
    if (left <= 0 || now < iat! - 60) left = exp! - iat!;
    return left > 0 ? left * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * What the React hooks may keep live (see keep()). Each kept query costs the server re-runs, the
 * network new results and the page memory, for something that may never be shown again.
 */
const KEEP = {
  /** This many at most, and results of this size (see roughSize) together. The oldest go first. */
  count: 20,
  size: 1_000_000,
  /** One that was open for less than this isn't kept: search as you type, or rows scrolling past. */
  openedMs: 500,
  /** One that changes more often than this while nobody sees it isn't kept any longer. */
  changes: 2,
};

/** Remembering the queries a page uses when it opens (see askEarly()). */
const REMEMBER = {
  /** The ones in use this long after it connected. */
  learnMs: 3_000,
  /** One asked for early ends after this long, unless something uses it by then. */
  waitMs: 10_000,
  /** At most this many pages, queries on each, and characters of one's arguments and of everything. */
  pages: 20,
  queries: 30,
  args: 300,
  total: 16_000,
};

/** A query a page used, and whether to ask for it the next time. */
type Remembered = [path: string, args: unknown, ask: 0 | 1];
/** By user ("" when signed out), then by page (fingerprints of both), the page learned last at the end. */
type RememberedPages = Record<string, Record<string, Remembered[]>>;

/** What a page used the last time. Storage can hold anything: what isn't a query is left out. */
const usedOn = (all: RememberedPages, user: string, { page, words }: { page: string; words: string[] }): Remembered[] => {
  const queries: unknown = all[user]?.[page];
  if (!Array.isArray(queries)) return [];
  return queries.filter((q) => Array.isArray(q) && typeof q[0] === "string" && isRecord(q[1])).map(([path, args, ask]) => [path, fromKept(args, words), ask]);
};

/** Tells things apart without keeping them. */
const fingerprint = (text: string) => checksum(text).toString(36) + checksum(`~${text}`).toString(36);

/** The user a JWT stands for: the same from one of their tokens to the next. Null for any other token. */
function tokenUser(token: string): string | null {
  try {
    const { iss, sub } = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { iss?: unknown; sub?: unknown };
    return typeof sub === "string" ? JSON.stringify([iss, sub]) : null;
  } catch {
    return null;
  }
}

/** Numbers and ids with these names can be a secret. */
const SECRET = /pass|secret|token|code|key|pin|otp/i;
const ID = /^(?=.*\d)([0-9a-hjkmnp-tv-z]{20}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The words of an address: what stands between its separators. */
const wordsOf = (href: string) =>
  href.split(/[/?&=#]/).map((word) => {
    try {
      return decodeURIComponent(word.replace(/\+/g, " "));
    } catch {
      return word;
    }
  });

const NOT_KEPT = Symbol();

/**
 * Arguments as they're written to storage: ids, numbers, flags and null. Text can be something a
 * person typed, so none is written. Where it's a word of the page's address, its place there is.
 */
function toKeep(value: unknown, words: string[], name = ""): unknown {
  if (value === null || value === undefined || typeof value === "boolean") return value;
  if (typeof value === "number") return Math.abs(value) < 100_000 && !SECRET.test(name) ? value : NOT_KEPT;
  if (typeof value === "string") {
    if (ID.test(value) && !SECRET.test(name)) return value;
    const at = words.indexOf(value);
    return at < 0 ? NOT_KEPT : { "@": at };
  }
  if (Array.isArray(value)) {
    const list = value.map((v) => toKeep(v, words, name));
    return list.includes(NOT_KEPT) ? NOT_KEPT : list;
  }
  if (!isRecord(value)) return NOT_KEPT;
  const entries = Object.entries(value).map(([k, v]) => [k, /^\w{1,40}$/.test(k) ? toKeep(v, words, k) : NOT_KEPT] as const);
  return entries.some(([, v]) => v === NOT_KEPT) ? NOT_KEPT : Object.fromEntries(entries);
}

/** The arguments again, on a page with the same address. */
function fromKept(value: unknown, words: string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => fromKept(v, words));
  if (!isRecord(value)) return value;
  if ("@" in value) return words[value["@"] as number];
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromKept(v, words)]));
}

/** This many of a page's first queries are asked over HTTP too: as many as a browser sends at once to one server. */
const FIRST_QUERIES = 6;

/** About how many bytes a result takes, counting only until it's more than `limit`. */
function roughSize(value: unknown, limit: number): number {
  const todo = [value];
  let size = 0;
  while (todo.length && size <= limit) {
    const v = todo.pop();
    size += typeof v === "string" ? v.length : 8;
    if (v && typeof v === "object") for (const inner of Object.values(v)) todo.push(inner);
  }
  return size;
}

export class OnebaseClient {
  private ws: WebSocket | null = null;
  private subs = new Map<string, Sub>();
  private subsById = new Map<number, Sub>();
  private pending = new Map<number, Pending>();
  /** Optimistic updates of mutations in flight, oldest first. */
  private layers: Layer[] = [];
  private nextId = 1;
  private retryMs = 100;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private fetchToken: TokenFetcher | null = null;
  /**
   * False while connecting or fetching a token. Calls and new subscriptions wait meanwhile, so
   * nothing reaches the server ahead of the auth message and runs as a signed-out user.
   */
  private ready = false;
  /** A delta didn't fit, which should never happen: this client gets whole results from now on, as if there were no deltas. */
  private whole = false;
  /** The current connection has an auth token set on the server. */
  private authSent = false;
  private authRun = 0;
  /** Built-in auth: the session token, and the fetcher setAuth() gets while it's in use. */
  private sessionToken: string | null = null;
  private readonly sessionFetcher: TokenFetcher = () => this.sessionToken;
  private readonly httpUrl: string;
  private readonly storage: AuthStorage | null;
  private readonly storageKey: string;
  private _authState: AuthState = { isLoading: false, isAuthenticated: false, error: null };
  private authListeners = new Set<(state: AuthState) => void>();
  /** A token being fetched while the connection opens, so that neither waits for the other. */
  private ahead: { from: TokenFetcher; at: number; token: ReturnType<TokenFetcher> } | null = null;
  /** The last token sent, the one the server goes by, and one it refused for good. Not used for built-in sessions, which don't run out in use. */
  private sentToken: string | null = null;
  private acceptedToken: string | null = null;
  private refusedToken: string | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTries = 0;
  /** Who the server last said is asking; undefined before it has said so, and from setAuth() until it does. */
  private lastSubject: string | null | undefined = undefined;
  /**
   * While a new token is fetched for one that ran out: the signed-out results the server sends
   * meanwhile, shown only if there turns out to be none.
   */
  private quiet: Map<Sub, QueryResult> | null = null;
  /** Auth messages sent but not yet answered; only the answer to the latest one counts. */
  private authAcks = 0;
  /** An OAuth redirect's code is being exchanged for a session. */
  private exchanging = false;
  /** Offline support, when enabled: the persisted query cache and the queued mutations. */
  private readonly offline: { storage: AuthStorage; maxCached: number } | null = null;
  private readonly cacheKey: string;
  private readonly outboxKey: string;
  private cache = new Map<string, { value: unknown; at: number }>();
  /** Queries whose newest result isn't in storage yet. */
  private cacheChanged = new Set<string>();
  /**
   * The server has said whose results it sends. False from a new token until the answer to the last
   * one, and after a refused one: what comes meanwhile may be anyone's, and is sent again afterwards.
   */
  private ownerKnown = false;
  private cacheSubject: string | null | undefined = undefined;
  private authSubject: string | null | undefined = undefined;
  /** The server has answered the current connection's auth message: queued mutations may be sent. */
  private authConfirmed = false;
  private outbox: OutboxEntry[] = [];
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;
  private stateListeners = new Set<(s: ConnectionState) => void>();
  private _state: ConnectionState = "connecting";
  private readonly keepMs: number;
  /** Queries kept live for a moment though no component uses them, by key, oldest first. */
  private readonly kept = new Map<string, { size: number; end: () => void }>();
  /** Results from before the server's last word on who is asking: perhaps another user's, so never kept. */
  private readonly earlier = new WeakSet<QueryResult>();
  /** While this page is opening: the queries used so far. */
  private opening: { page: string; words: string[]; used: Map<string, Sub> } | null = null;
  /** Who the remembered queries are for: a fingerprint, "" when signed out, "?" for a token that doesn't say, null when not known yet. */
  private pagesUser: string | null = null;
  private learnTimer: ReturnType<typeof setTimeout> | undefined;
  /** Queries asked for early that nothing uses yet, by key: ends one. */
  private readonly early = new Map<string, () => void>();
  private readonly pagesKey: string;
  /** Until the WebSocket's first result: the queries asked over HTTP. */
  private first: { asked: Set<Sub>; timer?: ReturnType<typeof setTimeout>; ended: AbortController } | null = null;
  private readonly url: string;
  private readonly WS: typeof WebSocket;

  constructor(address: string = browserLocation?.origin ?? "", opts: ClientOptions = {}) {
    this.url = syncUrl(address);
    this.httpUrl = httpUrl(address);
    this.WS = opts.webSocketConstructor ?? WebSocket;
    this.keepMs = opts.keepQueriesMs ?? 10_000;
    this.storage = opts.authStorage !== undefined ? opts.authStorage : defaultStorage();
    this.storageKey = `onebase:auth:${this.httpUrl}`;
    this.pagesKey = `onebase:pages:${this.httpUrl}`;
    if (opts.offline) {
      const o = opts.offline === true ? {} : opts.offline;
      const storage = o.storage !== undefined ? o.storage : defaultStorage();
      if (storage) this.offline = { storage, maxCached: o.maxCachedQueries ?? 100 };
    }
    this.cacheKey = `onebase:cache:${this.httpUrl}`;
    this.outboxKey = `onebase:outbox:${this.httpUrl}`;
    this.loadOfflineState();
    const saved = this.readStorage(this.storageKey);
    if (saved) {
      this.sessionToken = saved;
      this.fetchToken = this.sessionFetcher;
      this._authState = { isLoading: true, isAuthenticated: false, error: null };
    }
    void this.completeRedirect();
    if (opts.rememberQueries !== false && this.storage && browserLocation && browserEvents.document) {
      this.opening = { page: fingerprint(browserLocation.href), words: wordsOf(browserLocation.href), used: new Map() };
      this.askEarly(this.sessionToken);
    }
    // On another address the browser would first ask whether it may, which takes as long as this saves.
    if (opts.firstOverHttp !== false && !this.offline && browserLocation?.origin === this.httpUrl && browserEvents.document) {
      this.first = { asked: new Set(), ended: new AbortController() };
      this.askFirst();
    }
    this.connect();
    browserEvents.addEventListener?.("online", this.onOnline);
    browserEvents.document?.addEventListener?.("visibilitychange", this.onVisible);
  }

  get connectionState(): ConnectionState {
    return this._state;
  }

  onConnectionChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private setState(state: ConnectionState) {
    this._state = state;
    for (const l of this.stateListeners) l(state);
  }

  private connect() {
    if (this.closed) return;
    this.setState("connecting");
    if (this.retryMs <= 200) this.fetchAhead(); // the first attempts only, in case the server is away for long
    const ws = new this.WS(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = 100;
      this.authSent = false;
      this.authAcks = 0; // answers the last connection still owed never come
      for (const sub of this.subs.values()) sub.sent = false;
      void this.authenticate();
    };
    ws.onmessage = (event) => this.receive(event.data);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.endFirst();
      this.authConfirmed = false;
      this.quiet = null;
      clearTimeout(this.renewTimer); // the next connection fetches a token anyway
      this.endKept(); // no longer live
      // A call that was sent but not answered may or may not have run; don't silently retry it.
      const lost: Pending[] = [];
      for (const [requestId, p] of this.pending) {
        if (p.sent) {
          if (p.outbox) this.outboxDone(p.outbox); // sent but never answered: not resent, like any other call
          lost.push(p);
          this.pending.delete(requestId);
        }
      }
      if (lost.some((p) => p.layer)) {
        this.layers = this.layers.filter((l) => !lost.some((p) => p.layer === l));
        this.applyLayers();
      }
      for (const p of lost) p.reject(new Error("Connection lost before the server replied; the call may or may not have run."));
      if (this.closed) return this.setState("closed");
      this.setState("connecting");
      // Four quick attempts, as a plain restart is over by then. The waits after them grow slowly, so that
      // nobody stays away long once the server is back, and are random, so that not everyone returns at once.
      const late = this.retryMs > 1000;
      this.retryTimer = setTimeout(() => this.connect(), late ? this.retryMs * (0.5 + Math.random() / 2) : this.retryMs);
      this.retryMs = Math.min(this.retryMs * (late ? 1.2 : 2), 10_000);
    };
  }

  /** Asks for deltas, and names the result it still has, so that the server sends only what is different. */
  private sendSub(sub: Sub) {
    this.raw({ type: "sub", id: sub.id, path: sub.path, args: sub.args, ...(this.whole ? {} : { delta: true, have: sub.base?.tag }) });
    sub.sent = true;
  }

  /** The network is back: no need to wait out the backoff, up to 10 seconds after a longer outage. */
  private readonly onOnline = () => {
    const ws = this.ws;
    this.wake(Math.random() * ONLINE_SPREAD_MS);
    if (ws?.readyState !== 1) return;
    // It looks open, but may have died with the old network without a word. Any message says it hasn't.
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      if (this.ws !== ws) return;
      ws.onmessage = null;
      (ws.onclose as () => void)();
      ws.close();
    }, ONLINE_SILENCE_MS);
  };

  /** Someone is looking at the page again, perhaps after the device slept. */
  private readonly onVisible = () => {
    if (browserEvents.document?.visibilityState === "visible") this.wake(0);
  };

  /**
   * Between two attempts: makes the next one after `delay` instead. Connected: sends a query for
   * nothing, which every server answers with an error that's ignored here. If the server let go of
   * the connection meanwhile, sending is what makes the browser notice.
   */
  private wake(delay: number) {
    // If the attempt under way or the next one fails (`online` can come a little early), another
    // follows within a second. Not many at once: Chrome makes a page wait seconds for its next
    // WebSocket once a dozen or so have failed.
    this.retryMs = Math.min(this.retryMs, 1000);
    if (this.ws) return this.raw({ type: "sub", id: 0, path: "" });
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private raw(msg: unknown) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  /**
   * Sends the current token, then the subscriptions and calls that were waiting for it. Runs on
   * every (re)connect and on setAuth(); if setAuth() is called again meanwhile, the newer run wins.
   * `ranOut`: the server has just stopped accepting the last token.
   */
  private async authenticate(ranOut = false) {
    const run = ++this.authRun;
    const wasSignedIn = this._authState.isAuthenticated;
    let failed = false;
    clearTimeout(this.renewTimer);
    this.endKept();
    this.ready = false;
    this.authConfirmed = false;
    this.ownerKnown = false;
    let token: string | null = null;
    if (this.fetchToken) {
      try {
        const ahead = this.ahead;
        this.ahead = null;
        const early = !ranOut && ahead?.from === this.fetchToken && Date.now() - ahead.at < AHEAD_MS;
        token = (await (ranOut ? this.fetchSoon(this.fetchToken) : early ? ahead!.token : this.fetchToken())) ?? null;
        if (ranOut && token !== null && token === this.refusedToken) throw new Error("It's the one that ran out.");
      } catch (err) {
        token = null;
        failed = true;
        console.warn("onebase: fetching the auth token failed; continuing signed out.", err);
      }
    }
    if (run !== this.authRun || this.ws?.readyState !== 1) return;
    // Offline support always sends it: the answer says who is asking, which decides whose cached
    // results may be shown and whose queued mutations may be sent.
    if (token !== null || this.authSent || this.offline) {
      this.authAcks++;
      this.raw({ type: "auth", token });
    }
    this.authSent = token !== null;
    this.sentToken = token;
    if (token === null) {
      this.acceptedToken = null;
      if (!this.authAcks) this.lastSubject = null; // nothing was sent: signed out, without an answer to say so
      if (failed && wasSignedIn) this.renewLater(); // the network, say, may not be back yet
    }
    // Signed out right away; a new token is "loading" until the server confirms it (unless
    // already signed in, e.g. a refreshed token on reconnect, so the UI doesn't flash).
    if (token === null) this.updateAuth({ isLoading: this.exchanging, isAuthenticated: false });
    else if (!this._authState.isAuthenticated) this.updateAuth({ isLoading: true });
    this.askEarly(token);
    for (const sub of this.subs.values()) {
      if (!sub.sent) {
        this.sendSub(sub);
      }
    }
    for (const p of this.pending.values()) {
      if (!p.sent && !p.outbox) {
        this.ws.send(p.message);
        p.sent = true;
      }
    }
    this.ready = true;
    if (this._state !== "open") this.setState("open");
  }

  private fetchAhead() {
    const from = this.fetchToken;
    this.ahead = null;
    if (!from || from === this.sessionFetcher) return;
    const token = (async () => from())();
    this.ahead = { from, at: Date.now(), token };
    // Without one, a sign-in form can show before the connection is open. authenticate() handles the error.
    void token.then((t) => t ?? null, () => null).then((t) => {
      if (t === null && this.ahead?.token === token && !this._authState.isAuthenticated) this.updateAuth({ isLoading: this.exchanging });
    });
  }

  /** The token, or an error if it takes too long: the server treats this client as signed out meanwhile. */
  private fetchSoon(fetchToken: TokenFetcher): Promise<string | null | undefined> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("It took too long.")), RENEW.patienceMs);
      const fetched = (async () => fetchToken())();
      fetched.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  private renewIn(ms: number) {
    clearTimeout(this.renewTimer);
    if (ms < 2 ** 31) this.renewTimer = setTimeout(() => void this.renew(), ms); // a longer timer would fire at once
  }

  private renewLater() {
    if (this.renewTries < RENEW.tries) this.renewIn(Math.min(RENEW.retryMs * 2 ** this.renewTries++, RENEW.longestMs) * (1 + Math.random() / 5));
  }

  /**
   * Replaces a token from setAuth() that is about to run out. Everything goes on as the same user
   * meanwhile; if the new token says the same about them, the server doesn't run their queries again.
   */
  private async renew() {
    const { ws, authRun: run, fetchToken } = this;
    if (!fetchToken || !this.ready) return;
    let token: string | null = null;
    try {
      token = (await fetchToken()) ?? null;
    } catch {} // asked again below
    // Reconnected, signed out or signed in as someone else meanwhile.
    if (run !== this.authRun || this.ws !== ws || ws?.readyState !== 1 || !this.ready) return;
    if (token === null || token === this.acceptedToken || token === this.refusedToken) return this.renewLater();
    this.authAcks++;
    this.authSent = true;
    this.authConfirmed = false; // it could be someone else's
    this.sentToken = token;
    this.askEarly(token); // if it's someone else's, what the last user's pages used is forgotten first
    this.raw({ type: "auth", token, renew: true });
  }

  // ---- The queries this page used the last time it was opened ----

  /**
   * A page often finds out step by step what it needs: first who is signed in, then a list, then
   * the details of an entry. What it used last time is asked for right behind the token, as the
   * live queries they will be: whoever uses one finds it there or on its way. The server answers
   * them like any other, after checking the token.
   */
  private askEarly(token: string | null) {
    const who = token === null || this.fetchToken === this.sessionFetcher ? token : tokenUser(token);
    const user = who !== null ? fingerprint(who) : token === null ? "" : "?"; // "?": can't be told from the next one
    // Learning starts once connected, however long that takes, and again for someone else.
    if (this.opening && this.ws?.readyState === 1 && (!this.learnTimer || user !== this.pagesUser)) {
      clearTimeout(this.learnTimer);
      this.learnTimer = setTimeout(() => this.learn(), REMEMBER.learnMs);
    }
    if (user === this.pagesUser) return; // connected, or reconnected
    const all = this.readPages();
    // Someone else than before, or than the last time: nothing of theirs is asked for or kept.
    if (this.pagesUser || (user && Object.keys(all).some((other) => other && other !== user))) this.forgetPages();
    this.endEarly();
    this.pagesUser = user;
    if (user === "?") this.opening = null;
    if (!this.opening) return;
    for (const [path, args, ask] of usedOn(all, user, this.opening)) {
      const key = subKey(path, args);
      if (!ask || this.subs.has(key)) continue;
      const stop = this.listen(path, args, () => {});
      const end = () => {
        clearTimeout(timer);
        this.early.delete(key);
        stop();
      };
      const timer = setTimeout(end, REMEMBER.waitMs);
      this.early.set(key, end);
    }
  }

  private endEarly() {
    for (const end of [...this.early.values()]) end();
  }

  /**
   * The page has opened: notes what it uses. A query that had other arguments the last time (the time
   * of day, say) isn't asked for until they're the same twice in a row, so it's guessed wrong once at most.
   */
  private learn() {
    const { opening, pagesUser: user } = this;
    this.opening = null;
    if (!opening || user === null || (user && !this._authState.isAuthenticated)) return;
    const { page, words } = opening;
    const all = this.readPages();
    const before = usedOn(all, user, opening);
    const queries: Remembered[] = [];
    for (const [key, sub] of opening.used) {
      if (queries.length === REMEMBER.queries) break;
      if (this.subs.get(key) !== sub || this.kept.has(key) || !sub.server?.ok) continue; // left again, or failed
      const args = toKeep(sub.args, words);
      if (args === NOT_KEPT || JSON.stringify(args).length > REMEMBER.args) continue;
      const last = before.filter(([path]) => path === sub.path);
      queries.push([sub.path, args, !last.length || last.some(([path, args]) => subKey(path, args) === key) ? 1 : 0]);
    }
    const pages = { ...all[user] };
    delete pages[page];
    if (queries.length) pages[page] = queries;
    // Of signed-in users, only the one who is.
    const next: RememberedPages = { "": all[""] ?? {}, [user]: pages };
    let text = JSON.stringify(next);
    // Room is made by dropping the pages learned longest ago.
    for (const name of Object.keys(pages)) {
      if (Object.keys(pages).length <= REMEMBER.pages && text.length <= REMEMBER.total) break;
      delete pages[name];
      text = JSON.stringify(next);
    }
    if (text.length > REMEMBER.total) text = JSON.stringify({ [user]: pages });
    if (text !== JSON.stringify(all)) this.writeStorage(this.pagesKey, text); // full, or not allowed: the page opens step by step
  }

  private readPages(): RememberedPages {
    try {
      const all = JSON.parse(this.readStorage(this.pagesKey) ?? "{}");
      return isRecord(all) ? all : {};
    } catch {
      return {};
    }
  }

  /** Signed out, or someone else: nothing of the last user stays behind. What pages use when signed out may. */
  private forgetPages() {
    if (this.pagesUser) {
      this.endEarly();
      this.opening = null;
    }
    const { "": open, ...users } = this.readPages();
    if (!Object.keys(users).length) return;
    if (open && Object.keys(open).length) this.writeStorage(this.pagesKey, JSON.stringify({ "": open }));
    else this.removeStorage(this.pagesKey);
  }

  // ---- First results over HTTP, while the WebSocket is being opened ----

  /**
   * Asks for the queries in use so far over HTTP. The WebSocket asks for all of them as always, and
   * whatever comes from it ends this. So nothing waits for these answers, and none replaces a newer one.
   */
  private askFirst() {
    const { first } = this;
    if (!first) return;
    first.timer = undefined;
    // Another provider's token is only sent over the WebSocket.
    if (this.ready || this.exchanging || (this.fetchToken && this.fetchToken !== this.sessionFetcher)) return;
    const token = this.fetchToken ? this.sessionToken : null;
    for (const sub of this.subs.values()) {
      if (first.asked.size === FIRST_QUERIES) return;
      if (first.asked.has(sub) || sub.server) continue;
      first.asked.add(sub);
      void this.askOverHttp(first, sub, token);
    }
  }

  private async askOverHttp(first: NonNullable<typeof this.first>, sub: Sub, token: string | null) {
    try {
      const body = JSON.stringify({ path: sub.path, args: sub.args });
      const res = await fetch(`${this.httpUrl}/api/query`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body, signal: first.ended.signal, cache: "no-store" });
      const answer = res.ok ? await res.json() : null;
      if (this.first !== first || answer?.status !== "success") return; // what's wrong comes over the WebSocket
      if (token) this.updateAuth({ isLoading: false, isAuthenticated: true, error: null }); // or it would have been refused
      if (this.subs.get(sub.key) !== sub) return;
      this.apply([{ type: "update", id: sub.id, ok: true, value: answer.value }], []);
      sub.overHttp = true;
    } catch {} // the WebSocket brings it
  }

  private endFirst() {
    clearTimeout(this.first?.timer);
    this.first?.ended.abort();
    this.first = null;
  }

  /**
   * One frame from the server. Anything that isn't a message this client understands (protocol
   * skew across a deploy, a proxy answering on the same path, a truncated frame) is skipped with
   * a warning instead of throwing out of the socket handler.
   */
  private receive(data: unknown) {
    clearTimeout(this.silenceTimer);
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return console.warn("onebase: ignored a message from the server that isn't JSON.");
    }
    if (!isRecord(msg)) return console.warn("onebase: ignored a message from the server that isn't an object.");
    try {
      this.handle(msg, String(data));
    } catch (err) {
      console.error(`onebase: handling a "${String(msg.type)}" message from the server failed.`, err);
    }
  }

  private handle(msg: Record<string, any>, text: string) {
    if (msg.type !== "auth") this.endFirst();
    if (msg.type === "update") this.apply([msg], [], text);
    else if (msg.type === "result") this.apply([], [msg]);
    else if (msg.type === "transition") {
      if (!Array.isArray(msg.updates) || !Array.isArray(msg.results)) {
        return console.warn("onebase: ignored a transition from the server without updates and results lists.");
      }
      this.apply(msg.updates, msg.results);
    } else if (msg.type === "auth") this.onAuthAnswer(msg as any);
  }

  private onAuthAnswer(msg: { ok: boolean; ended?: boolean; kept?: boolean; unasked?: boolean; identity?: unknown; error?: string }) {
    if (msg.unasked && this.authAcks > 0 && this.fetchToken !== this.sessionFetcher) {
      // About the last token, just when its successor is on the way: that one's answer decides.
      if (this._authState.isAuthenticated) this.quiet ??= new Map();
      return;
    }
    if (this.authAcks > 0) this.authAcks--;
    if (this.authAcks > 0) return; // a newer token is on the way
    const external = this.fetchToken !== null && this.fetchToken !== this.sessionFetcher;
    if (!msg.ok && external && this._authState.isAuthenticated) {
      // The server couldn't check the new token just now, and still goes by the last one (unless it said that one ran out).
      if (msg.kept && !this.quiet) {
        this.authConfirmed = true;
        this.releaseOutbox(this.lastSubject ?? null);
        return this.renewLater();
      }
      // It ran out, perhaps while the device slept. Signed out only if there's no new one, or that is refused too.
      if (!this.quiet) {
        this.quiet = new Map();
        this.refusedToken = msg.ended ? this.sentToken : null;
        return void this.authenticate(true);
      }
    }
    const quiet = this.quiet;
    this.quiet = null;
    const subject = msg.ok ? (((msg.identity as { subject?: string } | null)?.subject as string | null) ?? null) : null;
    const sameUser = subject !== null && subject === this.lastSubject;
    this.lastSubject = subject;
    this.acceptedToken = msg.ok ? this.sentToken : null;
    if (!msg.ok) this.endFirst();
    if (!sameUser) {
      this.endKept();
      for (const sub of this.subs.values()) if (sub.server) this.earlier.add(sub.server);
    }
    try {
      this.authSettled(msg, subject, external);
    } finally {
      if (quiet && !sameUser) this.showQuiet(quiet);
    }
  }

  private showQuiet(quiet: Map<Sub, QueryResult>) {
    for (const [sub, result] of quiet) {
      if (this.subs.get(sub.key) !== sub) continue;
      sub.server = result;
      if (this.layers.length) continue;
      sub.last = result;
      for (const l of sub.listeners) l(result);
    }
    if (this.layers.length) this.applyLayers();
  }

  private authSettled(msg: { ok: boolean; ended?: boolean; identity?: unknown; error?: string }, subject: string | null, external: boolean) {
    if (msg.ok) {
      const life = external && this.sentToken !== null ? tokenLife(this.sentToken) : null;
      this.renewTries = 0;
      if (life !== null) this.renewIn(Math.max(life, RENEW.soonestMs) + Math.random() * RENEW.spreadMs);
      this.authAnswered(subject);
      this.releaseHydrations(subject);
      this.releaseOutbox(subject);
      return this.updateAuth({ isLoading: !this.fetchToken && this.exchanging, isAuthenticated: Boolean(msg.identity), error: null });
    }
    this.ownerKnown = false;
    this.dropHydrations();
    if (this.fetchToken === this.sessionFetcher && !msg.ended) {
      // The server couldn't check the session (say, its database was busy): keep it and try again.
      console.warn(`onebase auth failed: ${msg.error}`);
      setTimeout(() => {
        if (this.fetchToken === this.sessionFetcher) void this.authenticate();
      }, 1000);
      return this.updateAuth({ isLoading: true, isAuthenticated: false });
    }
    if (msg.ended !== false) this.forgetPages();
    // Rejected, or signed out from elsewhere. A built-in session that ended is forgotten.
    if (this.fetchToken === this.sessionFetcher) {
      this.forgetSession();
      this.fetchToken = null;
      this.authSent = false;
    } else {
      console.warn(`onebase auth failed: ${msg.error}`);
      if (!msg.ended && this._authState.isAuthenticated) this.renewLater();
    }
    this.updateAuth({ isLoading: false, isAuthenticated: false });
  }

  // ---- Built-in auth ----

  /** Signed in or not, and whether that's still being checked. */
  get authState(): AuthState {
    return this._authState;
  }

  onAuthChange(listener: (state: AuthState) => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  private updateAuth(change: Partial<AuthState>) {
    const next = { ...this._authState, ...change };
    const prev = this._authState;
    if (next.isLoading === prev.isLoading && next.isAuthenticated === prev.isAuthenticated && next.error === prev.error) return;
    this._authState = next;
    for (const l of this.authListeners) l(next);
  }

  /** The challenge for each address a sign-in code was sent to, until it's used. */
  private readonly codeChallenges = new Map<string, string>();

  /**
   * Signs in with a built-in method. Resolves `{ signingIn: true }` once signed in, or
   * `{ signingIn: false }` when the next step happens elsewhere (an emailed code, an OAuth page).
   * - Password: `signIn("password", { flow: "signUp" | "signIn", email, password })`.
   * - Codes: `flow: "reset"` with `email`, then `"reset-verification"` with `email, code, newPassword`;
   *   `"email-verification"` with `email, code, password` (the one signed up with) after signing up with verifyEmail.
   * - OAuth: `signIn("github")` sends the browser to the provider and back to this page
   *   (or `redirectTo`); the client then finishes signing in on its own.
   */
  async signIn(provider: string, params: Record<string, unknown> = {}): Promise<{ signingIn: boolean; redirect?: string }> {
    const { redirectTo, ...rest } = params;
    // A sign-in code works only with the challenge its request was answered with, so remember it.
    const codeFor = `${provider}|${typeof rest.email === "string" ? rest.email.trim().toLowerCase() : ""}`;
    if (rest.flow === "verify" && rest.challenge === undefined && this.codeChallenges.has(codeFor)) rest.challenge = this.codeChallenges.get(codeFor);
    const verifier = randomString();
    // OAuth binds the sign-in to this browser with a verifier; WebCrypto needs a secure context.
    const challenge = globalThis.crypto?.subtle ? await sha256(verifier) : undefined;
    const res = await this.authRequest("signin", { provider, params: rest, redirectTo: redirectTo ?? browserLocation?.href, challenge });
    if (res.redirect) {
      this.writeStorage(`${this.storageKey}:verifier`, verifier);
      (globalThis as { location?: { assign(url: string): void } }).location?.assign(res.redirect);
      return { signingIn: false, redirect: res.redirect };
    }
    if (!res.token) {
      if (res.challenge) this.codeChallenges.set(codeFor, res.challenge);
      return { signingIn: false }; // a code was emailed
    }
    this.codeChallenges.delete(codeFor);
    this.useSession(res.token);
    return { signingIn: true };
  }

  /** Ends the built-in session on the server and signs this client out. */
  async signOut(): Promise<void> {
    const token = this.sessionToken;
    this.forgetSession();
    this.setAuth(null);
    this.updateAuth({ isLoading: false, isAuthenticated: false, error: null });
    if (token) await this.authRequest("signout", {}, token).catch(() => {});
  }

  private useSession(token: string) {
    this.sessionToken = token;
    this.writeStorage(this.storageKey, token);
    if (!this._authState.isAuthenticated) this.updateAuth({ isLoading: true, error: null });
    this.setAuth(this.sessionFetcher);
  }

  private forgetSession() {
    this.forgetPages();
    this.sessionToken = null;
    this.removeStorage(this.storageKey);
  }

  /** Finishes an OAuth sign-in when the provider sends the browser back with ?onebase_code=… */
  private async completeRedirect() {
    if (!browserLocation) return;
    const url = new URL(browserLocation.href);
    const code = url.searchParams.get("onebase_code");
    const error = url.searchParams.get("auth_error");
    if (!code && !error) return;
    url.searchParams.delete("onebase_code");
    url.searchParams.delete("auth_error");
    (globalThis as { history?: { replaceState(data: unknown, unused: string, url: string): void } }).history?.replaceState(null, "", url.toString());
    if (!code) return this.updateAuth({ error });
    this.exchanging = true;
    this.updateAuth({ isLoading: true, error: null });
    try {
      const verifier = this.readStorage(`${this.storageKey}:verifier`);
      this.removeStorage(`${this.storageKey}:verifier`);
      this.useSession((await this.authRequest("signin", { code, verifier })).token);
    } catch (err) {
      this.updateAuth({ isLoading: false, isAuthenticated: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.exchanging = false;
    }
  }

  /**
   * MCP: approve agents and manage their access, as the signed-in user. For the consent page that
   * defineMcp({ consentUrl }) points to, and a "Connected agents" settings page.
   */
  readonly mcp = {
    /** What the agent asking at `<consentUrl>?request=<id>` wants: its name, where it returns to, and the scopes. */
    request: (id: string): Promise<McpRequest> => this.mcpRequest("GET", `request?id=${encodeURIComponent(id)}`),
    /**
     * The user's answer. Send the browser to the returned `redirect` afterwards: it takes the agent
     * its code (or the refusal). `scopes` narrows what's granted to some of those requested.
     */
    authorize: (args: { request: string; approve: boolean; scopes?: string[] }): Promise<{ redirect: string }> => this.mcpRequest("POST", "authorize", args),
    /** The user's connected agents and API keys. */
    connections: async (): Promise<McpConnection[]> => (await this.mcpRequest<{ connections: McpConnection[] }>("GET", "connections")).connections,
    /** Disconnects an agent or deletes an API key; its tokens stop working at once. */
    revoke: (id: string): Promise<{ removed: boolean }> => this.mcpRequest("POST", "connections/revoke", { id }),
    /** A key for agents set up by hand (Authorization: Bearer <key>). It's shown only this once. */
    createKey: (args: { name: string; scopes?: string[] }): Promise<{ id: string; key: string; name: string; scopes: string[] }> =>
      this.mcpRequest("POST", "keys", args),
  };

  /**
   * Device pairing, on the page where a signed-in user approves a device by its code
   * (auth.config.ts's or defineMcp's deviceUrl, opened as `?code=WDJB-MJHT`).
   */
  readonly device = {
    /** What's asking: `kind` "session" (a device signing in) or "mcp" (an AI agent), the name it gave, and the scopes. */
    request: (code: string): Promise<DeviceRequest> => this.signedInRequest("GET", `/api/auth/device/request?code=${encodeURIComponent(code)}`),
    /** The user's answer. The device finds out on its next poll. */
    approve: (args: { code: string; approve: boolean; scopes?: string[] }): Promise<{ ok: true }> =>
      this.signedInRequest("POST", "/api/auth/device/approve", args),
  };

  /**
   * Signs this client in through another device, for TVs, CLIs and anything without a sign-in
   * page: `onCode` gets a short code and a URL to show the user, and the promise resolves once they
   * approve it there (on a device where they're signed in). Needs deviceUrl in auth.config.ts.
   */
  async signInWithDevice(opts: {
    name?: string;
    onCode: (code: { userCode: string; verificationUri: string; verificationUriComplete: string; expiresIn: number }) => void;
    signal?: AbortSignal;
  }): Promise<{ userId: string }> {
    const start = await this.authRequest("device/start", { name: opts.name });
    opts.onCode({ userCode: start.userCode, verificationUri: start.verificationUri, verificationUriComplete: start.verificationUriComplete, expiresIn: start.expiresIn });
    let interval = Number(start.interval) || 5;
    for (;;) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, interval * 1000);
        opts.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(opts.signal!.reason ?? new Error("Aborted"))), { once: true });
      });
      const res = await this.authRequest("device/poll", { deviceCode: start.deviceCode });
      if (res.status === "approved") {
        this.useSession(res.token);
        return { userId: res.userId };
      }
      if (res.status === "slow_down") interval = Number(res.interval) || interval + 5;
      else if (res.status === "denied") throw new Error("The sign-in was declined.");
      else if (res.status === "expired") throw new Error("The code expired before it was approved. Start again.");
    }
  }

  private mcpRequest<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return this.signedInRequest(method, `/api/mcp/${path}`, body);
  }

  /** An HTTP call as the signed-in user. */
  private async signedInRequest<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const token = await this.fetchToken?.();
    const res = await fetch(`${this.httpUrl}${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; error_description?: string };
    if (!res.ok) throw new Error(data.error_description ?? data.error ?? `Request failed (HTTP ${res.status}).`);
    return data as T;
  }

  private async authRequest(path: string, body: unknown, token?: string): Promise<any> {
    const res = await fetch(`${this.httpUrl}/api/auth/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; errorMessage?: string };
    if (!res.ok) throw new Error(data.error ?? data.errorMessage ?? `Sign-in failed (HTTP ${res.status}).`);
    return data;
  }

  private readStorage(key: string): string | null {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private writeStorage(key: string, value: string) {
    try {
      if (this.storage) this.writeAhead(this.storage, key, value);
    } catch {}
  }

  /** Writes what can't be fetched again (the session, queued mutations): in full storage, the oldest cached results make room. */
  private writeAhead(storage: AuthStorage, key: string, value: string) {
    let oldest: string[] | undefined;
    for (;;) {
      try {
        return storage.setItem(key, value);
      } catch (err) {
        const at = (k: string) => this.cache.get(k.slice(this.cacheKey.length + 1))?.at ?? 0;
        oldest ??= this.cachedKeys().sort((a, b) => at(a) - at(b));
        if (!oldest.length) throw err;
        this.offline!.storage.removeItem(oldest.shift()!);
      }
    }
  }

  private removeStorage(key: string) {
    try {
      this.storage?.removeItem(key);
    } catch {}
  }

  // ---- Offline: cached query results and queued mutations ----

  /** Restores the cache and queued mutations written by an earlier session, if any. */
  private loadOfflineState() {
    if (!this.offline) return;
    try {
      const saved = JSON.parse(this.offline.storage.getItem(this.cacheKey) ?? "{}") as {
        subject?: string | null;
        entries?: Record<string, { value: unknown; at: number }>;
      };
      this.cacheSubject = saved.subject ?? null;
      this.cache = new Map(Object.entries(saved.entries ?? {}));
      this.loadCached(saved.subject);
    } catch {}
    try {
      const queued = JSON.parse(this.offline.storage.getItem(this.outboxKey) ?? "[]") as OutboxEntry[];
      for (const entry of queued) {
        // Nobody is waiting for these (the caller's page is gone): results are reported, not returned.
        entry.ref = {};
        const requestId = this.nextId++;
        this.pending.set(requestId, {
          resolve: () => {},
          reject: (e) => console.warn(`onebase: a queued ${entry.path} mutation failed: ${e.message}`),
          message: JSON.stringify({ type: "call", requestId, kind: "mutation", path: entry.path, args: entry.args ?? {} }),
          sent: false,
          outbox: entry.ref,
          restored: true,
        });
        this.outbox.push(entry);
      }
    } catch {}
  }

  /**
   * The keys of the cached results, in storage that can list them. Each holds one query's result and
   * whose it is, so it's right on its own, whenever the page closes and whatever other tabs write.
   * `cacheKey` itself then only says whose cache it is, the way versions with everything in that one
   * key read it. No URL has a space in it, so none of these is another server's.
   */
  private cachedKeys(): string[] {
    const storage = this.offline?.storage;
    const keys: string[] = [];
    if (!storage || !isKeyed(storage)) return keys;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(`${this.cacheKey} `)) keys.push(key);
    }
    return keys;
  }

  /** Reads the results with a key of their own, and removes those of another user or over the limit. */
  private loadCached(owner: string | null | undefined) {
    const { storage, maxCached } = this.offline!;
    const keys = this.cachedKeys();
    for (const key of keys) {
      try {
        const { subject, at, value } = JSON.parse(storage.getItem(key)!) as { subject: string | null; at: number; value: unknown };
        const query = key.slice(this.cacheKey.length + 1);
        // One that's there already is newer: an older version ran after this was written.
        if (subject === owner && !this.cache.has(query)) this.cache.set(query, { value, at });
      } catch {}
    }
    this.keepNewest(maxCached);
    for (const key of keys) if (!this.cache.has(key.slice(this.cacheKey.length + 1))) storage.removeItem(key);
  }

  private keepNewest(count: number) {
    this.cache = new Map([...this.cache.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, count));
  }

  /** The newest results are cached (debounced) so a later session can show them while offline. */
  private cacheResult(key: string, value: unknown) {
    if (!this.offline || !this.ownerKnown) return;
    this.cache.set(key, { value, at: Date.now() });
    this.cacheChanged.add(key);
    if (this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      this.flushCache();
    }, 300);
  }

  /** Writes the cache to storage, keeping only the newest results. */
  private flushCache() {
    if (!this.offline) return;
    const { storage, maxCached } = this.offline;
    const before = this.cache;
    this.keepNewest(maxCached);
    const subject = this.authSubject ?? this.cacheSubject ?? null;
    if (!isKeyed(storage)) return this.writeOfflineStorage(this.cacheKey, { subject, entries: Object.fromEntries(this.cache) });
    try {
      // Not what this client left there: an older version's cache, or another tab's user. This one replaces it.
      if (storage.getItem(this.cacheKey) !== JSON.stringify({ subject, entries: {} })) {
        this.clearCached(subject);
        for (const key of this.cache.keys()) this.cacheChanged.add(key);
      }
      for (const key of before.keys()) if (!this.cache.has(key)) storage.removeItem(`${this.cacheKey} ${key}`);
    } catch (err) {
      return console.warn("onebase: writing offline state failed; continuing without it.", err);
    }
    let failed: unknown;
    for (const key of this.cacheChanged) {
      const result = this.cache.get(key);
      try {
        if (result) storage.setItem(`${this.cacheKey} ${key}`, JSON.stringify({ subject, ...result }));
        this.cacheChanged.delete(key);
      } catch (err) {
        failed = err; // full, say: the result written before stays, and this one is tried again with the next
      }
    }
    if (failed) console.warn("onebase: writing offline state failed; continuing without it.", failed);
  }

  /** Empties the stored cache, for `subject` from here on. */
  private clearCached(subject: string | null) {
    for (const key of this.cachedKeys()) this.offline!.storage.removeItem(key);
    this.offline!.storage.setItem(this.cacheKey, JSON.stringify({ subject, entries: {} }));
  }

  /** The cache belongs to whoever is signed in; a different user starts empty. */
  private authAnswered(subject: string | null) {
    this.authSubject = subject;
    this.authConfirmed = true;
    this.ownerKnown = true;
    if (!this.offline) return;
    if (this.cacheSubject === undefined) this.cacheSubject = subject;
    else if (this.cacheSubject !== subject) {
      this.cache.clear();
      this.cacheChanged.clear();
      this.cacheSubject = subject;
      try {
        this.clearCached(subject);
      } catch (err) {
        console.warn("onebase: writing offline state failed; continuing without it.", err);
      }
    }
  }

  /** Cached results held for the auth answer: shown if it's the same user, dropped otherwise. */
  private releaseHydrations(subject: string | null) {
    for (const sub of this.subs.values()) {
      const held = sub.pendingHydration;
      if (!held) continue;
      sub.pendingHydration = undefined;
      if (held.subject !== subject) continue;
      sub.server = { ok: true, value: held.value };
      sub.last = sub.server;
      for (const l of sub.listeners) l(sub.last!);
    }
  }

  /**
   * The server confirmed who is asking: queued mutations made by that user (or by nobody known
   * yet) are sent in order; ones made by someone else are dropped, never sent as this user.
   */
  private releaseOutbox(subject: string | null) {
    if (!this.offline) return;
    let changed = false;
    for (const [requestId, p] of [...this.pending]) {
      const entry = p.outbox ? this.outbox.find((e) => e.ref === p.outbox) : undefined;
      if (!entry || p.sent) continue;
      if (entry.subject === undefined) {
        entry.subject = subject;
        changed = true;
      } else if (entry.subject !== subject) {
        this.pending.delete(requestId);
        this.outbox.splice(this.outbox.indexOf(entry), 1);
        changed = true;
        const error = new Error("Dropped: queued by a different user than the one now signed in.");
        if (p.restored) console.warn(`onebase: a queued ${entry.path} mutation was dropped: ${error.message}`);
        else p.reject(error);
        continue;
      }
      if (this.ws?.readyState === 1) {
        this.ws.send(p.message);
        p.sent = true;
      }
    }
    if (changed) this.writeOfflineStorage(this.outboxKey, this.outbox);
  }

  private dropHydrations() {
    for (const sub of this.subs.values()) sub.pendingHydration = undefined;
  }

  /** Mutations still queued (made while disconnected, not yet answered by the server). */
  get queuedMutations(): number {
    return this.outbox.length;
  }

  /** Drops every queued mutation, rejecting the promises returned when they were made. */
  clearQueuedMutations() {
    for (const entry of this.outbox) {
      for (const [requestId, p] of this.pending) {
        if (p.outbox !== entry.ref) continue;
        this.pending.delete(requestId);
        if (!p.restored) p.reject(new Error("Dropped: cleared while queued."));
      }
    }
    this.outbox = [];
    this.writeOfflineStorage(this.outboxKey, this.outbox);
  }

  /** A queued mutation is settled (answered, or lost with the connection): forget it. */
  private outboxDone(ref: object, error?: Error) {
    const at = this.outbox.findIndex((e) => e.ref === ref);
    if (at < 0) return;
    this.outbox.splice(at, 1);
    this.writeOfflineStorage(this.outboxKey, this.outbox);
    if (error) console.warn(`onebase: a queued mutation was lost with the connection; it may or may not have run.`);
  }

  private writeOfflineStorage(key: string, value: unknown) {
    if (!this.offline) return;
    try {
      this.writeAhead(this.offline.storage, key, JSON.stringify(value));
    } catch (err) {
      console.warn("onebase: writing offline state failed; continuing without it.", err);
    }
  }

  /**
   * Applies query updates and call results in one step. The server sends a mutation's result
   * together with the updates that reflect it, so its optimistic update is dropped exactly when
   * the real data arrives. `text` is the message, when it is one update.
   */
  private apply(updates: unknown[], results: unknown[], text?: string) {
    const settled: [Pending, any][] = [];
    for (const r of results) {
      if (!isRecord(r)) continue;
      const p = this.pending.get(r.requestId as number);
      if (!p) continue;
      this.pending.delete(r.requestId as number);
      settled.push([p, r]);
    }
    // Every call taken off `pending` above is settled below, even if applying the updates or a
    // listener throws: otherwise its promise would never resolve or reject.
    try {
      const finished = settled.map(([p]) => p.layer).filter((l): l is Layer => Boolean(l));
      if (finished.length) this.layers = this.layers.filter((l) => !finished.includes(l));
      const changed = new Set<Sub>();
      for (const u of updates) {
        if (!isRecord(u)) continue;
        const sub = this.subsById.get(u.id as number);
        if (!sub) continue;
        const result = this.serverResult(sub, u, text);
        if (!result) continue;
        if (this.quiet) {
          this.quiet.set(sub, result);
          continue;
        }
        if (result.ok) this.cacheResult(sub.key, result.value);
        this.earlier.delete(result); // the same as before, and now this user's for sure
        if (result === sub.server) continue;
        // The WebSocket's first result, after the one over HTTP: most often the same, and shown already.
        const again = sub.overHttp && result.ok && sub.server?.ok && sameJson(result.value, sub.server.value);
        sub.overHttp = false;
        if (again) {
          this.earlier.delete(sub.server!);
          continue;
        }
        sub.server = result;
        changed.add(sub);
      }
      if (this.layers.length || finished.length) {
        this.applyLayers();
      } else {
        for (const sub of changed) {
          sub.last = sub.server;
          for (const l of sub.listeners) l(sub.last);
        }
      }
    } finally {
      for (const [p, r] of settled) {
        try {
          if (p.outbox) this.outboxDone(p.outbox);
        } finally {
          if (r.ok) p.resolve(r.value);
          else p.reject(toError(r));
        }
      }
    }
  }

  /**
   * A query's result after an update, which has all of it or, since this client asks for that, only
   * what changed: `sub.server` itself if nothing did. Null when the update starts from a result this
   * client doesn't have: it goes on showing the one it has, and asks for whole results, for every query.
   */
  private serverResult(sub: Sub, u: Record<string, any>, message?: string): QueryResult | null {
    if (!u.ok) {
      sub.base = null;
      return { ok: false, error: toError(u as any) };
    }
    const last = sub.base;
    let value = u.value;
    let text: string | null = null;
    if (u.same !== undefined || u.delta !== undefined) {
      text = this.newText(last, u);
      if (text === null) {
        sub.base = null;
        if (this.whole) return null; // asked already
        console.warn(`onebase: an update of ${sub.path} didn't fit the result this client has; asking for whole results from now on.`);
        this.whole = true;
        for (const s of this.subs.values()) if (s.sent) this.sendSub(s);
        return null;
      }
      value = JSON.parse(text);
    } else if (typeof u.tag === "string" && !this.whole) {
      // In a message of its own, the value's text is all that follows its name.
      text = message ? message.slice(message.indexOf('"value":') + 8, -1) : JSON.stringify(value);
    }
    let result: QueryResult = { ok: true, value };
    // Parts are taken from the last result only if it still is what the server sent. If the app
    // changed it in place, even to what the server says now, everything is new, so everything updates.
    if (text !== null && last?.result.ok && last.result === sub.server && isStill(last.result.value, last.text)) {
      const kept = reuse(last.result.value, value);
      result = Object.is(kept, last.result.value) ? last.result : { ok: true, value: kept };
    }
    sub.base = text === null ? null : { tag: u.tag ?? u.same, text, result };
    return result;
  }

  /** The JSON of the result a delta (or "same") leads to; null if it isn't about the result this client has. */
  private newText(base: Sub["base"], u: Record<string, any>): string | null {
    if (!base || base.tag !== (u.same ?? u.from)) return null;
    if (u.same !== undefined) return base.text;
    if (!Array.isArray(u.delta)) return null;
    const text = edited(base.text, u.delta);
    return checksum(text) === u.check ? text : null;
  }

  /** Sets a token (or a function returning one) sent with every request; re-runs subscriptions as that user. */
  setAuth(token: string | TokenFetcher | null) {
    this.endKept();
    if (token === null) this.forgetPages();
    else this.endEarly();
    if (token !== null || this.fetchToken) this.endFirst(); // someone else than who it's for
    this.fetchToken = token === null ? null : typeof token === "function" ? token : () => token;
    this.refusedToken = null;
    this.lastSubject = undefined;
    this.renewTries = 0;
    clearTimeout(this.renewTimer);
    this.authSubject = undefined; // unknown until the server answers for this token
    // From here on, not only once the token is there: "signed out" would show a sign-in form meanwhile.
    if (token !== null && !this._authState.isAuthenticated) this.updateAuth({ isLoading: true });
    // Not connected yet: the next connection authenticates first anyway.
    if (this.ws?.readyState === 1) void this.authenticate();
    else if (this.ws) this.fetchAhead();
  }

  clearAuth() {
    this.setAuth(null);
  }

  /** What the last applyLayers() started from, and what came out. Null when no update is in flight. */
  private applied: { subs: Sub[]; server: (QueryResult | null)[]; layers: Layer[]; overrides: Map<Sub, QueryResult | null> } | null = null;

  /**
   * Recomputes what callers see: server results with every pending optimistic update applied, in
   * order. A new update goes on top of the ones before it. Those run again only when something
   * they could have read has changed: the subscriptions, a server result, or an update before them.
   */
  private applyLayers() {
    const subs = [...this.subs.values()];
    const server = subs.map((sub) => sub.server);
    const before = this.applied;
    const done = before?.layers.length ?? 0;
    const onTop = before !== null && sameItems(before.subs, subs) && sameItems(before.server, server) && sameItems(before.layers, this.layers.slice(0, done));
    const overrides = new Map(onTop ? before.overrides : undefined);
    this.applied = this.layers.length ? { subs, server, layers: [...this.layers], overrides } : null;
    const current = (sub: Sub | undefined) => (sub ? (overrides.has(sub) ? overrides.get(sub)! : sub.server) : null);
    const find = (query: FunctionLike, args: unknown) => this.subs.get(subKey(getFunctionName(query), args));
    const store: OptimisticLocalStore = {
      getQuery: (query: FunctionLike, ...args: unknown[]) => {
        const r = current(find(query, args[0]));
        return r?.ok ? (r.value as any) : undefined;
      },
      getAllQueries: (query: FunctionLike) => {
        const path = getFunctionName(query);
        return [...this.subs.values()]
          .filter((s) => s.path === path)
          .map((s) => {
            const r = current(s);
            return { args: s.args as any, value: r?.ok ? (r.value as any) : undefined };
          });
      },
      setQuery: (query: FunctionLike, args: unknown, value: unknown) => {
        const sub = find(query, args);
        if (sub) overrides.set(sub, value === undefined ? null : { ok: true, value });
      },
    };
    for (const layer of onTop ? this.layers.slice(done) : this.layers) {
      try {
        layer.update(store, layer.args);
      } catch (err) {
        console.error("onebase: an optimistic update threw; ignoring it.", err);
      }
    }
    for (const sub of this.subs.values()) {
      const next = current(sub);
      if (next === sub.last) continue;
      // An optimistic value the server has confirmed: keep the object, skip the re-render.
      if (next?.ok && sub.last?.ok && sameJson(next.value, sub.last.value)) continue;
      sub.last = next;
      for (const l of sub.listeners) l(next);
    }
  }

  /** Subscribes to a query; the callback runs with every new result. Returns an unsubscribe function. */
  onUpdate<Q extends FunctionReference<"query">>(
    query: Q | string,
    args: FunctionArgs<Q> | Record<string, unknown>,
    onResult: (value: FunctionReturnType<Q>) => void,
    onError?: (error: Error) => void,
  ): () => void {
    const listener: Listener = (r) => (r.ok ? onResult(r.value as any) : onError ? onError(r.error) : console.error(r.error));
    return this.subscribe(query, args, listener);
  }

  /** Low-level subscription shared by identical (query, args) pairs. */
  subscribe(query: FunctionLike, args: unknown, listener: Listener): () => void {
    return this.watch(query, args, (r) => r && listener(r));
  }

  /** Like subscribe(), but also called with null when an optimistic update shows the query as loading. */
  watch(query: FunctionLike, args: unknown, listener: Watcher): () => void {
    const key = subKey(getFunctionName(query), args);
    const stop = this.listen(query, args, listener);
    this.early.get(key)?.(); // in use now
    this.opening?.used.set(key, this.subs.get(key)!);
    return stop;
  }

  private listen(query: FunctionLike, args: unknown, listener: Watcher): () => void {
    const path = getFunctionName(query);
    const key = subKey(path, args);
    let sub = this.subs.get(key);
    if (!sub) {
      sub = { id: this.nextId++, key, path, args: args ?? {}, sent: false, since: Date.now(), listeners: new Set(), server: null, last: null };
      this.subs.set(key, sub);
      this.subsById.set(sub.id, sub);
      // Offline: the newest cached result shows immediately, then the server's answer replaces it.
      // With a token configured it's held back until the server confirms the same user is asking.
      const cached = this.cache.get(key);
      if (cached) {
        // A cache that belongs to a user is never shown to anyone else, signed out included.
        if (this.fetchToken || this.cacheSubject != null) sub.pendingHydration = { value: cached.value, subject: this.cacheSubject ?? null };
        else {
          sub.server = { ok: true, value: cached.value };
          sub.last = sub.server;
        }
      }
      if (this.ready) {
        this.sendSub(sub);
      } else if (this.first) this.first.timer ??= setTimeout(() => this.askFirst(), 0); // with the others of this moment
    }
    sub.listeners.add(listener);
    const s = sub;
    // Deliver a cached result asynchronously so callers can hold the unsubscribe function first.
    if (s.last) queueMicrotask(() => s.listeners.has(listener) && s.last && listener(s.last));
    this.kept.get(key)?.end(); // in use again
    return () => {
      s.listeners.delete(listener);
      if (s.listeners.size === 0) {
        this.subs.delete(key);
        this.subsById.delete(s.id);
        if (s.sent) this.raw({ type: "unsub", id: s.id });
      }
    };
  }

  /**
   * For the React hooks, just before a component stops using a query: keeps it live a little longer
   * (`keepQueriesMs`), by watching it in the component's place. Returns a function that ends this
   * early; so does anything that uses the query again. Does nothing for a query that is loading or
   * failed, or while the connection or who is asking is in doubt: those end with the component.
   */
  keep(query: FunctionLike, args: unknown): () => void {
    const key = subKey(getFunctionName(query), args);
    const sub = this.subs.get(key);
    const no = () => {};
    if (!(this.keepMs > 0) || !this.ready || this.ws?.readyState !== 1 || this.authAcks > 0) return no;
    if (!sub?.server?.ok || this.earlier.has(sub.server) || Date.now() - sub.since < KEEP.openedMs) return no;
    if (sub.listeners.size > 1) return no; // the last one to leave keeps it
    const size = roughSize(sub.server.value, KEEP.size);
    if (size > KEEP.size) return no;
    let told = 0; // the result it has now comes first
    const stop = this.listen(query, args, (r) => {
      if ((r && !r.ok) || ++told > KEEP.changes + 1) end();
    });
    const end = () => {
      if (this.kept.get(key) !== entry) return; // ended, and perhaps kept again since
      this.kept.delete(key);
      clearTimeout(timer);
      stop();
    };
    const timer = setTimeout(end, this.keepMs);
    const entry = { size, end };
    this.kept.set(key, entry);
    let total = 0;
    for (const k of this.kept.values()) total += k.size;
    for (const k of this.kept.values()) {
      if (this.kept.size <= KEEP.count && total <= KEEP.size) break;
      total -= k.size;
      k.end();
    }
    return end;
  }

  private endKept() {
    for (const { end } of this.kept.values()) end();
  }

  /** Latest known result for a subscribed query, if any. */
  localQueryResult(query: FunctionLike, args: unknown): QueryResult | null {
    return this.subs.get(subKey(getFunctionName(query), args))?.last ?? null;
  }

  private call(kind: "query" | "mutation" | "action", fn: FunctionLike, args: unknown, layer?: Layer): Promise<any> {
    const requestId = this.nextId++;
    const path = getFunctionName(fn);
    const message = JSON.stringify({ type: "call", requestId, kind, path, args: args ?? {} });
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject, message, sent: false, layer };
      // Offline: mutations persist until the server answers, so a disconnect (or a reload while
      // disconnected) doesn't lose them. They're sent in the order they were made.
      if (kind === "mutation" && this.offline) {
        const entry: OutboxEntry = { path, args: args ?? {}, subject: this.authSubject, ref: {} };
        p.outbox = entry.ref;
        this.outbox.push(entry);
        this.writeOfflineStorage(this.outboxKey, this.outbox);
      }
      this.pending.set(requestId, p);
      if (this.ready && this.ws?.readyState === 1 && (!p.outbox || this.authConfirmed)) {
        this.ws.send(message);
        p.sent = true;
      }
    });
  }

  query<Q extends FunctionReference<"query">>(query: Q | string, ...args: OptionalRestArgs<Q>): Promise<FunctionReturnType<Q>> {
    return this.call("query", query, args[0]);
  }

  /** Runs a mutation. With `optimisticUpdate`, subscribed queries show its expected effect until it finishes. */
  mutation<M extends FunctionReference<"mutation">>(
    mutation: M | string,
    ...argsAndOptions: ArgsAndOptions<M, MutationOptions<FunctionArgs<M>>>
  ): Promise<FunctionReturnType<M>> {
    const [args, options] = argsAndOptions;
    if (!options?.optimisticUpdate) return this.call("mutation", mutation, args);
    const layer: Layer = { update: options.optimisticUpdate, args: args ?? {} };
    this.layers.push(layer);
    this.applyLayers();
    return this.call("mutation", mutation, args, layer);
  }

  action<A extends FunctionReference<"action">>(action: A | string, ...args: OptionalRestArgs<A>): Promise<FunctionReturnType<A>> {
    return this.call("action", action, args[0]);
  }

  close() {
    this.closed = true;
    this.authRun++; // a token still being fetched is dropped, whatever the socket says of itself
    this.endFirst();
    this.endKept();
    this.endEarly();
    clearTimeout(this.learnTimer);
    clearTimeout(this.silenceTimer);
    clearTimeout(this.renewTimer);
    browserEvents.removeEventListener?.("online", this.onOnline);
    browserEvents.document?.removeEventListener?.("visibilitychange", this.onVisible);
    if (this.cacheTimer) {
      clearTimeout(this.cacheTimer);
      this.cacheTimer = null;
    }
    this.flushCache();
    this.ws?.close();
  }
}

/** Stateless client for scripts and server-side code: plain HTTP, no subscriptions. */
export class OnebaseHttpClient {
  private token: string | null = null;
  constructor(private readonly address: string) {}

  setAuth(token: string | null) {
    this.token = token;
  }

  private async call(kind: string, fn: FunctionLike, args: unknown) {
    const res = await fetch(`${this.address.replace(/\/$/, "")}/api/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify({ path: getFunctionName(fn), args: args ?? {} }),
    });
    const body = (await res.json()) as any;
    if (body.status === "success") return body.value;
    throw toError({ error: body.errorMessage, data: body.errorData });
  }

  query<Q extends FunctionReference<"query">>(query: Q | string, ...args: OptionalRestArgs<Q>): Promise<FunctionReturnType<Q>> {
    return this.call("query", query, args[0]);
  }
  mutation<M extends FunctionReference<"mutation">>(mutation: M | string, ...args: OptionalRestArgs<M>): Promise<FunctionReturnType<M>> {
    return this.call("mutation", mutation, args[0]);
  }
  action<A extends FunctionReference<"action">>(action: A | string, ...args: OptionalRestArgs<A>): Promise<FunctionReturnType<A>> {
    return this.call("action", action, args[0]);
  }
}

/** Aliases so code written for Convex ports by changing the import path. */
export { OnebaseClient as ConvexClient, OnebaseHttpClient as ConvexHttpClient };

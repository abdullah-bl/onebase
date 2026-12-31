import type { Server, ServerWebSocket } from "bun";
import type { UserIdentity } from "../server";
import { isPlainObject } from "../values";
import { AuthError } from "./auth";
import { TokenRejected } from "./jwt";
import { LiveResult, Sent } from "./delta";
import type { Anonymous } from "./mcp";
import { memoryGauge, type MemoryUse } from "./memory";
import { formatBytes } from "./limits";
import type { Runtime } from "./runtime";
import { serveStatic, type StaticFile } from "./static";
import { stableStringify, SubscriptionManager } from "./sync";

export type AssetResolver = (pathname: string, req: Request) => Promise<Response | null> | Response | null;

export type ServeOptions = {
  runtime: Runtime;
  port?: number;
  hostname?: string;
  /** Serves the frontend (static files). */
  assets?: AssetResolver | null;
  /** Browser client served at /_onebase/client.js. */
  clientBundle?: string;
  /** Origins allowed to call the API from a browser (default: any). */
  cors?: string[] | null;
  /** Per-IP limit on function calls, subscriptions and uploads. */
  rateLimit?: RateLimit | null;
  /**
   * Take the client IP from X-Forwarded-For (behind a reverse proxy). `true` or a number: how many
   * proxies in front of the server append to X-Forwarded-For (default 1). See forwardedClient.
   */
  trustProxy?: boolean | number;
  /** Handles /_admin requests (the dashboard). */
  admin?: ((req: Request, url: URL, client: string) => Promise<Response> | Response) | null;
  /**
   * Serve /_admin only for requests to this host name (with or without a port), so the dashboard,
   * which holds the admin key, doesn't share an origin with the app's own pages.
   */
  adminHost?: string;
  /** How often open connections re-check their auth token, in ms (default 60s; 0 disables). */
  sessionRecheckMs?: number;
  /** The longest a request to /api/first may take (default 10,000 ms; 0: there's no /api/first). */
  firstMs?: number;
  /** Memory in use against its limit (default: the container's or service's own limit; null: don't look). */
  memoryUse?: (() => MemoryUse | null) | null;
  /** Largest request body, in bytes: uploads and everything else (default DEFAULT_MAX_BODY_BYTES, 1 GB). */
  maxBodyBytes?: number;
};

/**
 * The client address from an X-Forwarded-For value, given how many proxies in front of the server
 * append to it (`hops`). Proxies append the address they got the request from, so the entries a
 * client sent itself come first: the client is the `hops`-th entry from the right, never the
 * leftmost (which is whatever the client wrote). A header with fewer entries than hops gives the
 * leftmost one, as a proxy that overwrites the header leaves a single entry.
 */
export function forwardedClient(header: string | null | undefined, hops = 1): string | null {
  const entries = (header ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (!entries.length) return null;
  return entries[Math.max(0, entries.length - Math.max(1, hops))]!;
}

/**
 * The key a client's address is counted under. An IPv6 user usually controls a whole /64 (and can
 * pick any address in it), so IPv6 addresses count per /64; IPv4-mapped IPv6 addresses count as the
 * IPv4 address. Anything that doesn't parse as IPv6 (IPv4, "unknown") is used as is.
 */
export function networkKey(address: string): string {
  let ip = address.trim().toLowerCase();
  if (ip.startsWith("[")) ip = ip.slice(1, ip.indexOf("]") > 0 ? ip.indexOf("]") : undefined);
  ip = ip.replace(/%.*$/, ""); // zone id
  if (!ip.includes(":")) return address.trim();
  const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1]!;
  const halves = ip.split("::");
  if (halves.length > 2) return address.trim();
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  // An embedded IPv4 tail takes two groups.
  if (tail.length && tail[tail.length - 1]!.includes(".")) tail.splice(tail.length - 1, 1, "0", "0");
  if (head.length && head[head.length - 1]!.includes(".")) head.splice(head.length - 1, 1, "0", "0");
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return address.trim();
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return address.trim();
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** The largest request body (and so upload) a server accepts unless told otherwise: 1 GB. */
export const DEFAULT_MAX_BODY_BYTES = 2 ** 30;
/** POST /api/first (see handleFirst): each limit is far above what a page needs. */
const FIRST = {
  bytes: 64 * 1024,
  queries: 100,
  /** Of one request, running at the same time. */
  queriesAtOnce: 8,
  /** What the client sends at most while a page opens. */
  requestsPerPage: 4,
  /** Being answered at the same time: in all, and for one address, behind which may be a whole office. */
  requests: 200,
  requestsPerIp: 20,
  /** From the request to the last byte of the answer. */
  ms: 10_000,
};
/** How long the WebSocket has to ask for the same without it being counted again, and for how many this is remembered. */
const COUNTED_MS = 15_000;
const MAX_COUNTED = 20_000;

/**
 * How long an upload may go without a byte arriving before the server gives up on it (Bun's
 * default for every request is 10s). Long enough for a stalled mobile network to recover; still
 * bounded, so a client that stops sending can't hold the connection forever.
 */
export const UPLOAD_IDLE_SECONDS = 120;

/** Parses a size like "1gb", "512mb", "100k" or a number of bytes. */
export function parseSize(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb|t|tb)?$/i.exec(text.trim().replace(/_/g, ""));
  const unit = { b: 1, k: 2 ** 10, m: 2 ** 20, g: 2 ** 30, t: 2 ** 40 }[(m?.[2]?.[0] ?? "b").toLowerCase() as "b"];
  const bytes = m ? Math.floor(Number(m[1]) * unit) : NaN;
  if (!(bytes >= 1) || !Number.isSafeInteger(bytes)) throw new Error(`Invalid size "${text}": use e.g. 1gb, 512mb or a number of bytes.`);
  return bytes;
}

/** Thrown while reading a request body that turned out bigger than the limit. */
export class BodyTooLarge extends Error {
  constructor(readonly limit: number) {
    super(`Request body is larger than this server accepts (${describeSize(limit)}; set --max-upload or $ONEBASE_MAX_UPLOAD to change it).`);
  }
}

function describeSize(bytes: number): string {
  for (const [n, unit] of [[2 ** 40, "TB"], [2 ** 30, "GB"], [2 ** 20, "MB"], [2 ** 10, "KB"]] as const) {
    if (bytes >= n) return `${+(bytes / n).toFixed(2)} ${unit}`;
  }
  return `${bytes} bytes`;
}

/** A request whose body is counted as it streams: the one Bun handed over, and whether it went over. */
type Capped = { original: Request; over: boolean };
const cappedRequests = new WeakMap<Request, Capped>();

/**
 * `req` with a body that errors once more than `max` bytes went through, for a body sent without
 * a Content-Length (chunked). Whoever reads it sees a stream error, which `tooLarge` recognizes.
 */
function capBody(req: Request, max: number): Request {
  const state: Capped = { original: req, over: false };
  let size = 0;
  const body = req.body!.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size <= max) return controller.enqueue(chunk);
        state.over = true;
        controller.error(new BodyTooLarge(max));
      },
    }),
  );
  const capped = new Request(req, { body, duplex: "half" } as RequestInit);
  cappedRequests.set(capped, state);
  return capped;
}

/** Whether `err` (from reading `req`'s body) is because the body went over the limit. */
const tooLarge = (req: Request, err: unknown) => err instanceof BodyTooLarge || cappedRequests.get(req)?.over === true;

export type RateLimit = { max: number; windowMs: number };

/** Parses "100/10s", "600/m" or "5000/h". */
export function parseRateLimit(text: string): RateLimit {
  const m = /^(\d+)\/(\d*)(s|m|h)$/.exec(text.trim());
  if (!m || Number(m[1]) < 1) throw new Error(`Invalid rate limit "${text}": use requests/window, e.g. 100/10s or 600/m.`);
  return { max: Number(m[1]), windowMs: Number(m[2] || 1) * { s: 1000, m: 60_000, h: 3_600_000 }[m[3] as "s" | "m" | "h"] };
}

/** Token buckets per client: `max` requests per window, refilled continuously. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private lastSweep = Date.now();

  constructor(readonly limit: RateLimit) {}

  /** Takes one token; returns 0 if allowed, otherwise the milliseconds until a token is free. */
  take(key: string, now = Date.now()): number {
    const { max, windowMs } = this.limit;
    const rate = max / windowMs;
    if (now - this.lastSweep > windowMs * 2) {
      // Buckets that have refilled completely carry no state; drop them to bound memory.
      for (const [k, b] of this.buckets) if (b.tokens + (now - b.at) * rate >= max) this.buckets.delete(k);
      this.lastSweep = now;
    }
    const b = this.buckets.get(key) ?? { tokens: max, at: now };
    b.tokens = Math.min(max, b.tokens + (now - b.at) * rate);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / rate);
  }

  /** The milliseconds until a token is free, 0 if one is, without taking it. */
  peek(key: string, now = Date.now()): number {
    const { max, windowMs } = this.limit;
    const b = this.buckets.get(key);
    const tokens = b ? Math.min(max, b.tokens + ((now - b.at) * max) / windowMs) : max;
    return tokens >= 1 ? 0 : Math.ceil(((1 - tokens) * windowMs) / max);
  }

  describe(): string {
    const { max, windowMs } = this.limit;
    for (const [ms, unit, short] of [[3_600_000, "hour", "h"], [60_000, "minute", "m"], [1000, "second", "s"]] as const) {
      if (windowMs === ms) return `${max} per ${unit}`;
      if (windowMs % ms === 0) return `${max} per ${windowMs / ms}${short}`;
    }
    return `${max} per ${windowMs}ms`;
  }
}

type ClientMessage =
  | { type: "auth"; token: string | null }
  | { type: "sub"; id: number; path: string; args?: unknown; delta?: boolean; have?: string }
  | { type: "unsub"; id: number }
  | { type: "call"; requestId: number; kind: "query" | "mutation" | "action"; path: string; args?: unknown };

type SocketData = {
  ip: string;
  identity: UserIdentity | null;
  /** The token behind that identity, re-checked while the connection stays open. */
  token: string | null;
  /** Settles once every auth message so far has taken effect, in the order they came. Later messages wait for it. */
  ready: Promise<void>;
  /** `failed`: the query couldn't start (unknown function, rate limit), so a deploy retries it. */
  subs: Map<number, { path: string; args: unknown; unsubscribe: () => void; failed?: boolean; sent: Sent | null }>;
  /** This client's mutations that have committed but haven't been answered yet. */
  committed: Set<number>;
  /** Its slow query on a query worker. What it calls next waits for that, so that answers keep the order of the calls. */
  slow: Promise<void> | null;
  /** Query updates and results held back meanwhile, then sent together as one transition. */
  held: { updates: QueryUpdate[]; results: Map<number, unknown> };
};

/** What a connection was sent and what it's known to have read, in bytes since it opened. Counted only under a memory limit. */
type Unread = {
  sent: number;
  read: number;
  /** `sent` at the last ping, which asks how far it has read; 0 before the first. */
  asked: number;
  /** Whether it ever answered one. Nothing is held back from a client that doesn't. */
  answers: boolean;
};

/**
 * A live query's new result, on its way to one client. It becomes a message only when it's sent:
 * a delta starts from whatever was sent before it. `sent` is null for a client that didn't ask for deltas.
 */
type QueryUpdate = { id: number; update: object; result?: LiveResult; sent: Sent | null; by: object };

/** Live queries one connection may hold. Each one costs memory and a re-run when its data changes. */
const MAX_SUBS_PER_SOCKET = 1000;
/**
 * How far behind a connection may fall in reading what it's sent (Bun's default). The next message
 * after that can't be queued, so the connection is closed.
 */
const MAX_UNREAD_BYTES = 16 * 2 ** 20;
/**
 * Before any of that counts, the system itself takes up to 4 MB per connection, and doesn't give
 * them back at once when the connection is closed: a few hundred phones with a dark screen can fill
 * a small server. Once sockets hold this share of the memory limit, a client gets a new result of a
 * live query only after it has read the last ones.
 */
const SOCKETS_SHARE = 0.25;
/** That share is looked at each time this much of the limit was sent, besides the regular checks. */
const LOOK_AFTER_SHARE = 1 / 16;
/**
 * A client says how far it has read by answering a ping: browsers and WebSocket libraries do that
 * by themselves, in order with the messages. It's asked once after this many bytes, to see whether
 * it answers at all, and then only while sockets hold too much, after each time this many.
 */
const ASK_EVERY = 64 * 2 ** 10;
/** How often memory is looked at while clients are connected. */
const MEMORY_CHECK_MS = 100;
/**
 * What closing one connection can briefly cost. Everyone leaving at once is when a full server
 * dies: 40,000 to 60,000 clients took 90 to 185 MB (about 3 KB each) in load tests.
 */
const CLOSING_BYTES = 4096;
/** New connections are turned away once memory in use, plus what closing them all could take, passes this share of the limit. */
const REFUSE_ABOVE = 0.85;
/** Above this share, clients that aren't keeping up are let go, the ones behind the longest first. */
const DROP_SLOW_ABOVE = 0.75;
/** How long checking one auth message's token may take. Messages after it wait, so it can't be forever. */
const AUTH_CHECK_MS = 30_000;
/** Sign-in attempts per client address, with or without --rate-limit. */
const SIGN_IN_LIMIT: RateLimit = { max: 60, windowMs: 60_000 };
/**
 * What anyone can store through MCP without an account: per client address and from all of them
 * together, with or without --rate-limit.
 */
const ANONYMOUS_LIMITS: Record<Anonymous, { each: RateLimit; total: RateLimit; refused: string }> = {
  // Claude and ChatGPT register from their own servers, once per user who connects, so an address
  // may stand for many users. At 2 KB each, kept for a day, all of them take about 30 MB at most.
  register: { each: { max: 60, windowMs: 3_600_000 }, total: { max: 600, windowMs: 3_600_000 }, refused: "Too many new agents registered." },
  // From the user's browser, on the way to the consent page. At 4 KB each, kept for ten minutes, about 25 MB at most.
  authorize: { each: { max: 60, windowMs: 600_000 }, total: { max: 3000, windowMs: 600_000 }, refused: "Too many attempts to connect an agent." },
};

/**
 * An address on this machine or a private network. Seen as the client's address, it usually means
 * a reverse proxy without --trust-proxy, where every visitor shares it and a limit would lock them all out.
 */
const localAddress = (ip: string) => {
  const v4 = ip.replace(/^::ffff:/i, "");
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(v4) || /^(::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(ip) || ip === "unknown";
};

const CORS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function serve(opts: ServeOptions): Server<SocketData> {
  const { runtime } = opts;
  const subscriptions = new SubscriptionManager(runtime);
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const origins = opts.cors?.length && !opts.cors.includes("*") ? new Set(opts.cors.map((o) => o.replace(/\/$/, ""))) : null;
  const limiter = opts.rateLimit ? new RateLimiter(opts.rateLimit) : null;
  const firstMs = opts.firstMs ?? FIRST.ms;
  /** Requests to /api/first being answered, each by the function that ends it, and how many are from one address. */
  const firsts = { all: new Set<() => void>(), perIp: new Map<string, number>() };
  /** What /api/first has counted toward the rate limit and the page's WebSocket will ask for again: oldest first. */
  const counted = new Map<number | bigint, { at: number; times: number }>();
  const signInLimiter = new RateLimiter(SIGN_IN_LIMIT);
  const anonymousLimiters = Object.fromEntries(
    Object.entries(ANONYMOUS_LIMITS).map(([what, { each, total }]) => [what, { each: new RateLimiter(each), total: new RateLimiter(total) }]),
  ) as Record<Anonymous, { each: RateLimiter; total: RateLimiter }>;
  const adminHost = opts.adminHost?.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase() || null;
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  /** Whether clients that ask for it get what changed in a live query instead of all of it. */
  const deltas = !/^(0|off|false|no)$/i.test(process.env.ONEBASE_LIVE_DELTAS ?? "");

  const originAllowed = (req: Request) => {
    const origin = req.headers.get("Origin");
    return !origins || !origin || origins.has(origin);
  };

  /** CORS headers for this request: any origin, or the request's origin if it's on the list. */
  const cors = (req: Request): Record<string, string> => {
    if (!origins) return { "Access-Control-Allow-Origin": "*", ...CORS_BASE };
    const origin = req.headers.get("Origin");
    return origin && origins.has(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin", ...CORS_BASE } : { Vary: "Origin" };
  };

  // Sign-in answers carry a session token, so "any origin" isn't the default there. Without --cors,
  // only the site itself and pages on this machine may read them; `--cors "*"` opens them up again.
  const anyOrigin = Boolean(opts.cors?.includes("*"));
  const refusedOrigins = new Set<string>();
  const signInOrigin = (origin: string) => {
    try {
      const url = new URL(origin);
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return true;
      return url.origin === new URL(runtime.siteUrl).origin;
    } catch {
      return false;
    }
  };
  /** CORS headers for /api/auth/*. */
  const authCors = (req: Request): Record<string, string> => {
    if (origins || anyOrigin) return cors(req);
    const origin = req.headers.get("Origin");
    if (!origin) return { Vary: "Origin" };
    if (signInOrigin(origin)) return { "Access-Control-Allow-Origin": origin, Vary: "Origin", ...CORS_BASE };
    if (refusedOrigins.size < 100 && !refusedOrigins.has(origin)) {
      refusedOrigins.add(origin);
      runtime.log.warn(`A page on ${origin} called ${new URL(req.url).pathname}, and browsers will block the answer. If that's your frontend, start the server with --cors ${origin}`);
    }
    return { Vary: "Origin" };
  };
  const withHeaders = (res: Response, headers: Record<string, string>) => {
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return res;
  };

  const jsonText = (req: Request, text: string, status = 200, headers: Record<string, string> = {}) =>
    new Response(text, { status, headers: { "Content-Type": "application/json", ...cors(req), ...headers } });

  const json = (req: Request, body: unknown, status = 200, headers: Record<string, string> = {}) =>
    jsonText(req, JSON.stringify(body), status, headers);

  const proxyHops = opts.trustProxy === true ? 1 : typeof opts.trustProxy === "number" && opts.trustProxy > 0 ? Math.floor(opts.trustProxy) : 0;

  /** The client's network, the key for rate limits and sign-in lockouts (an IPv6 /64, see networkKey). */
  const clientIp = (req: Request, server: Server<SocketData>) => {
    if (proxyHops) {
      // On Fly (which sets FLY_APP_NAME) the edge sets Fly-Client-IP itself. Anywhere else
      // Fly-Client-IP is just a header the client chose, so it's ignored.
      const fly = process.env.FLY_APP_NAME ? req.headers.get("Fly-Client-IP")?.trim() : undefined;
      // X-Real-IP only when there's no X-Forwarded-For: a proxy that sets it (nginx) overwrites it.
      const forwarded = fly || forwardedClient(req.headers.get("X-Forwarded-For"), proxyHops) || req.headers.get("X-Real-IP")?.trim();
      if (forwarded) return networkKey(forwarded);
    }
    return networkKey(server.requestIP(cappedRequests.get(req)?.original ?? req)?.address ?? "unknown");
  };

  /** Null if allowed, otherwise the error to send. */
  const limited = (ip: string): { message: string; retryMs: number } | null => {
    const retryMs = limiter?.take(ip) ?? 0;
    if (!retryMs) return null;
    return { message: `Too many requests (limit: ${limiter!.describe()}). Try again in ${Math.ceil(retryMs / 1000)}s.`, retryMs };
  };

  /** Counted now: the next `times` that the same address asks for the same, as the same user, are free. */
  const countNoMore = (times: number, ...what: unknown[]) => {
    if (!limiter) return;
    const key = Bun.hash(JSON.stringify(what));
    const now = Date.now();
    times += counted.get(key)?.times ?? 0;
    counted.delete(key); // to the end
    counted.set(key, { at: now, times });
    for (const [old, { at }] of counted) {
      if (now - at < COUNTED_MS && counted.size <= MAX_COUNTED) break;
      counted.delete(old);
    }
  };
  const countedBefore = (...what: unknown[]): boolean => {
    if (!counted.size) return false;
    const key = Bun.hash(JSON.stringify(what));
    const entry = counted.get(key);
    if (!entry) return false;
    if (!--entry.times) counted.delete(key);
    return Date.now() - entry.at < COUNTED_MS;
  };

  /** The same for what stores a row without an account. One that its address's limit refuses doesn't count toward the total. */
  const storing = (what: Anonymous, ip: string): { message: string; retryMs: number } | null => {
    const { each, total } = anonymousLimiters[what];
    const retryMs = total.peek("") || (localAddress(ip) ? 0 : each.take(ip)) || total.take("");
    if (!retryMs) return null;
    return { message: `${ANONYMOUS_LIMITS[what].refused} Try again in ${Math.ceil(retryMs / 60_000)} min.`, retryMs };
  };

  const identityFromRequest = async (req: Request) => {
    const header = req.headers.get("Authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
    return runtime.identify(token);
  };

  // ---- Clients that can't keep up, and running short of memory ----

  /** Connections with messages still waiting to be sent (or read, when sockets hold too much), the one behind the longest first. */
  const behind = new Set<ServerWebSocket<SocketData>>();
  /** For those, the newest result of each query that changed since, sent once they've caught up. */
  const newest = new Map<ServerWebSocket<SocketData>, Map<number, QueryUpdate>>();
  /** How far each connection has read. Empty without a memory limit. */
  const reading = new Map<ServerWebSocket<SocketData>, Unread>();

  const memoryUse = opts.memoryUse === undefined ? (/^(0|off|false|no)$/i.test(process.env.ONEBASE_MEMORY_GUARD ?? "") ? null : memoryGauge()) : opts.memoryUse;
  let memoryTimer: ReturnType<typeof setInterval> | null = null;
  let refusing = false;
  /** Whether sockets hold so much memory that results wait for clients to read. */
  let socketsFull = false;
  /** Bytes sent since that was last looked at, and how many may be before it's looked at again. */
  let sentSince = 0;
  let lookAfter = 0;
  let memoryLogged = -Infinity;
  const warnMemory = ({ used, limit }: MemoryUse, doing: string) => {
    if (performance.now() - memoryLogged < 60_000) return;
    memoryLogged = performance.now();
    runtime.log.warn(`Memory is running out (${Math.round(used / 2 ** 20)} of ${Math.round(limit / 2 ** 20)} MB used, ${sockets.size} connections): ${doing}. Give the server more memory, or set ONEBASE_MEMORY_GUARD=off to turn this off.`);
  };
  /** Whether the client has yet to answer the last ping it got while sockets hold too much. */
  const mustRead = (ws: ServerWebSocket<SocketData>) => {
    if (!socketsFull) return false;
    const u = reading.get(ws);
    return u !== undefined && u.answers && u.sent - u.read >= ASK_EVERY;
  };
  const ask = (ws: ServerWebSocket<SocketData>, u: Unread) => {
    u.asked = u.sent;
    ws.ping(String(u.sent));
  };
  const look = () => {
    const use = memoryUse?.();
    sentSince = 0;
    lookAfter = use ? use.limit * LOOK_AFTER_SHARE : Infinity;
    const full = Boolean(use && (use.sockets ?? 0) > use.limit * SOCKETS_SHARE);
    if (full && !socketsFull) for (const [ws, u] of reading) if (u.sent - u.asked >= ASK_EVERY) ask(ws, u);
    return { use, full };
  };
  const checkMemory = () => {
    const { use, full } = look();
    const eased = socketsFull && !full;
    socketsFull = full;
    if (eased) for (const ws of [...behind]) caughtUp(ws); // whether they have read the last ones or not
    refusing = Boolean(use && use.used + sockets.size * CLOSING_BYTES > use.limit * REFUSE_ABOVE);
    if (!use || !behind.size || use.used <= use.limit * DROP_SLOW_ABOVE) return;
    // Closing frees only what the server itself holds for them, not what the system does.
    const stuck = [...behind].filter((ws) => ws.getBufferedAmount() > 0);
    if (!stuck.length) return;
    warnMemory(use, "disconnecting clients that aren't reading what they're sent");
    // A few at a time, in case that is enough. They reconnect and get current results.
    for (const ws of stuck.slice(0, Math.ceil(stuck.length / 4))) {
      behind.delete(ws);
      runtime.stats.droppedSlow++;
      ws.terminate(); // not close(): that waits for the client to read everything first
    }
  };
  /** Watches memory while anyone is connected. */
  const watchMemory = () => {
    if (memoryUse && sockets.size) memoryTimer ??= setInterval(checkMemory, MEMORY_CHECK_MS);
    if (sockets.size || !memoryTimer) return;
    clearInterval(memoryTimer);
    memoryTimer = null;
    refusing = false;
    socketsFull = false;
  };

  /**
   * Every message to a client goes through here. One that can't be queued, because the client has
   * stopped reading, would be missing for good: a live query stuck on an old result, a call never
   * answered. So the connection is closed instead (see closeOnBackpressureLimit), and the client
   * reconnects and gets current results.
   */
  const sendNow = (ws: ServerWebSocket<SocketData>, text: string) => {
    if (ws.readyState !== 1) return;
    const bytes = ws.send(text);
    if (bytes === -1) behind.add(ws); // queued, not sent yet
    if (memoryUse && bytes !== 0) countSent(ws, bytes === -1 ? text.length : bytes); // 0: too much was queued, so it's closed
  };
  const countSent = (ws: ServerWebSocket<SocketData>, bytes: number) => {
    let u = reading.get(ws);
    if (!u) reading.set(ws, (u = { sent: 0, read: 0, asked: 0, answers: false }));
    u.sent += bytes;
    if (u.sent - u.asked >= ASK_EVERY && (socketsFull || u.asked === 0)) ask(ws, u);
    if ((sentSince += bytes) >= lookAfter) socketsFull = look().full || socketsFull; // only checkMemory ends it
  };
  /** The answer to a ping: the client has read everything sent before it. */
  const answered = (ws: ServerWebSocket<SocketData>, payload: string) => {
    const u = reading.get(ws);
    if (!u) return;
    u.answers = true;
    // Bun's own pings are empty. They go out when nothing was sent for a while, so after everything.
    u.read = Math.max(u.read, Math.min(u.sent, Number(payload) || u.sent));
    if (behind.has(ws) && !mustRead(ws)) caughtUp(ws);
  };
  /** Anything but a query update. Results that were waiting go first, so the client sees things in order. */
  const sendText = (ws: ServerWebSocket<SocketData>, text: string) => {
    flushNewest(ws);
    sendNow(ws, text);
  };
  const flushNewest = (ws: ServerWebSocket<SocketData>) => {
    const waiting = newest.get(ws);
    newest.delete(ws);
    if (waiting) for (const update of waiting.values()) sendNow(ws, updateText(update));
  };
  const send = (ws: ServerWebSocket<SocketData>, msg: unknown) => sendText(ws, JSON.stringify(msg));

  /** Who a connection's token belongs to; gives up after AUTH_CHECK_MS. */
  const identifySocket = async (token: string | null) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Checking the token took longer than ${AUTH_CHECK_MS / 1000}s.`)), AUTH_CHECK_MS);
    });
    try {
      return await Promise.race([runtime.identify(token), late]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** A live query's new result. A query many clients watch is turned into JSON once, not once per client. */
  const updateText = ({ id, update, result, sent, by }: QueryUpdate) => {
    if (result) return sent ? sent.message(id, result, by) : `{"type":"update","id":${JSON.stringify(id ?? null)},"ok":true,"value":${result.json}}`;
    sent?.clear();
    return JSON.stringify({ type: "update", id, ...update });
  };

  /** The client has caught up: send what changed meanwhile, for as long as it keeps up. */
  const caughtUp = (ws: ServerWebSocket<SocketData>) => {
    if (ws.getBufferedAmount() > 0) return;
    behind.delete(ws);
    const waiting = newest.get(ws);
    if (!waiting) return;
    for (const [id, update] of waiting) {
      if (behind.has(ws) || mustRead(ws)) return void behind.add(ws);
      waiting.delete(id);
      sendNow(ws, updateText(update));
    }
    newest.delete(ws);
  };

  /**
   * Query updates wait while one of this client's mutations is between commit and reply. The
   * client then gets the updates and the result in one message and can drop the mutation's
   * optimistic update at exactly the moment the real data arrives.
   *
   * A client that is behind gets only the newest result of each query, once it has caught up:
   * queueing every one in between would cost memory for data that is already out of date.
   */
  const pushUpdate = (ws: ServerWebSocket<SocketData>, update: QueryUpdate) => {
    if (ws.data.committed.size) return void ws.data.held.updates.push(update);
    if (!behind.has(ws) && !mustRead(ws)) return sendNow(ws, updateText(update));
    behind.add(ws);
    let waiting = newest.get(ws);
    if (!waiting) newest.set(ws, (waiting = new Map()));
    waiting.delete(update.id); // so that it goes to the end
    waiting.set(update.id, update.result ? { ...update, update: {} } : update); // the JSON is enough: the value would take several times its memory
  };

  const reply = (ws: ServerWebSocket<SocketData>, msg: { requestId: number }) => {
    const d = ws.data;
    if (!d.committed.has(msg.requestId)) return send(ws, msg);
    d.held.results.set(msg.requestId, msg);
    if (d.held.results.size < d.committed.size) return; // another mutation of theirs committed and is still finishing
    flushNewest(ws); // first, as the deltas in this message start from what those say
    sendNow(ws, `{"type":"transition","updates":[${d.held.updates.map(updateText).join(",")}],"results":${JSON.stringify([...d.held.results.values()])}}`);
    d.committed.clear();
    d.held = { updates: [], results: new Map() };
  };

  /** `sent` is for a subscription the client (re)starts; one the server restarts goes on from what that client has. */
  const subscribe = (ws: ServerWebSocket<SocketData>, id: number, path: string, args: unknown, counts = true, sent = ws.data.subs.get(id)?.sent ?? null) => {
    if (ws.readyState !== 1) return; // closed while this waited: nothing would ever unsubscribe it
    const by = {};
    const push = (update: object, result?: LiveResult) => pushUpdate(ws, { id, update, result, sent, by });
    ws.data.subs.get(id)?.unsubscribe();
    newest.get(ws)?.delete(id);
    if (!ws.data.subs.has(id) && ws.data.subs.size >= MAX_SUBS_PER_SOCKET) {
      return push({ ok: false, error: `Too many live queries on one connection (limit: ${MAX_SUBS_PER_SOCKET}). Unsubscribe from some first.` });
    }
    const limit = counts && !countedBefore(ws.data.ip, ws.data.token, path, args) ? limited(ws.data.ip) : null;
    if (limit) {
      // Try again once a token is free, so the query starts on its own (the client keeps showing
      // the error until then). Unsubscribing, a new sub with this id, or closing cancels the retry.
      const entry = { path, args, unsubscribe: () => clearTimeout(retry), failed: true, sent };
      const retry = setTimeout(() => {
        if (ws.readyState === 1 && ws.data.subs.get(id) === entry) subscribe(ws, id, path, args);
      }, limit.retryMs);
      ws.data.subs.set(id, entry);
      return push({ ok: false, error: limit.message });
    }
    try {
      const { name } = runtime.resolve(path, "query", false);
      const unsubscribe = subscriptions.subscribe(name, args, ws.data.identity, push, ws);
      ws.data.subs.set(id, { path, args, unsubscribe, sent });
    } catch (err) {
      const e = runtime.toClientError(err);
      ws.data.subs.set(id, { path, args, unsubscribe: () => {}, failed: true, sent });
      push({ ok: false, error: e.message, data: e.data });
    }
  };

  /** A connection whose identity is gone: signed out live, and its queries re-run anonymously. */
  const signOutSocket = (ws: ServerWebSocket<SocketData>, error: string) => {
    ws.data.identity = null;
    ws.data.token = null;
    send(ws, { type: "auth", ok: false, ended: true, error });
    for (const [id, sub] of ws.data.subs) subscribe(ws, id, sub.path, sub.args, false);
  };

  // A signed-out session stops working at once on every connection using it, here or (via the
  // commit broadcast) on another instance.
  runtime.onSessionsRevoked((ids) => {
    const ended = new Set(ids);
    for (const ws of sockets) {
      const sessionId = ws.data.identity?.sessionId;
      if (typeof sessionId !== "string" || !ended.has(sessionId)) continue;
      signOutSocket(ws, "You were signed out.");
    }
  });

  // New code: re-run every live query, and retry the ones that couldn't start (say, a function
  // that only exists now). Clients stay connected.
  runtime.onDeploy(async () => {
    const rerun = subscriptions.rerunAll();
    for (const ws of sockets) {
      for (const [id, sub] of ws.data.subs) if (sub.failed) subscribe(ws, id, sub.path, sub.args, false);
    }
    await rerun;
  });

  // A token checked when the connection opened can stop checking out later: sessions expire, and
  // accounts are deleted. While a connection is open, its identity is re-checked every
  // `sessionRecheckMs`; a still-valid session also has its expiry extended, like any other use.
  const recheckMs = opts.sessionRecheckMs ?? 60_000;
  /** A session or token that is over for good: a built-in session that ended, or a JWT that no longer verifies. */
  const endsSession = (err: unknown) => (err instanceof AuthError || err instanceof TokenRejected) && err.status === 401;
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  const recheckAll = async () => {
    for (const ws of sockets) {
      const { token, identity } = ws.data;
      if (!token || !identity) continue;
      try {
        const fresh = await runtime.identify(token);
        // Signed out, or a new token took over, while this one was being checked.
        if (ws.data.token !== token) continue;
        if (!fresh) {
          signOutSocket(ws, "You were signed out.");
        } else if (stableStringify(fresh) !== stableStringify(identity)) {
          // The identity changed (say, the email was verified or the account switched): re-run
          // the queries under the new one, exactly like a new auth message.
          ws.data.identity = fresh;
          for (const [id, sub] of ws.data.subs) subscribe(ws, id, sub.path, sub.args, false);
        } else {
          ws.data.identity = fresh;
        }
      } catch (err) {
        // `ended`: the session is gone for good. Anything else (say, the database timing out)
        // may pass, like on the auth message.
        if (ws.data.token === token && endsSession(err)) signOutSocket(ws, (err as Error).message);
      }
    }
  };
  const startRechecks = () => {
    recheckTimer ??= setInterval(() => void recheckAll(), recheckMs);
  };
  const stopRechecksIfIdle = () => {
    if (sockets.size === 0 && recheckTimer) {
      clearInterval(recheckTimer);
      recheckTimer = null;
    }
  };

  const handleMessage = async (ws: ServerWebSocket<SocketData>, msg: ClientMessage) => {
    if (msg.type === "auth") {
      // Each one re-runs every query on the connection, so with a rate limit set it counts like a call.
      // Signing out (no token) always goes through: a refused one would leave the connection signed in.
      const limit = msg.token && !countedBefore(ws.data.ip, msg.token) ? limited(ws.data.ip) : null;
      if (limit) return send(ws, { type: "auth", ok: false, ended: false, error: limit.message });
      const token = msg.token ?? null;
      // After the auth messages before it, however long their checks take: otherwise a slow check
      // could finish last and sign the connection back in as someone who has since signed out.
      const before = ws.data.ready;
      ws.data.ready = (async () => {
        await before;
        try {
          const identity = await identifySocket(token);
          ws.data.token = token;
          ws.data.identity = identity;
          send(ws, { type: "auth", ok: true, identity: ws.data.identity ? { subject: ws.data.identity.subject } : null, ...(firstMs && { first: true }) });
        } catch (err) {
          ws.data.token = null;
          ws.data.identity = null;
          // `ended`: the session is gone for good. Anything else (say, the database timing out) may pass.
          const ended = endsSession(err);
          send(ws, { type: "auth", ok: false, ended, error: runtime.toClientError(err).message });
        }
        // Results depend on who is asking, so re-subscribe under the new identity.
        for (const [id, sub] of ws.data.subs) subscribe(ws, id, sub.path, sub.args, false);
      })();
      return;
    }
    await ws.data.ready;
    if ((msg.type === "sub" || msg.type === "call") && typeof msg.path !== "string") {
      const error = `A "${msg.type}" message needs a "path" like "messages:list".`;
      return send(ws, msg.type === "sub" ? { type: "update", id: msg.id, ok: false, error } : { type: "result", requestId: msg.requestId, ok: false, error });
    }
    if (msg.type === "sub") {
      const sent = deltas && msg.delta === true ? new Sent(typeof msg.have === "string" ? msg.have : null) : null;
      return subscribe(ws, msg.id, msg.path, msg.args, true, sent);
    }
    if (msg.type === "unsub") {
      ws.data.subs.get(msg.id)?.unsubscribe();
      ws.data.subs.delete(msg.id);
      newest.get(ws)?.delete(msg.id);
      return;
    }
    if (msg.type === "call") {
      const limit = limited(ws.data.ip);
      if (limit) return send(ws, { type: "result", requestId: msg.requestId, ok: false, error: limit.message });
      const opts = { identity: ws.data.identity, source: "client" as const };
      // On the main thread, queries and their answers come in the order they were asked for. A client may
      // count on that: of two answers to a search, say, it shows the last. Other connections don't wait.
      while (ws.data.slow) await ws.data.slow;
      if (msg.kind !== "query" || !runtime.isSlow(msg.path)) return answer(ws, msg, opts);
      const slow = answer(ws, msg, opts).finally(() => {
        if (ws.data.slow === slow) ws.data.slow = null;
      });
      ws.data.slow = slow;
      return slow;
    }
  };

  /** Runs a call and sends its result, also when that is an error. */
  const answer = async (ws: ServerWebSocket<SocketData>, msg: Extract<ClientMessage, { type: "call" }>, opts: { identity: UserIdentity | null; source: "client" }) => {
    try {
      if (msg.kind === "query") {
        const value = await subscriptions.query(msg.path, msg.args, opts.identity, opts.source);
        sendText(ws, `{"type":"result","requestId":${JSON.stringify(msg.requestId)},"ok":true,"value":${value}}`);
        return;
      }
      const value =
        msg.kind === "mutation"
          ? await runtime.runMutation(msg.path, msg.args, { ...opts, settle: ws, beforeCommit: () => ws.data.committed.add(msg.requestId) })
          : await runtime.runAction(msg.path, msg.args, opts);
      reply(ws, { type: "result", requestId: msg.requestId, ok: true, value } as any);
    } catch (err) {
      runtime.logFailure(msg.path, err);
      const e = runtime.toClientError(err, msg.path);
      reply(ws, { type: "result", requestId: msg.requestId, ok: false, error: e.message, data: e.data } as any);
    }
  };

  /**
   * POST /api/first: the first results of a page's queries, while it is still opening its WebSocket.
   * Body: { token, subs: [{ id, path, args }] }. Answers with the messages the WebSocket would send,
   * one per line: who is asking, then each result as it's ready. A query that fails, or that isn't
   * allowed, has no line: the client subscribes to all of them on its WebSocket, which says why.
   * So whatever is too much here is just refused: the page goes on without it.
   */
  const handleFirst = async (req: Request, ip: string) => {
    const refuse = (error: string, status: number) => json(req, { status: "error", errorMessage: error }, status, { "Cache-Control": "no-store" });
    if (!originAllowed(req)) return refuse("Origin not allowed", 403);
    const { all, perIp } = firsts;
    if (refusing || all.size >= FIRST.requests || (perIp.get(ip) ?? 0) >= FIRST.requestsPerIp) return refuse("The server has no room for this right now.", 503);
    if (!(Number(req.headers.get("Content-Length") ?? NaN) <= FIRST.bytes)) return refuse(`The body can have ${formatBytes(FIRST.bytes)} at most, and needs a Content-Length.`, 413);
    let out: ReadableStreamDefaultController<Uint8Array> | undefined;
    let ended = false;
    /** Called when there may be room for another line, or no use for one. */
    let wake = () => {};
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      all.delete(end);
      const left = perIp.get(ip)! - 1;
      if (left) perIp.set(ip, left);
      else perIp.delete(ip);
      wake();
    };
    all.add(end);
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    let late!: (body: null) => void;
    const tooLate = new Promise<null>((resolve) => (late = resolve));
    // Whoever sends the body or takes the answer this slowly gains nothing from it.
    const timer = setTimeout(() => {
      end();
      late(null);
      out?.close();
    }, firstMs);
    try {
      const body = await Promise.race([req.json().catch(() => null), tooLate]);
      if (ended) return refuse("The body took too long.", 408);
      if (!isPlainObject(body) || !Array.isArray(body.subs) || body.subs.length > FIRST.queries) {
        return refuse(`Body must be JSON: { "token": null, "subs": [{ "id": 1, "path": "messages:list", "args": {} }] }, with ${FIRST.queries} at most.`, 400);
      }
      const token = typeof body.token === "string" ? body.token : null;
      // A page's requests and its WebSocket's auth message count once together.
      if (token && !countedBefore("again", ip, token)) {
        if (limited(ip)) return refuse("Too many requests.", 429);
        countNoMore(FIRST.requestsPerPage - 1, "again", ip, token);
        countNoMore(1, ip, token);
      }
      const line = (text: string) => new TextEncoder().encode(`${text}\n`);
      const headers = { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no", ...cors(req) };
      let identity: UserIdentity | null;
      try {
        identity = await identifySocket(token);
      } catch {
        return new Response(line(JSON.stringify({ type: "auth", ok: false })), { headers });
      }
      if (ended) return refuse("Took too long.", 408);
      // One after another, each once the client has taken what came before.
      let writing = Promise.resolve();
      const write = (text: string) =>
        (writing = writing.then(async () => {
          while (!ended && out!.desiredSize! <= 0) await new Promise<void>((resolve) => (wake = resolve));
          if (!ended && text) out!.enqueue(line(text));
        }));
      const subs = (body.subs as { id?: unknown; path?: unknown; args?: unknown }[]).values();
      const answerSome = async () => {
        for (const sub of subs) {
          if (ended) return;
          if (typeof sub?.path !== "string" || typeof sub.id !== "number") continue;
          // The WebSocket would have to run it again (on Postgres, always): with a limit, that's two runs counted as one.
          if (limiter && !subscriptions.reusable(sub.path)) continue;
          if (limited(ip)) return;
          countNoMore(1, ip, token, sub.path, sub.args);
          try {
            const result = new LiveResult(await subscriptions.query(sub.path, sub.args, identity, "client"));
            await write(new Sent(null).message(sub.id, result, {}));
          } catch {
            countedBefore(ip, token, sub.path, sub.args); // the WebSocket runs it again, and says what's wrong
          }
        }
      };
      const lines = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            out = controller;
            out.enqueue(line(JSON.stringify({ type: "auth", ok: true, identity: identity ? { subject: identity.subject } : null })));
            void Promise.all(Array.from({ length: FIRST.queriesAtOnce }, answerSome))
              .then(() => write(""))
              .then(() => {
                if (!ended) out!.close();
                end();
              });
          },
          pull: () => wake(),
          cancel: end,
        },
        { highWaterMark: 64 * 1024, size: (chunk) => chunk!.byteLength },
      );
      return new Response(lines, { headers });
    } finally {
      if (!out) end();
    }
  };

  const handleHttpApi = async (req: Request, kind: string) => {
    let body: any;
    try {
      body = await req.json();
    } catch (err) {
      if (tooLarge(req, err)) return json(req, { status: "error", errorMessage: new BodyTooLarge(maxBody).message }, 413);
    }
    if (!isPlainObject(body) || typeof body.path !== "string") {
      return json(req, { status: "error", errorMessage: 'Body must be JSON: { "path": "messages:list", "args": {} }' }, 400);
    }
    try {
      const identity = await identityFromRequest(req);
      const opts = { identity, source: "http" as const };
      if (kind === "query") return jsonText(req, `{"status":"success","value":${await subscriptions.query(body.path, body.args, identity, opts.source)}}`);
      const value =
        kind === "mutation"
          ? await runtime.runMutation(body.path, body.args, { ...opts, settle: "none" })
          : kind === "action"
            ? await runtime.runAction(body.path, body.args, opts)
            : await runtime.call(body.path, body.args, { ...opts, settle: "none" });
      return json(req, { status: "success", value });
    } catch (err) {
      runtime.logFailure(body?.path, err);
      const e = runtime.toClientError(err, body?.path);
      return json(req, { status: "error", errorMessage: e.message, errorData: e.data }, 400);
    }
  };

  const clientFile: StaticFile | null = opts.clientBundle
    ? { key: "client.js", version: String(Bun.hash(opts.clientBundle)), body: new Blob([opts.clientBundle]), type: "text/javascript; charset=utf-8", cacheControl: "no-cache" }
    : null;

  return Bun.serve<SocketData>({
    port: opts.port ?? 8090,
    hostname: opts.hostname ?? "0.0.0.0",
    // Bun's own limit answers 413 with an empty body before fetch runs; the limit is enforced
    // below instead, so the client gets a JSON error that says what the limit is.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(req, server) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (req.body) {
        const length = Number(req.headers.get("Content-Length") ?? NaN);
        if (length > maxBody) {
          const err = new BodyTooLarge(maxBody);
          return path.startsWith("/api/") ? json(req, { status: "error", errorMessage: err.message, error: err.message }, 413) : new Response(err.message, { status: 413 });
        }
        // No length up front (chunked): count while it streams.
        if (!(length >= 0)) req = capBody(req, maxBody);
      }

      if (path === "/api/sync") {
        if (!originAllowed(req)) return new Response("Origin not allowed", { status: 403 });
        if (refusing) {
          runtime.stats.refused++;
          const use = memoryUse?.();
          if (use) warnMemory(use, "refusing new connections");
          return new Response("The server has no room for more connections right now.", { status: 503, headers: { "Retry-After": "5" } });
        }
        const data: SocketData = {
          ip: clientIp(req, server),
          identity: null,
          token: null,
          ready: Promise.resolve(),
          subs: new Map(),
          committed: new Set(),
          slow: null,
          held: { updates: [], results: new Map() },
        };
        if (server.upgrade(req, { data })) return undefined;
        return new Response("Expected a WebSocket upgrade", { status: 400 });
      }
      if (runtime.mcp) {
        const res = await runtime.mcp.handle(req, url, () => limited(clientIp(req, server)), (what) => storing(what, clientIp(req, server)));
        if (res) return res;
      }
      if (path.startsWith("/api/")) {
        if (req.method === "OPTIONS") return new Response(null, { headers: path.startsWith("/api/auth/") ? authCors(req) : cors(req) });
        const kind = path.slice(5);
        const counted = req.method === "POST" && ["query", "mutation", "action", "run", "storage/upload", "auth/signin", "auth/device/start", "auth/device/approve"].includes(kind);
        const limit = counted ? limited(clientIp(req, server)) : null;
        if (limit) {
          return json(req, { status: "error", errorMessage: limit.message }, 429, { "Retry-After": String(Math.ceil(limit.retryMs / 1000)) });
        }
        if (req.method === "POST" && ["auth/signin", "auth/device/start", "auth/device/approve"].includes(kind)) {
          const ip = clientIp(req, server);
          const retryMs = localAddress(ip) ? 0 : signInLimiter.take(ip);
          if (retryMs) {
            const seconds = Math.ceil(retryMs / 1000);
            const message = `Too many sign-in attempts from this network. Try again in ${seconds}s.`;
            return withHeaders(json(req, { status: "error", error: message, errorMessage: message }, 429, { "Retry-After": String(seconds) }), authCors(req));
          }
        }
        if (path === "/api/storage/upload" && req.method === "POST") {
          // Bun drops a request after 10s with no bytes in either direction. A phone uploading over
          // a weak network, or an iOS background transfer, can pause longer than that mid-file.
          server.timeout(cappedRequests.get(req)?.original ?? req, UPLOAD_IDLE_SECONDS);
          try {
            const storageId = await runtime.upload(url.searchParams.get("token"), req, url.searchParams.get("id"));
            return json(req, { storageId });
          } catch (err) {
            if (tooLarge(req, err)) return json(req, { error: new BodyTooLarge(maxBody).message }, 413);
            return json(req, { error: runtime.toClientError(err).message }, 400);
          }
        }
        if (path.startsWith("/api/storage/") && req.method === "GET") {
          const res = await runtime.serveFile(path.slice("/api/storage/".length), req);
          if (!res) return new Response("File not found", { status: 404, headers: cors(req) });
          for (const [k, v] of Object.entries(cors(req))) k === "Vary" ? res.headers.append(k, v) : res.headers.set(k, v);
          return res;
        }
        if (path.startsWith("/api/auth/device/")) {
          return withHeaders((await runtime.device.handle(req, url))!, authCors(req));
        }
        if (path.startsWith("/api/auth/")) {
          const res = runtime.auth ? await runtime.auth.handle(req, url, origins, clientIp(req, server)) : null;
          if (!res) {
            const hint = runtime.auth ? "" : " Built-in auth is off: add methods: [password(), ...] to auth.config.ts.";
            return json(req, { error: `Unknown endpoint ${req.method} ${path}.${hint}` }, 404);
          }
          return res.status < 300 || res.status >= 400 ? withHeaders(res, authCors(req)) : res;
        }
        if (path === "/api/health") {
          const info = { functions: runtime.functions.size, subscriptions: subscriptions.size, deployment: runtime.deployment?.id ?? null };
          // 503 while shutting down, so a load balancer stops sending requests here.
          if (runtime.shuttingDown) return json(req, { ok: false, error: "Shutting down.", ...info }, 503);
          try {
            await runtime.withReader((tx) => tx.get("SELECT 1 AS ok"));
          } catch (err) {
            return json(req, { ok: false, error: `The database isn't answering: ${err instanceof Error ? err.message : String(err)}`, ...info }, 503);
          }
          // Still 200: reads work, and taking the server out of service or restarting it frees no space.
          // Anyone can ask, so where the data is and how much is free goes to the log only.
          const warning = runtime.driver.storageFull?.() ? "The server's disk is nearly full, so nothing new can be stored." : undefined;
          return json(req, { ok: true, warning, ...info });
        }
        if (firstMs && req.method === "POST" && kind === "first") return handleFirst(req, clientIp(req, server));
        if (req.method === "POST" && ["query", "mutation", "action", "run"].includes(kind)) return handleHttpApi(req, kind);
        return json(req, { status: "error", errorMessage: `Unknown endpoint ${req.method} ${path}` }, 404);
      }
      if (path === "/_onebase/client.js" && clientFile) return serveStatic(req, clientFile, cors(req));
      if (opts.admin && (path === "/_admin" || path.startsWith("/_admin/"))) {
        // On any other host there is no dashboard at all: the path falls through to the app, like any unknown one.
        if (!adminHost || url.host.toLowerCase() === adminHost || url.hostname.toLowerCase() === adminHost) return opts.admin(req, url, clientIp(req, server));
      }

      const route = runtime.lookupHttp(req.method, path);
      if (route) {
        try {
          const identity = await identityFromRequest(req);
          return await runtime.runHttpAction(route.handler.handler, req, identity, route.mount, route.handler.expectedMs);
        } catch (err) {
          // A bad or expired session token is the caller's problem, not a server error.
          if (err instanceof AuthError) return new Response(err.message, { status: err.status });
          if (tooLarge(req, err)) return new Response(new BodyTooLarge(maxBody).message, { status: 413 });
          runtime.logFailure(`HTTP ${req.method} ${path}`, err);
          return new Response(runtime.toClientError(err).message, { status: 500 });
        }
      }

      const asset = await opts.assets?.(path, req);
      if (asset) return asset;
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      idleTimeout: 120,
      backpressureLimit: MAX_UNREAD_BYTES,
      closeOnBackpressureLimit: true,
      open(ws) {
        sockets.add(ws);
        runtime.stats.connections++;
        if (recheckMs > 0) startRechecks();
        watchMemory();
      },
      message(ws, raw) {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        // `null`, numbers and arrays are valid JSON but not messages.
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
        // Nothing a client sends may become an unhandled rejection in the shared process.
        handleMessage(ws, msg).catch((err) => runtime.log.error(`sync: ${err instanceof Error ? err.message : String(err)}`));
      },
      drain: caughtUp,
      pong: (ws, payload) => answered(ws, payload.toString()),
      close(ws) {
        reading.delete(ws);
        sockets.delete(ws);
        behind.delete(ws);
        newest.delete(ws);
        runtime.stats.connections--;
        for (const sub of ws.data.subs.values()) sub.unsubscribe();
        ws.data.subs.clear();
        stopRechecksIfIdle();
        watchMemory();
      },
    },
  });
}

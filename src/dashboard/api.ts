// Talks to /_admin/api. The admin key lives in this tab's sessionStorage (it can come from a
// #key=… link), never localStorage: the dashboard shares its origin with the app, and anything in
// localStorage would be readable by any script on any app page, in any tab, until cleared.

const STORAGE_KEY = "ob-admin-key";

export class AuthError extends Error {}

function readKey(): string | null {
  // Earlier versions kept the key in localStorage; take it out of there.
  try {
    const legacy = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    if (legacy && !sessionStorage.getItem(STORAGE_KEY)) sessionStorage.setItem(STORAGE_KEY, legacy);
  } catch {}
  const fromHash = /[#&]key=([^&]+)/.exec(location.hash)?.[1];
  if (fromHash) {
    const key = decodeURIComponent(fromHash);
    setKey(key);
    history.replaceState(null, "", location.pathname + location.search + location.hash.replace(/[#&]?key=[^&]+/, "").replace(/^#?$/, ""));
    return key;
  }
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

let key: string | null = readKey();

export function getKey() {
  return key;
}

export function setKey(value: string | null) {
  key = value;
  try {
    if (value) sessionStorage.setItem(STORAGE_KEY, value);
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {}
}

/** How long the server has worked on this tab's calls, in ms: by its own count, so a slow network isn't in it. */
export let serverMs = 0;

export async function call<T = any>(name: string, body: Record<string, unknown> = {}): Promise<T> {
  const start = Date.now();
  let took: string | undefined;
  let res: Response;
  try {
    res = await fetch(`/_admin/api/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key ?? ""}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    took = /dur=([\d.]+)/.exec(res.headers.get("Server-Timing") ?? "")?.[1];
  } finally {
    serverMs += took ? Number(took) : Date.now() - start;
  }
  if (res.status === 401) throw new AuthError("Invalid admin key.");
  const data = (await res.json()) as { ok: boolean; value?: T; error?: string };
  if (!data.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data.value as T;
}

export type CallRecord = {
  id: number;
  at: number;
  name: string;
  type: "query" | "mutation" | "action" | "http";
  source: string;
  ms: number;
  ok: boolean;
  error?: string;
  /** Why a failed call isn't a fault: the app refused it, or a client's arguments didn't fit. */
  reason?: "refused" | "arguments";
  lines: { level: string; text: string }[];
};
export type Stats = { connections: number; subscriptions: number; totals: { calls: number; errors: number }; memory: number; uptimeMs: number };

export type CallSummary = { calls: number; errors: number; unexpected: number; p50: number | null; p95: number | null };
export type CallPoint = { at: number; ok: number; err: number; p95: number | null };
export type FunctionMetrics = CallSummary & {
  name: string;
  type: CallRecord["type"];
  cached: number;
  maxMs: number;
  lastAt: number;
  lastError: string | null;
  lastErrorAt: number | null;
  lastUnexpected: string | null;
  badArguments: number;
  /** The function's declared normal duration (`expectedMs`), if any. */
  expectedMs: number | null;
  /** Its p95 is above `expectedMs`, or above its type's default. */
  slow: boolean;
};
export type Metrics = {
  seconds: CallPoint[];
  minutes: CallPoint[];
  ranges: { "1m": CallSummary; "15m": CallSummary; "1h": CallSummary };
  functions: FunctionMetrics[];
};
export type Cron = { name: string; fn: string; args: unknown; schedule: string; nextRun: number | null; lastRun: number | null; lastError: string | null };
export type SchedulerSummary = {
  jobs: Record<string, number>;
  overdue: { count: number; oldest: number | null };
  upcoming: { id: string; fn: string; runAt: number }[];
  lastFailed: { fn: string; runAt: number; error: string | null } | null;
  crons: Cron[];
};

type Listeners = {
  call: Set<(r: CallRecord) => void>;
  commit: Set<(e: { tables: string[] }) => void>;
  stats: Set<(s: Stats) => void>;
  status: Set<(connected: boolean) => void>;
  live: Set<() => void>;
};
const listeners: Listeners = { call: new Set(), commit: new Set(), stats: new Set(), status: new Set(), live: new Set() };
let started = false;
export let connected = false;

export function on<K extends keyof Listeners>(event: K, fn: Listeners[K] extends Set<infer F> ? F : never): () => void {
  (listeners[event] as Set<any>).add(fn);
  return () => (listeners[event] as Set<any>).delete(fn);
}

function setConnected(value: boolean) {
  connected = value;
  for (const fn of listeners.status) fn(value);
}

// The numbers several pages share, refreshed once per stats event instead of once per page.
export const live: { stats: Stats | null; metrics: Metrics | null; scheduler: SchedulerSummary | null } = { stats: null, metrics: null, scheduler: null };
const SCHEDULER_EVERY = 5; // stats events, so about every 15 seconds: this one reads the database
let beats = 0;

const publish = () => {
  for (const fn of listeners.live) fn();
};

export function refreshMetrics() {
  return call<Metrics>("metrics")
    .then((m) => {
      live.metrics = m;
      publish();
    })
    .catch(() => {});
}

export function refreshScheduler() {
  return call<SchedulerSummary>("scheduler")
    .then((s) => {
      live.scheduler = s;
      publish();
    })
    .catch(() => {});
}

function heartbeat() {
  if (document.hidden) return;
  void refreshMetrics();
  if (beats++ % SCHEDULER_EVERY === 0) void refreshScheduler();
}

/** Reads the server-sent event stream (with the key in a header) and reconnects when it drops. */
export function startEvents() {
  if (started) return;
  started = true;
  on("stats", (s) => {
    live.stats = s;
    publish();
    heartbeat();
  });
  document.addEventListener("visibilitychange", () => {
    beats = 0; // catch up on everything when the tab comes back
    heartbeat();
  });
  let delay = 500;
  const loop = async () => {
    for (;;) {
      try {
        const res = await fetch("/_admin/api/events", { headers: { Authorization: `Bearer ${key ?? ""}` } });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        setConnected(true);
        delay = 500;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let i: number;
          while ((i = buffer.indexOf("\n\n")) >= 0) {
            const chunk = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const event = /^event: (.+)$/m.exec(chunk)?.[1];
            const data = /^data: (.+)$/m.exec(chunk)?.[1];
            if (!event || !data) continue;
            const set = (listeners as any)[event] as Set<(v: unknown) => void> | undefined;
            if (set) for (const fn of set) fn(JSON.parse(data));
          }
        }
      } catch {}
      setConnected(false);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 8000);
    }
  };
  void loop();
}

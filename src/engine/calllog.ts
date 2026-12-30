// Records recent function calls (duration, result, console output) for the dashboard.
// Kept in memory only: a ring buffer, so it costs nothing on disk and has a fixed size.

import { AsyncLocalStorage } from "node:async_hooks";
import { format } from "node:util";
import { OneBaseError } from "../values";

export type CallSource = "client" | "http" | "subscription" | "scheduler" | "cron" | "function" | "dashboard" | "auth" | "mcp";
export type LogLine = { level: "log" | "info" | "warn" | "error" | "debug"; text: string };
export type CallRecord = {
  id: number;
  at: number;
  name: string;
  type: "query" | "mutation" | "action" | "http";
  source: CallSource;
  ms: number;
  ok: boolean;
  error?: string;
  /** Set when a failed call isn't a fault: the app refused it (OneBaseError), or a client sent arguments that don't fit. */
  reason?: "refused" | "arguments";
  lines: LogLine[];
};

const MAX_LINES = 50;
const MAX_LINE_CHARS = 2000;

// Latency histograms: half-octave buckets from 0.1 ms to about 3.5 days. A percentile is its bucket's
// top edge, so it can read up to 41% high. Whether a function is slow is counted exactly instead.
const HIST_BUCKETS = 64;
export const bucketOf = (ms: number) => (ms <= 0.1 ? 0 : Math.min(HIST_BUCKETS - 1, Math.ceil(2 * Math.log2(ms / 0.1))));
const bucketTop = (i: number) => 0.1 * 2 ** (i / 2);

// Function stats live in six 10-minute slots, so "the last hour" forgets old failures as it rolls.
export const FN_SLOT_MS = 600_000;
const FN_SLOTS = 6;
// HTTP calls are named after their path, which clients choose: past this, new names share one row.
const MAX_FN_NAMES = 500;
const OTHER = "(other)";
const MAX_ERROR_CHARS = 500;

/** Where arguments come from outside the app. Anywhere else, arguments that don't fit are the app's own bug. */
const OUTSIDE = new Set<CallSource>(["client", "http", "subscription", "mcp", "dashboard"]);

export function reasonOf(err: unknown, name: string, source: CallSource): CallRecord["reason"] {
  if (err instanceof OneBaseError) return "refused";
  // Only this call's own arguments: a function that passes bad ones to another has a bug.
  return OUTSIDE.has(source) && (err as { argumentsOf?: string } | null)?.argumentsOf === name ? "arguments" : undefined;
}

/** A failure someone should look at: not one with a reason, nor one from trying things in the dashboard. */
const isUnexpected = (r: CallRecord) => !r.ok && !r.reason && r.source !== "dashboard";

/** A call is slow above this, unless its function declares its own `expectedMs`. */
export const SLOW_MS: Record<CallRecord["type"], number> = { query: 1000, mutation: 1000, action: 10_000, http: 5000 };
/** A function is slow when its p95 is: more than this share of its runs were slow calls. */
const SLOW_SHARE = 0.05;

function percentile(hist: Uint32Array, count: number, p: number): number | null {
  if (count === 0) return null;
  const rank = Math.ceil(count * p);
  let seen = 0;
  for (let i = 0; i < HIST_BUCKETS; i++) {
    seen += hist[i]!;
    if (seen >= rank) return bucketTop(i);
  }
  return bucketTop(HIST_BUCKETS - 1);
}

type Bucket = { at: number; ok: number; err: number; unexpected: number; runs: number; hist: Uint32Array };

/** A fixed row of time buckets, reused as time passes. */
class TimeRing {
  private readonly buckets: Bucket[];

  constructor(
    private readonly size: number,
    private readonly widthMs: number,
  ) {
    this.buckets = Array.from({ length: size }, () => ({ at: -1, ok: 0, err: 0, unexpected: 0, runs: 0, hist: new Uint32Array(HIST_BUCKETS) }));
  }

  /** `took`: which bucket of `hist` its duration belongs to, or null if it says nothing about how long functions take. */
  add(now: number, record: CallRecord, took: number | null) {
    const at = Math.floor(now / this.widthMs);
    const b = this.buckets[at % this.size]!;
    if (b.at > at) return;
    if (b.at < at) {
      b.at = at;
      b.ok = b.err = b.unexpected = b.runs = 0;
      b.hist.fill(0);
    }
    if (record.ok) b.ok++;
    else {
      b.err++;
      if (isUnexpected(record)) b.unexpected++;
    }
    if (took !== null) {
      b.runs++;
      b.hist[took]!++;
    }
  }

  /** The last `count` buckets, oldest first, with gaps filled in. */
  series(now: number, count = this.size) {
    const last = Math.floor(now / this.widthMs);
    return Array.from({ length: count }, (_, i) => {
      const at = last - count + 1 + i;
      const b = this.buckets[at % this.size]!;
      return b.at === at ? { at: at * this.widthMs, bucket: b } : { at: at * this.widthMs, bucket: null };
    });
  }

  summary(now: number, count = this.size): CallSummary {
    const hist = new Uint32Array(HIST_BUCKETS);
    let calls = 0;
    let errors = 0;
    let unexpected = 0;
    let runs = 0;
    for (const { bucket } of this.series(now, count)) {
      if (!bucket) continue;
      calls += bucket.ok + bucket.err;
      errors += bucket.err;
      unexpected += bucket.unexpected;
      runs += bucket.runs;
      for (let i = 0; i < HIST_BUCKETS; i++) hist[i]! += bucket.hist[i]!;
    }
    return { calls, errors, unexpected, p50: percentile(hist, runs, 0.5), p95: percentile(hist, runs, 0.95) };
  }
}

export type CallSummary = {
  calls: number;
  errors: number;
  /** The errors someone should look at (see CallRecord.reason; runs from the dashboard don't count). */
  unexpected: number;
  p50: number | null;
  p95: number | null;
};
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
  /** Calls whose arguments, sent from outside, didn't fit the validator: often a client that's out of date. */
  badArguments: number;
  /** The function's declared normal duration (`expectedMs`); null if it has none or turned the warning off. */
  expectedMs: number | null;
  /** Its p95 is above `expectedMs`, or above its type's default. Counted from each run, not read off the histogram. */
  slow: boolean;
};
export type CallMetrics = {
  seconds: CallPoint[];
  minutes: CallPoint[];
  ranges: { "1m": CallSummary; "15m": CallSummary; "1h": CallSummary };
  functions: FunctionMetrics[];
};

type FnSlot = {
  type: CallRecord["type"];
  calls: number;
  errors: number;
  cached: number;
  runs: number;
  /** Runs that took longer than the function's slow threshold. */
  over: number;
  expectedMs: number | undefined;
  maxMs: number;
  lastAt: number;
  lastError: string | null;
  lastErrorAt: number | null;
  unexpected: number;
  lastUnexpected: string | null;
  badArguments: number;
  hist: Uint32Array;
};
export const capture = new AsyncLocalStorage<LogLine[]>();

/** The running call's console lines, for output that arrives from elsewhere (an action worker). */
export function callLines(): LogLine[] | undefined {
  return capture.getStore();
}

/** Adds a line to a call's record, within the same caps as console output. */
export function addLine(lines: LogLine[], level: LogLine["level"], text: string) {
  if (lines.length < MAX_LINES) lines.push({ level, text: text.slice(0, MAX_LINE_CHARS) });
}
let patched = false;

/** console.* inside a function also goes to that call's record (and still to stdout). */
function patchConsole() {
  if (patched) return;
  patched = true;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const lines = capture.getStore();
      if (lines) addLine(lines, level, format(...args));
      original(...args);
    };
  }
}

export class CallLog {
  private readonly records: CallRecord[];
  private head = 0; // Where the next record goes; once full, also the oldest record.
  private count = 0;
  private nextId = 1;
  private listeners = new Set<(record: CallRecord) => void>();
  private seconds = new TimeRing(60, 1000);
  private minutes = new TimeRing(60, 60_000);
  private fnSlots: { at: number; fns: Map<string, FnSlot> }[] = [];
  readonly totals = { calls: 0, errors: 0 };
  /** Calls running right now; a shutdown waits for this to reach zero. */
  active = 0;
  /** Those of them that are mutations. */
  mutating = 0;

  constructor(private readonly max = 1000) {
    this.records = new Array(max);
    patchConsole();
  }

  /** `expectedMs` is the function's declared normal duration, which replaces its type's slow threshold. */
  async track<T>(name: string, type: CallRecord["type"], source: CallSource, fn: () => Promise<T>, expectedMs?: number): Promise<T> {
    const lines: LogLine[] = [];
    const at = Date.now();
    const start = performance.now();
    this.active++;
    if (type === "mutation") this.mutating++;
    try {
      const value = await capture.run(lines, fn);
      this.add({ id: this.nextId++, at, name, type, source, ms: performance.now() - start, ok: true, lines }, false, expectedMs);
      return value;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.add({ id: this.nextId++, at, name, type, source, ms: performance.now() - start, ok: false, error, reason: reasonOf(err, name, source), lines }, false, expectedMs);
      throw err;
    } finally {
      this.active--;
      if (type === "mutation") this.mutating--;
    }
  }

  /** A call answered without running the function: a cached query result. */
  record(name: string, type: CallRecord["type"], source: CallSource) {
    this.add({ id: this.nextId++, at: Date.now(), name, type, source, ms: 0, ok: true, lines: [] }, true);
  }

  private add(record: CallRecord, cached = false, expectedMs?: number) {
    this.totals.calls++;
    if (!record.ok) this.totals.errors++;
    this.measure(record, cached, expectedMs);
    if (this.max > 0) {
      this.records[this.head] = record;
      this.head = (this.head + 1) % this.max;
      if (this.count < this.max) this.count++;
    }
    if (this.listeners.size) for (const listener of this.listeners) listener(record);
  }

  /** Counts a finished call. Cached answers count as calls, but say nothing about how long functions take. */
  private measure(record: CallRecord, cached: boolean, expectedMs?: number) {
    const now = record.at + record.ms;
    const took = cached ? null : bucketOf(record.ms);
    this.seconds.add(now, record, took);
    this.minutes.add(now, record, took);

    const at = Math.floor(now / FN_SLOT_MS);
    let current = this.fnSlots[this.fnSlots.length - 1];
    if (!current || current.at < at) {
      current = { at, fns: new Map() };
      this.fnSlots.push(current);
      if (this.fnSlots.length > FN_SLOTS) this.fnSlots.shift();
    }
    let stat = current.fns.get(record.name);
    const name = stat || current.fns.size < MAX_FN_NAMES ? record.name : OTHER;
    stat ??= current.fns.get(name);
    if (!stat) {
      stat = { type: record.type, calls: 0, errors: 0, cached: 0, runs: 0, over: 0, expectedMs: undefined, maxMs: 0, lastAt: 0, lastError: null, lastErrorAt: null, unexpected: 0, lastUnexpected: null, badArguments: 0, hist: new Uint32Array(HIST_BUCKETS) };
      current.fns.set(name, stat);
    }
    stat.calls++;
    stat.lastAt = now;
    if (took === null) stat.cached++;
    else {
      stat.runs++;
      stat.expectedMs = expectedMs;
      if (record.ms > (expectedMs ?? SLOW_MS[record.type])) stat.over++;
      stat.hist[took]!++;
      if (record.ms > stat.maxMs) stat.maxMs = record.ms;
    }
    if (!record.ok) {
      stat.errors++;
      stat.lastError = (record.error ?? "").slice(0, MAX_ERROR_CHARS);
      stat.lastErrorAt = now;
      if (record.reason === "arguments" && record.source !== "dashboard") stat.badArguments++;
      if (isUnexpected(record)) {
        stat.unexpected++;
        stat.lastUnexpected = stat.lastError;
      }
    }
  }

  /** Traffic and latency over the last hour, from fixed-size counters (not the ring of recent records). */
  metrics(now = Date.now()): CallMetrics {
    const points = (ring: TimeRing): CallPoint[] =>
      ring.series(now).map(({ at, bucket }) => ({
        at,
        ok: bucket?.ok ?? 0,
        err: bucket?.err ?? 0,
        p95: bucket ? percentile(bucket.hist, bucket.runs, 0.95) : null,
      }));
    return {
      seconds: points(this.seconds),
      minutes: points(this.minutes),
      ranges: { "1m": this.seconds.summary(now), "15m": this.minutes.summary(now, 15), "1h": this.minutes.summary(now) },
      functions: this.functionMetrics(now),
    };
  }

  private functionMetrics(now: number): FunctionMetrics[] {
    const oldest = Math.floor(now / FN_SLOT_MS) - FN_SLOTS + 1;
    const merged = new Map<string, FnSlot>();
    for (const slot of this.fnSlots) {
      if (slot.at < oldest) continue;
      for (const [name, s] of slot.fns) {
        const m = merged.get(name);
        if (!m) {
          merged.set(name, { ...s, hist: s.hist.slice() });
          continue;
        }
        m.calls += s.calls;
        m.errors += s.errors;
        m.unexpected += s.unexpected;
        m.lastUnexpected = s.lastUnexpected ?? m.lastUnexpected;
        m.badArguments += s.badArguments;
        m.cached += s.cached;
        m.runs += s.runs;
        m.over += s.over;
        // Slots come oldest first, so this ends as the latest declaration.
        if (s.runs) m.expectedMs = s.expectedMs;
        m.maxMs = Math.max(m.maxMs, s.maxMs);
        m.lastAt = Math.max(m.lastAt, s.lastAt);
        if (s.lastErrorAt !== null && s.lastErrorAt >= (m.lastErrorAt ?? 0)) {
          m.lastError = s.lastError;
          m.lastErrorAt = s.lastErrorAt;
        }
        for (let i = 0; i < HIST_BUCKETS; i++) m.hist[i]! += s.hist[i]!;
      }
    }
    // A percentile is its bucket's top edge, which can be above anything actually seen.
    const capped = (value: number | null, max: number) => (value === null ? null : Math.min(value, max));
    return [...merged].map(([name, m]) => ({
      name,
      type: m.type,
      calls: m.calls,
      errors: m.errors,
      cached: m.cached,
      p50: capped(percentile(m.hist, m.runs, 0.5), m.maxMs),
      p95: capped(percentile(m.hist, m.runs, 0.95), m.maxMs),
      maxMs: m.maxMs,
      lastAt: m.lastAt,
      lastError: m.lastError,
      lastErrorAt: m.lastErrorAt,
      unexpected: m.unexpected,
      lastUnexpected: m.lastUnexpected,
      badArguments: m.badArguments,
      // Infinity means "never flag this function", which is not a duration to show.
      expectedMs: m.expectedMs !== undefined && Number.isFinite(m.expectedMs) ? m.expectedMs : null,
      // The nearest-rank p95 is above the threshold exactly when more than 5% of the runs are.
      slow: m.over > Math.floor(m.runs * SLOW_SHARE),
    }));
  }

  recent(limit = this.max): CallRecord[] {
    const n = limit > 0 ? Math.min(Math.trunc(limit), this.count) : 0;
    const start = this.head - n;
    if (start >= 0) return this.records.slice(start, this.head);
    return [...this.records.slice(start), ...this.records.slice(0, this.head)];
  }

  listen(listener: (record: CallRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

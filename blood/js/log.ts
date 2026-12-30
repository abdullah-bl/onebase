// Queries in the dashboard's logs and counts. onebase's call log is in the first engine, and queries run in others or, if the
// answer is known, in none. So each engine notes what it ran, and now and then what has been noted goes there.

import { bucketOf, capture, reasonOf, SLOW_MS, type CallLog, type CallRecord, type CallSource } from "../../src/engine/calllog";
import type { AsyncLocalStorage } from "./async_hooks";
import { native } from "./native";

/** Where onebase's call log keeps the running call's lines, as what it is here. */
export const lines = capture as unknown as AsyncLocalStorage<CallRecord["lines"]>;

/** The clock without onebase's guard, as in fast.ts: a query that reads the other one is run again for everybody. */
const clock = Date.now;

type Line = CallRecord["lines"][number];
/** The calls of one function within a second. A cached answer counts as a call, and nothing else. */
type Tally = {
  name: string; calls: number; cached: number; lastAt: number; errors: number; unexpected: number; badArguments: number; over: number; maxMs: number;
  lastError: string | null; lastErrorAt: number | null; lastUnexpected: string | null; expectedMs?: number; hist: number[];
};
type Second = { at: number; tallies: Tally[] };
type Noted = Omit<CallRecord, "id" | "type">;
/** What goes to the first engine. */
type Notes = { seconds: { at: number; tallies: (Partial<Tally> & { name: string; calls: number; lastAt: number })[] }[]; records: Noted[] };

/** So many calls are told of one by one each time, the rest only counted. The dashboard shows the last 1000 of all. */
const MOST_RECORDS = 250;
const BUCKETS = 64;

let seconds: Second[] = [];
let records: Noted[] = [];
let second: Second | null = null;
/** The second goes on until then, by native.now(). What to add to that for the time of day. */
let until = 0, offset = 0;
const byName = new Map<string, Tally>();
/** Called when there's something to tell again. */
export const notes: { first: (() => void) | null } = { first: null };
let told = true;
export function something() {
  if (!told) return;
  told = false;
  notes.first?.();
}

function another(end: number) {
  offset = clock() - native.now();
  const at = Math.floor((offset + end) / 1000);
  until = (at + 1) * 1000 - offset;
  byName.clear();
  seconds.push((second = { at, tallies: [] }));
  something();
}

/** Notes a query that has run since `start`. `failed`: with this error. */
export function note(name: string, source: CallSource, start: number, lines: Line[], expectedMs: number | undefined, failed: boolean, err?: unknown) {
  const end = native.now(), ms = end - start;
  if (!second || end >= until) another(end);
  let t = byName.get(name);
  if (!t) {
    t = { name, calls: 0, cached: 0, lastAt: 0, errors: 0, unexpected: 0, badArguments: 0, over: 0, maxMs: 0, lastError: null, lastErrorAt: null, lastUnexpected: null, expectedMs, hist: new Array(BUCKETS).fill(0) };
    byName.set(name, t);
    second!.tallies.push(t);
  }
  t.calls++;
  t.lastAt = Math.floor(offset + end);
  t.hist[bucketOf(ms)]!++;
  if (ms > t.maxMs) t.maxMs = ms;
  if (ms > (expectedMs ?? SLOW_MS.query)) t.over++;
  let error: string | undefined, reason: CallRecord["reason"];
  if (failed) {
    error = err instanceof Error ? err.message : String(err);
    reason = reasonOf(err, name, source);
    t.errors++;
    t.lastError = error;
    t.lastErrorAt = t.lastAt;
    if (reason === "arguments") t.badArguments++;
    if (!reason) t.unexpected++, (t.lastUnexpected = error);
  }
  if (records.length < MOST_RECORDS) records.push(failed ? { at: Math.floor(offset + start), name, source, ms, ok: false, error, reason, lines } : { at: Math.floor(offset + start), name, source, ms, ok: true, lines });
}

/** What the engine has counted of the queries or mutations it runs itself: see engines/call.c. */
export function counted(queries: boolean): Notes | null {
  const all = native.counts(queries);
  if (!all) return null;
  const [at, functions, calls] = all;
  const tallies = [], records: Noted[] = [];
  for (let i = 0; i < functions.length; i += 6) {
    const [k, n, lastAt, over, maxMs, hist] = functions.slice(i, i + 6);
    tallies.push({ name: k.name, calls: n, lastAt, over, maxMs, hist, expectedMs: k.fn.expectedMs });
  }
  for (let i = 0; i < calls.length; i += 5) records.push({ at: calls[i], ms: calls[i + 1], name: calls[i + 2].name, source: calls[i + 3] ?? "client", ok: true, lines: calls[i + 4]?.[lines.place] ?? [] });
  return { seconds: [{ at, tallies }], records };
}
/** Notes the queries among them. */
export function gather() {
  const all = counted(true);
  if (!all) return;
  seconds.push(...(all.seconds as Second[]));
  if (!records.length) return void (records = all.records);
  // In the order in which they ended.
  records = [...records, ...all.records].sort((a, b) => a.at + a.ms - b.at - b.ms).slice(0, MOST_RECORDS);
}

/** What has been noted since the last time. */
export function take(): Notes | null {
  gather();
  told = true;
  if (!seconds.length) return null;
  const all = { seconds, records };
  seconds = [];
  records = [];
  second = null;
  return all;
}

/** What the Blood half answered without running anything: how often for each function, and the first of them with how many ms ago that was. */
export type Known = { known: [name: string, n: number][]; records: [name: string, source: CallSource, ago: number][] };
export function fromKnown({ known, records }: Known): Notes {
  const now = clock();
  return {
    seconds: [{ at: Math.floor(now / 1000), tallies: known.map(([name, n]) => ({ name, calls: n, cached: n, lastAt: now })) }],
    records: records.map(([name, source, ago]) => ({ at: now - ago, name, source, ms: 0, ok: true, lines: [] })),
  };
}

const MAX_ERROR_CHARS = 500;
/** Adds it all to onebase's log, as its add() would have one by one. */
export function merge(to: CallLog, { seconds, records }: Notes, type: CallRecord["type"] = "query") {
  const log = to as any;
  for (const { at, tallies } of seconds) {
    for (const t of tallies) {
      const { errors = 0, unexpected = 0, cached = 0, hist = [] } = t;
      const now = at * 1000;
      log.totals.calls += t.calls;
      log.totals.errors += errors;
      // One as if it had been cached: that finds or makes the places to count in. The others go there.
      log.measure({ at: now, ms: 0, ok: true, name: t.name, type, source: "client" }, true);
      for (const [ring, width] of [[log.seconds, 1000], [log.minutes, 60_000]]) {
        const b = ring.buckets[Math.floor(now / width) % ring.size];
        if (b.at !== Math.floor(now / width)) continue;
        b.ok += t.calls - errors - 1;
        b.err += errors;
        b.unexpected += unexpected;
        b.runs += t.calls - cached;
        for (let i = 0; i < hist.length; i++) b.hist[i] += hist[i]!;
      }
      const { fns } = log.fnSlots.at(-1);
      const f = fns.get(t.name) ?? fns.get("(other)");
      f.calls += t.calls - 1;
      f.cached += cached - 1;
      f.lastAt = Math.max(f.lastAt, t.lastAt);
      if (t.calls === cached) continue;
      f.runs += t.calls - cached;
      f.over += t.over;
      f.expectedMs = t.expectedMs;
      f.maxMs = Math.max(f.maxMs, t.maxMs!);
      for (let i = 0; i < hist.length; i++) f.hist[i] += hist[i]!;
      if (!errors) continue;
      f.errors += errors;
      f.lastError = t.lastError!.slice(0, MAX_ERROR_CHARS);
      f.lastErrorAt = t.lastErrorAt;
      f.badArguments += t.badArguments;
      f.unexpected += unexpected;
      if (t.lastUnexpected) f.lastUnexpected = t.lastUnexpected.slice(0, MAX_ERROR_CHARS);
    }
  }
  for (const noted of records) {
    const record = { id: log.nextId++, type, ...noted };
    if (log.max > 0) {
      log.records[log.head] = record;
      log.head = (log.head + 1) % log.max;
      if (log.count < log.max) log.count++;
    }
    for (const listener of log.listeners) listener(record);
  }
}

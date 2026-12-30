// What a script waits for: timers, network answers, passwords. Each of these runs in a turn of its own, so that a
// function that goes over its limits takes nobody else's work with it.

import { native } from "./native";

type Task = () => void;
type Done = (status: number, head: string, body: Uint8Array<ArrayBuffer>) => void;

/** What AsyncLocalStorage held when the current turn began. */
export let turn: unknown;
/** When it began, by native.now(). */
export let since = 0;
export const beginTurn = (context: unknown = native.context(), start = native.now()) => {
  turn = context;
  since = start;
};

/** Called when something goes on that a call waited for. */
export const resumes: { call: ((context: unknown) => void) | null } = { call: null };

/** With what AsyncLocalStorage holds now. */
export function here<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const context = native.context();
  return (...args) => {
    native.context(context);
    beginTurn(context);
    resumes.call?.(context);
    fn(...args);
  };
}

// ---------- Soon ----------

let soon: Task[] = [];
let from = 0;

/** Runs `fn` in a turn of its own, as soon as there's nothing older to do. */
export const later = (fn: Task) => void soon.push(here(fn));

// ---------- Timers: a heap, soonest first ----------

class Timer {
  constructor(public at: number, readonly order: number, public fn: Task | null, readonly every: number) {}
  unref() { return this; }
  ref() { return this; }
  hasRef() { return true; }
  [Symbol.toPrimitive]() { return this.order; }
}
const heap: Timer[] = [];
const byNumber = new Map<number, Timer>();
let count = 0;
/** How many in the heap have been cleared, about. */
let cleared = 0;
const before = (a: Timer, b: Timer) => a.at < b.at || (a.at === b.at && a.order < b.order);

function add(t: Timer) {
  let i = heap.push(t) - 1;
  for (let up; i > 0 && before(t, heap[(up = (i - 1) >> 1)]!); i = up) heap[i] = heap[up]!;
  heap[i] = t;
}
function first(): Timer | undefined {
  while (heap.length && !heap[0]!.fn) take(), cleared--;
  return heap[0];
}
function take() {
  const last = heap.pop()!;
  if (!heap.length) return;
  let i = 0;
  for (;;) {
    let child = i * 2 + 1;
    if (child + 1 < heap.length && before(heap[child + 1]!, heap[child]!)) child++;
    if (child >= heap.length || !before(heap[child]!, last)) break;
    heap[i] = heap[child]!;
    i = child;
  }
  heap[i] = last;
}

function start(fn: (...args: any[]) => void, ms: unknown, repeat: boolean, args: unknown[]) {
  if (typeof fn !== "function") throw new TypeError("A timer needs a function.");
  const wait = Math.max(1, Math.min(Number(ms) || 0, 2 ** 31 - 1));
  const t = new Timer(native.now() + wait, ++count, here(() => fn(...args)), repeat ? wait : 0);
  byNumber.set(t.order, t);
  add(t);
  return t;
}
export const setTimeout = (fn: (...args: any[]) => void, ms?: number, ...args: unknown[]) => start(fn, ms, false, args);
export const setInterval = (fn: (...args: any[]) => void, ms?: number, ...args: unknown[]) => start(fn, ms, true, args);
export function setImmediate(fn: (...args: any[]) => void, ...args: unknown[]) {
  const t = new Timer(0, ++count, () => fn(...args), 0);
  later(() => t.fn?.());
  return t;
}
export function clearTimeout(t: Timer | number | null | undefined) {
  const timer = typeof t === "number" ? byNumber.get(t) : t;
  if (!(timer instanceof Timer)) return;
  timer.fn = null;
  if (!byNumber.delete(timer.order)) return;
  // Every call has one for its time limit, which is minutes away for an action. They may not all stay until then.
  if (++cleared < 1000 || cleared * 2 < heap.length) return;
  const left = heap.filter((t) => t.fn);
  heap.length = cleared = 0;
  for (const t of left) add(t);
}

// ---------- Work done outside the engine ----------

/** What to do with the answer to each request, by its number. */
export const whenFinished = new Map<number, Done>();
let requests = 0;
export function enqueue(fn: Done): number {
  whenFinished.set(++requests, here(fn));
  return requests;
}

/** The same for whatever comes for a number, until it's taken away. It belongs to nobody's turn. */
const listening = new Map<number, (status: number, head: string) => void>();
export function listen(fn: (status: number, head: string) => void): number {
  listening.set(++requests, fn);
  return requests;
}
export const unlisten = (id: number) => void listening.delete(id);

// ---------- Turns ----------

/** So often what doesn't come from outside goes first: there may always be another answer by the time the last one is dealt with. */
const TURNS = 16;
let turns = 0;

/** Does one thing that's due. */
export function runNext() {
  if (++turns % TURNS === 0 && (runTimer() || runSoon())) return;
  const done = native.finished();
  if (done) {
    const always = listening.get(done[0]);
    if (always) {
      native.context(undefined);
      beginTurn(undefined);
      return always(done[1], done[2]);
    }
    const fn = whenFinished.get(done[0]);
    whenFinished.delete(done[0]);
    return fn?.(done[1], done[2], done[3]);
  }
  runSoon() || runTimer();
}
/** These return whether there was one. */
function runSoon(): boolean {
  const task = soon[from];
  if (!task) return false;
  soon[from++] = undefined!;
  if (from === soon.length) (soon = []), (from = 0);
  task();
  return true;
}
function runTimer(): boolean {
  const t = first();
  if (!t || t.at > native.now()) return false;
  take();
  const fn = t.fn!;
  if (t.every) {
    t.at = Math.max(t.at + t.every, native.now());
    add(t);
  } else {
    byNumber.delete(t.order);
  }
  fn();
  return true;
}

/** Tells the Blood half when to call again. */
export function sayWhen() {
  native.wakeAt(soon.length ? 0 : (first()?.at ?? Infinity));
}

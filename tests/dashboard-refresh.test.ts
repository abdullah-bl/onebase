// When the dashboard's views load again (src/dashboard/refresh.ts). A load of a large, unindexed view
// is a scan on the server that runs the app: loads that follow each other too closely take it down.

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { throttle } from "../src/dashboard/refresh";

const page = Object.assign(new EventTarget(), { hidden: false });
let serverMs = 0;
let views: ReturnType<typeof throttle>[] = [];

const show = (visible: boolean) => {
  page.hidden = !visible;
  page.dispatchEvent(new Event("visibilitychange"));
};
/** Lets promises settle, then moves the clock on in small steps, as timers set by timers need. */
async function pass(ms: number, each?: () => void) {
  for (let t = 0; t < ms; t += 10) {
    each?.();
    jest.advanceTimersByTime(10);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}
/** A view whose load takes the server `cost()` ms, plus `network` ms on the way. */
function view(cost: () => number, { ms = 500, network = 0 } = {}) {
  const seen = { starts: [] as number[], atOnce: 0, most: 0, every: 0 };
  const load = async () => {
    seen.starts.push(Date.now());
    seen.most = Math.max(seen.most, ++seen.atOnce);
    const took = cost();
    await new Promise<void>((r) => setTimeout(r, took + network));
    serverMs += took;
    seen.atOnce--;
  };
  const refresh = throttle(load, ms, () => serverMs, (every) => (seen.every = every));
  views.push(refresh);
  return { refresh, seen };
}

beforeEach(() => {
  jest.useFakeTimers();
  page.hidden = false;
  (globalThis as any).document = page;
});
afterEach(() => {
  for (const v of views) v.cancel();
  views = [];
  jest.useRealTimers();
  delete (globalThis as any).document;
});

test("a quick view keeps its pace on a busy table", async () => {
  const { refresh, seen } = view(() => 10);
  await pass(10_000, refresh);
  expect(seen.starts.length).toBeGreaterThanOrEqual(19);
  expect(seen.starts.length).toBeLessThanOrEqual(21);
  expect(seen.every).toBe(500);
});

test("a slow view takes a tenth of the server's time at most, one load at a time", async () => {
  const { refresh, seen } = view(() => 600);
  await pass(60_000, refresh);
  expect(seen.most).toBe(1);
  expect(seen.starts.length).toBeLessThanOrEqual(11);
  expect(seen.starts.length).toBeGreaterThanOrEqual(9);
  expect(seen.every).toBe(6000);
});

test("a slow network doesn't slow a quick view down, but loads don't overlap", async () => {
  const { refresh, seen } = view(() => 10, { network: 700 });
  await pass(10_000, refresh);
  expect(seen.most).toBe(1);
  expect(seen.starts.length).toBeGreaterThanOrEqual(13);
});

test("a view that is quick again picks its pace up", async () => {
  let cost = 600;
  const { refresh, seen } = view(() => cost);
  await pass(1000, refresh);
  cost = 5;
  await pass(6000, refresh);
  const before = seen.starts.length;
  await pass(5000, refresh);
  expect(seen.starts.length - before).toBeGreaterThanOrEqual(9);
  expect(seen.every).toBe(500);
});

test("the last change always lands, also one made while loading", async () => {
  const { refresh, seen } = view(() => 100);
  refresh();
  await pass(50);
  refresh();
  await pass(100);
  expect(seen.starts.length).toBe(1);
  await pass(2000);
  expect(seen.starts.length).toBe(2);
  await pass(5000);
  expect(seen.starts.length).toBe(2);
});

test("what the person asks for runs at once", async () => {
  const { refresh, seen } = view(() => 600);
  refresh();
  await pass(700);
  refresh(); // waits for its turn
  await pass(1000);
  expect(seen.starts.length).toBe(1);
  void refresh.now();
  expect(seen.starts.length).toBe(2);
  await pass(700);
  // It covered the change that waited; the next one waits again.
  await pass(20_000);
  expect(seen.starts.length).toBe(2);

  // Another page, asked for during a refresh, leaves the refresh to be done again after it.
  refresh();
  await pass(100);
  expect(seen.starts.length).toBe(3);
  let pages = 0;
  void refresh.now(async () => void pages++);
  expect(pages).toBe(1);
  await pass(20_000);
  expect(seen.starts.length).toBe(4);
});

test("a refresh doesn't overtake a page being loaded", async () => {
  const { refresh, seen } = view(() => 10);
  void refresh.now(() => new Promise<void>((r) => setTimeout(r, 1000)));
  await pass(500, refresh);
  expect(seen.starts.length).toBe(0);
  await pass(1000);
  expect(seen.starts.length).toBe(1);
});

test("a hidden tab doesn't load; back in view it loads once, if something changed", async () => {
  const { refresh, seen } = view(() => 10);
  show(false);
  await pass(5000, refresh);
  expect(seen.starts.length).toBe(0);
  show(true);
  await pass(5000);
  expect(seen.starts.length).toBe(1);
  show(false);
  show(true);
  await pass(5000);
  expect(seen.starts.length).toBe(1);

  // Hidden while a refresh waits for its turn.
  refresh();
  await pass(20);
  refresh();
  show(false);
  await pass(5000);
  expect(seen.starts.length).toBe(2);
  show(true);
  await pass(20);
  expect(seen.starts.length).toBe(3);
});

test("a failed load counts, and the next change tries again", async () => {
  let calls = 0;
  const refresh = throttle(async () => {
    calls++;
    serverMs += 200;
    throw new Error("down");
  }, 500, () => serverMs);
  views.push(refresh);
  await pass(4000, refresh);
  expect(calls).toBe(3);
});

test("nothing loads after the view is gone", async () => {
  const { refresh, seen } = view(() => 100);
  refresh();
  await pass(50);
  refresh();
  refresh.cancel();
  await pass(5000, refresh);
  show(false);
  show(true);
  await pass(1000);
  expect(seen.starts.length).toBe(1);
});

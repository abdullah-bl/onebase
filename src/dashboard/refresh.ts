// When a view that follows the data loads again. A load can be a scan of a large table, which is work
// for the server the app runs on, so the slower a view is to read, the less often it is read.

/** After a load, wait this many times what it cost the server: views take a tenth of its time at most. */
const REST = 9;

/**
 * Calls `load` at most once per `ms`, one at a time, and once more after the last call so the final
 * state always lands. Not while the browser tab is hidden: then once when it's back. `spent` says how
 * long the server has worked for this tab so far; `onPace` hears how far apart loads now are.
 */
export function throttle(load: () => unknown, ms: number, spent: () => number, onPace: (every: number) => void = () => {}) {
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = 0;
  let again = false;
  let stopped = false;

  const run = async (fn: () => unknown) => {
    running++;
    const start = Date.now();
    const before = spent();
    try {
      await fn();
    } catch {}
    const cost = spent() - before;
    next = Math.max(next, start + ms, Date.now() + REST * cost);
    onPace(Math.max(ms, (REST + 1) * cost));
    if (--running === 0 && again) throttled();
  };
  const throttled = () => {
    if (stopped || timer) return;
    again = running > 0 || document.hidden;
    if (again) return;
    const wait = next - Date.now();
    if (wait <= 0) return void run(load);
    timer = setTimeout(() => {
      timer = null;
      throttled();
    }, wait);
  };
  /**
   * What the person asked for (a sort, a page, their own edit): runs at once, whatever the pace.
   * `load` itself covers every change so far; anything else leaves a load that was due, or that it
   * overtook, for after it.
   */
  throttled.now = (fn: () => unknown = load) => {
    if (fn === load) {
      if (timer) clearTimeout(timer);
      timer = null;
      again = false;
    } else if (running) again = true;
    return run(fn);
  };
  const shown = () => {
    if (again && !running) throttled();
  };
  document.addEventListener("visibilitychange", shown);
  throttled.cancel = () => {
    stopped = true;
    document.removeEventListener("visibilitychange", shown);
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return throttled;
}

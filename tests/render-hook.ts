// Runs one React hook without a DOM (the repo has no renderer): the parts of React's behaviour that
// hooks with effects depend on. State set anywhere is rendered soon after, all effects of a commit
// clean up before any runs, and strict mode mounts them twice.

import * as React from "react";

type Effect = { deps: unknown[] | undefined; run: () => void | (() => void); cleanup?: void | (() => void); due: boolean };

const changed = (a: unknown[] | undefined, b: unknown[] | undefined) => !a || !b || a.some((x, i) => !Object.is(x, b[i]));

export type Rendered<T> = {
  /** What the hook returned (or threw) in each render, oldest first. */
  renders: { value?: T; error?: unknown }[];
  readonly current: T;
  /** Renders again, with another hook call if given: new arguments arrive like this. */
  rerender(hook?: () => T): void;
  unmount(): void;
};

/** `context` is what useContext() returns, whichever context is asked for. */
export function renderHook<T>(hook: () => T, opts: { context?: () => unknown; strict?: boolean; react?: unknown } = {}): Rendered<T> {
  const internals = ((opts.react ?? React) as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const cells: any[] = [];
  const renders: Rendered<T>["renders"] = [];
  let at = 0;
  let scheduled = false;
  let mounted = true;

  const cell = <C>(create: () => C): C => {
    if (at === cells.length) cells.push(create());
    return cells[at++];
  };
  const memo = <V>(create: () => V, deps: unknown[]) => {
    const c = cell(() => ({ value: undefined as V, deps: undefined as unknown[] | undefined }));
    if (changed(c.deps, deps)) Object.assign(c, { value: create(), deps });
    return c.value;
  };
  const dispatcher = {
    useContext: () => opts.context?.(),
    useRef: (current: unknown) => cell(() => ({ current })),
    useMemo: memo,
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useState(initial: any) {
      const c = cell(() => {
        const state = { value: typeof initial === "function" ? initial() : initial, queue: [] as any[], set: (_: any) => {} };
        state.set = (next) => {
          state.queue.push(next);
          schedule();
        };
        return state;
      });
      for (const next of c.queue.splice(0)) c.value = typeof next === "function" ? next(c.value) : next;
      return [c.value, c.set];
    },
    useSyncExternalStore(subscribe: (onChange: () => void) => () => void, getSnapshot: () => unknown) {
      const c = cell(() => ({ value: undefined as unknown, getSnapshot }));
      Object.assign(c, { value: getSnapshot(), getSnapshot });
      const check = () => void (Object.is(c.value, c.getSnapshot()) || schedule());
      dispatcher.useEffect(() => {
        check(); // it may have changed since the render
        return subscribe(check);
      }, [subscribe]);
      return c.value;
    },
    useEffect(run: Effect["run"], deps?: unknown[]) {
      const c = cell<Effect>(() => ({ deps: undefined, run, due: true }));
      if (changed(c.deps, deps)) Object.assign(c, { run, deps, due: true });
    },
  };

  const effects = () => cells.filter((c): c is Effect => c && "due" in c);
  const commit = (list: Effect[]) => {
    for (const e of list) {
      e.cleanup?.();
      e.cleanup = undefined;
    }
    for (const e of list) {
      e.due = false;
      e.cleanup = e.run();
    }
  };
  const unmount = () => {
    mounted = false;
    for (const e of effects()) e.cleanup?.();
  };
  const render = () => {
    if (!mounted) return;
    const first = renders.length === 0;
    const before = internals.H;
    internals.H = dispatcher;
    at = 0;
    try {
      renders.push({ value: hook() });
    } catch (error) {
      // Nobody catches it: React unmounts the component.
      renders.push({ error });
      return unmount();
    } finally {
      internals.H = before;
    }
    commit(effects().filter((e) => e.due));
    if (first && opts.strict) commit(effects());
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render();
    });
  };

  render();
  return {
    renders,
    get current() {
      const last = renders.at(-1)!;
      if ("error" in last) throw last.error;
      return last.value!;
    },
    rerender(next) {
      if (next) hook = next;
      render();
    },
    unmount,
  };
}

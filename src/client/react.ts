// React bindings (imported as "onebase/react"). Same hook names as convex/react.

import { createContext, createElement, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { FunctionArgs, FunctionReference, FunctionReturnType, OptionalRestArgs } from "../api";
import { getFunctionName } from "../api";
import { OnebaseClient, type OptimisticUpdate, type QueryResult } from "./index";

export * from "./index";

const ClientContext = createContext<OnebaseClient | null>(null);

export function OnebaseProvider(props: { client: OnebaseClient; children?: ReactNode }) {
  return createElement(ClientContext.Provider, { value: props.client }, props.children);
}

export function useOnebase(): OnebaseClient {
  const client = useContext(ClientContext);
  if (!client) {
    throw new Error("No onebase client found. Wrap your app in <OnebaseProvider client={new OnebaseClient(url)}>.");
  }
  return client;
}

/** Live query result; `undefined` while loading. Pass "skip" to not subscribe. Errors throw to the nearest error boundary. */
export function useQuery<Q extends FunctionReference<"query">>(
  query: Q | string,
  ...args: keyof FunctionArgs<Q> extends never ? [args?: FunctionArgs<Q> | "skip"] : [args: FunctionArgs<Q> | "skip"]
): FunctionReturnType<Q> | undefined {
  const client = useOnebase();
  const a = args[0];
  const skip = a === "skip";
  const path = getFunctionName(query);
  const argsKey = skip ? "skip" : JSON.stringify(a ?? {});

  /** Ends what this component still keeps of the query it used before. */
  const endKept = useRef<(() => void) | undefined>(undefined);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (skip) return () => {};
      const args = JSON.parse(argsKey);
      const stop = client.watch(path, args, onChange);
      // With other args, the ones before are over: they'd pile up while someone types or drags.
      endKept.current?.();
      return () => {
        endKept.current = client.keep(path, args);
        stop();
      };
    },
    [client, path, argsKey, skip],
  );
  const getSnapshot = useCallback(
    (): QueryResult | null => (skip ? null : client.localQueryResult(path, JSON.parse(argsKey))),
    [client, path, argsKey, skip],
  );
  const result = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!result) return undefined;
  if (!result.ok) throw result.error;
  return result.value as FunctionReturnType<Q>;
}

/** A mutation function from useMutation(); `.withOptimisticUpdate()` returns one that updates queries right away. */
export type ReactMutation<M extends FunctionReference<"mutation">> = {
  (...args: OptionalRestArgs<M>): Promise<FunctionReturnType<M>>;
  withOptimisticUpdate(update: OptimisticUpdate<FunctionArgs<M>>): ReactMutation<M>;
};

function reactMutation<M extends FunctionReference<"mutation">>(client: OnebaseClient, name: string, update?: OptimisticUpdate<any>): ReactMutation<M> {
  const run = ((...args: any[]) => client.mutation(name, args[0], update ? { optimisticUpdate: update } : undefined)) as ReactMutation<M>;
  run.withOptimisticUpdate = (next) => {
    if (update) throw new Error(`This mutation already has an optimistic update; combine them into one function.`);
    return reactMutation<M>(client, name, next);
  };
  return run;
}

export function useMutation<M extends FunctionReference<"mutation">>(mutation: M | string): ReactMutation<M> {
  const client = useOnebase();
  const name = getFunctionName(mutation);
  return useMemo(() => reactMutation<M>(client, name), [client, name]);
}

export function useAction<A extends FunctionReference<"action">>(action: A | string) {
  const client = useOnebase();
  return useCallback(
    (...args: OptionalRestArgs<A>): Promise<FunctionReturnType<A>> => client.action(action as any, ...(args as [any])) as any,
    [client, getFunctionName(action)],
  );
}

export function useConnectionState() {
  const client = useOnebase();
  return useSyncExternalStore(
    (cb) => client.onConnectionChange(cb),
    () => client.connectionState,
  );
}

type PaginatedItem<Q> = FunctionReturnType<Q> extends { page: (infer T)[] } ? T : never;
type PaginationStatus = "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
type PageResult = { page: unknown[]; isDone: boolean; continueCursor: string };

/**
 * Combines the latest result of each page: the items so far, the status, and the first error
 * (which usePaginatedQuery throws, like useQuery). Exported for tests.
 */
export function combinePages(pageCount: number, results: Record<number, QueryResult>) {
  const loaded = Array.from({ length: pageCount }, (_, i) => results[i]);
  const error = loaded.find((r) => r && !r.ok);
  const pages = loaded.map((r) => (r?.ok ? (r.value as PageResult) : undefined));
  const last = pages[pages.length - 1];
  const status: PaginationStatus =
    pageCount === 0 || !pages[0] ? "LoadingFirstPage" : !last ? "LoadingMore" : last.isDone ? "Exhausted" : "CanLoadMore";
  return {
    items: pages.flatMap((p) => p?.page ?? []),
    status,
    last,
    error: error && !error.ok ? error.error : null,
  };
}

/**
 * Live paginated list. The query must take `paginationOpts` and return `.paginate(...)`.
 * Each loaded page stays reactive; earlier pages are pinned to their end cursor so pages never overlap.
 * Errors throw to the nearest error boundary, like useQuery.
 */
export function usePaginatedQuery<Q extends FunctionReference<"query">>(
  query: Q | string,
  args: Omit<FunctionArgs<Q>, "paginationOpts"> | "skip",
  options: { initialNumItems: number },
): { results: PaginatedItem<Q>[]; status: PaginationStatus; isLoading: boolean; loadMore: (numItems: number) => void } {
  const client = useOnebase();
  const path = getFunctionName(query);
  const argsKey = args === "skip" ? "skip" : JSON.stringify(args);
  type Page = { cursor: string | null; numItems: number; endCursor?: string };
  const firstPages = (): Page[] => (argsKey === "skip" ? [] : [{ cursor: null, numItems: options.initialNumItems }]);
  /** The first page if this client has it live already, so that coming back to a list shows it in the first render. */
  const firstResults = (): Record<number, QueryResult> => {
    if (argsKey === "skip") return {};
    const live = client.localQueryResult(path, { ...JSON.parse(argsKey), paginationOpts: firstPages()[0] });
    return live?.ok ? { 0: live } : {};
  };
  const [pages, setPages] = useState(firstPages);
  const [results, setResults] = useState(firstResults);

  // Reset when the query or its args change.
  useEffect(() => {
    setPages(firstPages());
    setResults(firstResults());
  }, [path, argsKey]);

  /** The open subscription of each page, by its place and what it asks for. */
  const subs = useRef(new Map<string, { stop: () => void; keep: () => () => void }>());
  const endKept = useRef<(() => void) | undefined>(undefined);

  // Closes them all when the client, query or args change, and on unmount. Cleanups run before
  // any effect does, so the one below starts from none.
  useEffect(
    () => () => {
      // A list starts again with its first page alone, so after a loadMore nothing is worth keeping.
      const [first, more] = subs.current.values();
      if (first && !more) endKept.current = first.keep();
      for (const { stop } of subs.current.values()) stop();
      subs.current.clear();
    },
    [client, path, argsKey],
  );

  // loadMore changes the last page and adds one. The pages before them keep their subscription:
  // opening it again would make the server send every loaded page once more.
  useEffect(() => {
    if (argsKey === "skip") return;
    const base = JSON.parse(argsKey);
    const keys = pages.map((p, i) => JSON.stringify([i, p]));
    for (const [key, { stop }] of subs.current) {
      if (keys.includes(key)) continue;
      stop();
      subs.current.delete(key);
    }
    pages.forEach((p, i) => {
      if (subs.current.has(keys[i]!)) return;
      const pageArgs = { ...base, paginationOpts: p };
      const stop = client.subscribe(path, pageArgs, (r) => setResults((prev) => ({ ...prev, [i]: r })));
      subs.current.set(keys[i]!, { stop, keep: () => client.keep(path, pageArgs) });
      endKept.current?.(); // of other args
    });
  }, [client, path, argsKey, JSON.stringify(pages)]);

  const combined = useMemo(() => combinePages(pages.length, results), [pages, results]);

  const loadMore = useCallback(
    (numItems: number) => {
      const lastIndex = pages.length - 1;
      const last = combined.last;
      if (!last || last.isDone) return;
      setPages((prev) => [
        ...prev.slice(0, lastIndex),
        { ...prev[lastIndex]!, endCursor: last.continueCursor },
        { cursor: last.continueCursor, numItems },
      ]);
    },
    [pages, combined],
  );

  if (combined.error) throw combined.error;
  const { status } = combined;
  return { results: combined.items as PaginatedItem<Q>[], status, isLoading: status === "LoadingFirstPage" || status === "LoadingMore", loadMore };
}

// ---- Auth ----

/** Signed in or not: `{ isLoading, isAuthenticated, error }`. Works with built-in auth and setAuth() tokens. */
export function useOnebaseAuth() {
  const client = useOnebase();
  return useSyncExternalStore(
    (cb) => client.onAuthChange(cb),
    () => client.authState,
    () => client.authState,
  );
}

/** `signIn(method, params)` and `signOut()` for built-in auth. */
export function useAuthActions() {
  const client = useOnebase();
  return useMemo(() => ({ signIn: client.signIn.bind(client), signOut: client.signOut.bind(client) }), [client]);
}

/** Renders its children only when signed in. */
export function Authenticated(props: { children?: ReactNode }) {
  const { isLoading, isAuthenticated } = useOnebaseAuth();
  return !isLoading && isAuthenticated ? createElement(Fragment, null, props.children) : null;
}

/** Renders its children only when signed out. */
export function Unauthenticated(props: { children?: ReactNode }) {
  const { isLoading, isAuthenticated } = useOnebaseAuth();
  return !isLoading && !isAuthenticated ? createElement(Fragment, null, props.children) : null;
}

/** Renders its children while the auth state is being checked. */
export function AuthLoading(props: { children?: ReactNode }) {
  return useOnebaseAuth().isLoading ? createElement(Fragment, null, props.children) : null;
}

/** Aliases so code written for Convex ports by changing the import path. */
export { OnebaseProvider as ConvexProvider, OnebaseClient as ConvexReactClient, useOnebaseAuth as useConvexAuth };

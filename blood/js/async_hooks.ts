// Stands in for node:async_hooks. All the storages together hold one list, which the engine keeps for every
// job it queues and puts back before running it.

import { native } from "./native";

let count = 0;

export class AsyncLocalStorage<T> {
  /** Where its value is in the list. */
  readonly place = count++;

  getStore(): T | undefined {
    return this.within(native.context());
  }
  /** What it held in a context that native.context() returned. */
  within(context: unknown): T | undefined {
    return (context as T[] | undefined)?.[this.place];
  }

  enterWith(store: T) {
    const all = native.context()?.slice() ?? [];
    all[this.place] = store;
    native.context(all);
  }

  run<R>(store: T, fn: () => R): R {
    const before = native.context();
    this.enterWith(store);
    let result: any;
    try {
      result = fn();
    } finally {
      native.context(before);
    }
    if (typeof result?.then !== "function") return result;
    // A promise's callbacks run with what was held when it settled, which is `store`: put the caller's back first.
    return new Promise((resolve, reject) => {
      result.then(
        (value: unknown) => (native.context(before), resolve(value)),
        (err: unknown) => (native.context(before), reject(err)),
      );
    }) as R;
  }
}

/** As much of it as onebase uses. */
export class AsyncResource {
  /** `fn`, which is always called with what the storages hold now. */
  static bind<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    const held = native.context();
    return (...args) => {
      const before = native.context(held);
      try {
        return fn(...args);
      } finally {
        native.context(before);
      }
    };
  }
}

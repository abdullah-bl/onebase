// On a Postgres that's on another machine, a mutation mostly waits for documents. Often its arguments
// name them, so they can be asked for before it runs, together with those of the other mutations in
// its transaction: one trip for all of them instead of one for each.
//
// Only an argument that the function has loaded documents by before is taken, and only as long as it
// goes on doing that. Any other document would be read for nothing, and make conflicts with other
// servers that change it more likely.

import { ID_PATTERN } from "../ids";
import type { Ahead } from "./driver";

/** At most this many documents are asked for ahead of one call. */
const MOST_IDS = 16;
/** Arguments are searched this deep, and no more than this many values of them. */
const DEPTH = 3;
const MOST_VALUES = 200;
/** After this many calls in a row that didn't load it, an argument's document is left alone until one does again. */
const MISSES = 3;
/** Arguments remembered for a function. Those of v.any() may have any name. */
const MOST_PATHS = 50;

/** The ids in some arguments, each with the place where it was found: `.message.id` or `.ids[]`. */
function idsIn(args: unknown): Map<string, string> {
  const found = new Map<string, string>();
  let left = MOST_VALUES;
  const search = (value: unknown, path: string, depth: number) => {
    if (found.size >= MOST_IDS || left-- <= 0) return;
    if (typeof value === "string") {
      if (ID_PATTERN.test(value) && !found.has(value)) found.set(value, path);
    } else if (value && typeof value === "object" && depth < DEPTH) {
      if (Array.isArray(value)) for (let i = 0; i < Math.min(value.length, MOST_IDS); i++) search(value[i], `${path}[]`, depth + 1);
      else {
        for (const key in value) {
          if (left <= 0) break;
          search((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
        }
      }
    }
  };
  search(args, "", 0);
  return found;
}

export class ReadAhead {
  /** By function: the arguments it has loaded documents by, and how many calls in a row since didn't. */
  private readonly functions = new Map<string, Map<string, number>>();

  /** What to ask for before `name` runs with `args`, and who to tell what it loaded. */
  for(name: string, args: unknown): Ahead | undefined {
    const found = idsIn(args);
    if (!found.size) return;
    const known = this.functions.get(name) ?? new Map<string, number>();
    this.functions.set(name, known);
    const used = new Set<string>();
    return {
      ids: [...found].filter(([, path]) => (known.get(path) ?? MISSES) < MISSES).map(([id]) => id),
      loaded: (id) => {
        const path = found.get(id);
        if (path !== undefined) used.add(path);
      },
      done: () => {
        for (const path of new Set(found.values())) {
          const misses = known.get(path);
          if (used.has(path)) {
            if (misses !== undefined || known.size < MOST_PATHS) known.set(path, 0);
          } else if (misses !== undefined && misses < MISSES) known.set(path, misses + 1);
        }
      },
    };
  }
}

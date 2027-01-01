// What a mutation searches for is often clear from its arguments: the tasks of the project it was called with. On Postgres every search is a
// trip to the database, and as writes run one after another, all others wait meanwhile. So what the writes of a group will probably search for
// is asked for together, before the first one runs: see held.ts. onebase does the same for queries, see QueriesAhead in read-ahead.ts.
//
// Only what was asked is remembered here, never an answer.

import { ID_PATTERN } from "../../src/ids";

/** One that's asked for early. `kind`: how it's remembered. */
export type Search = { sql: string; params: unknown[]; kind: Kind };
/** A parameter is a value in the call, or that as JSON, or it's always the same. */
type Source = { path: string; json: boolean } | { same: unknown };
/** `misses`: up when it was asked for nothing, down when it was of use. `times`: how many calls have asked it. */
type Kind = { sql: string; from: Source[]; misses: number; times: number };

/** From so many on it isn't asked early any more, until calls that were run without have asked it. */
const MISSES = 3;
const COSTLY = 8;
const MOST_KINDS = 8;
const MOST_FUNCTIONS = 1000;
const MOST_VALUES = 100;
const DEPTH = 3;
const MOST_TEXT = 300;

function valuesIn(args: unknown, user: string | undefined): Map<string, unknown> {
  const found = new Map<string, unknown>();
  if (user !== undefined) found.set("user", user);
  let left = MOST_VALUES;
  const look = (value: unknown, path: string, depth: number) => {
    if (left-- <= 0) return;
    if (typeof value === "string" ? value.length <= MOST_TEXT : typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) found.set(path, value);
    else if (value && typeof value === "object" && !Array.isArray(value) && depth < DEPTH) {
      for (const key in value) look((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
    }
  };
  look(args, "", 0);
  return found;
}

export class Searches {
  private readonly functions = new Map<string, Map<string, Kind>>();

  /** What this call will probably search for. */
  for(name: string, args: unknown, user: string | undefined): Search[] {
    const kinds = this.functions.get(name);
    if (!kinds?.size) return [];
    const values = valuesIn(args, user), all: Search[] = [];
    for (const kind of kinds.values()) {
      if (kind.misses >= MISSES || kind.times < 2) continue;
      const params: unknown[] = [];
      for (const s of kind.from) {
        if ("same" in s) params.push(s.same);
        else if (values.has(s.path)) params.push(s.json ? JSON.stringify(values.get(s.path)) : values.get(s.path));
      }
      if (params.length === kind.from.length) all.push({ sql: kind.sql, params, kind });
    }
    return all;
  }

  /** The call is over. `early`: what was asked for it, `asked`: what it has searched for, of the kind that can be asked early. */
  learn(name: string, args: unknown, user: string | undefined, early: Search[], asked: readonly [sql: string, params: unknown[]][]) {
    for (const s of early) {
      if (asked.some(([sql, params]) => sql === s.sql && isSame(params, s.params))) s.kind.misses = Math.max(0, s.kind.misses - 1);
      else s.kind.misses++;
    }
    if (!asked.length) return;
    let kinds = this.functions.get(name);
    if (!kinds) {
      if (this.functions.size >= MOST_FUNCTIONS) return;
      this.functions.set(name, (kinds = new Map()));
    }
    const values = valuesIn(args, user), places = new Map<unknown, Source>();
    for (const [path, value] of values) places.set(JSON.stringify(value), { path, json: true });
    for (const [path, value] of values) places.set(value, { path, json: false });
    for (const [sql, params] of asked) {
      if (early.some((s) => sql === s.sql && isSame(params, s.params))) continue;
      const from = params.map((p): Source => places.get(p) ?? { same: p });
      // An id that isn't in the call was in an earlier answer. It'll be another one the next time.
      if (from.some((s) => "same" in s && typeof s.same === "string" && (s.same.length > MOST_TEXT || ID_PATTERN.test(s.same.replace(/^"|"$/g, ""))))) continue;
      const key = `${sql}\0${JSON.stringify(from)}`;
      const kind = kinds.get(key);
      if (kind) {
        kind.times++;
        if (kind.misses > 0) kind.misses--;
      } else {
        if (kinds.size >= MOST_KINDS) {
          // First one that was asked only once: a bound can be another every time, and then what's known of the others has to stay.
          const worst = [...kinds].sort(([, a], [, b]) => Number(a.times > 1) - Number(b.times > 1) || b.misses - a.misses || a.times - b.times)[0]!;
          if (!worst[1].misses && worst[1].times > 1) continue;
          kinds.delete(worst[0]);
        }
        kinds.set(key, { sql, from, misses: 0, times: 1 });
      }
    }
  }

  /** Something that was asked early has failed, and nobody knows which. */
  forget() {
    this.functions.clear();
  }
}

const isSame = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** It finds more than is worth asking for nothing. */
export const costly = (s: Search) => void (s.kind.misses = COSTLY);

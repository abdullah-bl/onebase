// What a mutation asks the database for is often clear before it runs: the tasks of the project it was called with. On Postgres every
// question is a trip to the database, and as writes run one after another, all others wait meanwhile. So what the writes of a group will
// probably ask for is asked for together, before the first one runs: see held.ts. onebase does the same for queries, see QueriesAhead in
// read-ahead.ts.
//
// A value that it asks with comes from the call, from the clock, or from a document that it read before: whose task is it, and then what
// else is theirs. Only that is remembered here, never an answer. So a wrong guess costs a little time, and nothing else.

import type { Row } from "../../src/engine/driver";
import { LOAD_DOCUMENT } from "../../src/engine/loaded-documents";
import { ID_PATTERN } from "../../src/ids";
import { covers, shapeOf } from "./windows";

/** What a call has asked for. `at`: when. `first`: the first document that was found, with its fields as text. `after`: how many others it had got by its
 * ids before, if those aren't among these. `found`: all that it got, if the first one isn't here. */
export type Asked = { sql: string; params: unknown[]; at: number; first?: Found; after?: number; found?: Row[] };
export type Found = { id: string; text: string };
/** One that's asked for early. `params`: once they're known. `call`: all those of the same call, and `values`: what there is in that. */
export type Search = { kind: Kind; values: Map<string, unknown>; call: Search[]; params: unknown[] | null };
/**
 * A parameter is a value in the call; or one in a document that came before, with the id at a place in the call (`doc`: "@" and the place)
 * or found by another of these (its key); or a text made of such values and others that are always the same; or so many ms ago, with what it
 * `was` the last time; or it's always the same. `json`: as JSON.
 */
type Place = { path: string; doc?: string };
type Source = (Place | { parts: (string | Place)[] } | { ago: number; was: number }) & { json: boolean } | { same: unknown };
/** `misses`: up when it was asked for nothing, down when it was of use. `times`: how many calls have asked it. `since`: when the first did. */
type Kind = { key: string; sql: string; from: Source[]; misses: number; times: number; since: number };

/** From so many on it isn't asked early any more, until calls that were run without have asked it. */
const MISSES = 3;
const COSTLY = 8;
/** So many calls that asked something else are learned from, and then one in so many: with most of them, nobody can know it early. */
const LEARN = 32;
const LEARN_AGAIN = 16;
/** The same if there was nothing new among its searches, and only documents may have been. */
const LEARN_RARELY = 256;
const MOST_KINDS = 16;
/** So many documents of a call are learned from. */
const MOST_LOADED = 8;
const MOST_FUNCTIONS = 1000;
const MOST_VALUES = 100;
const DEPTH = 3;
const MOST_TEXT = 300;
/** A bound no further from now than this may be made from the time. */
const NEAR_MS = 400 * 86_400_000;
/** What's made from the time is another number after this long. And what's so many ms ago may be off by this much, if the app did something in between. */
const APART_MS = 1000;
/** An upper bound that's made from the time is asked for with so much more, as it's later when the call runs. */
const LATER_MS = 1000;

function valuesIn(args: unknown, found = new Map<string, unknown>(), at = ""): Map<string, unknown> {
  let left = MOST_VALUES;
  const look = (value: unknown, path: string, depth: number) => {
    if (left-- <= 0) return;
    if (typeof value === "string" ? value.length <= MOST_TEXT : typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) found.set(path, value);
    else if (value && typeof value === "object" && !Array.isArray(value) && depth < DEPTH) {
      for (const key in value) look((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
    }
  };
  look(args, at, 0);
  return found;
}
/** What's known of who calls comes after the arguments, which are all below "." or "". */
const ofCall = (args: unknown, user: unknown) => valuesIn(user, valuesIn(args), "user");
const ofDocument = ({ id, text }: Found) => valuesIn(JSON.parse(text), new Map([["._id", id]]));

/** By what it's asked with: the value itself, or that as JSON. Of several places with the same, it's the first. */
type Places = Map<unknown, Place & { json: boolean }>;
function placesOf(values: Map<string, unknown>, doc?: string, places: Places = new Map()): Places {
  for (const json of [false, true]) {
    for (const [path, value] of values) {
      const by = json ? JSON.stringify(value) : value;
      if (!places.has(by)) places.set(by, doc === undefined ? { path, json } : { path, json, doc });
    }
  }
  return places;
}
/** Shorter texts are in others by chance. */
const LEAST_TEXT = 6;
/** A text with known ones in it, as `${user}|${task}`. */
function madeOf(p: unknown, places: Places): Source | undefined {
  const json = typeof p === "string" && p[0] === '"', text: unknown = json ? JSON.parse(p as string) : p;
  if (typeof text !== "string" || text.length > MOST_TEXT) return;
  let parts: (string | Place)[] = [text];
  const known = [...places].filter(([value, { json }]) => !json && typeof value === "string" && value.length >= LEAST_TEXT && text.includes(value)) as [string, Place][];
  for (const [value, { path, doc }] of known.sort(([a], [b]) => b.length - a.length)) {
    parts = parts.flatMap((part): (string | Place)[] => (typeof part !== "string" ? [part] : part.split(value).flatMap((rest, i) => (i ? [{ path, doc }, rest] : [rest])))).filter((part) => part !== "");
  }
  if (known.length) return { parts, json };
}

const inJson = ({ json }: { json: boolean }, value: unknown) => (json && value !== undefined ? JSON.stringify(value) : value);
/** What comes from one place, or is made of several. undefined: it isn't known. */
function valueOf(s: Source, at: (place: Place) => unknown): unknown {
  if ("path" in s) return inJson(s, at(s));
  if (!("parts" in s)) return;
  const parts = s.parts.map((part) => (typeof part === "string" ? part : at(part)));
  return parts.every((part) => typeof part === "string") ? inJson(s, parts.join("")) : undefined;
}

/** The parameters of one that's asked for early, if they're known already. `first`: the first document that another one found, or the one with this id. */
export function paramsOf({ kind, values, call }: Search, now: number, first: (of: Search | string) => Found | undefined): unknown[] | null {
  const valueAt = ({ path, doc }: Place): unknown => {
    if (doc === undefined) return values.get(path);
    const of = doc[0] === "@" ? (values.get(doc.slice(1)) as string | undefined) : call.find((other) => other.kind.key === doc);
    const found = of === undefined ? undefined : first(of);
    return found && ofDocument(found).get(path);
  };
  const params: unknown[] = [];
  for (const [i, s] of kind.from.entries()) {
    if ("same" in s) {
      params.push(s.same);
      continue;
    }
    const value = "ago" in s ? inJson(s, now - s.ago + (isUpper(kind.sql, i) ? LATER_MS : 0)) : valueOf(s, valueAt);
    if (value === undefined) return null;
    params.push(value);
  }
  return params;
}
const boundOf = (sql: string, i: number) => {
  const shape = shapeOf(sql);
  return shape?.bounds[i - shape.where.length];
};
const placesIn = (s: Source): Place[] => ("path" in s ? [s] : "parts" in s ? s.parts.filter((part) => typeof part !== "string") : []);
const isUpper = (sql: string, i: number) => boundOf(sql, i)?.op[0] === "<";

export class Searches {
  private readonly functions = new Map<string, { kinds: Map<string, Kind>; runs: number }>();

  /** What this call will probably ask for. */
  for(name: string, args: unknown, user: unknown): Search[] {
    const kinds = this.functions.get(name)?.kinds, call: Search[] = [];
    if (!kinds?.size) return call;
    const values = ofCall(args, user);
    for (const kind of kinds.values()) {
      if (kind.misses >= MISSES || kind.times < 2) continue;
      if (kind.from.every((s) => placesIn(s).every(({ path, doc }) => (doc === undefined ? values.has(path) : doc[0] !== "@" || values.has(doc.slice(1)))))) call.push({ kind, values, call, params: null });
    }
    return call;
  }

  /**
   * The call is over. `early`: what was asked for it, `asked`: what it has asked for, of the kind that can be asked early. `loaded`: documents that it
   * got too, by their ids, and `first` has those.
   */
  learn(name: string, args: unknown, user: unknown, early: Search[], asked: readonly Asked[], loaded: readonly string[] = [], first?: (id: string) => Found | undefined) {
    const isFor = (s: Search, a: Asked) => s.params !== null && a.sql === s.kind.sql && (isSame(a.params, s.params) || covers(a.sql, s.params, a.params));
    for (const s of early) {
      if (!s.params) continue;
      if (asked.some((a) => isFor(s, a)) || (s.kind.sql === LOAD_DOCUMENT && loaded.includes(s.params[0] as string))) s.kind.misses = Math.max(0, s.kind.misses - 1);
      else s.kind.misses++;
    }
    const isFresh = (a: Asked) => !early.some((s) => isFor(s, a));
    const fresh = asked.some(isFresh);
    if (!loaded.length && !fresh) return;
    let fn = this.functions.get(name);
    if (!fn) {
      if (this.functions.size >= MOST_FUNCTIONS) return;
      this.functions.set(name, (fn = { kinds: new Map(), runs: 0 }));
    }
    if (fn.runs++ >= LEARN && fn.runs % (fresh ? LEARN_AGAIN : LEARN_RARELY)) return;
    const call = placesOf(ofCall(args, user)), documents: Places = new Map();
    const take = (a: Asked) => {
      const key = this.note(fn.kinds, a, call, documents, isFresh(a)), one = key && (a.first ?? (a.found?.length ? first?.(a.found[0]!.id as string) : undefined));
      if (one) placesOf(ofDocument(one), key, documents);
    };
    let n = 0;
    const load = (to: number) => {
      for (; n < Math.min(to, MOST_LOADED, loaded.length); n++) if (loaded.indexOf(loaded[n]!) === n) take({ sql: LOAD_DOCUMENT, params: [loaded[n]], at: 0, first: first?.(loaded[n]!) });
    };
    for (const a of asked) load(a.after ?? 0), take(a);
    load(Infinity);
  }

  /**
   * Remembers where its parameters may be from, each way that's possible: only what's so again the next time counts. Returns what its document
   * goes by, or null if nobody could know that one early.
   */
  private note(kinds: Map<string, Kind>, { sql, params, at }: Asked, call: Places, documents: Places, fresh: boolean): string | null {
    // Documents by ids in the arguments are asked for anyway: see ReadAhead in read-ahead.ts.
    const inCall = sql === LOAD_DOCUMENT ? call.get(params[0])?.path : undefined;
    if (inCall !== undefined && !inCall.startsWith("user")) return `@${inCall}`;
    const ways = new Map<string, Source[]>();
    const all: Places = new Map([...documents, ...call]);
    for (const [places, ofTime] of [[call, false], [call, true], [all, false], [all, true]] as const) {
      const from = params.map((p, i): Source => places.get(p) ?? (ofTime ? timeOf(sql, i, p, at) : undefined) ?? madeOf(p, places) ?? { same: p });
      // An id that isn't always there will be another one the next time.
      if (from.some((s) => "same" in s && typeof s.same === "string" && (s.same.length > MOST_TEXT || ID_PATTERN.test(s.same.replace(/^"|"$/g, ""))))) continue;
      ways.set(`${sql}\0${JSON.stringify(from, (name, value) => (name === "ago" || name === "was" ? 0 : value))}`, from);
    }
    let best: Kind | null = null;
    for (const [key, from] of ways) {
      const kind = kinds.get(key) ?? (fresh ? this.add(kinds, { key, sql, from, misses: 0, times: 0, since: at }) : null);
      if (!kind) continue;
      if (fresh && counts(kind, from, at)) {
        kind.times++;
        if (kind.misses > 0) kind.misses--;
      }
      if (!best || rank(kind) > rank(best)) best = kind;
    }
    return best && best.key;
  }

  private add(kinds: Map<string, Kind>, kind: Kind): Kind | null {
    if (kinds.size >= MOST_KINDS) {
      // First one that was asked only once: a bound can be another every time, and then what's known of the others has to stay.
      const worst = [...kinds.values()].sort((a, b) => Number(a.times > 1) - Number(b.times > 1) || b.misses - a.misses || a.times - b.times || a.since - b.since)[0]!;
      if (!worst.misses && worst.times > 1) return null;
      kinds.delete(worst.key);
    }
    kinds.set(kind.key, kind);
    return kind;
  }

  /** Something that was asked early has failed, and nobody knows which. */
  forget() {
    this.functions.clear();
  }
}

/** What others are found by should be what's asked early itself. */
const rank = (k: Kind) => (k.misses >= MISSES ? -1 : k.times);

/** A bound that may be made from the time. */
function timeOf(sql: string, i: number, p: unknown, at: number): Source | undefined {
  const bound = boundOf(sql, i), value = typeof p === "number" ? p : bound && /^\d+(\.\d+)?$/.test(p as string) ? Number(p) : NaN;
  if (bound && Math.abs(at - value) < NEAR_MS) return { ago: at - value, was: value, json: typeof p === "string" };
}
/** Whether that it's asked once more says anything: the same number within the same ms can be the time, or always that. */
function counts(kind: Kind, from: Source[], at: number): boolean {
  let fine = true;
  for (const [i, s] of kind.from.entries()) {
    const now = from[i]!;
    if ("ago" in s && "ago" in now) {
      if (Math.abs(now.ago - s.ago) > APART_MS) kind.times = 0, kind.from = from; // it isn't from that, or the app is another
      else if (now.was === s.was && kind.times > 0) fine = false;
      else (s.ago = Math.min(s.ago, now.ago)), (s.was = now.was);
    } else if ("same" in s && kind.times > 0 && at - kind.since < APART_MS && timeOf(kind.sql, i, s.same, at)) fine = false;
  }
  return fine;
}

const isSame = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

// ---------- What was missing ----------

/** What a mutation that was tried has stopped at. `more`: so many more than it wants, as it may have changed some of them itself. */
export type Missing = { sql: string; params: unknown[]; more?: number };
/** So many documents of a list are looked at. */
const MOST_LISTED = 50;
/** So far back it looks for the item that came before, as the app may leave some out. */
const BACK = 3;
type Values = Map<string, unknown>;
/** What's asked with an item, from its values. undefined: it isn't clear. */
type Make = (values: Values) => unknown;

/**
 * One that goes through what it found asks for something with each. From the second on, this has what it will ask with the others, too.
 * `asked`: what it has asked so far, and found.
 */
export function restOf({ sql, params }: Missing, asked: readonly Asked[], first: (id: string) => Found | undefined): Missing[] {
  const before = asked.filter((a) => a.sql === sql && !isSame(a.params, params)).slice(-MOST_LISTED);
  for (const { found } of asked) {
    if (!found || found.length < 3) continue;
    const ids = found.slice(0, MOST_LISTED).map((r) => r.id as string), known = new Map<string, Values | undefined>();
    const values = (i: number) => {
      const id = ids[i]!;
      if (!known.has(id)) {
        const doc = first(id);
        known.set(id, doc && ofDocument(doc));
      }
      return known.get(id);
    };
    const rest = (at: number, make: Make[]) =>
      ids.slice(at + 1).flatMap((_, i) => {
        const its = values(at + 1 + i), all = its && make.map((m) => m(its));
        return !all || all.includes(undefined) ? [] : [{ sql, params: all }];
      });
    // Which one it's at: it asks with something that only this one has.
    for (let at = 1; at < ids.length - 1; at++) {
      const own = values(at), last = values(at - 1);
      if (!own || !last) break;
      const places = placesOf(new Map([...own].filter(([path, value]) => last.get(path) !== value))), from = params.map((p): Source | undefined => places.get(p) ?? madeOf(p, places));
      if (!from.some(Boolean)) continue;
      if (!before.length) return rest(at, params.map((p, i): Make => (its) => (from[i] ? valueOf(from[i], ({ path }) => its.get(path)) : p)));
      for (const { params: then } of before.slice(-2).reverse()) {
        for (let b = at - 1; b >= Math.max(0, at - BACK); b--) {
          const make = madeOfBoth(params, then, own, values(b));
          if (make) return rest(at, make);
        }
      }
      return []; // what goes for this one didn't for those before it
    }
    // Or it has asked as often as there were others, and it's made of this one's values as the last was of that one's.
    const at = before.length, own = at > 0 && at < ids.length - 1 ? values(at) : undefined, make = own && madeOfBoth(params, before[at - 1]!.params, own, values(at - 1));
    if (make) return rest(at, make);
  }
  return [];
}

/** How what's asked with two items is made of their values, in the same way for both: these parameters with `own`, and `then` with `last`. */
function madeOfBoth(params: unknown[], then: unknown[], own: Values, last: Values | undefined): Make[] | undefined {
  if (!last || then.length !== params.length) return;
  const all: Make[] = [];
  for (const [i, p] of params.entries()) {
    const make = p === then[i] ? () => p : numberOfBoth(p, then[i], own, last) ?? textOfBoth(p, then[i], own, last);
    if (!make) return;
    all.push(make);
  }
  return all;
}
const PLAIN_NUMBER = /^-?\d{1,15}(\.\d{1,6})?$/;
/** A number that's always so much more than one of theirs. In SQL it may be text. */
function numberOfBoth(p: unknown, then: unknown, own: Values, last: Values): Make | undefined {
  const isText = typeof p === "string";
  if (typeof p !== typeof then || (isText ? !PLAIN_NUMBER.test(p) || !PLAIN_NUMBER.test(then as string) : typeof p !== "number")) return;
  const a = Number(p), b = Number(then);
  for (const [path, value] of own) {
    const before = last.get(path);
    if (typeof value !== "number" || typeof before !== "number" || value + (a - value) !== a || before + (a - value) !== b) continue;
    return (its) => {
      const n = its.get(path), sum = typeof n === "number" ? n + (a - value) : undefined;
      return isText && sum !== undefined ? String(sum) : sum;
    };
  }
}
/** What an app does to a value before it's in a text. */
const FORMS: ((text: string) => string)[] = [(text) => text, (text) => text.toLowerCase(), (text) => text.toUpperCase()];
const textOf = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined);
/** So many ways to take a text apart are tried. */
const MOST_WAYS = 50;
function textOfBoth(p: unknown, then: unknown, own: Values, last: Values): Make | undefined {
  if (typeof p !== "string" || typeof then !== "string" || (p[0] === '"') !== (then[0] === '"')) return;
  const json = p[0] === '"', a: string = json ? JSON.parse(p) : p, b: string = json ? JSON.parse(then) : then;
  if (a.length > MOST_TEXT || b.length > MOST_TEXT) return;
  type Piece = { path: string; form: (text: string) => string; a: string; b: string; same: number };
  const pieces: Piece[] = [];
  for (const [path, value] of own) {
    const one = textOf(value), other = textOf(last.get(path));
    if (!one || !other || one === other) continue;
    for (const form of typeof value === "string" ? FORMS : FORMS.slice(0, 1)) {
      const a = form(one), b = form(other);
      if (form === FORMS[0] || (a !== one && a !== b)) pieces.push({ path, form, a, b, same: alike(a, b) });
    }
  }
  pieces.sort((x, y) => y.a.length - x.a.length);
  let left = MOST_WAYS;
  const apart = (a: string, b: string): (string | Piece)[] | undefined => {
    if (a === b) return [a];
    if (left-- <= 0) return;
    // Up to where they differ it's the same text, and the value that makes the difference is there.
    const differ = alike(a, b);
    for (const piece of pieces) {
      const at = differ - piece.same;
      if (at < 0 || !a.startsWith(piece.a, at) || !b.startsWith(piece.b, at)) continue;
      const rest = apart(a.slice(at + piece.a.length), b.slice(at + piece.b.length));
      if (rest) return [a.slice(0, at), piece, ...rest];
    }
  };
  const parts = apart(a, b);
  return parts && ((its) => {
    let text = "";
    for (const part of parts) {
      const more = typeof part === "string" ? part : textOf(its.get(part.path));
      if (more === undefined) return;
      text += typeof part === "string" ? more : part.form(more);
    }
    return json ? JSON.stringify(text) : text;
  });
}
/** How many characters they begin with are the same. */
function alike(a: string, b: string) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/** It finds more than is worth asking for nothing. */
export const costly = (s: Search) => void (s.kind.misses = COSTLY);

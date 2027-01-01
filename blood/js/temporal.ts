// Temporal: dates, times, zones, calendars and durations. What's calculated, read or written is src/temporal.blood's business; here
// are the classes, in which order an app's objects are read, and the errors, worded as Bun's. The standard: https://tc39.es/proposal-temporal/

import { native } from "./native";
import { shownTemporal } from "./intl";

const { temporal: ask, temporalText: text, registers: R } = native;

type Options = Record<string, any>;
/** What an object holds. `day` and `ns`: a date and a time, or when it is in UTC. Of a duration, `all` are its ten numbers. */
export type Held = { kind: Kind; day: number; ns: number; cal: number; zone: Zone; all: number[] };
export type Kind = "PlainDate" | "PlainTime" | "PlainDateTime" | "PlainYearMonth" | "PlainMonthDay" | "Instant" | "ZonedDateTime" | "Duration";
/** `at`: its number in temporal.blood. */
export type Zone = { name: string; at: number };

// ---------- What's wrong ----------

const WRONG: string[] = [
  "", "date is outside the representable range for Temporal", "date-time is outside the representable range for Temporal", " epoch nanoseconds is outside of supported range for Temporal.Instant",
  "Temporal.Duration properties must be finite and of consistent sign", "month is out of range for this calendar year", "Day is out of range for the given month in this calendar", "monthCode is not valid for this calendar", "monthCode does not exist in this calendar year",
  "month does not match monthCode", "era is not valid for this calendar", "year is inconsistent with era and eraYear", "invalid date string", "ambiguous instant: use a 'disambiguation' option to resolve",
  "nonexistent instant: local time does not exist in this time zone (DST gap)", "offset does not agree with timezone for the given date/time", "cannot round relative to a time zone transition that skips an entire day",
  "no start of day: time zone has no future transitions", "YearMonth is not within representable range",
];
const DURATION_RANGE = 4, INSTANT_RANGE = 3;
function checked(status: number): void {
  if (status) throw new RangeError(WRONG[-status]);
}
/** The number that was asked for. */
function one(status: number): number {
  checked(status);
  return R[0]!;
}

// ---------- Objects ----------

/** Puts something on an object that only this file can see. */
class Holds extends (function (o: object) { return o; } as unknown as new (o: object) => object) {
  #held: Held;
  constructor(o: object, held: Held) {
    super(o);
    this.#held = held;
  }
  static of(o: object): Held | undefined {
    return #held in o ? (o as Holds).#held : undefined;
  }
}
const isObject = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";
/** What a Temporal object holds, or nothing if it's none. */
const heldBy = (v: unknown): Held | undefined => (isObject(v) ? Holds.of(v) : undefined);

const UTC: Zone = { name: "UTC", at: 0 }, NOWHERE: Zone = { name: "", at: -1 }, NONE: number[] = [];
const held = (kind: Kind, day: number, ns: number, cal = 0, zone = NOWHERE, all = NONE): Held => ({ kind, day, ns, cal, zone, all });

const prototypes = {} as Record<Kind, object>;
const made = (h: Held): any => {
  const o = Object.create(prototypes[h.kind]);
  new Holds(o, h);
  return o;
};

const plainDate = (day: number, cal: number) => made(held("PlainDate", day, 0, cal));
const plainTime = (ns: number) => made(held("PlainTime", 0, ns));
const plainDateTime = (day: number, ns: number, cal: number) => made(held("PlainDateTime", day, ns, cal));
const yearMonth = (day: number, cal: number) => made(held("PlainYearMonth", day, 0, cal));
const monthDay = (day: number, cal: number) => made(held("PlainMonthDay", day, 0, cal));
const instant = (day: number, ns: number) => made(held("Instant", day, ns));
const zoned = (day: number, ns: number, cal: number, zone: Zone) => made(held("ZonedDateTime", day, ns, cal, zone));
const duration = (all: number[]) => made(held("Duration", 0, 0, 0, NOWHERE, all));

shownTemporal.heldBy = heldBy;
shownTemporal.calendarName = (cal) => CALENDARS[cal]!;

const hidden = (value: unknown) => ({ value, writable: true, enumerable: false, configurable: true });

/** A class. `make` checks what it's called with. Methods and getters get what `this` holds. */
function define(kind: Kind, length: number, make: (...args: any[]) => Held, parts: Record<string, (h: Held) => unknown>, methods: Record<string, (...args: any[]) => unknown> & ThisType<Held>, own: object) {
  const C = {
    [kind]: function (this: unknown, ...args: any[]) {
      if (!new.target) throw new TypeError(`calling ${kind} constructor without new is invalid`);
      const h = Reflect.apply(make, undefined, args), prototype = new.target.prototype, o = Object.create(isObject(prototype) ? prototype : prototypes[kind]);
      new Holds(o, h);
      return o;
    },
  }[kind]!;
  const its = (o: unknown, name: string): Held => {
    const h = heldBy(o);
    if (!h || h.kind !== kind) throw new TypeError(`Temporal.${kind}.prototype.${name} called on value that's not a ${kind}`);
    return h;
  };
  const prototype = (prototypes[kind] = C.prototype);
  Object.defineProperty(C, "length", { value: length, configurable: true });
  for (const [name, method] of Object.entries(methods)) {
    const { length } = method;
    const as = { [name](this: unknown, ...args: any[]) { return method.apply(its(this, name), args); } }[name]!;
    Object.defineProperty(as, "length", { value: length, configurable: true });
    Object.defineProperty(prototype, name, hidden(as));
  }
  for (const [name, part] of Object.entries(parts)) Object.defineProperty(prototype, name, { get: Object.getOwnPropertyDescriptor({ get [name]() { return part(its(this, name)); } }, name)!.get, enumerable: false, configurable: true });
  Object.defineProperty(prototype, "valueOf", hidden({ valueOf() { throw new TypeError(`Temporal.${kind}.prototype.valueOf must not be called. To compare ${kind} values, use Temporal.${kind}.${kind === "PlainMonthDay" ? "prototype.equals" : "compare"}`); } }.valueOf));
  Object.defineProperty(prototype, Symbol.toStringTag, { value: `Temporal.${kind}`, configurable: true });
  for (const [name, value] of Object.entries(own)) Object.defineProperty(C, name, hidden(value));
  Object.defineProperty(C, "prototype", { writable: false });
  return C;
}

// ---------- Numbers ----------

function truncated(value: unknown, message: string): number {
  const n = +(value as any);
  if (!Number.isFinite(n)) throw new RangeError(message);
  return Math.trunc(n) + 0;
}
function positive(value: unknown, name: string): number {
  const message = `${name} must be positive and finite`, n = truncated(value, message);
  if (n <= 0) throw new RangeError(message);
  return n;
}
function integral(value: unknown): number {
  const n = +(value as any);
  if (!Number.isInteger(n)) throw new RangeError("Temporal.Duration properties must be integers");
  return n + 0;
}

const DAY = 86_400_000_000_000, DAY_BIG = 86_400_000_000_000n;
/** As a day and what's left of it, in `found`. */
const found = { day: 0, ns: 0 };
function split(ns: bigint): typeof found {
  let day = ns / DAY_BIG, rest = ns % DAY_BIG;
  if (rest < 0n) day--, (rest += DAY_BIG);
  // Further away than any: near enough to be told so.
  found.day = Math.max(-1e9, Math.min(1e9, Number(day)));
  found.ns = Number(rest);
  return found;
}
function instantFrom(ns: bigint): typeof found {
  const at = split(ns);
  if (ask(25, at.day, at.ns, 0)) throw new RangeError(`${ns}${WRONG[INSTANT_RANGE]}`);
  return at;
}
function bigFrom(value: unknown): bigint {
  const plain = isObject(value) ? primitive(value, "number") : value;
  if (typeof plain === "number") throw new TypeError("Invalid argument type in ToBigInt operation");
  return BigInt(plain as any);
}
function primitive(value: object, hint: "string" | "number"): unknown {
  const as = (value as any)[Symbol.toPrimitive];
  if (as !== undefined && as !== null) {
    const got = as.call(value, hint);
    if (isObject(got)) throw new TypeError("Symbol.toPrimitive returned an object");
    return got;
  }
  for (const name of hint === "string" ? ["toString", "valueOf"] : ["valueOf", "toString"]) {
    const method = (value as any)[name];
    if (typeof method !== "function") continue;
    const got = method.call(value);
    if (!isObject(got)) return got;
  }
  throw new TypeError("No default value");
}
const nanoseconds = (h: { day: number; ns: number }) => BigInt(h.day) * DAY_BIG + BigInt(h.ns);
const milliseconds = (h: { day: number; ns: number }) => h.day * 86_400_000 + Math.floor(h.ns / 1_000_000);

// ---------- Calendars ----------

/** In the order that temporal.blood has them. */
const CALENDARS = ["iso8601", "buddhist", "chinese", "coptic", "dangi", "ethioaa", "ethiopic", "gregory", "hebrew", "indian", "islamic-civil", "islamic-tbla", "islamic-umalqura", "japanese", "persian", "roc"];
const ALSO: Record<string, string> = { islamicc: "islamic-civil", "ethiopic-amete-alem": "ethioaa" };
const ERAS = ["aa", "ah", "am", "ap", "bce", "be", "bh", "broc", "ce", "heisei", "meiji", "reiwa", "roc", "shaka", "showa", "taisho"];
const ERAS_ALSO: Record<string, string> = { ad: "ce", bc: "bce" };
const ISO = 0;

const small = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
function calendarNamed(name: string): number {
  const as = small(name), at = CALENDARS.indexOf(ALSO[as] ?? as);
  if (at < 0) throw new RangeError(`'${name}' is not a valid calendar identifier`);
  return at;
}
const calendarName = (cal: number) => CALENDARS[cal]!;
const hasCalendar = (h: Held | undefined) => h !== undefined && h.kind !== "PlainTime" && h.kind !== "Instant" && h.kind !== "Duration";
function calendarFrom(value: unknown): number {
  const h = heldBy(value);
  if (hasCalendar(h)) return h!.cal;
  if (typeof value !== "string") throw new TypeError("calendar must be a string or Temporal object");
  if (/^[a-z0-9-]+$/i.test(value)) {
    const as = small(value), at = CALENDARS.indexOf(ALSO[as] ?? as);
    if (at >= 0) return at;
  }
  // A date or a time says which calendar it's in.
  for (const what of [0, 1, 2, 3]) if (!ask(21, what, value)) return R[8] ? calendarNamed(value.slice(R[7], R[8])) : ISO;
  throw new RangeError(`'${value}' is not a valid calendar identifier`);
}
function calendarOf(item: any): number {
  const h = heldBy(item);
  if (hasCalendar(h)) return h!.cal;
  const value = item.calendar;
  return value === undefined ? ISO : calendarFrom(value);
}
function sameCalendar(a: Held, b: Held, what: string) {
  if (a.cal !== b.cal) throw new RangeError(`cannot compute difference between ${what} with different calendars`);
}

const codeText = (code: number) => `M${String(code >> 1).padStart(2, "0")}${code & 1 ? "L" : ""}`;
function codeFrom(value: unknown): number {
  const s = isObject(value) ? primitive(value, "string") : value;
  if (typeof s !== "string") throw new TypeError("monthCode must be a string");
  const found = /^M(\d\d)(L?)$/.exec(s);
  if (!found || (found[1] === "00" && !found[2])) throw new RangeError("Invalid monthCode");
  return Number(found[1]) * 2 + (found[2] ? 1 : 0);
}

// ---------- Zones ----------

const zones = new Map<string, Zone>();
function offsetZone(minutes: number): Zone {
  const name = `${minutes < 0 ? "-" : "+"}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0")}:${String(Math.abs(minutes) % 60).padStart(2, "0")}`;
  return { name, at: minutes - 20_000 };
}
function zoneNamed(name: string): Zone {
  const known = zones.get(name);
  if (known) return known;
  if (/^[+-]/.test(name)) {
    if (ask(24, name) || R[1]) throw new RangeError(`'${name}' is not a valid time zone identifier`);
    return offsetZone(R[0]! / 60_000_000_000);
  }
  const as = shownTemporal.zoneName(name);
  if (as === undefined) throw new RangeError(`'${name}' contains an invalid time zone identifier`);
  let zone = zones.get(as);
  if (!zone) zones.set(as, (zone = as === "UTC" ? UTC : { name: as, at: native.temporalZone(shownTemporal.icuZone(as)) }));
  return zone;
}
function zoneFrom(value: unknown): Zone {
  const h = heldBy(value);
  if (h?.kind === "ZonedDateTime") return h.zone;
  if (typeof value !== "string") throw new TypeError("time zone must be a string");
  if (!ask(23, value)) return zoneNamed(value);
  // A date with a time says which zone it's in.
  if (ask(21, 0, value) || Number.isNaN(R[1]!)) throw new RangeError(`'${value}' is not a valid time zone identifier`);
  if (R[6]) return zoneNamed(value.slice(R[5], R[6]));
  if (R[2]) return UTC;
  if (Number.isNaN(R[3]!) || R[4]) throw new RangeError(`'${value}' is not a valid time zone identifier`);
  return offsetZone(R[3]! / 60_000_000_000);
}
const sameZone = (a: Zone, b: Zone) => a.name === b.name || (a.at >= 0 && b.at >= 0 && shownTemporal.canonicalZone(a.name) === shownTemporal.canonicalZone(b.name));
/** What clocks show there, in R: day, ns, and how far that is from UTC. */
function local(h: Held): { day: number; ns: number; offset: number } {
  checked(ask(15, h.zone.at, h.day, h.ns));
  return { day: R[0]!, ns: R[1]!, offset: R[2]! };
}
function exact(zone: Zone, day: number, ns: number, which = 0, offset = NaN, how = 0, minutes = false): { day: number; ns: number } {
  checked(ask(16, zone.at, day, ns, which, offset, how, minutes ? 1 : 0));
  return { day: R[0]!, ns: R[1]! };
}
function startOfDay(zone: Zone, day: number): { day: number; ns: number } {
  checked(ask(17, zone.at, day));
  return { day: R[0]!, ns: R[1]! };
}

// ---------- Options ----------

function optionsFrom(options: unknown): Options {
  if (options === undefined) return Object.create(null);
  if (!isObject(options)) throw new TypeError("options argument is not an object or undefined");
  return options;
}
function choice(options: Options, name: string, values: readonly string[], fallback: number): number {
  const value = options[name];
  if (value === undefined) return fallback;
  const at = values.indexOf(`${value}`);
  if (at < 0) throw new RangeError(`${name} must be ${values.length === 2 ? `"${values[0]}" or "${values[1]}"` : name === "roundingMode" || name === "timeZoneName" || name === "calendarName" ? values.map((v, i) => (i === values.length - 1 ? `or "${v}"` : `"${v}"`)).join(", ") : `one of ${values.map((v, i) => (i === values.length - 1 ? `or "${v}"` : `"${v}"`)).join(", ")}`}`);
  return at;
}
const OVERFLOW = ["constrain", "reject"], DISAMBIGUATION = ["compatible", "earlier", "later", "reject"], OFFSET = ["use", "prefer", "ignore", "reject"], CALENDAR_NAME = ["auto", "always", "never", "critical"], ZONE_NAME = ["auto", "never", "critical"];
/** In the order that temporal.blood has them. */
const MODES = ["ceil", "floor", "expand", "trunc", "halfCeil", "halfFloor", "halfExpand", "halfTrunc", "halfEven"];
const CEIL = 0, TRUNC = 3, HALF_EXPAND = 6;
/** For what's turned round. */
const TURNED = [1, 0, 2, 3, 5, 4, 6, 7, 8];
const overflowOf = (options: unknown) => choice(optionsFrom(options), "overflow", OVERFLOW, 0);

const UNITS = ["year", "month", "week", "day", "hour", "minute", "second", "millisecond", "microsecond", "nanosecond"];
const YEAR = 0, MONTH = 1, WEEK = 2, DAYS = 3, HOUR = 4, MINUTE = 5, SECOND = 6, NANOSECOND = 9;
/** Nothing was said, and "auto". */
const UNSAID = -1, AUTO = -2;
const UNIT_NS = [0, 0, 0, DAY, 3_600_000_000_000, 60_000_000_000, 1_000_000_000, 1_000_000, 1000, 1];
/** How many of them the next larger unit has. */
const MOST = [Infinity, Infinity, Infinity, Infinity, 24, 60, 60, 1000, 1000, 1000];

function unitFrom(value: unknown, name: string): number {
  const s = `${value}`;
  if (s === "auto" && name === "largestUnit") return AUTO;
  const at = UNITS.indexOf(s), plural = at < 0 && s.endsWith("s") ? UNITS.indexOf(s.slice(0, -1)) : at;
  if (plural < 0) throw new RangeError(`${name} is an invalid Temporal unit`);
  return plural;
}
function unitOf(options: Options, name: string): number {
  const value = options[name];
  return value === undefined ? UNSAID : unitFrom(value, name);
}
function incrementOf(options: Options): number {
  const value = options.roundingIncrement;
  if (value === undefined) return 1;
  const n = truncated(value, "roundingIncrement must be a finite integer");
  if (n < 1 || n > 1e9) throw new RangeError("roundingIncrement must be in the range 1 to 10^9 inclusive");
  return n;
}
function checkIncrement(n: number, most: number, all = false) {
  if (most === Infinity) return;
  if (all ? n > most : n >= most && n !== 1) throw new RangeError("rounding increment is out of range");
  if (most % n) throw new RangeError("roundingIncrement does not divide evenly");
}
const modeOf = (options: Options, fallback: number) => choice(options, "roundingMode", MODES, fallback);
const inRange = (unit: number, from: number, to: number, name: string) => {
  if (unit >= 0 && (unit < from || unit > to)) throw new RangeError(`${name} is a disallowed unit`);
};

/** until() and since(): the units from `from` to `to`, and which is the largest if nobody says. */
function differenceOptions(options: unknown, back: boolean, from: number, to: number, usual: number, not = UNSAID): [largest: number, smallest: number, increment: number, mode: number] {
  const o = optionsFrom(options);
  let largest = unitOf(o, "largestUnit");
  const increment = incrementOf(o), mode = modeOf(o, TRUNC), said = unitOf(o, "smallestUnit"), smallest = said === UNSAID ? to : said;
  inRange(largest, from, to, "largestUnit");
  if (largest === not && largest >= 0) throw new RangeError("largestUnit is a disallowed unit");
  inRange(smallest, from, to, "smallestUnit");
  if (smallest === not) throw new RangeError("smallestUnit is a disallowed unit");
  if (largest < 0) largest = Math.min(usual, smallest);
  if (largest > smallest) throw new RangeError("smallestUnit must be smaller than largestUnit");
  checkIncrement(increment, MOST[smallest]!);
  return [largest, smallest, increment, back ? TURNED[mode]! : mode];
}
function between(cal: number, zone: number, a: { day: number; ns: number }, b: { day: number; ns: number }, units: number[], back: boolean) {
  checked(ask(7, cal, zone, a.day, a.ns, b.day, b.ns, units, back ? -1 : 1));
  return duration(ten());
}

/** What round() is told: one unit as a text, or an object. */
function roundOptions(to: unknown, what: string): Options {
  if (to === undefined) throw new TypeError(`${what} requires an options argument`);
  if (typeof to === "string") return Object.assign(Object.create(null), { smallestUnit: to });
  return optionsFrom(to);
}

/** How many digits of a second are written, as a number that temporal.blood knows, and to how many ns that rounds. */
function precisionOf(digits: number, unit: number): [precision: number, step: number] {
  if (unit === MINUTE) return [-2, UNIT_NS[MINUTE]!];
  if (unit >= SECOND) return [(unit - SECOND) * 3, UNIT_NS[unit]!];
  return digits < 0 ? [-1, 1] : [digits, 10 ** (9 - digits)];
}
function digitsOf(options: Options): number {
  const value = options.fractionalSecondDigits;
  if (value === undefined) return -1;
  if (typeof value !== "number") {
    if (`${value}` !== "auto") throw new RangeError(`fractionalSecondDigits must be 'auto' or 0 through 9, not ${value}`);
    return -1;
  }
  const n = Math.floor(value);
  if (!(n >= 0 && n <= 9)) throw new RangeError(`fractionalSecondDigits must be 'auto' or 0 through 9, not ${value}`);
  return n;
}
function smallestShown(unit: number, kind: string) {
  if (unit === HOUR) throw new RangeError(`smallestUnit cannot be "hour" for ${kind}.toString`);
  inRange(unit, MINUTE, NANOSECOND, "smallestUnit");
}
const calendarShown = (cal: number, how: number) => (how === 2 || (how === 0 && cal === ISO) ? "" : `[${how === 3 ? "!" : ""}u-ca=${calendarName(cal)}]`);

// ---------- What objects say ----------

/** In alphabetical order, as they're read. */
const ALL_FIELDS = ["day", "era", "eraYear", "hour", "microsecond", "millisecond", "minute", "month", "monthCode", "nanosecond", "offset", "second", "timeZone", "year"];
type Fields = { day?: number; era?: string; eraYear?: number; hour?: number; microsecond?: number; millisecond?: number; minute?: number; month?: number; monthCode?: number; nanosecond?: number; offset?: number; second?: number; timeZone?: Zone; year?: number };
const TIMES = ["hour", "minute", "second", "millisecond", "microsecond", "nanosecond"] as const;
const hasEras = (cal: number) => cal !== ISO && cal !== 2 && cal !== 4;

/** `names`: which of them, with "+" before those that must be there. */
function fieldsOf(item: any, cal: number, names: string[], partial = false): Fields {
  const out: Options = {};
  let any = false;
  for (let i = 0; i < ALL_FIELDS.length; i++) {
    const name = ALL_FIELDS[i]!;
    if (!(names.includes(name) || ((name === "era" || name === "eraYear") && names.includes("year") && hasEras(cal)))) continue;
    const value = item[name];
    if (value === undefined) {
      if (name === "timeZone" && names.includes("+timeZone")) throw new TypeError("timeZone property must be present");
      continue;
    }
    any = true;
    if (name === "month" || name === "day") out[name] = positive(value, name);
    else if (name === "monthCode") out[name] = codeFrom(value);
    else if (name === "era") out[name] = `${value}`;
    else if (name === "timeZone") out[name] = zoneFrom(value);
    else if (name === "offset") {
      const s = isObject(value) ? primitive(value, "string") : value;
      if (typeof s !== "string") throw new TypeError("offset must be a string");
      if (ask(24, s)) throw new RangeError(`'${s}' is not a valid UTC offset string`);
      out[name] = R[0];
    } else out[name] = truncated(value, name === "year" || name === "eraYear" ? `${name} must be finite` : "Temporal time properties must be finite");
  }
  if (partial && !any) throw new TypeError("Object must contain at least one Temporal date property");
  return out;
}
const DATE_FIELDS = ["day", "month", "monthCode", "year"], DATETIME_FIELDS = [...DATE_FIELDS, ...TIMES], ZONED_FIELDS = [...DATETIME_FIELDS, "offset", "timeZone"];

const A_DATE = 0, A_MONTH_DAY = 1, A_MONTH = 2;
/** The day that they say. */
function dayFrom(cal: number, f: Fields, reject: number, what = A_DATE): number {
  // What's missing comes before what's wrong.
  const eras = hasEras(cal) && f.era !== undefined && f.eraYear !== undefined;
  if ((what !== A_MONTH_DAY || (cal !== ISO && (f.month !== undefined || f.monthCode === undefined))) && f.year === undefined && !eras) throw new TypeError("year property must be present");
  if (hasEras(cal) && (f.era === undefined) !== (f.eraYear === undefined)) throw new TypeError("era and eraYear must both be present or both absent");
  if (what !== A_MONTH && f.day === undefined) throw new TypeError("day property must be present");
  if (f.month === undefined && f.monthCode === undefined) throw new TypeError("month or monthCode property must be present");
  let era = NaN;
  if (eras) {
    era = ERAS.indexOf(ERAS_ALSO[f.era!] ?? f.era!);
  }
  return one(ask(3, cal, reject, era, eras ? f.eraYear! : NaN, f.year ?? NaN, f.month ?? NaN, f.monthCode ?? NaN, what === A_MONTH ? 1 : f.day!, what));
}
const LIMITS = [23, 59, 59, 999, 999, 999], SIZES = [3_600_000_000_000, 60_000_000_000, 1_000_000_000, 1_000_000, 1000, 1];
function timeFrom(all: readonly number[], reject: number): number {
  let ns = 0;
  for (let i = 0; i < 6; i++) {
    const n = all[i]!, most = LIMITS[i]!;
    if (reject && !(n >= 0 && n <= most)) throw new RangeError(`${TIMES[i]} is out of range`);
    ns += Math.min(Math.max(n, 0), most) * SIZES[i]!;
  }
  return ns;
}
const timeOf = (f: Options, reject: number, before?: number[]) => timeFrom(TIMES.map((name, i) => f[name] ?? before?.[i] ?? 0), reject);
const partsOf = (ns: number) => SIZES.map((size, i) => Math.floor(ns / size) % (i ? LIMITS[i]! + 1 : 24));

/** What's left of a date's own fields next to those that replace some. */
function merged(h: { day: number; cal: number }, f: Fields, what = A_DATE): Fields {
  const out: Fields = { ...f };
  const field = (which: number) => one(ask(2, h.cal, h.day, which));
  if (f.month === undefined && f.monthCode === undefined) out.monthCode = field(2);
  if (what !== A_MONTH_DAY && f.year === undefined && f.era === undefined && f.eraYear === undefined) out.year = field(0);
  if (what !== A_MONTH && f.day === undefined) out.day = field(3);
  return out;
}
function partialFrom(item: any, message: string) {
  if (!isObject(item)) throw new TypeError(message);
  const h = heldBy(item);
  if ((h && h.kind !== "Instant" && h.kind !== "Duration") || (item as any).calendar !== undefined || (item as any).timeZone !== undefined) throw new TypeError("argument must be a partial Temporal object");
}

// ---------- From anything ----------

/** What a text says, after temporal.blood has read it. `zone` and `calendar` by name. */
const A_TIME = 1, AN_INSTANT = 4;
type Read = { day: number; ns: number; utc: boolean; offset: number; seconds: boolean; zone?: string; cal: number; short: boolean };
function read(s: string, what: number, message: string): Read {
  if (ask(21, what, s)) throw new RangeError(message);
  const day = R[0]!, ns = R[1]!, utc = R[2], offset = R[3]!, seconds = R[4], from = R[5], to = R[6], from_ = R[7], to_ = R[8], short = R[9];
  const zone = to ? s.slice(from, to) : undefined;
  return { day, ns, utc: !!utc, offset, seconds: !!seconds, zone, cal: what !== A_TIME && what !== AN_INSTANT && to_ ? calendarNamed(s.slice(from_, to_)) : ISO, short: !!short };
}

function dateFrom(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "PlainDate" || h?.kind === "PlainDateTime") return overflowOf(options), held("PlainDate", h.day, 0, h.cal);
    if (h?.kind === "ZonedDateTime") {
      const { day } = local(h);
      overflowOf(options);
      return held("PlainDate", day, 0, h.cal);
    }
    const cal = calendarOf(item), f = fieldsOf(item, cal, DATE_FIELDS);
    return held("PlainDate", dayFrom(cal, f, overflowOf(options)), 0, cal);
  }
  if (typeof item !== "string") throw new TypeError("can only convert to PlainDate from object or string values");
  const r = read(item, 0, "invalid date string");
  if (r.utc) throw new RangeError("invalid date string");
  overflowOf(options);
  if (Math.abs(r.day) > 1e8 && r.day !== -1e8 - 1) throw new RangeError(WRONG[1]);
  return held("PlainDate", r.day, 0, r.cal);
}

function timeFromAny(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "PlainTime" || h?.kind === "PlainDateTime") return overflowOf(options), held("PlainTime", 0, h.ns);
    if (h?.kind === "ZonedDateTime") {
      const { ns } = local(h);
      overflowOf(options);
      return held("PlainTime", 0, ns);
    }
    const f = timeFields(item);
    return held("PlainTime", 0, timeOf(f, overflowOf(options)));
  }
  if (typeof item !== "string") throw new TypeError("can only convert to PlainTime from object or string values");
  const r = read(item, 1, "invalid time string");
  if (r.utc) throw new RangeError("invalid time string");
  overflowOf(options);
  return held("PlainTime", 0, r.ns);
}
function timeFields(item: any): Options {
  const out: Options = {};
  let any = false;
  for (const name of ["hour", "microsecond", "millisecond", "minute", "nanosecond", "second"]) {
    const value = item[name];
    if (value === undefined) continue;
    any = true;
    out[name] = truncated(value, `${name} property must be finite`);
  }
  if (!any) throw new TypeError("Object must contain at least one Temporal time property");
  return out;
}
/** Midnight if there's none. */
const timeOr = (item: unknown) => (item === undefined ? 0 : timeFromAny(item).ns);

function checkLocal(day: number, ns: number) {
  checked(ask(25, day, ns, 1));
}
function dateTimeFrom(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "PlainDateTime") return overflowOf(options), h;
    if (h?.kind === "PlainDate") {
      overflowOf(options);
      checkLocal(h.day, 0);
      return held("PlainDateTime", h.day, 0, h.cal);
    }
    if (h?.kind === "ZonedDateTime") {
      const { day, ns } = local(h);
      overflowOf(options);
      return held("PlainDateTime", day, ns, h.cal);
    }
    const cal = calendarOf(item), f = fieldsOf(item, cal, DATETIME_FIELDS), reject = overflowOf(options), day = dayFrom(cal, f, reject), ns = timeOf(f, reject);
    checkLocal(day, ns);
    return held("PlainDateTime", day, ns, cal);
  }
  if (typeof item !== "string") throw new TypeError("can only convert to PlainDateTime from object or string values");
  const r = read(item, 0, "invalid date string");
  if (r.utc) throw new RangeError("invalid date string");
  overflowOf(options);
  const ns = r.ns || 0;
  checkLocal(r.day, ns);
  return held("PlainDateTime", r.day, ns, r.cal);
}

function yearMonthFrom(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "PlainYearMonth") return overflowOf(options), h;
    const cal = calendarOf(item), f = fieldsOf(item, cal, ["month", "monthCode", "year"]);
    return held("PlainYearMonth", monthFrom(cal, f, overflowOf(options)), 0, cal);
  }
  if (typeof item !== "string") throw new TypeError("can only convert to PlainYearMonth from object or string values");
  const r = read(item, 2, "invalid date string");
  if (r.utc || (r.short && r.cal !== ISO)) throw new RangeError("invalid date string");
  overflowOf(options);
  return held("PlainYearMonth", firstOf(r.cal, r.day), 0, r.cal);
}
/** The first day of a month, if any of it is in range. */
function monthFrom(cal: number, f: Fields, reject: number): number {
  return dayFrom(cal, f, reject, A_MONTH);
}
const firstOf = (cal: number, day: number) => one(ask(26, cal, Math.max(-2e8, Math.min(2e8, day))));

function monthDayFrom(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "PlainMonthDay") return overflowOf(options), h;
    const cal = calendarOf(item), f = fieldsOf(item, cal, DATE_FIELDS);
    return held("PlainMonthDay", dayFrom(cal, f, overflowOf(options), A_MONTH_DAY), 0, cal);
  }
  if (typeof item !== "string") throw new TypeError("can only convert to PlainMonthDay from object or string values");
  const r = read(item, 3, "invalid date string");
  if (r.utc || (r.short && r.cal !== ISO)) throw new RangeError("invalid date string");
  overflowOf(options);
  if (r.cal !== ISO && Math.abs(r.day) > 1e8 && r.day !== -1e8 - 1) throw new RangeError(WRONG[1]);
  const code = one(ask(2, r.cal, r.day, 2));
  return held("PlainMonthDay", dayFrom(r.cal, { monthCode: code, day: one(ask(2, r.cal, r.day, 3)) }, 0, A_MONTH_DAY), 0, r.cal);
}

function instantFromAny(item: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "Instant" || h?.kind === "ZonedDateTime") return held("Instant", h.day, h.ns);
    item = primitive(item, "string");
  }
  if (typeof item !== "string") throw new TypeError("can only convert to Instant from object or string values");
  const message = `'${item}' is not a valid Temporal.Instant string`, r = read(item, AN_INSTANT, message);
  if (Number.isNaN(r.ns) || (!r.utc && Number.isNaN(r.offset))) throw new RangeError(message);
  const at = exact(UTC, r.day, r.ns, 0, r.utc ? 0 : r.offset, 0);
  return held("Instant", at.day, at.ns);
}

/** InterpretISODateTimeOffset(): `offset` is NaN without one, and `ns` NaN for when the day begins. */
function zonedAt(zone: Zone, day: number, ns: number, utc: boolean, offset: number, minutes: boolean, which: number, how: number) {
  if (Number.isNaN(ns)) return startOfDay(zone, day);
  if (utc) return exact(zone, day, ns, 0, 0, 0);
  return exact(zone, day, ns, which, offset, how, minutes);
}
function zonedFrom(item: unknown, options?: unknown): Held {
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "ZonedDateTime") {
      const o = optionsFrom(options);
      choice(o, "disambiguation", DISAMBIGUATION, 0), choice(o, "offset", OFFSET, 3), choice(o, "overflow", OVERFLOW, 0);
      return h;
    }
    const cal = calendarOf(item), f = fieldsOf(item, cal, [...ZONED_FIELDS, "+timeZone"]);
    const o = optionsFrom(options), which = choice(o, "disambiguation", DISAMBIGUATION, 0), how = choice(o, "offset", OFFSET, 3), reject = choice(o, "overflow", OVERFLOW, 0);
    const day = dayFrom(cal, f, reject), at = zonedAt(f.timeZone!, day, timeOf(f, reject), false, f.offset ?? NaN, false, which, how);
    return held("ZonedDateTime", at.day, at.ns, cal, f.timeZone!);
  }
  if (typeof item !== "string") throw new TypeError("can only convert to ZonedDateTime from object or string values");
  const message = `'${item}' is not a valid Temporal.ZonedDateTime string`, r = read(item, 0, message);
  if (r.zone === undefined) throw new RangeError(message);
  let zone: Zone;
  try {
    zone = zoneNamed(r.zone);
  } catch {
    throw new RangeError(`'${item}' contains an invalid time zone identifier`);
  }
  const o = optionsFrom(options), which = choice(o, "disambiguation", DISAMBIGUATION, 0), how = choice(o, "offset", OFFSET, 3);
  choice(o, "overflow", OVERFLOW, 0);
  const at = zonedAt(zone, r.day, r.ns, r.utc, r.offset, !r.seconds, which, how);
  return held("ZonedDateTime", at.day, at.ns, r.cal, zone);
}

// ---------- Durations ----------

const NAMES = ["years", "months", "weeks", "days", "hours", "minutes", "seconds", "milliseconds", "microseconds", "nanoseconds"];
const BY_NAME = ["days", "hours", "microseconds", "milliseconds", "minutes", "months", "nanoseconds", "seconds", "weeks", "years"];
const ten = (): number[] => [R[0]!, R[1]!, R[2]!, R[3]!, R[4]!, R[5]!, R[6]!, R[7]!, R[8]!, R[9]!];
const turned = (all: number[]) => all.map((n) => -n + 0);

function durationChecked(all: number[]): number[] {
  if (ask(8, all)) {
    throw new RangeError(WRONG[DURATION_RANGE]);
  }
  return all;
}
/** What's there of them, over `all`. */
function durationFields(item: any, all: number[]): number[] {
  let any = false;
  BY_NAME.forEach((name) => {
    const value = item[name];
    if (value === undefined) return;
    any = true;
    all[NAMES.indexOf(name)] = integral(value);
  });
  if (!any) throw new TypeError("Object must contain at least one Temporal.Duration property");
  return durationChecked(all);
}
function durationFrom(item: unknown): number[] {
  const h = heldBy(item);
  if (h?.kind === "Duration") return h.all;
  if (isObject(item)) return durationFields(item, new Array(10).fill(0));
  if (typeof item !== "string") throw new TypeError("can only convert to Duration from object or string values");
  const status = ask(22, item);
  if (status) throw new RangeError(status === -DURATION_RANGE ? WRONG[DURATION_RANGE] : `'${item}' is not a valid Duration string`);
  return ten();
}
const isZero = (all: number[], from: number, to: number) => all.slice(from, to).every((n) => n === 0);
const signOf = (all: number[]) => Math.sign(all.find((n) => n !== 0) ?? 0);
const largestOf = (all: number[]) => Math.min(NANOSECOND, all.findIndex((n) => n !== 0) >>> 0);
/** add() and subtract() on what the clock counts only. */
function timeOnly(item: unknown, back: boolean): number[] {
  const all = durationFrom(item);
  return back ? turned(all) : all;
}

/** From where a duration is counted: its calendar, zone, day and ns. Without one, -1. */
type From = [cal: number, zone: number, day: number, ns: number];
const NO_FROM: From = [-1, -1, 0, 0];
function relativeTo(options: Options): From {
  const item = options.relativeTo;
  if (item === undefined) return NO_FROM;
  if (isObject(item)) {
    const h = heldBy(item);
    if (h?.kind === "ZonedDateTime") return [h.cal, h.zone.at, h.day, h.ns];
    if (h?.kind === "PlainDate" || h?.kind === "PlainDateTime") return [h.cal, -1, h.day, 0];
    const cal = calendarOf(item), f = fieldsOf(item, cal, ZONED_FIELDS), day = dayFrom(cal, f, 0), ns = timeOf(f, 0);
    if (!f.timeZone) return [cal, -1, day, 0];
    const at = zonedAt(f.timeZone, day, ns, false, f.offset ?? NaN, false, 0, 3);
    return [cal, f.timeZone.at, at.day, at.ns];
  }
  if (typeof item !== "string") throw new TypeError("relativeTo must be a string or Temporal object");
  const message = `'${item}' is not a valid date or ZonedDateTime string`, r = read(item, 0, message);
  if (r.zone === undefined) {
    if (r.utc) throw new RangeError(message);
    if (Math.abs(r.day) > 1e8 && r.day !== -1e8 - 1) throw new RangeError(`'${item}' is outside the representable range for a relativeTo parameter`);
    return [r.cal, -1, r.day, 0];
  }
  const zone = zoneNamed(r.zone), at = zonedAt(zone, r.day, r.ns, r.utc, r.offset, !r.seconds, 0, 3);
  return [r.cal, zone.at, at.day, at.ns];
}

const part = (i: number) => (h: Held) => h.all[i];
const Duration = define("Duration", 0, (...args) => {
  const all = NAMES.map((_, i) => (args[i] === undefined ? 0 : integral(args[i])));
  return held("Duration", 0, 0, 0, NOWHERE, durationChecked(all));
}, {
  ...Object.fromEntries(NAMES.map((name, i) => [name, part(i)])),
  sign: (h) => signOf(h.all),
  blank: (h) => signOf(h.all) === 0,
}, {
  with(item) {
    if (!isObject(item)) throw new TypeError("First argument to Temporal.Duration.prototype.with must be an object");
    return duration(durationFields(item, [...this.all]));
  },
  negated() { return duration(turned(this.all)); },
  abs() { return duration(this.all.map(Math.abs)); },
  add(item) { return summed(this.all, timeOnly(item, false)); },
  subtract(item) { return summed(this.all, timeOnly(item, true)); },
  round(to) {
    const o = roundOptions(to, "Temporal.Duration.prototype.round");
    let largest = unitOf(o, "largestUnit");
    const from = relativeTo(o), increment = incrementOf(o), mode = modeOf(o, HALF_EXPAND);
    let smallest = unitOf(o, "smallestUnit");
    const said = smallest !== UNSAID || largest !== UNSAID;
    if (smallest === UNSAID) smallest = NANOSECOND;
    const usual = Math.min(largestOf(this.all), smallest);
    if (!said) throw new RangeError("Cannot round without a smallestUnit or largestUnit option");
    if (largest < 0) largest = usual;
    if (largest > smallest) throw new RangeError("smallestUnit must be smaller than largestUnit");
    checkIncrement(increment, MOST[smallest]!);
    if (increment > 1 && smallest <= DAYS && largest !== smallest) throw new RangeError("Incompatible rounding increment and largest/smallest units");
    if (from[0] < 0 && (!isZero(this.all, 0, 3) || largest < DAYS)) throw new RangeError("Cannot round a duration of years, months, or weeks without a relativeTo option");
    checked(ask(10, this.all, largest, smallest, increment, mode, from));
    return duration(ten());
  },
  total(of) {
    if (of === undefined) throw new TypeError("Temporal.Duration.prototype.total requires an options argument");
    const o: Options = typeof of === "string" ? Object.assign(Object.create(null), { unit: of }) : optionsFrom(of);
    const from = relativeTo(o), value = o.unit;
    if (value === undefined) throw new RangeError("unit is required");
    const unit = unitFrom(value, "unit");
    if (from[0] < 0 && (!isZero(this.all, 0, 3) || unit < DAYS)) throw new RangeError("Cannot total a duration of years, months, or weeks without a relativeTo option");
    return one(ask(11, this.all, unit, 0, 0, 0, from));
  },
  toString(options = undefined) {
    const o = optionsFrom(options), digits = digitsOf(o), mode = modeOf(o, TRUNC), unit = unitOf(o, "smallestUnit");
    if (unit === HOUR || unit === MINUTE) throw new RangeError(`smallestUnit must not be "minute" or larger`);
    inRange(unit, SECOND, NANOSECOND, "smallestUnit");
    const [precision, step] = precisionOf(digits, unit);
    if (step === 1 || precision === -1) return text(5, this.all, precision);
    // Only its time is rounded, and what that makes goes as far up as it went before.
    const time = this.all.slice(4), largest = Math.min(largestOf(this.all), SECOND);
    const unitOfStep = step >= 1e9 ? SECOND : step >= 1e6 ? 7 : step >= 1e3 ? 8 : NANOSECOND;
    checked(ask(10, 0, 0, 0, 0, time, Math.max(largest, HOUR), unitOfStep, step / UNIT_NS[unitOfStep]!, mode, NO_FROM));
    const rounded = ten();
    for (let i = 0; i < 4; i++) rounded[i] = this.all[i]!;
    if (largest <= DAYS) rounded[3] = this.all[3]! + Math.trunc(rounded[4]! / 24), (rounded[4] = rounded[4]! % 24);
    return text(5, durationChecked(rounded.map((n) => n + 0)), precision);
  },
  toJSON() { return text(5, this.all, -1); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.duration(this.all, locales, options); },
}, {
  from(item: unknown) { return duration([...durationFrom(item)]); },
  compare(a: unknown, b: unknown, options = undefined) {
    const x = durationFrom(a), y = durationFrom(b), from = relativeTo(optionsFrom(options));
    if (x.every((n, i) => n === y[i])) return 0;
    if (from[0] < 0 && !(isZero(x, 0, 3) && isZero(y, 0, 3))) throw new RangeError("Cannot compare a duration of years, months, or weeks without a relativeTo option");
    return one(ask(12, x, 0, 0, 0, 0, from, y));
  },
});
function summed(a: number[], b: number[]) {
  const largest = Math.min(largestOf(a), largestOf(b));
  if (largest < DAYS) throw new RangeError("Cannot add or subtract durations with calendar units (years, months, or weeks)");
  checked(ask(9, a, b, largest));
  return duration(ten());
}

// ---------- Instants ----------

const instantText = (day: number, ns: number, zone: Zone | undefined, precision: number) => {
  if (!zone) return `${text(0, day, ns, precision)}Z`;
  const at = local(held("Instant", day, ns, 0, zone));
  return text(0, at.day, at.ns, precision) + offsetToMinutes(at.offset);
};
const offsetToMinutes = (ns: number) => text(4, Math.sign(ns) * Math.floor(Math.abs(ns) / 60_000_000_000 + 0.5) * 60_000_000_000 + 0);
function rounded(h: { day: number; ns: number }, step: number, mode: number) {
  checked(ask(13, h.day, h.ns, step, mode));
  return { day: R[0]!, ns: R[1]! };
}
function roundInstant(h: { day: number; ns: number }, step: number, mode: number) {
  const at = rounded(h, step, mode);
  checked(ask(25, at.day, at.ns, 0));
  return at;
}
function roundSettings(to: unknown, what: string, from: number): [unit: number, increment: number, mode: number] {
  const o = roundOptions(to, what), increment = incrementOf(o), mode = modeOf(o, HALF_EXPAND), value = o.smallestUnit;
  if (value === undefined) throw new RangeError("Cannot round without a smallestUnit option");
  const unit = unitFrom(value, "smallestUnit");
  inRange(unit, from, NANOSECOND, "smallestUnit");
  return [unit, increment, mode];
}
function instantAdd(h: Held, item: unknown, back: boolean) {
  const all = durationFrom(item);
  if (!isZero(all, 0, 4)) throw new RangeError("Cannot add or subtract durations with calendar units (years, months, or weeks)");
  checked(ask(14, h.day, h.ns, 0, 0, 0, 0, 0, 0, 0, 0, back ? turned(all) : all));
  const day = R[0]!, ns = R[1]!;
  if (ask(25, day, ns, 0)) throw new RangeError(`${back ? "Subtraction" : "Addition"} is outside of supported range for Temporal.Instant`);
  return instant(day, ns);
}
const instantBetween = (h: Held, other: unknown, options: unknown, back: boolean) => {
  const b = instantFromAny(other);
  return between(-1, -1, h, b, differenceOptions(options, back, HOUR, NANOSECOND, SECOND), back);
};
const order = (a: { day: number; ns: number }, b: { day: number; ns: number }) => Math.sign(a.day - b.day || a.ns - b.ns);

const Instant = define("Instant", 1, (ns) => {
  const at = instantFrom(bigFrom(ns));
  return held("Instant", at.day, at.ns);
}, { epochMilliseconds: milliseconds, epochNanoseconds: nanoseconds }, {
  add(item) { return instantAdd(this, item, false); },
  subtract(item) { return instantAdd(this, item, true); },
  until(other, options = undefined) { return instantBetween(this, other, options, false); },
  since(other, options = undefined) { return instantBetween(this, other, options, true); },
  round(to) {
    const [unit, increment, mode] = roundSettings(to, "Temporal.Instant.prototype.round", HOUR);
    checkIncrement(increment, DAY / UNIT_NS[unit]!, true);
    const at = roundInstant(this, UNIT_NS[unit]! * increment, mode);
    return instant(at.day, at.ns);
  },
  equals(other) { return order(this, instantFromAny(other)) === 0; },
  toZonedDateTimeISO(zone) { return zoned(this.day, this.ns, ISO, zoneFrom(zone)); },
  toString(options = undefined) {
    const o = optionsFrom(options), digits = digitsOf(o), mode = modeOf(o, TRUNC), unit = unitOf(o, "smallestUnit"), zone = o.timeZone;
    smallestShown(unit, "Instant");
    const as = zone === undefined ? undefined : zoneFrom(zone), [precision, step] = precisionOf(digits, unit), at = roundInstant(this, step, mode);
    return instantText(at.day, at.ns, as, precision);
  },
  toJSON() { return instantText(this.day, this.ns, undefined, -1); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
}, {
  from(item: unknown) {
    const h = instantFromAny(item);
    return instant(h.day, h.ns);
  },
  fromEpochMilliseconds(ms: unknown) {
    const n = +(ms as any);
    if (!Number.isInteger(n)) throw new RangeError(`${n} is not a valid integer number of epoch milliseconds`);
    const at = instantFrom(BigInt(n) * 1_000_000n);
    return instant(at.day, at.ns);
  },
  fromEpochNanoseconds(ns: unknown) {
    const at = instantFrom(bigFrom(ns));
    return instant(at.day, at.ns);
  },
  compare(a: unknown, b: unknown) { return order(instantFromAny(a), instantFromAny(b)); },
});

// ---------- Dates ----------

const fieldOf = (which: number) => (h: Held) => {
  const n = one(ask(2, h.cal, h.day, which));
  return Number.isNaN(n) ? undefined : n;
};
const YEAR_PARTS: Record<string, (h: Held) => unknown> = {
  calendarId: (h) => calendarName(h.cal),
  year: fieldOf(0), month: fieldOf(1), monthCode: (h) => codeText(one(ask(2, h.cal, h.day, 2))),
  daysInMonth: fieldOf(8), daysInYear: fieldOf(9), monthsInYear: fieldOf(10), inLeapYear: (h) => one(ask(2, h.cal, h.day, 11)) === 1,
  era: (h) => ERAS[one(ask(2, h.cal, h.day, 12))], eraYear: fieldOf(13),
};
const DATE_PARTS: Record<string, (h: Held) => unknown> = {
  ...YEAR_PARTS, day: fieldOf(3), dayOfWeek: fieldOf(4), dayOfYear: fieldOf(5), weekOfYear: fieldOf(6), yearOfWeek: fieldOf(7), daysInWeek: () => 7,
};
const TIME_PARTS: Record<string, (h: Held) => unknown> = Object.fromEntries(TIMES.map((name, i) => [name, (h: Held) => Math.floor(h.ns / SIZES[i]!) % (i ? LIMITS[i]! + 1 : 24)]));

/** What a constructor is called with. */
const given = (value: unknown, name: string) => truncated(value, `${name} is out of range`);
function calendarGiven(value: unknown): number {
  if (value === undefined) return ISO;
  if (typeof value !== "string") throw new TypeError("calendarId must be a string");
  return calendarNamed(value);
}
const isoDay = (y: number, m: number, d: number) => one(ask(1, y, m, d, 1, 0));

function dateAdd(h: Held, item: unknown, options: unknown, back: boolean) {
  const all = durationFrom(item), reject = overflowOf(options);
  return plainDate(one(ask(4, h.cal, h.day, reject, 0, 0, 0, 0, 0, 0, 0, back ? turned(all) : all)), h.cal);
}
function dateBetween(h: Held, other: unknown, options: unknown, back: boolean) {
  const b = dateFrom(other);
  sameCalendar(h, b, "dates");
  return between(h.cal, -1, h, b, differenceOptions(options, back, YEAR, DAYS, DAYS), back);
}
const PlainDate = define("PlainDate", 3, (y, m, d, calendar) => {
  const year = given(y, "year"), month = given(m, "month"), day = given(d, "day"), cal = calendarGiven(calendar);
  return held("PlainDate", isoDay(year, month, day), 0, cal);
}, DATE_PARTS, {
  toPlainMonthDay() { return monthDay(dayFrom(this.cal, merged(this, {}, A_MONTH_DAY), 0, A_MONTH_DAY), this.cal); },
  toPlainYearMonth() { return yearMonth(firstOf(this.cal, this.day), this.cal); },
  withCalendar(calendar) { return plainDate(this.day, calendarFrom(calendar)); },
  add(item, options = undefined) { return dateAdd(this, item, options, false); },
  subtract(item, options = undefined) { return dateAdd(this, item, options, true); },
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.PlainDate.prototype.with must be a partial Temporal object");
    const f = merged(this, fieldsOf(item, this.cal, DATE_FIELDS, true));
    return plainDate(dayFrom(this.cal, f, overflowOf(options)), this.cal);
  },
  until(other, options = undefined) { return dateBetween(this, other, options, false); },
  since(other, options = undefined) { return dateBetween(this, other, options, true); },
  equals(other) {
    const b = dateFrom(other);
    return this.day === b.day && this.cal === b.cal;
  },
  toPlainDateTime(time = undefined) {
    const ns = timeOr(time);
    checkLocal(this.day, ns);
    return plainDateTime(this.day, ns, this.cal);
  },
  toZonedDateTime(item) {
    let zone: Zone, time: unknown;
    if (isObject(item) && !heldBy(item)) {
      const value = (item as any).timeZone;
      if (value === undefined) zone = zoneFrom(item);
      else (zone = zoneFrom(value)), (time = (item as any).plainTime);
    } else zone = zoneFrom(item);
    let at;
    if (time === undefined) at = startOfDay(zone, this.day);
    else {
      const ns = timeFromAny(time).ns;
      checkLocal(this.day, ns);
      at = exact(zone, this.day, ns);
    }
    return zoned(at.day, at.ns, this.cal, zone);
  },
  toString(options = undefined) { return text(0, this.day, NaN) + calendarShown(this.cal, choice(optionsFrom(options), "calendarName", CALENDAR_NAME, 0)); },
  toJSON() { return text(0, this.day, NaN) + calendarShown(this.cal, 0); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
}, {
  from(item: unknown, options = undefined) {
    const h = dateFrom(item, options);
    return plainDate(h.day, h.cal);
  },
  compare(a: unknown, b: unknown) { return Math.sign(dateFrom(a).day - dateFrom(b).day); },
});

// ---------- Times ----------

function timeAdd(h: Held, item: unknown, back: boolean) {
  const all = durationFrom(item);
  checked(ask(14, 0, h.ns, 0, 0, 0, 0, 0, 0, 0, 0, back ? turned(all) : all));
  return plainTime(R[1]!);
}
const timeBetween = (h: Held, other: unknown, options: unknown, back: boolean) => {
  const b = timeFromAny(other);
  return between(-1, -1, h, b, differenceOptions(options, back, HOUR, NANOSECOND, HOUR), back);
};
const PlainTime = define("PlainTime", 0, (...args) => held("PlainTime", 0, timeFrom(TIMES.map((name, i) => (args[i] === undefined ? 0 : given(args[i], name))), 1)), TIME_PARTS, {
  add(item) { return timeAdd(this, item, false); },
  subtract(item) { return timeAdd(this, item, true); },
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.PlainTime.prototype.with must be an object");
    const f = timeFields(item);
    return plainTime(timeOf(f, overflowOf(options), partsOf(this.ns)));
  },
  until(other, options = undefined) { return timeBetween(this, other, options, false); },
  since(other, options = undefined) { return timeBetween(this, other, options, true); },
  round(to) {
    const [unit, increment, mode] = roundSettings(to, "Temporal.PlainTime.prototype.round", HOUR);
    checkIncrement(increment, MOST[unit]!);
    return plainTime(rounded(this, UNIT_NS[unit]! * increment, mode).ns);
  },
  equals(other) { return this.ns === timeFromAny(other).ns; },
  toString(options = undefined) {
    const o = optionsFrom(options), digits = digitsOf(o), mode = modeOf(o, TRUNC), unit = unitOf(o, "smallestUnit");
    smallestShown(unit, "PlainTime");
    const [precision, step] = precisionOf(digits, unit);
    return text(3, 0, rounded(this, step, mode).ns, precision);
  },
  toJSON() { return text(3, 0, this.ns, -1); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
}, {
  from(item: unknown, options = undefined) { return plainTime(timeFromAny(item, options).ns); },
  compare(a: unknown, b: unknown) { return Math.sign(timeFromAny(a).ns - timeFromAny(b).ns); },
});

// ---------- Dates with a time ----------

function dateTimeAdd(h: Held, item: unknown, options: unknown, back: boolean) {
  const all = durationFrom(item), reject = overflowOf(options);
  checked(ask(5, h.cal, h.day, h.ns, reject, 0, 0, 0, 0, 0, 0, back ? turned(all) : all));
  return plainDateTime(R[0]!, R[1]!, h.cal);
}
function dateTimeBetween(h: Held, other: unknown, options: unknown, back: boolean) {
  const b = dateTimeFrom(other);
  sameCalendar(h, b, "date-times");
  return between(h.cal, -1, h, b, differenceOptions(options, back, YEAR, NANOSECOND, DAYS), back);
}
const PlainDateTime = define("PlainDateTime", 3, (y, m, d, ...rest) => {
  const year = given(y, "year"), month = given(m, "month"), date = given(d, "day"), times = TIMES.map((name, i) => (rest[i] === undefined ? 0 : given(rest[i], name))), cal = calendarGiven(rest[6]);
  const day = isoDay(year, month, date), ns = timeFrom(times, 1);
  checkLocal(day, ns);
  return held("PlainDateTime", day, ns, cal);
}, { ...DATE_PARTS, ...TIME_PARTS }, {
  add(item, options = undefined) { return dateTimeAdd(this, item, options, false); },
  subtract(item, options = undefined) { return dateTimeAdd(this, item, options, true); },
  until(other, options = undefined) { return dateTimeBetween(this, other, options, false); },
  since(other, options = undefined) { return dateTimeBetween(this, other, options, true); },
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.PlainDateTime.prototype.with must be a partial Temporal object");
    const f = merged(this, fieldsOf(item, this.cal, DATETIME_FIELDS, true)), reject = overflowOf(options), day = dayFrom(this.cal, f, reject), ns = timeOf(f, reject, partsOf(this.ns));
    checkLocal(day, ns);
    return plainDateTime(day, ns, this.cal);
  },
  withCalendar(calendar) { return plainDateTime(this.day, this.ns, calendarFrom(calendar)); },
  withPlainTime(time = undefined) {
    const ns = timeOr(time);
    checkLocal(this.day, ns);
    return plainDateTime(this.day, ns, this.cal);
  },
  round(to) {
    const [unit, increment, mode] = roundSettings(to, "Temporal.PlainDateTime.prototype.round", DAYS);
    checkIncrement(increment, unit === DAYS ? 1 : MOST[unit]!, unit === DAYS);
    const at = rounded(this, UNIT_NS[unit]! * increment, mode);
    checkLocal(at.day, at.ns);
    return plainDateTime(at.day, at.ns, this.cal);
  },
  equals(other) {
    const b = dateTimeFrom(other);
    return this.day === b.day && this.ns === b.ns && this.cal === b.cal;
  },
  toPlainDate() { return plainDate(this.day, this.cal); },
  toPlainTime() { return plainTime(this.ns); },
  toZonedDateTime(zone, options = undefined) {
    const as = zoneFrom(zone), at = exact(as, this.day, this.ns, choice(optionsFrom(options), "disambiguation", DISAMBIGUATION, 0));
    return zoned(at.day, at.ns, this.cal, as);
  },
  toString(options = undefined) {
    const o = optionsFrom(options), calendar = choice(o, "calendarName", CALENDAR_NAME, 0), digits = digitsOf(o), mode = modeOf(o, TRUNC), unit = unitOf(o, "smallestUnit");
    smallestShown(unit, "PlainDateTime");
    const [precision, step] = precisionOf(digits, unit), at = rounded(this, step, mode);
    checkLocal(at.day, at.ns);
    return text(0, at.day, at.ns, precision) + calendarShown(this.cal, calendar);
  },
  toJSON() { return text(0, this.day, this.ns, -1) + calendarShown(this.cal, 0); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
}, {
  from(item: unknown, options = undefined) {
    const h = dateTimeFrom(item, options);
    return plainDateTime(h.day, h.ns, h.cal);
  },
  compare(a: unknown, b: unknown) { return order(dateTimeFrom(a), dateTimeFrom(b)); },
});

// ---------- Months ----------

function monthAdd(h: Held, item: unknown, options: unknown, back: boolean) {
  const all = durationFrom(item), reject = overflowOf(options);
  if (!isZero(all, 2, 10)) throw new RangeError("Duration must not have units below months for PlainYearMonth arithmetic");
  // The first month begins before Temporal's first day.
  if (h.day < -100_000_001) throw new RangeError(WRONG[1]);
  return yearMonth(one(ask(4, h.cal, h.day, reject, 0, 0, 0, 0, 0, 0, 0, back ? turned(all) : all)), h.cal);
}
function monthBetween(h: Held, other: unknown, options: unknown, back: boolean) {
  const b = yearMonthFrom(other);
  sameCalendar(h, b, "year-months");
  const settings = differenceOptions(options, back, YEAR, MONTH, YEAR, WEEK), from = { day: one(ask(26, h.cal, h.day)), ns: 0 }, to = { day: one(ask(26, b.cal, b.day)), ns: 0 };
  if (from.day === to.day) return duration(new Array(10).fill(0));
  if (from.day < -100_000_001 || to.day < -100_000_001) throw new RangeError(WRONG[1]);
  // Nothing to round, and the month after may be out of range.
  if (settings[1] === MONTH && settings[2] === 1) settings[1] = NANOSECOND;
  return between(h.cal, -1, from, to, settings, back);
}
const PlainYearMonth = define("PlainYearMonth", 2, (y, m, calendar, day) => {
  const year = given(y, "year"), month = given(m, "month"), cal = calendarGiven(calendar), d = day === undefined ? 1 : given(day, "day");
  return held("PlainYearMonth", one(ask(1, year, month, d, 1, 1)), 0, cal);
}, YEAR_PARTS, {
  add(item, options = undefined) { return monthAdd(this, item, options, false); },
  subtract(item, options = undefined) { return monthAdd(this, item, options, true); },
  until(other, options = undefined) { return monthBetween(this, other, options, false); },
  since(other, options = undefined) { return monthBetween(this, other, options, true); },
  toPlainDate(item) {
    if (!isObject(item)) throw new TypeError("First argument to Temporal.PlainYearMonth.prototype.toPlainDate must be an object");
    const f = fieldsOf(item, this.cal, ["day"]);
    if (f.day === undefined) throw new TypeError("day property must be present");
    return plainDate(dayFrom(this.cal, merged(this, { day: f.day }), 0), this.cal);
  },
  toString(options = undefined) { return monthText(this, choice(optionsFrom(options), "calendarName", CALENDAR_NAME, 0)); },
  toJSON() { return monthText(this, 0); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.PlainYearMonth.prototype.with must be a partial Temporal object");
    const f = merged(this, fieldsOf(item, this.cal, ["month", "monthCode", "year"], true), A_MONTH);
    return yearMonth(monthFrom(this.cal, f, overflowOf(options)), this.cal);
  },
  equals(other) {
    const b = yearMonthFrom(other);
    return this.day === b.day && this.cal === b.cal;
  },
}, {
  from(item: unknown, options = undefined) {
    const h = yearMonthFrom(item, options);
    return yearMonth(h.day, h.cal);
  },
  compare(a: unknown, b: unknown) { return Math.sign(yearMonthFrom(a).day - yearMonthFrom(b).day); },
});
/** With the day too if it says something: in which month that is in another calendar. */
const monthText = (h: Held, how: number) => text(how === 1 || how === 3 || h.cal !== ISO ? 0 : 1, h.day, NaN) + calendarShown(h.cal, how);
const monthDayText = (h: Held, how: number) => text(how === 1 || how === 3 || h.cal !== ISO ? 0 : 2, h.day, NaN) + calendarShown(h.cal, how);

const PlainMonthDay = define("PlainMonthDay", 2, (m, d, calendar, y) => {
  const month = given(m, "month"), day = given(d, "day"), cal = calendarGiven(calendar), year = y === undefined ? 1972 : given(y, "year");
  return held("PlainMonthDay", isoDay(year, month, day), 0, cal);
}, { calendarId: YEAR_PARTS.calendarId!, day: DATE_PARTS.day!, monthCode: YEAR_PARTS.monthCode! }, {
  toPlainDate(item) {
    if (!isObject(item)) throw new TypeError("First argument to Temporal.PlainMonthDay.prototype.toPlainDate must be an object");
    const f = fieldsOf(item, this.cal, ["year"]);
    return plainDate(dayFrom(this.cal, { ...merged(this, {}, A_MONTH_DAY), ...f }, 0), this.cal);
  },
  toString(options = undefined) { return monthDayText(this, choice(optionsFrom(options), "calendarName", CALENDAR_NAME, 0)); },
  toJSON() { return monthDayText(this, 0); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.PlainMonthDay.prototype.with must be a partial Temporal object");
    const f = merged(this, fieldsOf(item, this.cal, DATE_FIELDS, true), A_MONTH_DAY);
    return monthDay(dayFrom(this.cal, f, overflowOf(options), A_MONTH_DAY), this.cal);
  },
  equals(other) {
    const b = monthDayFrom(other);
    return this.day === b.day && this.cal === b.cal;
  },
}, {
  from(item: unknown, options = undefined) {
    const h = monthDayFrom(item, options);
    return monthDay(h.day, h.cal);
  },
});

// ---------- Dates with a time and a zone ----------

const there = (part: (h: Held) => unknown) => (h: Held) => {
  const at = local(h);
  return part(held("PlainDateTime", at.day, at.ns, h.cal));
};
function zonedAdd(h: Held, item: unknown, options: unknown, back: boolean) {
  const all = durationFrom(item), reject = overflowOf(options);
  checked(ask(6, h.cal, h.zone.at, h.day, h.ns, reject, 0, 0, 0, 0, 0, back ? turned(all) : all));
  return zoned(R[0]!, R[1]!, h.cal, h.zone);
}
function zonedBetween(h: Held, other: unknown, options: unknown, back: boolean) {
  const b = zonedFrom(other);
  sameCalendar(h, b, "ZonedDateTimes");
  const settings = differenceOptions(options, back, YEAR, NANOSECOND, HOUR);
  if (settings[0] <= DAYS && !sameZone(h.zone, b.zone)) throw new RangeError("cannot compute day-or-larger difference between ZonedDateTimes with different time zones");
  return between(h.cal, h.zone.at, h, b, settings, back);
}
function zonedText(h: Held, calendar: number, offset: number, name: number, precision: number) {
  const at = local(h);
  return text(0, at.day, at.ns, precision) + (offset ? "" : offsetToMinutes(at.offset)) + (name === 1 ? "" : `[${name === 2 ? "!" : ""}${h.zone.name}]`) + calendarShown(h.cal, calendar);
}
const ZonedDateTime = define("ZonedDateTime", 2, (ns, zone, calendar) => {
  const at = instantFrom(bigFrom(ns)), { day, ns: rest } = at;
  if (typeof zone !== "string") throw new TypeError("time zone must be a string");
  if (ask(23, zone)) throw new RangeError(`'${zone}' is not a valid time zone identifier`);
  const as = zoneNamed(zone);
  return held("ZonedDateTime", day, rest, calendarGiven(calendar), as);
}, {
  ...Object.fromEntries(Object.entries({ ...DATE_PARTS, ...TIME_PARTS }).map(([name, part]) => [name, there(part)])),
  epochNanoseconds: nanoseconds, epochMilliseconds: milliseconds,
  timeZoneId: (h) => h.zone.name, calendarId: YEAR_PARTS.calendarId!,
  offset: (h) => text(4, local(h).offset), offsetNanoseconds: (h) => local(h).offset,
  hoursInDay: (h) => one(ask(20, h.zone.at, h.day, h.ns)),
}, {
  with(item, options = undefined) {
    partialFrom(item, "First argument to Temporal.ZonedDateTime.prototype.with must be a partial Temporal object");
    const at = local(this), f = merged({ day: at.day, cal: this.cal }, fieldsOf(item, this.cal, [...DATETIME_FIELDS, "offset"], true));
    const o = optionsFrom(options), which = choice(o, "disambiguation", DISAMBIGUATION, 0), how = choice(o, "offset", OFFSET, 1), reject = choice(o, "overflow", OVERFLOW, 0);
    const day = dayFrom(this.cal, f, reject), to = exact(this.zone, day, timeOf(f, reject, partsOf(at.ns)), which, f.offset ?? at.offset, how);
    return zoned(to.day, to.ns, this.cal, this.zone);
  },
  withPlainTime(time = undefined) {
    const { day } = local(this), at = time === undefined ? startOfDay(this.zone, day) : exact(this.zone, day, timeFromAny(time).ns);
    return zoned(at.day, at.ns, this.cal, this.zone);
  },
  withTimeZone(zone) { return zoned(this.day, this.ns, this.cal, zoneFrom(zone)); },
  withCalendar(calendar) { return zoned(this.day, this.ns, calendarFrom(calendar), this.zone); },
  add(item, options = undefined) { return zonedAdd(this, item, options, false); },
  subtract(item, options = undefined) { return zonedAdd(this, item, options, true); },
  until(other, options = undefined) { return zonedBetween(this, other, options, false); },
  since(other, options = undefined) { return zonedBetween(this, other, options, true); },
  round(to) {
    const [unit, increment, mode] = roundSettings(to, "Temporal.ZonedDateTime.prototype.round", DAYS);
    checkIncrement(increment, unit === DAYS ? 1 : MOST[unit]!, unit === DAYS);
    if (unit === DAYS) {
      checked(ask(19, this.zone.at, this.day, this.ns, mode));
      return zoned(R[0]!, R[1]!, this.cal, this.zone);
    }
    const at = local(this), to_ = rounded(at, UNIT_NS[unit]! * increment, mode), back = exact(this.zone, to_.day, to_.ns, 0, at.offset, 1);
    return zoned(back.day, back.ns, this.cal, this.zone);
  },
  startOfDay() {
    const at = startOfDay(this.zone, local(this).day);
    return zoned(at.day, at.ns, this.cal, this.zone);
  },
  getTimeZoneTransition(to) {
    if (to === undefined) throw new TypeError("Temporal.ZonedDateTime.prototype.getTimeZoneTransition requires an options argument");
    const o: Options = typeof to === "string" ? Object.assign(Object.create(null), { direction: to }) : optionsFrom(to);
    const way = choice(o, "direction", ["next", "previous"], -1);
    if (way < 0) throw new RangeError("direction option is required");
    const day = one(ask(18, this.zone.at, this.day, this.ns, way ? 0 : 1));
    return Number.isNaN(day) ? null : zoned(day, R[1]!, this.cal, this.zone);
  },
  equals(other) {
    const b = zonedFrom(other);
    return this.day === b.day && this.ns === b.ns && this.cal === b.cal && sameZone(this.zone, b.zone);
  },
  toInstant() { return instant(this.day, this.ns); },
  toPlainDateTime() {
    const at = local(this);
    return plainDateTime(at.day, at.ns, this.cal);
  },
  toPlainDate() { return plainDate(local(this).day, this.cal); },
  toPlainTime() { return plainTime(local(this).ns); },
  toString(options = undefined) {
    const o = optionsFrom(options), calendar = choice(o, "calendarName", CALENDAR_NAME, 0), digits = digitsOf(o), offset = choice(o, "offset", ["auto", "never"], 0), mode = modeOf(o, TRUNC), unit = unitOf(o, "smallestUnit"), name = choice(o, "timeZoneName", ZONE_NAME, 0);
    smallestShown(unit, "ZonedDateTime");
    const [precision, step] = precisionOf(digits, unit), at = roundInstant(this, step, mode);
    return zonedText(held("ZonedDateTime", at.day, at.ns, this.cal, this.zone), calendar, offset, name, precision);
  },
  toJSON() { return zonedText(this, 0, 0, 0, -1); },
  toLocaleString(locales = undefined, options = undefined) { return shownTemporal.date(this, locales, options); },
}, {
  from(item: unknown, options = undefined) {
    const h = zonedFrom(item, options);
    return zoned(h.day, h.ns, h.cal, h.zone);
  },
  compare(a: unknown, b: unknown) { return order(zonedFrom(a), zonedFrom(b)); },
});

// ---------- Now ----------

const clock = Date.now;
const now = () => split(BigInt(clock()) * 1_000_000n);
const hostZone = () => zoneNamed(shownTemporal.hostZone());
const nowIn = (zone: unknown) => {
  const as = zone === undefined ? hostZone() : zoneFrom(zone), { day, ns } = now();
  return held("ZonedDateTime", day, ns, ISO, as);
};
const Now = {
  instant() {
    const { day, ns } = now();
    return instant(day, ns);
  },
  timeZoneId() { return hostZone().name; },
  plainDateISO(zone = undefined) { return plainDate(local(nowIn(zone)).day, ISO); },
  plainDateTimeISO(zone = undefined) {
    const at = local(nowIn(zone));
    return plainDateTime(at.day, at.ns, ISO);
  },
  plainTimeISO(zone = undefined) { return plainTime(local(nowIn(zone)).ns); },
  zonedDateTimeISO(zone = undefined) { return made(nowIn(zone)); },
};
for (const name of Object.keys(Now)) Object.defineProperty(Now, name, { enumerable: false });
Object.defineProperty(Now, Symbol.toStringTag, { value: "Temporal.Now", configurable: true });

const Temporal = {};
for (const [name, value] of Object.entries({ Duration, Instant, Now, PlainDate, PlainDateTime, PlainMonthDay, PlainTime, PlainYearMonth, ZonedDateTime })) Object.defineProperty(Temporal, name, hidden(value));
Object.defineProperty(Temporal, Symbol.toStringTag, { value: "Temporal", configurable: true });
Object.defineProperty(globalThis, "Temporal", hidden(Temporal));

const dateValue = Date.prototype.getTime;
Object.defineProperty(Date.prototype, "toTemporalInstant", hidden({
  toTemporalInstant(this: Date) {
    const ms = dateValue.call(this);
    if (Number.isNaN(ms)) throw new RangeError("Invalid integer number of Epoch Millseconds");
    const { day, ns } = split(BigInt(ms) * 1_000_000n);
    return instant(day, ns);
  },
}.toTemporalInstant));

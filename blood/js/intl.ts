// Intl, and the methods of numbers, dates and texts that ask for a language. What a language does is ICU's business (engines/intl.c);
// this is what ECMA-402 says about the options and the results. The errors are worded as Bun's.

import { native } from "./native";
import type { Held } from "./temporal";

const icu = native.icu;
type Options = Record<string, any>;
type Part = { type: string; value: string; source?: string; unit?: string };

/** What nobody says otherwise, whatever the machine's language is: as in Bun. */
const DEFAULT = "en-US";

// ---------- Options ----------

const isObject = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

const listed = (values: readonly string[]) =>
  values.length === 2 ? `"${values[0]}" or "${values[1]}"` : `${values.slice(0, -1).map((v) => `"${v}"`).join(", ")}, or "${values.at(-1)}"`;

/** One of `values`, or `fallback`. */
function choice(options: Options, name: string, values: readonly string[], fallback?: string, message?: string): any {
  const value = options[name];
  if (value === undefined) return fallback;
  const text = `${value}`;
  if (!values.includes(text)) throw new RangeError(message ?? `${name} must be either ${listed(values)}`);
  return text;
}
const plainly = (options: Options, name: string, values: readonly string[], fallback?: string) => choice(options, name, values, fallback, `${name} must be ${listed(values)}`);

function whole(value: unknown, name: string, least: number, most: number, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const n = +(value as any);
  if (!(n >= least && n <= most)) throw new RangeError(`${name} is out of range`);
  return Math.floor(n);
}

/** The value of an extension, like a calendar. */
function typed(options: Options, name: string, called = name): string | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  const text = `${value}`;
  if (!/^[a-z0-9]{3,8}(-[a-z0-9]{3,8})*$/i.test(text)) throw new RangeError(`${name} is not a well-formed ${called} value`);
  return text;
}

function coerced(options: unknown): Options {
  if (options === undefined) return Object.create(null);
  if (options === null) throw new TypeError("null is not an object");
  return Object(options);
}
function strict(options: unknown): Options {
  if (options === undefined) return Object.create(null);
  if (!isObject(options)) throw new TypeError("options argument is not an object or undefined");
  return options;
}

const matcher = (options: Options) => choice(options, "localeMatcher", ["lookup", "best fit"], "best fit");

/** Keeps what was made for a key, the latest of them. */
class Kept<T> {
  readonly all = new Map<string, T>();
  constructor(readonly most: number) {}
  get(key: string, make: () => T): T {
    let value = this.all.get(key);
    if (value === undefined) {
      value = make();
      if (this.all.size >= this.most) this.all.delete(this.all.keys().next().value!);
      this.all.set(key, value);
    }
    return value;
  }
}

// ---------- Tags ----------

const VARIANT = "(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3})";
const LANGUAGE_ID = `(?:[a-z]{2,3}|[a-z]{5,8})(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?(?:-${VARIANT})*`;
const isLanguageId = new RegExp(`^${LANGUAGE_ID}$`, "i");
const isTag = new RegExp(
  `^${LANGUAGE_ID}(?:-(?:u(?:(?:-[a-z0-9]{3,8})+(?:-[a-z0-9][a-z](?:-[a-z0-9]{3,8})*)*|(?:-[a-z0-9][a-z](?:-[a-z0-9]{3,8})*)+)` +
    `|t(?:-${LANGUAGE_ID}(?:-[a-z][0-9](?:-[a-z0-9]{3,8})+)*|(?:-[a-z][0-9](?:-[a-z0-9]{3,8})+)+)|[a-sv-wy-z0-9](?:-[a-z0-9]{2,8})+))*(?:-x(?:-[a-z0-9]{1,8})+)?$`,
  "i",
);

/** No variant twice, and no extension. */
function repeats(tag: string): boolean {
  const seen = new Set<string>();
  let within = "", variants = true;
  for (const [i, part] of tag.toLowerCase().split("-").entries()) {
    if (part.length === 1 && i) {
      if (part === "x") return false;
      if (seen.has(part)) return true;
      seen.add((within = part));
      variants = part === "t";
      if (variants) for (const old of seen) if (old.length > 1) seen.delete(old);
    } else if (part.length === 2 && within === "t" && /[0-9]/.test(part)) variants = false;
    else if (variants && i && (part.length > 4 || /^[0-9]...$/.test(part))) {
      if (seen.has(part)) return true;
      seen.add(part);
    }
  }
  return false;
}

const canonical = new Kept<string>(500);
function canonicalTag(tag: string): string {
  return canonical.get(tag, () => {
    const as = isTag.test(tag) && !repeats(tag) ? icu.locale(0, tag) : undefined;
    if (as === undefined) throw new RangeError(`invalid language tag: ${tag}`);
    return as;
  });
}

function requested(locales: any): string[] {
  if (locales === undefined) return [];
  if (typeof locales === "string") return [canonicalTag(locales)];
  if (locales === null) throw new TypeError("null is not an object");
  const own = slotOf(locales, "Locale");
  if (own) return [own.r.tag];
  const list = Object(locales), length = Math.min(Math.max(Math.trunc(Number(list.length)) || 0, 0), Number.MAX_SAFE_INTEGER);
  let tags: string[] = [];
  for (let i = 0; i < length; i++) {
    if (!(i in list)) continue;
    const value = list[i];
    if (typeof value !== "string" && !isObject(value)) throw new TypeError("locale value must be a string or object");
    const tag = slotOf(value, "Locale")?.r.tag ?? canonicalTag(`${value}`);
    if (!tags.includes(tag)) tags = [...tags, tag];
  }
  return tags;
}

/** The languages there's data for. One with a script, like zh-Hant-TW, is there without it too. */
function available(sorts: boolean) {
  const all = new Set<string>();
  for (const tag of icu.tags(sorts)) {
    all.add(tag);
    const parts = tag.split("-");
    if (parts.length === 3 && parts[1]!.length === 4) all.add(`${parts[0]}-${parts[2]}`);
  }
  return all;
}
let everything: Set<string> | undefined, sorting: Set<string> | undefined;
const languages = () => (everything ??= available(false));
const sorted = () => (sorting ??= available(true));

function best(known: Set<string>, tag: string): string | undefined {
  for (;;) {
    if (known.has(tag)) return tag;
    let at = tag.lastIndexOf("-");
    if (at < 0) return undefined;
    if (at >= 2 && tag[at - 2] === "-") at -= 2;
    tag = tag.slice(0, at);
  }
}

/** A tag without its -u- part, and what that says. */
function extension(tag: string): [plain: string, keys: Record<string, string>] {
  const keys: Record<string, string> = {};
  const hidden = tag.search(/-x-/), at = tag.search(/-u-/);
  if (at < 0 || (hidden >= 0 && hidden < at)) return [tag, keys];
  const parts = tag.slice(at + 3).split("-");
  let key = "", i = 0;
  for (; i < parts.length && parts[i]!.length !== 1; i++) {
    if (parts[i]!.length === 2) {
      if (!(parts[i]! in keys)) keys[(key = parts[i]!)] = "";
      else key = "";
    } else if (key) keys[key] += (keys[key] ? "-" : "") + parts[i];
  }
  return [tag.slice(0, at) + (i < parts.length ? `-${parts.slice(i).join("-")}` : ""), keys];
}

type Resolved = { locale: string; data: string; [key: string]: any };
/** ResolveLocale(): `allowed` says what each key can be, the first being what the language does. */
function resolve(known: Set<string>, tags: string[], asked: Record<string, string | null | undefined>, allowed: Record<string, (data: string, value?: string) => any>): Resolved {
  let found: string | undefined, keys: Record<string, string> = {};
  for (const tag of tags) {
    const [plain, its] = extension(tag);
    if ((found = best(known, plain))) {
      keys = its;
      break;
    }
  }
  const data = found ?? DEFAULT, out: Resolved = Object.assign(Object.create(null), { locale: data, data });
  let more = "";
  for (const key of Object.keys(allowed)) {
    const allow = allowed[key]!;
    let value = allow(data), add = "";
    if (Object.hasOwn(keys, key)) {
      const said = keys[key] || "true";
      if (allow(data, said)) {
        value = said;
        add = `-${key}${keys[key] ? `-${said}` : ""}`;
      }
    }
    const wanted = asked[key];
    if (wanted !== undefined && wanted !== value && (wanted === null || allow(data, wanted))) {
      value = wanted;
      add = "";
    }
    out[key] = value;
    more += add;
  }
  if (more) out.locale += `-u${more}`;
  return out;
}

function supportedLocalesOf(known: () => Set<string>) {
  return {
    supportedLocalesOf(locales: any, ...[options]: any[]) {
      const tags = requested(locales);
      if (options !== undefined) matcher(coerced(options));
      return tags.filter((tag) => best(known(), extension(tag)[0]));
    },
  }.supportedLocalesOf;
}

// ---------- What languages use ----------

let digitsOf: Map<string, string> | undefined;
/** The ways to write digits that are only other signs for them. */
function numberings(): Map<string, string> {
  if (!digitsOf) {
    digitsOf = new Map();
    for (const name of icu.values(5, "")) {
      const [, digits, simple] = icu.numbering(name, true)!;
      if (simple && [...digits].length === 10) digitsOf.set(name, digits);
    }
  }
  return digitsOf;
}
const usual = new Kept<{ nu?: string; ca?: string; kf?: string }>(200);
const numbering = (data: string, value?: string) => {
  if (value !== undefined) return numberings().has(value);
  const its = usual.get(data, () => Object.create(null));
  return (its.nu ??= icu.numbering(data, false)?.[0] ?? "latn");
};

const CALENDARS = ["buddhist", "chinese", "coptic", "dangi", "ethioaa", "ethiopic", "gregory", "hebrew", "indian", "islamic-civil", "islamic-tbla", "islamic-umalqura", "iso8601", "japanese", "persian", "roc"];
/** Two names don't say which calendar they mean. This is what they're taken for. */
const UNCLEAR: Record<string, string> = Object.assign(Object.create(null), { islamic: "islamic-tbla", "islamic-rgsa": "gregory" });
/** ICU's own names for some of them. */
const asTag = (key: string, name: string) => icu.keyword(key, name, false) ?? name;
const calendar = (data: string, value?: string) => {
  if (value !== undefined) return CALENDARS.includes(value) || value in UNCLEAR;
  const its = usual.get(data, () => Object.create(null));
  return (its.ca ??= asTag("ca", icu.values(0, data)[0] ?? "gregorian"));
};
const CYCLES = ["h11", "h12", "h23", "h24"] as const;

// ---------- The classes ----------

type Slot = { kind: string; r: any; bound?: (...args: any[]) => unknown };
class Holds extends (function (o: object) { return o; } as unknown as new (o: object) => object) {
  #slot: Slot;
  constructor(o: object, slot: Slot) {
    super(o);
    this.#slot = slot;
  }
  static of(o: any): Slot | undefined {
    return isObject(o) && #slot in o ? (o as Holds).#slot : undefined;
  }
}
const slotOf = (o: unknown, kind: string): Slot | undefined => {
  const slot = Holds.of(o);
  return slot?.kind === kind ? slot : undefined;
};

const hidden = (value: unknown) => ({ value, writable: true, enumerable: false, configurable: true });
function put(on: object, methods: object) {
  for (const name of Reflect.ownKeys(methods)) Object.defineProperty(on, name, { ...Object.getOwnPropertyDescriptor(methods, name)!, enumerable: false });
}

/** Before classes, `Intl.NumberFormat.call(object)` made an object one, and the standard still has a place for that. */
const FALLBACK = Symbol("IntlLegacyConstructedSymbol");

type Made = { new (...args: any[]): any; (...args: any[]): any; prototype: any };
/** One of Intl's classes. `make` finds out what its options mean, `methods` get that as they need it. */
function define(name: string, length: number, make: (...args: any[]) => any, methods: object, known: (() => Set<string>) | null, callable = false): Made {
  function made(this: unknown, ...args: any[]) {
    if (!new.target && !callable) throw new TypeError(`calling ${name} constructor without new is invalid`);
    const proto = new.target ? new.target.prototype : prototype;
    const o = Object.create(isObject(proto) ? proto : prototype);
    new Holds(o, { kind: name, r: make(...args) });
    if (!new.target && name !== "Collator" && isObject(this) && prototype.isPrototypeOf(this)) return Object.defineProperty(this, FALLBACK, { value: o });
    return o;
  }
  const { prototype } = made;
  if (known) put(made, { supportedLocalesOf: supportedLocalesOf(known) });
  Object.defineProperty(made, "length", { value: length, configurable: true });
  Object.defineProperty(made, "name", { value: name, configurable: true });
  Object.defineProperty(made, "prototype", { writable: false });
  put(prototype, methods);
  Object.defineProperty(prototype, Symbol.toStringTag, { value: `Intl.${name}`, configurable: true });
  return made as unknown as Made;
}
function its(kind: string, method: string, o: unknown): Slot {
  let slot = slotOf(o, kind);
  if (!slot && (kind === "NumberFormat" || kind === "DateTimeFormat") && isObject(o) && Object.prototype.isPrototypeOf.call((Intl as any)[kind].prototype, o)) slot = slotOf((o as any)[FALLBACK], kind);
  if (!slot) throw new TypeError(`Intl.${kind}.prototype.${method} called on value that's not a ${kind}`);
  return slot;
}

const known = new Kept<any>(300);
/**
 * What `make` finds out, once for the same language and options: apps say the same thing for each number. Reading what the options have
 * is much quicker than asking for all they could have. Anything out of the ordinary is asked in full.
 */
function same<T>(kind: string, locales: any, options: any, make: () => T): T {
  let key = kind;
  if (typeof locales === "string") key += locales;
  else if (locales !== undefined) return make();
  if (options !== undefined) {
    const its = icu.key(options);
    if (its === undefined) return make();
    key += its;
  }
  return known.get(key, make);
}

// ---------- Pieces ----------

const DATE = 1, NUMBER = 2, LIST = 3, NUMBER_SPAN = 0x1002, DATE_SPAN = 0x1005;
type Piece = { field: number; category: number; value: string; from: number; source: string };
/** Texts between the parts that stand beside each other are one. */
function joined(all: Part[], across = false): Part[] {
  const out: Part[] = [];
  for (const p of all) {
    const last = out.at(-1);
    if (p.type === "literal" && last?.type === "literal" && (across || last.source === p.source)) last.value += p.value;
    else out.push(p);
  }
  return out;
}
/** Cuts a text where ICU's fields begin and end. The smaller of two that overlap wins, like a comma within a whole number. */
function pieces([text, ...fields]: [string, ...number[]], span = 0): Piece[] {
  const all: { category: number; field: number; from: number; to: number }[] = [], spans: number[][] = [];
  for (let i = 0; i < fields.length; i += 4) {
    const [category, field, from, to] = fields.slice(i, i + 4) as [number, number, number, number];
    if (category === span) spans[field] = [from, to];
    else if ((category === DATE || category === NUMBER) && to > from) all.push({ category, field, from, to });
  }
  // "KWD 1–2": ICU counts both numbers without the space that it puts after such a currency.
  if (span === NUMBER_SPAN && spans[0] && /\s/.test(text[spans[0][0]!]!) && all.some((f) => /^[\u200e\u200f\u061c]*$/.test(text.slice(f.to, spans[0]![0])) && f.to <= spans[0]![0]!)) for (const s of spans) s[0]!++, s[1]!++;
  all.sort((a, b) => b.to - b.from - (a.to - a.from));
  const owner = new Array<number>(text.length).fill(-1);
  for (const [i, { from, to }] of all.entries()) owner.fill(i, from, to);
  const source = (at: number) => (spans[0] && at >= spans[0][0]! && at < spans[0][1]! ? "startRange" : spans[1] && at >= spans[1][0]! && at < spans[1][1]! ? "endRange" : "shared");
  const out: Piece[] = [];
  for (let from = 0, to = 1; from < text.length; from = to++) {
    const at = source(from);
    while (to < text.length && owner[to] === owner[from] && source(to) === at) to++;
    const { category, field } = all[owner[from]!] ?? { category: 0, field: -1 };
    out.push({ category, field, value: text.slice(from, to), from, source: at });
  }
  return out;
}

// ---------- Numbers ----------

const INCREMENTS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
const MODES: Record<string, string> = { ceil: "ceiling", floor: "floor", expand: "up", trunc: "down", halfCeil: "half-ceiling", halfFloor: "half-floor", halfExpand: "half-up", halfTrunc: "half-down", halfEven: "half-even" };
const NOTATIONS = ["standard", "scientific", "engineering", "compact"];

type Digits = {
  notation: string; integer: number; fraction?: [number, number]; significant?: [number, number]; increment: number; mode: string; priority: string; zeros: string;
};
/** SetNumberFormatDigitOptions() */
function digitsFrom(o: Options, least: number, most: number, notation: string): Digits {
  const integer = whole(o.minimumIntegerDigits, "minimumIntegerDigits", 1, 21, 1)!;
  let mnfd = o.minimumFractionDigits, mxfd = o.maximumFractionDigits, mnsd = o.minimumSignificantDigits, mxsd = o.maximumSignificantDigits;
  const increment = whole(o.roundingIncrement, "roundingIncrement", 1, 5000, 1)!;
  if (!INCREMENTS.includes(increment)) throw new RangeError(`roundingIncrement must be one of ${INCREMENTS.join(", ")}`);
  const mode = choice(o, "roundingMode", Object.keys(MODES), "halfExpand");
  const priority = choice(o, "roundingPriority", ["auto", "morePrecision", "lessPrecision"], "auto");
  const zeros = choice(o, "trailingZeroDisplay", ["auto", "stripIfInteger"], "auto");
  if (increment !== 1) most = least;
  const hasS = mnsd !== undefined || mxsd !== undefined, hasF = mnfd !== undefined || mxfd !== undefined;
  const needS = priority !== "auto" || hasS, needF = priority !== "auto" || !(needS || (!hasF && notation === "compact"));
  const d: Digits = { notation, integer, increment, mode, priority, zeros };
  if (needS) {
    if (hasS) {
      mnsd = whole(mnsd, "minimumSignificantDigits", 1, 21, 1);
      mxsd = whole(mxsd, "maximumSignificantDigits", mnsd, 21, 21);
      d.significant = [mnsd, mxsd];
    } else d.significant = [1, 21];
  }
  if (needF) {
    if (hasF) {
      mnfd = whole(mnfd, "minimumFractionDigits", 0, 100);
      mxfd = whole(mxfd, "maximumFractionDigits", 0, 100);
      if (mnfd === undefined) mnfd = Math.min(least, mxfd);
      else if (mxfd === undefined) mxfd = Math.max(most, mnfd);
      else if (mnfd > mxfd) throw new RangeError("Computed minimumFractionDigits is larger than maximumFractionDigits");
      d.fraction = [mnfd, mxfd];
    } else d.fraction = [least, most];
  }
  if (!needS && !needF) {
    d.fraction = [0, 0];
    d.significant = [1, 2];
    d.priority = "morePrecision";
  }
  if (increment !== 1) {
    if (d.significant) throw new TypeError("rounding type is not fraction-digits while roundingIncrement is specified");
    if (d.fraction![0] !== d.fraction![1]) throw new RangeError("maximumFractionDigits and minimumFractionDigits are different while roundingIncrement is specified");
  }
  return d;
}

/** ICU's words for them. */
function digitsSkeleton(d: Digits): string {
  let s = "";
  if (d.increment !== 1) {
    const n = d.fraction![1], text = String(d.increment).padStart(n + 1, "0");
    s += ` precision-increment/${n ? `${text.slice(0, -n)}.${text.slice(-n)}` : text}`;
  } else {
    const fraction = d.fraction && `.${"0".repeat(d.fraction[0])}${"#".repeat(d.fraction[1] - d.fraction[0])}`;
    const significant = d.significant && `${"@".repeat(d.significant[0])}${"#".repeat(d.significant[1] - d.significant[0])}`;
    s += ` ${fraction && significant ? `${fraction}/${significant}${d.priority === "morePrecision" ? "r" : "s"}` : (fraction ?? significant)}`;
  }
  if (d.zeros !== "auto") s += "/w";
  if (d.integer > 1) s += ` integer-width/+${"0".repeat(d.integer)}`;
  return `${s} rounding-mode-${MODES[d.mode]}`;
}
function digitsShown(d: Digits, out: Options) {
  out.minimumIntegerDigits = d.integer;
  if (d.fraction) [out.minimumFractionDigits, out.maximumFractionDigits] = d.fraction;
  if (d.significant) [out.minimumSignificantDigits, out.maximumSignificantDigits] = d.significant;
}
function roundingShown(d: Digits, out: Options) {
  out.roundingIncrement = d.increment;
  out.roundingMode = d.mode;
  out.roundingPriority = d.priority;
  out.trailingZeroDisplay = d.zeros;
}

const UNITS = ["acre", "bit", "byte", "celsius", "centimeter", "day", "degree", "fahrenheit", "fluid-ounce", "foot", "gallon", "gigabit", "gigabyte", "gram", "hectare", "hour", "inch", "kilobit", "kilobyte", "kilogram", "kilometer", "liter", "megabit", "megabyte", "meter", "microsecond", "mile", "mile-scandinavian", "milliliter", "millimeter", "millisecond", "minute", "month", "nanosecond", "ounce", "percent", "petabyte", "pound", "second", "stone", "terabit", "terabyte", "week", "yard", "year"];
const isUnit = (unit: string) => UNITS.includes(unit) || (unit.split("-per-").length === 2 && unit.split("-per-").every((part) => UNITS.includes(part)));

type NumberRecord = Digits & {
  locale: string; tag: string; nu: string; style: string; currency?: string; currencyDisplay?: string; currencySign?: string; unit?: string; unitDisplay?: string;
  compact?: string; grouping: string | false; sign: string; skeleton: string; one?: object; two?: object;
};
function numberRecord(locales?: any, options?: any): NumberRecord {
  const tags = requested(locales), o = coerced(options);
  matcher(o);
  const nu = typed(o, "numberingSystem", "numbering system"), at = resolve(languages(), tags, { nu }, { nu: numbering });
  const style = choice(o, "style", ["decimal", "percent", "currency", "unit"], "decimal");
  const text = (name: string) => (o[name] === undefined ? undefined : `${o[name]}`);
  let currency = o.currency, unit;
  if (currency !== undefined && !/^[a-z]{3}$/i.test((currency = `${currency}`))) throw new RangeError("currency is not a well-formed currency code");
  if (style === "currency" && currency === undefined) throw new TypeError("currency must be a string");
  const currencyDisplay = choice(o, "currencyDisplay", ["code", "symbol", "narrowSymbol", "name"], "symbol", `currencyDisplay must be either "code", "symbol", or "name"`);
  const currencySign = choice(o, "currencySign", ["standard", "accounting"], "standard");
  if ((unit = text("unit")) !== undefined && !isUnit(unit)) throw new RangeError("unit is not a well-formed unit identifier");
  if (style === "unit" && unit === undefined) throw new TypeError("unit must be a string");
  const unitDisplay = choice(o, "unitDisplay", ["short", "narrow", "long"], "short");
  const notation = choice(o, "notation", NOTATIONS, "standard");
  currency = style === "currency" ? currency.toUpperCase() : undefined;
  const cents = currency && notation === "standard" ? icu.digits(currency) : undefined;
  const d = digitsFrom(o, cents ?? 0, cents ?? (style === "percent" ? 0 : 3), notation);
  const compact = choice(o, "compactDisplay", ["short", "long"], "short");
  let grouping = o.useGrouping;
  const usually = notation === "compact" ? "min2" : "auto";
  if (grouping === undefined) grouping = usually;
  else if (grouping === true) grouping = "always";
  else if (!grouping) grouping = false;
  else {
    grouping = `${grouping}`;
    if (grouping === "true" || grouping === "false") grouping = usually;
    else if (!["min2", "auto", "always"].includes(grouping)) throw new RangeError(`useGrouping must be either true, false, "min2", "auto", or "always"`);
  }
  const sign = choice(o, "signDisplay", ["auto", "never", "always", "exceptZero", "negative"], "auto");

  let s = "";
  if (currency) s += `currency/${currency}${{ code: " unit-width-iso-code", symbol: "", narrowSymbol: " unit-width-narrow", name: " unit-width-full-name" }[currencyDisplay as string]}`;
  else if (style === "percent") s += "percent scale/100";
  else if (style === "unit") s += `unit/${unit}${{ short: "", narrow: " unit-width-narrow", long: " unit-width-full-name" }[unitDisplay as string]}`;
  s += digitsSkeleton(d);
  if (notation !== "standard") s += notation === "compact" ? ` compact-${compact}` : ` ${notation}`;
  s += { false: " group-off", min2: " group-min2", auto: " group-auto", always: " group-on-aligned" }[String(grouping)];
  const accounting = currency && currencySign === "accounting";
  s += (accounting ? { auto: " sign-accounting", never: " sign-never", always: " sign-accounting-always", exceptZero: " sign-accounting-except-zero", negative: " sign-accounting-negative" }
    : { auto: "", never: " sign-never", always: " sign-always", exceptZero: " sign-except-zero", negative: " sign-negative" })[sign as string];
  return {
    ...d, locale: at.locale, tag: `${at.data}-u-nu-${at.nu}`, nu: at.nu, style, grouping, sign, skeleton: s.trim(),
    ...(currency && { currency, currencyDisplay, currencySign }), ...(style === "unit" && { unit, unitDisplay }), ...(notation === "compact" && { compact }),
  };
}
const numberFor = (locales?: any, options?: any): NumberRecord => same("n", locales, options, () => numberRecord(locales, options));

/** ToIntlMathematicalValue(): a number, or its digits as a text. */
function mathematical(value: any): number | string {
  if (typeof value === "number") return value;
  if (isObject(value)) {
    const convert = (value as any)[Symbol.toPrimitive];
    if (convert != null) value = convert.call(value, "number");
    else {
      const plain = value as any;
      for (const name of ["valueOf", "toString"]) {
        if (typeof plain[name] === "function" && !isObject((value = plain[name]()))) break;
      }
    }
    if (isObject(value)) throw new TypeError("No default value");
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "string") return Number(value);
  const text = value.trim(), exponent = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e([+-]?\d+))?$/i.exec(text);
  // Nobody needs the zeros of 1e999999999, and there are as many as that.
  return exponent && Math.abs(Number(exponent[1] ?? 0)) < 1000 && /[1-9]/.test(text) ? text.replace(/^\+/, "") : Number(text);
}

const formatOne = (r: NumberRecord, value: number | string, parts = false): any => icu.formatNumber((r.one ??= icu.number(r.tag, r.skeleton)), value, parts);

const FIELDS = ["integer", "fraction", "decimal", "exponentSeparator", "exponentMinusSign", "exponentInteger", "group", "currency", "percentSign", "perMille", "", "unit", "compact", "approximatelySign"];
function numberType(p: Piece, r: { style?: string }, value: any): string {
  if (p.category !== NUMBER) return "literal";
  if (p.field === 0) return /^[^\p{Nd}〇一二三四五六七八九]+$/u.test(p.value) ? (Number.isNaN(Number(value)) ? "nan" : "infinity") : "integer";
  if (p.field === 10) return /[-−‒–﹣-]/.test(p.value) ? "minusSign" : "plusSign";
  if (p.field === 8 && r.style === "unit") return "unit";
  return FIELDS[p.field] ?? "unknown";
}

function range(r: NumberRecord, from: any, to: any, method: string): [string, ...number[]] {
  if (from === undefined || to === undefined) throw new TypeError("start or end is undefined");
  const a = mathematical(from), b = mathematical(to);
  if (Number.isNaN(a) || Number.isNaN(b)) throw new RangeError("Passed numbers are out of range");
  return icu.formatNumbers((r.two ??= icu.numbers(r.tag, r.skeleton)), a, b, true);
}

const NumberFormat = define("NumberFormat", 0, numberFor, {
  get format() {
    const slot = its("NumberFormat", "format", this);
    return (slot.bound ??= anonymous(icu.formatter((slot.r.one ??= icu.number(slot.r.tag, slot.r.skeleton)), (value) => formatOne(slot.r, mathematical(value)))));
  },
  formatRange(from: any, to: any) {
    return range(its("NumberFormat", "formatRange", this).r, from, to, "formatRange")[0];
  },
  formatRangeToParts(from: any, to: any) {
    const { r } = its("NumberFormat", "formatRangeToParts", this);
    return joined(pieces(range(r, from, to, "formatRangeToParts"), NUMBER_SPAN).map((p) => ({ type: numberType(p, r, p.source === "endRange" ? to : from), value: p.value, source: p.source })), true);
  },
  formatToParts(value?: any) {
    const { r } = its("NumberFormat", "formatToParts", this), number = mathematical(value);
    return joined(pieces(formatOne(r, number, true)).map((p) => ({ type: numberType(p, r, number), value: p.value })));
  },
  resolvedOptions() {
    const { r } = its("NumberFormat", "resolvedOptions", this) as { r: NumberRecord };
    const out: Options = Object.assign(Object.create(null), { locale: r.locale, numberingSystem: r.nu, style: r.style });
    if (r.currency) Object.assign(out, { currency: r.currency, currencyDisplay: r.currencyDisplay, currencySign: r.currencySign });
    if (r.unit) Object.assign(out, { unit: r.unit, unitDisplay: r.unitDisplay });
    digitsShown(r, out);
    out.useGrouping = r.grouping;
    out.notation = r.notation;
    if (r.compact) out.compactDisplay = r.compact;
    out.signDisplay = r.sign;
    roundingShown(r, out);
    return { ...out };
  },
}, languages, true);

/** A function without a name, as the standard wants it. */
function anonymous<T extends (...args: any[]) => unknown>(fn: T): T {
  Object.defineProperty(fn, "name", { value: "", configurable: true });
  return fn;
}

// ---------- Which form a number takes ----------

type PluralRecord = Digits & { locale: string; tag: string; ordinal: boolean; compact: string; skeleton: string; rules?: object; one?: object; two?: object };
const PluralRules = define("PluralRules", 0, (locales?: any, options?: any): PluralRecord =>
  same("p", locales, options, () => {
    const tags = requested(locales), o = coerced(options);
    matcher(o);
    const ordinal = plainly(o, "type", ["cardinal", "ordinal"], "cardinal") === "ordinal";
    const notation = choice(o, "notation", NOTATIONS, "standard"), compact = choice(o, "compactDisplay", ["short", "long"], "short");
    const d = digitsFrom(o, 0, 3, notation), at = resolve(languages(), tags, {}, {});
    return { ...d, locale: at.locale, tag: at.data, ordinal, compact, skeleton: (digitsSkeleton(d) + (notation === "standard" ? "" : notation === "compact" ? ` compact-${compact}` : ` ${notation}`)).trim() };
  }), {
  select(value: any) {
    const { r } = its("PluralRules", "select", this) as { r: PluralRecord };
    const number = mathematical(value);
    if (typeof number === "number" && !Number.isFinite(number)) return "other";
    return icu.plural((r.rules ??= icu.plurals(r.tag, r.ordinal)), (r.one ??= icu.number(r.tag, r.skeleton)), number);
  },
  selectRange(from: any, to: any) {
    const { r } = its("PluralRules", "selectRange", this) as { r: PluralRecord };
    if (from === undefined || to === undefined) throw new TypeError("start or end is undefined");
    const a = mathematical(from), b = mathematical(to);
    if (Number.isNaN(a) || Number.isNaN(b)) throw new RangeError("Passed numbers are out of range");
    return icu.plural((r.rules ??= icu.plurals(r.tag, r.ordinal)), (r.two ??= icu.numbers(r.tag, r.skeleton)), a, b);
  },
  resolvedOptions() {
    const { r } = its("PluralRules", "resolvedOptions", this) as { r: PluralRecord };
    const out: Options = Object.assign(Object.create(null), { locale: r.locale, type: r.ordinal ? "ordinal" : "cardinal", notation: r.notation });
    if (r.notation === "compact") out.compactDisplay = r.compact;
    digitsShown(r, out);
    const has = icu.values(7, (r.rules ??= icu.plurals(r.tag, r.ordinal)));
    out.pluralCategories = ["zero", "one", "two", "few", "many", "other"].filter((form) => has.includes(form));
    roundingShown(r, out);
    return { ...out };
  },
}, languages);

// ---------- Dates ----------

const WIDTHS = ["narrow", "short", "long"], COUNTS = ["2-digit", "numeric"], STYLES = ["full", "long", "medium", "short"];
const ZONE_NAMES: Record<string, string> = { short: "z", long: "zzzz", shortOffset: "O", longOffset: "OOOO", shortGeneric: "v", longGeneric: "vvvv" };
const LETTERS: Record<string, Record<string, string>> = {
  weekday: { narrow: "EEEEE", short: "EEE", long: "EEEE" },
  era: { narrow: "GGGGG", short: "GGG", long: "GGGG" },
  year: { "2-digit": "yy", numeric: "y" },
  month: { "2-digit": "MM", numeric: "M", narrow: "MMMMM", short: "MMM", long: "MMMM" },
  day: { "2-digit": "dd", numeric: "d" },
  dayPeriod: { narrow: "BBBBB", short: "B", long: "BBBB" },
  minute: { "2-digit": "mm", numeric: "m" },
  second: { "2-digit": "ss", numeric: "s" },
  timeZoneName: ZONE_NAMES,
};
const HOURS: Record<string, string> = { h11: "K", h12: "h", h23: "H", h24: "k" };

/** Names that only Java and ICU know, and not the list that everybody uses. */
const NOT_ZONES = /^(?:SystemV\/.*|Etc\/Unknown|Factory|(?!CET|EET|EST|GMT|HST|MET|MST|PRC|ROC|ROK|UCT|UTC|WET)[A-Z]{3})$/;
let zones: Map<string, string> | undefined;
/** All of them, by their names in small letters. */
function zoneNames() {
  if (!zones) {
    zones = new Map();
    icu.values(3, "").forEach((name) => NOT_ZONES.test(name) || zones!.set(name.toLowerCase(), name));
  }
  return zones;
}
let here: string | undefined;
/** This machine's. */
function hostZone(): string {
  if (here === undefined) {
    const as = icu.zone(icu.zone() ?? "UTC");
    here = !as || /^(?:Etc\/)?(?:UTC|UCT|GMT|Unknown|Zulu|Universal)$/.test(as) ? "UTC" : as;
  }
  return here!;
}
function zoneFrom(value: unknown): string {
  if (value === undefined) return hostZone();
  const text = `${value}`, offset = /^([+-])([01]\d|2[0-3])(?::?([0-5]\d))?$/.exec(text);
  if (offset) {
    const [, sign, hours, minutes = "00"] = offset;
    return `${hours === "00" && minutes === "00" ? "+" : sign}${hours}:${minutes}`;
  }
  const name = zoneNames().get(text.toLowerCase());
  if (!name) throw new RangeError(`invalid time zone: ${text}`);
  return name;
}
/** Other names for these cities now. ICU's data has them on their own, without the names of their times. */
const CITIES: Record<string, string> = Object.assign(Object.create(null), { EST5EDT: "America/New_York", CST6CDT: "America/Chicago", MST7MDT: "America/Denver", PST8PDT: "America/Los_Angeles" });
/** As ICU knows it. */
const icuZone = (zone: string) => (/^[+-]/.test(zone) ? `GMT${zone}` : CITIES[zone] ?? zone);

/** A pattern's letters, without what's quoted. */
function* letters(pattern: string): Generator<[letter: string, count: number]> {
  for (const [run] of pattern.replace(/'[^']*'/g, " ").matchAll(/([A-Za-z])\1*/g)) yield [run[0]!, run.length];
}
/** Another hour in a pattern: h11 is K, h12 is h, h23 is H and h24 is k. */
const withHour = (pattern: string, cycle: string) => pattern.replace(/'[^']*'|[hHkK]/g, (at) => (at.length > 1 ? at : HOURS[cycle]!));

const patternsOf = new Kept<object>(8);
const generator = (tag: string) => patternsOf.get(tag, () => icu.patterns(tag));

type DateRecord = {
  locale: string; tag: string; ca: string; nu: string; zone: string; pattern: string; cycle?: string; shown: Options; dateStyle?: string; timeStyle?: string; one?: object; two?: object;
  /** The date and the time that were asked for, or nothing if nobody did; what ICU writes patterns with; and this for Temporal's objects. */
  said?: Options; hour: string; also: Options; patterns: () => object; plain?: Record<string, DateRecord>;
};
const DATE_PARTS = ["weekday", "year", "month", "day"], TIME_PARTS = ["dayPeriod", "hour", "minute", "second", "fraction"];
/** What ICU makes a pattern of. `hour`: the letter for hours. */
function skeletonOf(f: Options, hour: string): string {
  let skeleton = "";
  for (const name of ["weekday", "era", "year", "month", "day"]) if (f[name]) skeleton += LETTERS[name]![f[name]];
  if (f.hour) skeleton += f.hour === "2-digit" ? hour + hour : hour;
  for (const name of ["dayPeriod", "minute", "second"]) if (f[name]) skeleton += LETTERS[name]![f[name]];
  if (f.fraction) skeleton += "S".repeat(f.fraction);
  if (f.timeZoneName) skeleton += ZONE_NAMES[f.timeZoneName];
  return skeleton;
}
/** `required` and `defaults`: which of its parts somebody has to ask for, and what's there if nobody does. `own`: a ZonedDateTime's zone. */
function dateRecord(locales: any, options: any, required: "any" | "date" | "time", defaults: "date" | "time" | "all", own?: string): DateRecord {
  const tags = requested(locales), o = coerced(options);
  matcher(o);
  const ca = typed(o, "calendar"), nu = typed(o, "numberingSystem", "numbering system");
  const said12 = o.hour12, twelve = said12 === undefined ? undefined : !!said12;
  let hc = plainly(o, "hourCycle", CYCLES) as string | null | undefined;
  if (twelve !== undefined) hc = null;
  const at = resolve(languages(), tags, { ca: ca && asTag("ca", ca.toLowerCase()), hc, nu }, { ca: calendar, hc: (_data, value) => (value === undefined ? null : CYCLES.includes(value as any)), nu: numbering });
  at.ca = UNCLEAR[at.ca] ?? at.ca;
  const asked = o.timeZone;
  if (own !== undefined && asked !== undefined) throw new TypeError("ZonedDateTime.toLocaleString does not accept a timeZone option; the ZonedDateTime's time zone is used");
  const zone = own ?? zoneFrom(asked);
  const f: Options = {
    weekday: plainly(o, "weekday", WIDTHS), era: plainly(o, "era", WIDTHS), year: plainly(o, "year", COUNTS), month: plainly(o, "month", [...COUNTS, ...WIDTHS]), day: plainly(o, "day", COUNTS),
    dayPeriod: plainly(o, "dayPeriod", WIDTHS), hour: plainly(o, "hour", COUNTS), minute: plainly(o, "minute", COUNTS), second: plainly(o, "second", COUNTS),
    fraction: whole(o.fractionalSecondDigits, "fractionalSecondDigits", 1, 3), timeZoneName: plainly(o, "timeZoneName", Object.keys(ZONE_NAMES)),
  };
  choice(o, "formatMatcher", ["basic", "best fit"]);
  const dateStyle = plainly(o, "dateStyle", STYLES), timeStyle = plainly(o, "timeStyle", STYLES);
  const tag = `${at.data}-u-ca-${at.ca}-nu-${at.nu}`;
  // Only if somebody named the calendar: ICU writes "AP 1405" for one that's named, and "1405" where it's the usual one.
  const patterns = () => generator(ca || extension(at.locale)[1].ca ? tag : `${at.data}-u-nu-${at.nu}`);
  let pattern: string, hour = "j";
  const said = [...DATE_PARTS, ...TIME_PARTS].some((name) => f[name] !== undefined) ? { ...f } : undefined, also = { era: f.era, timeZoneName: f.timeZoneName };
  if (dateStyle || timeStyle) {
    if (Object.values(f).some((v) => v !== undefined)) throw new TypeError("dateStyle and timeStyle may not be used with other DateTimeFormat options");
    if (required === "date" && timeStyle) throw new TypeError("timeStyle is specified while formatting date is requested");
    if (required === "time" && dateStyle) throw new TypeError("dateStyle is specified while formatting time is requested");
    pattern = icu.stylePattern(tag, STYLES.indexOf(dateStyle), STYLES.indexOf(timeStyle));
    const cycle = at.hc as string | null;
    if (timeStyle && (cycle || twelve !== undefined)) {
      const want = cycle ? cycle < "h2" : twelve!, letter = [...letters(pattern)].find(([l]) => "hHkK".includes(l))?.[0], is = letter === "h" || letter === "K";
      // Only another hour wouldn't do: "3:04 PM" is "15:04".
      if (want !== is) pattern = icu.pattern(patterns(), icu.skeleton(pattern).replace(/[hHkKaBb]+/g, (run: string) => (want ? "h" : "H").repeat(run.replace(/[aBb]/g, "").length)));
      if (cycle) pattern = withHour(pattern, cycle);
    }
  } else {
    let missing = true;
    if (required !== "time" && DATE_PARTS.some((name) => f[name] !== undefined)) missing = false;
    if (required !== "date" && TIME_PARTS.some((name) => f[name] !== undefined)) missing = false;
    if (missing && defaults !== "time") f.year = f.month = f.day = "numeric";
    if (missing && defaults !== "date") f.hour = f.minute = f.second = "numeric";
    if (missing && own !== undefined) f.timeZoneName ??= "short";
    const cycle = at.hc as string | null;
    if (cycle || twelve !== undefined) hour = (cycle ? cycle < "h2" : twelve) ? "h" : "H";
    pattern = icu.pattern(patterns(), skeletonOf(f, hour));
    if (f.hour && cycle) pattern = withHour(pattern, cycle);
  }
  const shown: Options = Object.create(null);
  let cycle: string | undefined;
  const width = (n: number) => (n === 5 ? "narrow" : n === 4 ? "long" : "short"), count = (n: number) => (n === 2 ? "2-digit" : "numeric");
  for (const [letter, n] of letters(pattern)) {
    if ("Eec".includes(letter)) shown.weekday = width(n);
    else if (letter === "G") shown.era = width(n);
    else if (letter === "y") shown.year = count(n);
    else if ("ML".includes(letter)) shown.month = n < 3 ? count(n) : width(n);
    else if (letter === "d") shown.day = count(n);
    else if ("Bb".includes(letter)) shown.dayPeriod = width(n);
    else if ("hHkK".includes(letter)) {
      shown.hour = count(n);
      cycle = CYCLES.find((c) => HOURS[c] === letter);
    } else if (letter === "m") shown.minute = count(n);
    else if (letter === "s") shown.second = count(n);
    else if (letter === "S") shown.fractionalSecondDigits = n;
    else if ("zOv".includes(letter)) shown.timeZoneName = Object.keys(ZONE_NAMES).find((name) => ZONE_NAMES[name] === (n < 4 ? letter : letter.repeat(4)));
  }
  return { locale: at.locale, tag, ca: at.ca, nu: at.nu, zone, pattern, ...(cycle && { cycle }), shown: dateStyle || timeStyle ? {} : shown, dateStyle, timeStyle, said, hour: at.hc ? `${hour}${at.hc}` : hour, also, patterns };
}
const dateFor = (kind: string, locales: any, options: any, required: "any" | "date" | "time", defaults: "date" | "time" | "all"): DateRecord =>
  same(kind, locales, options, () => dateRecord(locales, options, required, defaults));

/** The narrow space before "PM" isn't what programs expect: JavaScript's engines agree on this. */
const plainSpaces = (text: string) => (/[\u2009\u202f]/.test(text) ? text.replace(/[\u2009\u202f]/g, " ") : text);

function timeOf(value: any, method: string): number {
  const ms = value === undefined ? Date.now() : +value;
  if (!(Math.abs(ms) <= 8.64e15)) throw new RangeError(method.includes("Range") ? "Passed date is out of range" : `date value is not finite in DateTimeFormat ${method}()`);
  return Math.trunc(ms) + 0;
}
const dateHandle = (r: DateRecord) => (r.one ??= icu.date(r.tag, r.pattern, icuZone(r.zone)));
const formatDate = (r: DateRecord, ms: number): string => icu.formatDate(dateHandle(r), ms, false);

const DATE_FIELDS: Record<number, string> = {
  0: "era", 1: "year", 2: "month", 3: "day", 4: "hour", 5: "hour", 6: "minute", 7: "second", 8: "fractionalSecond", 9: "weekday", 14: "dayPeriod", 15: "hour", 16: "hour", 17: "timeZoneName", 18: "year", 19: "weekday", 20: "year",
  23: "timeZoneName", 24: "timeZoneName", 25: "weekday", 26: "month", 29: "timeZoneName", 30: "yearName", 31: "timeZoneName", 32: "timeZoneName", 33: "timeZoneName", 34: "relatedYear", 35: "dayPeriod", 36: "dayPeriod", 37: "literal",
};
const dateParts = (all: Piece[]) => joined(all.map((p) => ({ type: p.category === DATE ? (DATE_FIELDS[p.field] ?? "unknown") : "literal", value: plainSpaces(p.value), source: p.source })));

/** In Persian ICU counts only the days as the two dates, although each has its month. What's there twice belongs to them too. */
function bothMonths(all: [string, ...number[]]): [string, ...number[]] {
  const spans: number[] = [], first = new Map<number, number>();
  for (let i = 1; i < all.length; i += 4) {
    const category = all[i], field = all[i + 1] === MONTH_ALONE ? MONTH : (all[i + 1] as number);
    if (category === DATE_SPAN) spans[field] = i;
    else if (category === DATE && !first.has(field)) first.set(field, i);
    else if (category === DATE && spans.length === 2) {
      const at = first.get(field)!, [a, b] = spans as [number, number];
      all[a + 3] = Math.max(all[a + 3] as number, all[at + 3] as number);
      all[b + 3] = Math.max(all[b + 3] as number, all[i + 3] as number);
    }
  }
  return all;
}
const MONTH = 2, MONTH_ALONE = 26;

// Which letters of a pattern each of Temporal's classes can fill, and what's shown if nobody asks for anything.
const NUMERIC = "numeric", DAY_LETTERS = "GyMLEecd", CLOCK_LETTERS = "BbahHkKmsS";
const PLAIN: Record<string, { parts: string[]; letters: string; usual: Options }> = {
  PlainDate: { parts: DATE_PARTS, letters: DAY_LETTERS, usual: { year: NUMERIC, month: NUMERIC, day: NUMERIC } },
  PlainYearMonth: { parts: ["year", "month"], letters: "GyML", usual: { year: NUMERIC, month: NUMERIC } },
  PlainMonthDay: { parts: ["month", "day"], letters: "MLd", usual: { month: NUMERIC, day: NUMERIC } },
  PlainTime: { parts: TIME_PARTS, letters: CLOCK_LETTERS, usual: { hour: NUMERIC, minute: NUMERIC, second: NUMERIC } },
  PlainDateTime: { parts: [...DATE_PARTS, ...TIME_PARTS], letters: DAY_LETTERS + CLOCK_LETTERS, usual: { year: NUMERIC, month: NUMERIC, day: NUMERIC, hour: NUMERIC, minute: NUMERIC, second: NUMERIC } },
};
PLAIN.Instant = { ...PLAIN.PlainDateTime!, letters: `${PLAIN.PlainDateTime!.letters}zOv` };
/** The same formatter for one of Temporal's objects: only with what that has, and as it is, in no zone. */
function plainFor(r: DateRecord, { kind, cal }: Held): DateRecord {
  if (kind === "ZonedDateTime") throw new TypeError("Temporal.ZonedDateTime is not supported in Intl.DateTimeFormat; use toLocaleString() or convert to PlainDateTime first");
  const ca = shownTemporal.calendarName(cal), month = kind === "PlainYearMonth" || kind === "PlainMonthDay";
  if (kind !== "Instant" && kind !== "PlainTime" && ca !== r.ca && (month || ca !== "iso8601")) throw new RangeError("Temporal object's calendar does not match DateTimeFormat calendar");
  return ((r.plain ??= {})[kind] ??= plainRecord(r, kind));
}
function plainRecord(r: DateRecord, kind: string): DateRecord {
  const { parts, letters: fits, usual } = PLAIN[kind]!, exact = kind === "Instant";
  let pattern = "";
  if (r.dateStyle || r.timeStyle) {
    if (exact) return r;
    if ([...letters(r.pattern)].every(([letter]) => fits.includes(letter))) return { ...r, zone: "UTC", one: undefined, two: undefined, plain: undefined };
    const skeleton = icu.skeleton(r.pattern).replace(/[A-Za-z]/g, (letter) => (fits.includes(letter) ? letter : ""));
    if (skeleton) pattern = icu.pattern(r.patterns(), skeleton);
  } else {
    if (exact && r.said) return r;
    const f: Options = {};
    for (const name of parts) f[name] = r.said ? r.said[name] : usual[name];
    if (Object.values(f).some((v) => v !== undefined)) {
      if (fits.includes("G")) f.era = r.also.era;
      if (exact) f.timeZoneName = r.also.timeZoneName;
      pattern = icu.pattern(r.patterns(), skeletonOf(f, r.hour[0]!));
    }
  }
  if (!pattern) throw new TypeError("DateTimeFormat has no fields applicable to this Temporal type");
  const cycle = r.cycle ?? (r.hour.length > 1 ? r.hour.slice(1) : undefined), hours = [...letters(pattern)].some(([letter]) => "hHkK".includes(letter));
  if (hours && cycle) pattern = withHour(pattern, cycle);
  const { one: _one, two: _two, plain: _plain, cycle: _cycle, ...same } = r;
  return { ...same, pattern, zone: exact ? r.zone : "UTC", ...(hours && cycle && { cycle }) };
}
const plainTime = (h: Held) => h.day * 86_400_000 + Math.floor(h.ns / 1_000_000);

/** What js/temporal.ts needs of this, and for what this asks there. */
export const shownTemporal = {
  heldBy: (_value: unknown): Held | undefined => undefined,
  calendarName: (_cal: number): string => "iso8601",
  hostZone,
  icuZone,
  /** As the list has it, whichever letters are large in `name`. */
  zoneName: (name: string): string | undefined => zoneNames().get(name.toLowerCase()),
  /** The same for all names of a place. */
  canonicalZone(name: string): string {
    const as = CITIES[name] ?? icu.zone(name) ?? name;
    return /^(?:Etc\/)?(?:UTC|UCT|GMT|GMT0|Greenwich|Zulu|Universal)$/.test(as) ? "UTC" : as;
  },
  /** toLocaleString() */
  date(h: Held, locales: any, options: any): string {
    if (h.kind === "ZonedDateTime") {
      const r = same(`z${h.zone.name} `, locales, options, () => dateRecord(locales, options, "any", "all", h.zone.name)), ca = shownTemporal.calendarName(h.cal);
      if (ca !== "iso8601" && ca !== r.ca) throw new RangeError("ZonedDateTime calendar does not match locale calendar");
      return formatDate(r, plainTime(h));
    }
    const required = h.kind === "PlainTime" ? "time" : h.kind === "Instant" || h.kind === "PlainDateTime" ? "any" : "date";
    return formatDate(plainFor(dateFor({ time: "dt", any: "da", date: "dd" }[required], locales, options, required, required === "any" ? "all" : required), h), plainTime(h));
  },
  duration(all: number[], locales: any, options: any): string {
    return durationParts(durationFormat(locales, options), all).map((p) => p.value).join("");
  },
};

function between(r: DateRecord, from: any, to: any, method: string): Part[] {
  if (from === undefined || to === undefined) throw new TypeError("startDate or endDate is undefined");
  let x = shownTemporal.heldBy(from), y = shownTemporal.heldBy(to), a: number, b: number;
  if (x?.kind === "Duration") x = undefined;
  if (y?.kind === "Duration") y = undefined;
  if (!x) from = +from;
  if (!y) to = +to;
  if (x || y) {
    if (x?.kind !== y?.kind) throw new TypeError("formatRange requires both arguments to be the same Temporal type");
    r = plainFor(r, x!), plainFor(r, y!);
    a = plainTime(x!), b = plainTime(y!);
  } else (a = timeOf(from, method)), (b = timeOf(to, method));
  if (!r.two) {
    let skeleton = icu.skeleton(r.pattern);
    if (r.cycle) skeleton = skeleton.replace(/[hHkK]/g, r.cycle < "h2" ? "h" : r.cycle === "h24" ? "k" : "H");
    r.two = icu.dates(r.cycle ? r.tag.replace("-u-", "-u-").replace(/-nu-/, `-hc-${r.cycle}-nu-`) : r.tag, skeleton, icuZone(r.zone));
  }
  const all = pieces(bothMonths(icu.formatDates(r.two!, a, b, r.tag, icuZone(r.zone))), DATE_SPAN);
  // Nothing that's shown is different.
  if (all.every((p) => p.source === "shared")) return dateParts(pieces(icu.formatDate(dateHandle(r), a, true))).map((p) => ({ ...p, source: "shared" }));
  return dateParts(all);
}

function shownAt<T>(r: DateRecord, date: any, method: string, show: (r: DateRecord, ms: number) => T): T {
  const h = shownTemporal.heldBy(date);
  return h && h.kind !== "Duration" ? show(plainFor(r, h), plainTime(h)) : show(r, timeOf(date, method));
}

const DateTimeFormat = define("DateTimeFormat", 0, (locales?: any, options?: any) => dateFor("d", locales, options, "any", "date"), {
  get format() {
    const slot = its("DateTimeFormat", "format", this);
    return (slot.bound ??= anonymous(icu.formatter(dateHandle(slot.r), (date) => shownAt(slot.r, date, "format", formatDate))));
  },
  formatRange(from: any, to: any) {
    return between(its("DateTimeFormat", "formatRange", this).r, from, to, "formatRange").map((p) => p.value).join("");
  },
  formatRangeToParts(from: any, to: any) {
    return between(its("DateTimeFormat", "formatRangeToParts", this).r, from, to, "formatRangeToParts");
  },
  formatToParts(date?: any) {
    const { r } = its("DateTimeFormat", "formatToParts", this);
    return dateParts(pieces(shownAt(r, date, "formatToParts", (r, ms) => icu.formatDate(dateHandle(r), ms, true)))).map(({ type, value }) => ({ type, value }));
  },
  resolvedOptions() {
    const { r } = its("DateTimeFormat", "resolvedOptions", this) as { r: DateRecord };
    const out: Options = Object.assign(Object.create(null), { locale: r.locale, calendar: r.ca, numberingSystem: r.nu, timeZone: r.zone });
    if (r.cycle) Object.assign(out, { hourCycle: r.cycle, hour12: r.cycle < "h2" });
    for (const name of ["weekday", "era", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "timeZoneName"]) if (r.shown[name] !== undefined) out[name] = r.shown[name];
    if (r.dateStyle) out.dateStyle = r.dateStyle;
    if (r.timeStyle) out.timeStyle = r.timeStyle;
    return { ...out };
  },
}, languages, true);

// ---------- Sorting ----------

type CollatorRecord = { locale: string; usage: string; sensitivity: string; ignorePunctuation: boolean; collation: string; numeric: boolean; caseFirst: string; icu: object };
function collatorRecord(locales?: any, options?: any): CollatorRecord {
  const tags = requested(locales), o = coerced(options);
  const usage = choice(o, "usage", ["sort", "search"], "sort");
  matcher(o);
  const co = typed(o, "collation"), said = o.numeric, kn = said === undefined ? undefined : String(!!said), kf = choice(o, "caseFirst", ["upper", "lower", "false"]);
  const at = resolve(sorted(), tags, { co, kf, kn }, {
    co: (data, value) => (value === undefined ? null : usage === "sort" && value !== "standard" && value !== "search" && collations(data).includes(value)),
    kf: (_data, value) => (value === undefined ? "false" : ["upper", "lower", "false"].includes(value)),
    kn: (_data, value) => (value === undefined ? "false" : value === "true" || value === "false"),
  });
  const sensitivity = choice(o, "sensitivity", ["base", "accent", "case", "variant"], "variant"), punctuation = o.ignorePunctuation;
  const tag = at.data + (usage === "search" ? "-u-co-search" : at.co ? `-u-co-${at.co}` : "");
  const collator = icu.collator(tag, { base: 0, accent: 1, case: 0, variant: 2 }[sensitivity as string]!, sensitivity === "case" ? 1 : 0, at.kn === "true" ? 1 : 0, punctuation === undefined ? -1 : punctuation ? 1 : 0, CASES.indexOf(at.kf));
  return { locale: at.locale, usage, sensitivity, ignorePunctuation: icu.shifted(collator), collation: at.co ?? "default", numeric: at.kn === "true", caseFirst: at.kf, icu: collator };
}
/** Danish and Maltese put large letters first, but onebase does so only if asked. */
const CASES = ["false", "upper", "lower"];
/** The ways to sort that a language has besides its own. */
const collations = (data: string) => icu.values(1, data).map((name) => asTag("co", name));
const collatorFor = (locales?: any, options?: any): CollatorRecord => same("c", locales, options, () => collatorRecord(locales, options));

const Collator = define("Collator", 0, collatorFor, {
  get compare() {
    const slot = its("Collator", "compare", this);
    return (slot.bound ??= anonymous(icu.comparer(slot.r.icu)));
  },
  resolvedOptions() {
    const { r } = its("Collator", "resolvedOptions", this) as { r: CollatorRecord };
    const { icu: _icu, ...out } = r;
    return out;
  },
}, sorted, true);

// ---------- Lists ----------

const LIST_TYPES = ["conjunction", "disjunction", "unit"], LONGEST = ["long", "short", "narrow"];
type ListRecord = { locale: string; type: string; style: string; icu: object };
const listFor = (locales?: any, options?: any): ListRecord => same("l", locales, options, () => {
  const tags = requested(locales), o = strict(options);
  matcher(o);
  const type = choice(o, "type", LIST_TYPES, "conjunction"), style = choice(o, "style", LONGEST, "long"), at = resolve(languages(), tags, {}, {});
  return { locale: at.locale, type, style, icu: icu.list(at.data, LIST_TYPES.indexOf(type), LONGEST.indexOf(style)) };
});
function texts(list: any): string[] {
  if (list === undefined) return [];
  const out: string[] = [];
  for (const text of list) {
    if (typeof text !== "string") throw new TypeError("Iterable passed to ListFormat includes non String");
    out.push(text);
  }
  return out;
}
const ListFormat = define("ListFormat", 0, listFor, {
  format(list: any) {
    return icu.formatList(its("ListFormat", "format", this).r.icu, texts(list), false);
  },
  formatToParts(list: any) {
    const { r } = its("ListFormat", "formatToParts", this);
    return listParts(r, texts(list));
  },
  resolvedOptions() {
    const { r } = its("ListFormat", "resolvedOptions", this) as { r: ListRecord };
    return { locale: r.locale, type: r.type, style: r.style };
  },
}, languages);
function listParts(r: ListRecord, list: string[]): Part[] {
  const [text, ...fields] = icu.formatList(r.icu, list, true) as unknown as [string, ...number[]], out: Part[] = [];
  let at = 0;
  for (let i = 0; i < fields.length; i += 4) {
    if (fields[i] !== LIST || fields[i + 1] !== 1) continue;
    if (fields[i + 2]! > at) out.push({ type: "literal", value: text.slice(at, fields[i + 2]) });
    out.push({ type: "element", value: text.slice(fields[i + 2], (at = fields[i + 3]!)) });
  }
  if (at < text.length) out.push({ type: "literal", value: text.slice(at) });
  return out;
}

// ---------- How long ago ----------

const REL_UNITS = ["year", "quarter", "month", "week", "day", "hour", "minute", "second"];
type RelativeRecord = { locale: string; nu: string; style: string; always: boolean; icu: object };
function relative(slot: Slot, value: any, unit: any, parts: boolean): any {
  const n = +value, name = `${unit}`.replace(/s$/, ""), which = REL_UNITS.indexOf(name);
  if (which < 0) throw new RangeError("unit argument is not a recognized unit type");
  if (!Number.isFinite(n)) throw new RangeError("number argument must be finite");
  const out = icu.formatRelative(slot.r.icu, n, which, slot.r.always, parts) as any;
  return parts ? joined(pieces(out).map((p) => (p.category === NUMBER ? { type: numberType(p, {}, n), value: p.value, unit: name } : { type: "literal", value: p.value }))) : out;
}
const RelativeTimeFormat = define("RelativeTimeFormat", 0, (locales?: any, options?: any): RelativeRecord =>
  same("r", locales, options, () => {
    const tags = requested(locales), o = coerced(options);
    matcher(o);
    const nu = typed(o, "numberingSystem", "numbering system"), at = resolve(languages(), tags, { nu }, { nu: numbering });
    const style = choice(o, "style", LONGEST, "long"), always = choice(o, "numeric", ["always", "auto"], "always") === "always";
    return { locale: at.locale, nu: at.nu, style, always, icu: icu.relative(`${at.data}-u-nu-${at.nu}`, LONGEST.indexOf(style)) };
  }), {
  format(value: any, unit: any) {
    return relative(its("RelativeTimeFormat", "format", this), value, unit, false);
  },
  formatToParts(value: any, unit: any) {
    return relative(its("RelativeTimeFormat", "formatToParts", this), value, unit, true);
  },
  resolvedOptions() {
    const { r } = its("RelativeTimeFormat", "resolvedOptions", this) as { r: RelativeRecord };
    return { locale: r.locale, style: r.style, numeric: r.always ? "always" : "auto", numberingSystem: r.nu };
  },
}, languages);

// ---------- Names ----------

const DATE_NAMES: Record<string, number> = { era: 0, year: 1, quarter: 2, month: 3, weekOfYear: 4, weekday: 6, day: 9, dayPeriod: 10, hour: 11, minute: 12, second: 13, timeZoneName: 15 };
type NamesRecord = { locale: string; tag: string; style: string; type: string; fallback: string; dialect: string; icu?: object };
function codeFor(type: string, code: string): string {
  const wrong = (what: string) => new RangeError(`argument is not a ${what}`);
  switch (type) {
    case "language":
      if (!isLanguageId.test(code) || repeats(code)) throw wrong("language id");
      return canonicalTag(code);
    case "region":
      if (!/^(?:[a-z]{2}|[0-9]{3})$/i.test(code)) throw wrong("region subtag");
      return code.toUpperCase();
    case "script":
      if (!/^[a-z]{4}$/i.test(code)) throw wrong("script subtag");
      return code[0]!.toUpperCase() + code.slice(1).toLowerCase();
    case "currency":
      if (!/^[a-z]{3}$/i.test(code)) throw wrong("well-formed currency code");
      return code.toUpperCase();
    case "calendar":
      if (!/^[a-z0-9]{3,8}(?:-[a-z0-9]{3,8})*$/i.test(code)) throw wrong("calendar code");
      return code.toLowerCase();
    default:
      if (!Object.hasOwn(DATE_NAMES, code)) throw wrong("date time field");
      return code;
  }
}
const DisplayNames = define("DisplayNames", 2, (locales?: any, options?: any): NamesRecord => {
  const tags = requested(locales);
  if (options === undefined) throw new TypeError("type must not be undefined");
  const o = strict(options);
  matcher(o);
  const style = choice(o, "style", WIDTHS, "long"), type = choice(o, "type", ["language", "region", "script", "currency", "calendar", "dateTimeField"]);
  if (type === undefined) throw new TypeError("type must not be undefined");
  const fallback = choice(o, "fallback", ["code", "none"], "code"), dialect = choice(o, "languageDisplay", ["dialect", "standard"], "dialect"), at = resolve(languages(), tags, {}, {});
  return { locale: at.locale, tag: at.data, style, type, fallback, dialect };
}, {
  of(value: any) {
    const { r } = its("DisplayNames", "of", this) as { r: NamesRecord };
    const code = codeFor(r.type, `${value}`);
    let name: string | undefined;
    if (r.type === "currency") name = icu.currency(r.tag, code, { long: 1, short: 0, narrow: 2 }[r.style]!);
    else if (r.type === "dateTimeField") name = icu.fieldName(generator(r.tag), DATE_NAMES[code]!, { long: 0, short: 1, narrow: 2 }[r.style]!);
    else {
      r.icu ??= icu.names(r.tag, r.dialect === "dialect", r.style !== "long");
      const what = ["language", "region", "script", "calendar"].indexOf(r.type);
      name = icu.name(r.icu!, what, what === 0 ? icu.locale(3, code)! : what === 3 ? (icu.keyword("ca", code, true) ?? code) : code);
    }
    return name || (r.fallback === "code" ? code : undefined);
  },
  resolvedOptions() {
    const { r } = its("DisplayNames", "resolvedOptions", this) as { r: NamesRecord };
    return { locale: r.locale, style: r.style, type: r.type, fallback: r.fallback, ...(r.type === "language" && { languageDisplay: r.dialect }) };
  },
}, languages);

// ---------- Where words end ----------

const GRAINS: Record<string, number> = { grapheme: 0, word: 1, sentence: 3 };
type SegmentsOf = { text: string; tag: string; grain: string; icu: object };
const Segmenter = define("Segmenter", 0, (locales?: any, options?: any) => {
  const tags = requested(locales), o = strict(options);
  matcher(o);
  const at = resolve(languages(), tags, {}, {});
  return { locale: at.locale, tag: at.data, grain: choice(o, "granularity", Object.keys(GRAINS), "grapheme") };
}, {
  segment(value: any) {
    const { r } = its("Segmenter", "segment", this), text = `${value}`, all = Object.create(segmentsPrototype);
    new Holds(all, { kind: "Segments", r: { text, tag: r.tag, grain: r.grain, icu: icu.breaks(r.tag, GRAINS[r.grain]!, text) } });
    return all;
  },
  resolvedOptions() {
    const { r } = its("Segmenter", "resolvedOptions", this);
    return { locale: r.locale, granularity: r.grain };
  },
}, languages);
function segmentAt(s: SegmentsOf, place: number) {
  const [from, to, status] = icu.breakAt(s.icu, place) as [number, number, number];
  const out: Options = { segment: s.text.slice(from, to), index: from, input: s.text };
  // Under 100 it's spaces and punctuation.
  if (s.grain === "word") out.isWordLike = status >= 100;
  return out;
}
const segmentsPrototype = {}, segmentIterator = Object.create(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));
put(segmentsPrototype, {
  containing(index: any) {
    const slot = slotOf(this, "Segments");
    if (!slot) throw new TypeError("%SegmentsPrototype%.containing called on value that's not a Segments");
    const n = Math.trunc(+index) || 0;
    return n < 0 || n >= slot.r.text.length ? undefined : segmentAt(slot.r, n);
  },
  [Symbol.iterator]() {
    const slot = slotOf(this, "Segments");
    if (!slot) throw new TypeError("%SegmentsPrototype%[@@iterator] called on value that's not a Segments");
    const o = Object.create(segmentIterator);
    // Each its own, at its own place.
    new Holds(o, { kind: "Iterator", r: { segments: slot.r, at: 0 } });
    return o;
  },
});
put(segmentIterator, {
  next() {
    const slot = slotOf(this, "Iterator");
    if (!slot) throw new TypeError("%SegmentIteratorPrototype%.next called on value that's not a SegmentIterator");
    const { segments, at } = slot.r;
    if (at >= segments.text.length) return { value: undefined, done: true };
    const value = segmentAt(segments, at);
    slot.r.at = at + value.segment.length;
    return { value, done: false };
  },
});
Object.defineProperty(segmentIterator, Symbol.toStringTag, { value: "Segmenter String Iterator", configurable: true });

// ---------- How long ----------

const TIMES = ["years", "months", "weeks", "days", "hours", "minutes", "seconds", "milliseconds", "microseconds", "nanoseconds"];
type DurationRecord = { locale: string; tag: string; nu: string; style: string; units: { name: string; style: string; display: string }[]; digits?: number };
const durationFormat = (locales?: any, options?: any): DurationRecord =>
  same("u", locales, options, () => {
    const tags = requested(locales), o = strict(options);
    matcher(o);
    const nu = typed(o, "numberingSystem", "numbering system"), at = resolve(languages(), tags, { nu }, { nu: numbering });
    const base = choice(o, "style", ["long", "short", "narrow", "digital"], "short");
    let before = "";
    const units = TIMES.map((name, i) => {
      const values = i < 4 ? LONGEST : i < 7 ? [...LONGEST, "numeric", "2-digit"] : [...LONGEST, "numeric"];
      let style = choice(o, name, values, undefined, i < 4 || i > 6 ? `style must be either ${listed(values)}` : `style must be either "long", "short", "narrow" or "numeric", or "2-digit"`), usually = "always";
      const clock = before === "numeric" || before === "2-digit" || before === "fractional";
      if (style === undefined) {
        if (base === "digital") {
          if (i < 4 || i > 6) usually = "auto";
          style = i < 4 ? "short" : "numeric";
        } else if (clock) {
          if (name !== "minutes" && name !== "seconds") usually = "auto";
          style = "numeric";
        } else {
          usually = "auto";
          style = base;
        }
      }
      if (style === "numeric" && i > 6) style = "fractional";
      const display = choice(o, `${name}Display`, ["auto", "always"], usually, `display name must be either "auto" or "always"`);
      if (clock && !["fractional", "numeric", "2-digit"].includes(style)) throw new RangeError("style option is inconsistent");
      if (clock && (name === "minutes" || name === "seconds")) style = "2-digit";
      before = style;
      return { name, style, display };
    });
    const digits = whole(o.fractionalDigits, "fractionalDigits", 0, 9);
    return { locale: at.locale, tag: `${at.data}-u-nu-${at.nu}`, nu: at.nu, style: base, units, ...(digits !== undefined && { digits }) };
  });
const DurationFormat = define("DurationFormat", 0, durationFormat, {
  format(duration: any) {
    const { r } = its("DurationFormat", "format", this);
    return durationParts(r, durationFrom(duration, "format")).map((p) => p.value).join("");
  },
  formatToParts(duration: any) {
    const { r } = its("DurationFormat", "formatToParts", this);
    return durationParts(r, durationFrom(duration, "formatToParts"));
  },
  resolvedOptions() {
    const { r } = its("DurationFormat", "resolvedOptions", this) as { r: DurationRecord };
    const out: Options = Object.assign(Object.create(null), { locale: r.locale, numberingSystem: r.nu, style: r.style });
    for (const { name, style, display } of r.units) {
      out[name] = style === "fractional" ? "numeric" : style;
      out[`${name}Display`] = display;
    }
    if (r.digits !== undefined) out.fractionalDigits = r.digits;
    return { ...out };
  },
}, languages);

/** ToDurationRecord(): the ten numbers. */
function durationFrom(value: any, method: string): number[] {
  const h = shownTemporal.heldBy(value);
  if (h?.kind === "Duration") return h.all;
  let all: number[];
  if (typeof value === "string") {
    const wrong = native.temporal(22, value);
    if (wrong && wrong !== -4) throw new RangeError(`'${value}' is not a valid Duration string`);
    all = wrong ? [NaN] : [...native.registers.subarray(0, 10)];
  } else all = durationOf(value, method);
  if (native.temporal(8, all)) throw new RangeError("Temporal.Duration properties must be finite and of consistent sign");
  return all;
}
function durationOf(value: any, method: string): number[] {
  if (!isObject(value)) throw new TypeError(`Intl.DurationFormat.prototype.${method} argument needs to be an object or a string`);
  const all = new Array<number>(10).fill(0);
  let any = false;
  for (const name of [...TIMES].sort()) {
    const got = (value as any)[name];
    if (got === undefined) continue;
    const n = +got;
    if (!Number.isInteger(n)) throw new RangeError("Temporal.Duration properties must be integers");
    any = true;
    all[TIMES.indexOf(name)] = n + 0;
  }
  if (!any) throw new TypeError("Object must contain at least one Temporal.Duration property");
  return all;
}
const nanoseconds = (all: number[], from: number) => {
  let n = 0n;
  for (const [i, unit] of [86_400_000_000_000n, 3_600_000_000_000n, 60_000_000_000n, 1_000_000_000n, 1_000_000n, 1000n, 1n].entries()) if (i + 3 >= from) n += BigInt(all[i + 3]!) * unit;
  return n;
};

const separators = new Kept<string>(100);
function durationParts(r: DurationRecord, all: number[]): Part[] {
  const negative = all.some((n) => n < 0), groups: Part[][] = [];
  let signed = true, hours = false;
  /** What's left from a unit on, as one number with a point. */
  const fraction = (from: number) => {
    const size = 10 ** (3 * (9 - from)), n = nanoseconds(all, from), abs = n < 0n ? -n : n;
    return `${n < 0n ? "-" : ""}${abs / BigInt(size)}.${String(abs % BigInt(size)).padStart(3 * (9 - from), "0")}`;
  };
  const isZero = (value: number | string) => Number(value) === 0;
  const parts = (value: number | string, unit: string, options: Options): Part[] => {
    if (signed) {
      signed = false;
      if (isZero(value) && negative) value = -0;
    } else options.signDisplay = "never";
    const n = numberFor(r.tag, options);
    return pieces(formatOne(n, value, true)).map((p) => ({ type: numberType(p, n, value), value: p.value, unit }));
  };
  const precision = () => ({ maximumFractionDigits: r.digits ?? 9, minimumFractionDigits: r.digits ?? 0, roundingMode: "trunc" });
  for (let i = 0; i < 10; i++) {
    const { name, style, display } = r.units[i]!, unit = name.slice(0, -1);
    if (style === "numeric" || style === "2-digit") {
      // Hours, minutes and seconds as on a clock.
      const [h, m, s] = [r.units[4]!, r.units[5]!, r.units[6]!], small = r.units[7]!.style === "fractional";
      const seconds = small ? fraction(6) : all[6]!;
      const showH = i === 4 && (all[4] !== 0 || h.display !== "auto"), showS = !isZero(seconds) || s.display !== "auto";
      const showM = i <= 5 && (((showH || hours) && showS) || all[5] !== 0 || m.display !== "auto");
      const clock: Part[] = [], colon = () => clock.length && clock.push({ type: "literal", value: separators.get(r.tag, () => icu.separator(r.tag, r.nu)) });
      const width = (of: string) => (of === "2-digit" ? { minimumIntegerDigits: 2 } : {});
      if (showH) clock.push(...parts(all[4]!, "hour", { useGrouping: false, ...width(h.style) }));
      if (showM) colon(), clock.push(...parts(all[5]!, "minute", { useGrouping: false, ...width(m.style) }));
      if (showS) colon(), clock.push(...parts(seconds, "second", { useGrouping: false, ...width(s.style), ...(small ? precision() : {}) }));
      if (clock.length) groups.push(clock);
      break;
    }
    if (style === "fractional") break;
    const last = i >= 6 && i < 9 && r.units[i + 1]!.style === "fractional", value = last ? fraction(i) : all[i]!;
    if (display === "always" || !isZero(value)) hours ||= i === 4, groups.push(parts(value, unit, { style: "unit", unit, unitDisplay: style, ...(last ? precision() : {}) }));
    if (last) break;
  }
  const list = listFor(r.tag, { type: "unit", style: r.style === "digital" ? "short" : r.style }), out: Part[] = [];
  let at = 0;
  for (const p of listParts(list, groups.map((g) => g.map((p) => p.value).join("")))) {
    if (p.type === "element") out.push(...groups[at++]!);
    else out.push({ type: "literal", value: p.value });
  }
  return out;
}

// ---------- Locale ----------

type LocaleRecord = { tag: string };
const Locale = define("Locale", 1, (value: any, options?: any): LocaleRecord => {
  if (typeof value !== "string" && !isObject(value)) throw new TypeError("First argument to Intl.Locale must be a string or an object");
  const from = slotOf(value, "Locale"), said = from ? from.r.tag : `${value}`, o = coerced(options);
  let tag: string;
  try {
    tag = canonicalTag(said);
  } catch {
    throw new RangeError("invalid language tag");
  }
  const part = (name: string, is: RegExp) => {
    const v = o[name];
    if (v === undefined) return undefined;
    const text = `${v}`;
    if (!is.test(text)) throw new RangeError(`${name} is not a well-formed ${name} value`);
    return text;
  };
  const language = part("language", /^(?:[a-z]{2,3}|[a-z]{5,8})$/i), script = part("script", /^[a-z]{4}$/i), region = part("region", /^(?:[a-z]{2}|[0-9]{3})$/i);
  const variants = part("variants", new RegExp(`^${VARIANT}(?:-${VARIANT})*$`, "i"));
  if (variants && new Set(variants.toLowerCase().split("-")).size !== variants.split("-").length) throw new RangeError("variants is not a well-formed variants value");
  if ((language ?? script ?? region ?? variants) !== undefined) {
    const is = idOf(tag), base = baseOf(tag);
    tag = canonicalTag([language ?? is.language, script ?? is.script, region ?? is.region, variants ?? is.variants].filter(Boolean).join("-") + tag.slice(base.length));
  }
  const keys: Record<string, string | undefined> = { ca: typed(o, "calendar"), co: typed(o, "collation") };
  const day = o.firstDayOfWeek;
  if (day !== undefined) {
    const text = `${day}`, at = "01234567".indexOf(text);
    const name = text.length === 1 && at >= 0 ? DAYS[at % 7]! : text;
    if (!/^[a-z0-9]{3,8}(-[a-z0-9]{3,8})*$/i.test(name)) throw new RangeError("firstDayOfWeek is not a well-formed firstDayOfWeek value");
    keys.fw = name;
  }
  keys.hc = plainly(o, "hourCycle", CYCLES);
  keys.kf = choice(o, "caseFirst", ["upper", "lower", "false"]);
  const numeric = o.numeric;
  keys.kn = numeric === undefined ? undefined : String(!!numeric);
  keys.nu = typed(o, "numberingSystem", "numbering system");
  if (Object.values(keys).some((v) => v !== undefined)) {
    const [, old] = extension(tag), all = { ...old };
    for (const key in keys) if (keys[key] !== undefined) all[key] = keys[key] === "true" ? "" : keys[key]!;
    const u = `-u${attributes(tag)}${Object.keys(all).sort().map((key) => `-${key}${all[key] ? `-${all[key]}` : ""}`).join("")}`;
    const plain = extension(tag)[0], hidden = plain.search(/-x-/);
    tag = canonicalTag(hidden < 0 ? plain + u : plain.slice(0, hidden) + u + plain.slice(hidden));
  }
  return { tag };
}, {
  maximize() { return new Locale(likely(1, its("Locale", "maximize", this).r.tag)); },
  minimize() { return new Locale(likely(2, its("Locale", "minimize", this).r.tag)); },
  toString() { return its("Locale", "toString", this).r.tag; },
  getCalendars() {
    const { tag } = its("Locale", "getCalendars", this).r, { ca } = extension(tag)[1];
    return ca ? [ca] : icu.values(0, regional(tag)).map((name) => asTag("ca", name));
  },
  getCollations() {
    const { tag } = its("Locale", "getCollations", this).r, { co } = extension(tag)[1];
    return co ? [co] : collations(tag).filter((name) => name !== "standard" && name !== "search").sort();
  },
  getHourCycles() {
    const { tag } = its("Locale", "getHourCycles", this).r, { hc } = extension(tag)[1];
    if (hc) return [hc];
    const letter = [...letters(icu.pattern(generator(tag), "j"))].find(([l]) => "hHkK".includes(l))?.[0];
    return [CYCLES.find((c) => HOURS[c] === letter) ?? "h23"];
  },
  getNumberingSystems() {
    const { tag } = its("Locale", "getNumberingSystems", this).r, { nu } = extension(tag)[1];
    return [nu || (icu.numbering(tag, false)?.[0] ?? "latn")];
  },
  getTimeZones() {
    const { region } = idOf(its("Locale", "getTimeZones", this).r.tag);
    return region ? icu.values(2, region).sort() : undefined;
  },
  getTextInfo() { return { direction: icu.backwards(its("Locale", "getTextInfo", this).r.tag) ? "rtl" : "ltr" }; },
  getWeekInfo() {
    const [first, ...weekend] = icu.week(regional(its("Locale", "getWeekInfo", this).r.tag)).map((day) => (day === 1 ? 7 : day - 1));
    return { firstDay: first, weekend: weekend.sort((a, b) => a - b) };
  },
  get baseName() { return baseOf(its("Locale", "baseName", this).r.tag); },
  get calendar() { return extension(its("Locale", "calendar", this).r.tag)[1].ca || undefined; },
  get caseFirst() {
    const { kf } = extension(its("Locale", "caseFirst", this).r.tag)[1];
    return kf === "" ? "" : kf;
  },
  get collation() { return extension(its("Locale", "collation", this).r.tag)[1].co || undefined; },
  get firstDayOfWeek() { return extension(its("Locale", "firstDayOfWeek", this).r.tag)[1].fw || undefined; },
  get hourCycle() { return extension(its("Locale", "hourCycle", this).r.tag)[1].hc || undefined; },
  get numeric() { return ["", "true"].includes(extension(its("Locale", "numeric", this).r.tag)[1].kn!); },
  get numberingSystem() { return extension(its("Locale", "numberingSystem", this).r.tag)[1].nu || undefined; },
  get language() { return idOf(its("Locale", "language", this).r.tag).language; },
  get script() { return idOf(its("Locale", "script", this).r.tag).script; },
  get region() { return idOf(its("Locale", "region", this).r.tag).region; },
  get variants() { return idOf(its("Locale", "variants", this).r.tag).variants; },
}, null);
const likely = (what: 1 | 2, tag: string) => {
  const base = baseOf(tag);
  return (icu.locale(what, base) ?? base) + tag.slice(base.length);
};
/** The language with the region that its -u-rg- or -u-sd- says, for what people there do. */
function regional(tag: string): string {
  const [, { rg, sd }] = extension(tag), { language, script, region } = idOf(tag);
  const said = [rg, region ? undefined : sd].map((at) => /^([a-z]{2}|[0-9]{3})[a-z0-9]{1,4}$/.exec(at ?? "")?.[1]).find(Boolean);
  if (!said) return tag;
  return [language, script, said.toUpperCase()].filter(Boolean).join("-");
}
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** A tag without its extensions. */
const baseOf = (tag: string) => /^.*?(?=-[a-z0-9]-|$)/i.exec(tag)![0];
/** What in -u- comes before its keys. */
const attributes = (tag: string) => /-u((?:-[a-z0-9]{3,8})*)/.exec(tag)?.[1] ?? "";
function idOf(tag: string) {
  const parts = baseOf(tag).split("-"), language = parts.shift()!;
  const script = parts[0]?.length === 4 && !/^[0-9]/.test(parts[0]) ? parts.shift() : undefined;
  const region = parts[0] && /^(?:[A-Z]{2}|[0-9]{3})$/i.test(parts[0]) ? parts.shift() : undefined;
  return { language, script, region, variants: parts.length ? parts.join("-") : undefined };
}

// ---------- Intl itself ----------

const Intl = {};
for (const [name, value] of Object.entries({ Collator, DateTimeFormat, DisplayNames, DurationFormat, ListFormat, Locale, NumberFormat, PluralRules, RelativeTimeFormat, Segmenter })) Object.defineProperty(Intl, name, hidden(value));
put(Intl, {
  getCanonicalLocales(locales: any) {
    return requested(locales);
  },
  supportedValuesOf(key: any) {
    switch (`${key}`) {
      case "calendar": return [...CALENDARS];
      case "collation": return [...new Set(icu.values(6, "").map((name) => asTag("co", name)))].filter((name) => name !== "standard" && name !== "search").sort();
      case "currency": return [...new Set(icu.values(4, ""))].filter((name) => name !== "LSM").sort();
      case "numberingSystem": return [...numberings().keys()].sort();
      case "timeZone": return [...new Set([...zoneNames().values()].map((name) => CITIES[name] ?? icu.zone(name)!).map((name) => (/^Etc\/(?:UTC|UCT|GMT)$/.test(name) ? "UTC" : name)))].filter((name) => zoneNames().has(name.toLowerCase())).sort();
      case "unit": return [...UNITS];
    }
    throw new RangeError("Unknown key for Intl.supportedValuesOf");
  },
});
Object.defineProperty(Intl, Symbol.toStringTag, { value: "Intl", configurable: true });
Object.defineProperty(globalThis, "Intl", hidden(Intl));

// ---------- Numbers, dates and texts ----------

const numberValue = Number.prototype.valueOf, bigValue = BigInt.prototype.valueOf, dateValue = Date.prototype.getTime;
put(Number.prototype, {
  toLocaleString(this: number, ...[locales, options]: any[]) {
    const n = numberValue.call(this);
    return formatOne(numberFor(locales, options), n);
  },
});
put(BigInt.prototype, {
  toLocaleString(this: bigint, ...[locales, options]: any[]) {
    const n = bigValue.call(this);
    return formatOne(numberFor(locales, options), n.toString());
  },
});
const dated = (date: Date, locales: any, options: any, kind: string, required: "any" | "date" | "time", defaults: "date" | "time" | "all") => {
  const ms = dateValue.call(date);
  return Number.isNaN(ms) ? "Invalid Date" : formatDate(dateFor(kind, locales, options, required, defaults), ms);
};

const shown = Date.prototype.toString, shownTime = Date.prototype.toTimeString;
let zoneTexts: [winter?: string, summer?: string] = [];
/** " (Central European Summer Time)" */
function zoneText(ms: number) {
  const summer = icu.summer(icuZone(hostZone()), ms) ? 1 : 0;
  return (zoneTexts[summer] ??= ` (${icu.zoneName(DEFAULT, icuZone(hostZone()), !!summer)})`);
}
put(Date.prototype, {
  toLocaleString(this: Date, ...[locales, options]: any[]) { return dated(this, locales, options, "da", "any", "all"); },
  toLocaleDateString(this: Date, ...[locales, options]: any[]) { return dated(this, locales, options, "dd", "date", "date"); },
  toLocaleTimeString(this: Date, ...[locales, options]: any[]) { return dated(this, locales, options, "dt", "time", "time"); },
  toString(this: Date) {
    const text = shown.call(this), ms = dateValue.call(this);
    return Number.isNaN(ms) ? text : text + zoneText(ms);
  },
  toTimeString(this: Date) {
    const text = shownTime.call(this), ms = dateValue.call(this);
    return Number.isNaN(ms) ? text : text + zoneText(ms);
  },
});

/** The lists being written, one within the other: one that has itself in it stops there. */
const within: object[] = [];
function each(list: any, length: number, locales: any, options: any) {
  if (within.includes(list)) return "";
  within.push(list);
  try {
    let out = "";
    for (let i = 0; i < length; i++) {
      const value = list[i];
      if (i) out += ",";
      if (value !== undefined && value !== null) out += `${value.toLocaleString(locales, options)}`;
    }
    return out;
  } finally {
    within.pop();
  }
}
put(Array.prototype, {
  toLocaleString(this: any, ...[locales, options]: any[]) {
    if (this === undefined || this === null) throw new TypeError("Array.prototype.toLocaleString requires that |this| not be null or undefined");
    const list = Object(this);
    return each(list, Math.max(0, Math.trunc(+list.length)) || 0, locales, options);
  },
});
const TypedArray = Object.getPrototypeOf(Uint8Array.prototype), ofTyped = Object.getOwnPropertyDescriptor(TypedArray, "length")!.get!, checkTyped = TypedArray.toLocaleString;
put(TypedArray, {
  toLocaleString(this: any, ...[locales, options]: any[]) {
    const length = ofTyped.call(this);
    // It throws if there's nothing behind it any more.
    if (!length) return checkTyped.call(this);
    return each(this, length, locales, options);
  },
});

/** Only these languages do it their own way. */
const OWN_CASE = new Set(["az", "el", "hy", "lt", "tr"]);
function cased(text: any, locales: any, large: boolean, method: string): string {
  if (text === undefined || text === null) throw new TypeError(`String.prototype.${method} requires that |this| not be null or undefined`);
  const s = `${text}`, [tag] = locales === undefined ? [] : requested(locales), language = tag && idOf(tag).language;
  return language && OWN_CASE.has(language) ? icu.cased(s, language, large) : large ? s.toUpperCase() : s.toLowerCase();
}
put(String.prototype, {
  toLocaleUpperCase(this: any, ...[locales]: any[]) { return cased(this, locales, true, "toLocaleUpperCase"); },
  toLocaleLowerCase(this: any, ...[locales]: any[]) { return cased(this, locales, false, "toLocaleLowerCase"); },
  localeCompare: icu.comparing((locales: any, options: any) => collatorFor(locales, options).icu),
});

// Questions about dates, times, durations and time zones, drawn at random: the same ones for the same seed. Each answer is a text.
// Not asked, because Bun is wrong there: a total of months or years in calendars with 13 months, and a duration as text with all
// of nine digits, and the day that Samoa or Kiritimati left out when it's rounded there. Nor are Chinese and Korean dates so many
// years from now that nobody knows them, and dates before the year 1 of a calendar in words, where ICU says "-2033 AH" and Bun "2034 Before Hijra".
const T: any = (globalThis as any).Temporal;

const CALENDARS = ["iso8601", "iso8601", "iso8601", "gregory", "buddhist", "chinese", "coptic", "dangi", "ethioaa", "ethiopic", "hebrew", "hebrew", "indian", "islamic-civil", "islamic-tbla", "islamic-umalqura", "japanese", "persian", "roc"];
const ZONES = ["UTC", "Asia/Riyadh", "America/New_York", "Europe/London", "America/St_Johns", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Apia", "Africa/Monrovia", "America/Sao_Paulo", "+05:30", "-08:00", "Asia/Tehran", "Antarctica/Troll", "Africa/Casablanca", "Pacific/Kiritimati", "America/Caracas", "Asia/Calcutta"];
const UNITS = ["year", "month", "week", "day", "hour", "minute", "second", "millisecond", "microsecond", "nanosecond"];
const MODES = ["ceil", "floor", "expand", "trunc", "halfCeil", "halfFloor", "halfExpand", "halfTrunc", "halfEven"];
const PARTS = ["year", "month", "monthCode", "day", "era", "eraYear", "dayOfWeek", "dayOfYear", "weekOfYear", "yearOfWeek", "daysInMonth", "daysInYear", "monthsInYear", "inLeapYear"];

let seed = 0;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
const pick = <X>(all: X[]): X => all[int(0, all.length - 1)]!;
const often = (chance: number) => random() < chance;
const named = (unit: string) => (often(0.3) ? `${unit}s` : unit);
const text = (o: unknown) => JSON.stringify(o);

function date(calendar = pick(CALENDARS)): any {
  const at = random(), moon = calendar === "chinese" || calendar === "dangi";
  const year = moon ? int(1850, 2150) : at < 0.6 ? int(1950, 2050) : at < 0.9 ? int(1300, 2400) : int(-5000, 9000);
  return new T.PlainDate(year, int(1, 12), int(1, 28)).add({ days: int(0, 40) }).withCalendar(calendar);
}
const time = () => new T.PlainTime(...(often(0.3) ? [int(0, 23)] : [int(0, 23), int(0, 59), int(0, 59), int(0, 999), int(0, 999), int(0, 999)]));
const dateTime = () => date().toPlainDateTime(time());
/** Many of them are close to where the clocks change. */
function zoned(): any {
  const z = date().toZonedDateTime({ timeZone: pick(ZONES), plainTime: time() }), change = z.getTimeZoneTransition(pick(["next", "previous"]));
  return change && change.year > 1800 && change.year < 2200 ? change.add({ minutes: int(-200, 200) }) : z;
}
function duration(calendar = true, large = false): any {
  const way = pick([1, -1]), most = [12, 40, 60, 500, 100, 200, 1000, 5000, 1e6, 1e9];
  return new T.Duration(...most.map((n, i) => (often(0.35) && (calendar || i > 2) ? way * int(0, large && i > 2 && often(0.2) ? 10 ** int(1, 12) : n) : 0) + 0));
}
/** Which units to answer in, from those between two. */
function units(from: number, to: number): any {
  const a = int(from, to), b = int(from, to), o: any = {};
  if (often(0.7)) o.largestUnit = named(UNITS[Math.min(a, b)]!);
  if (often(0.5)) o.smallestUnit = named(UNITS[Math.max(a, b)]!);
  if (often(0.35)) o.roundingIncrement = pick([1, 2, 3, 5, 7, 10, 15, 20, 100]);
  if (often(0.5)) o.roundingMode = pick(MODES);
  return o;
}
const rounding = (from: number, increments: number[]) => ({ smallestUnit: UNITS[int(from, 9)], roundingMode: pick(MODES), roundingIncrement: pick(increments) });
const overflow = () => ({ overflow: pick(["constrain", "reject"]) });
function relative(o: any): any {
  if (!often(0.6)) return o;
  let to: string;
  do to = String(pick([date, zoned])());
  while (/chinese|dangi|Apia|Kiritimati/.test(to));
  return { ...o, relativeTo: to };
}
/** The fields of a date. Some are missing and some can't be. */
function fields(calendar: string): any {
  const d = date(calendar), o: any = { calendar };
  if (often(0.8)) o.year = d.year;
  if (often(0.5)) o.month = int(0, 15);
  if (often(0.6)) o.monthCode = pick([d.monthCode, `M${String(int(0, 14)).padStart(2, "0")}${often(0.3) ? "L" : ""}`]);
  if (often(0.95)) o.day = int(0, 33);
  if (often(0.15)) o.era = pick(["ce", "bce", "ah", "reiwa", "am", "xx", "roc", "ad"]);
  if (often(0.15)) o.eraYear = int(-3, 2000);
  return o;
}
/** Something as text. One in three has a mistake. */
function written(): string {
  const d = date(), t = time(), z = d.toZonedDateTime({ timeZone: pick(ZONES), plainTime: t });
  const s = String(pick([d, d.toString({ calendarName: "never" }), d.toPlainDateTime(t), t, `T${t}`, d.toPlainYearMonth(), d.toPlainMonthDay(), z, z.toInstant(), `${d.toPlainDateTime(t)}[${z.timeZoneId}]`, duration()]));
  if (!often(0.35)) return s;
  const at = int(0, s.length), add = pick([..."TZ+-:0195[]!,.= aW"]);
  return pick([s.slice(0, at) + s.slice(at + 1), s.slice(0, at) + add + s.slice(at), s.replace(/-/g, ""), s.replace(/:/g, ""), s.toLowerCase(), s.replace("T", " ")]);
}
const both = (a: any, b: any, o: any) => `${a.until(b, o)} ${a.since(b, o)}`;
const parts = (d: any) => PARTS.map((name) => String(d[name])).join(" ");

/** What to ask: the question, and how to get the answer. */
type Ask = () => [question: string, answer: () => unknown];
export const KINDS: Record<string, Ask> = {
  "a date's fields"() { const d = date(); return [`${d}`, () => parts(d)]; },
  "a date and a duration"() { const d = date(), u = duration(), o = overflow(); return [`${d} ${u} ${text(o)}`, () => `${d.add(u, o)} ${d.subtract(u, o)}`]; },
  "between two dates"() { const c = pick(CALENDARS.filter((c) => c !== "chinese" && c !== "dangi")), a = date(c), b = date(c), o = units(0, 3); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "between close dates"() { const a = date(), b = a.add({ days: int(-800, 800) }), o = units(0, 3); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "between two dates with a time"() { const a = dateTime(), b = a.add({ days: int(-800, 800) }).withPlainTime(time()), o = units(0, 9); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "a date with a time, rounded"() { const a = dateTime(), o = rounding(3, [1, 1, 2, 4, 5, 15, 20, 25, 500]); return [`${a} ${text(o)}`, () => a.round(o)]; },
  "a date with a time and a duration"() { const a = dateTime(), u = duration(); return [`${a} ${u}`, () => `${a.add(u)} ${a.subtract(u)}`]; },
  "between two times"() { const a = time(), b = time(), o = units(4, 9); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "a time, rounded"() { const a = time(), o = rounding(4, [1, 2, 3, 5, 15, 20, 30, 250]); return [`${a} ${text(o)}`, () => a.round(o)]; },
  "a time zone's fields"() { const z = zoned(); return [`${z}`, () => `${parts(z)} ${z.offset} ${z.hoursInDay} ${z.epochNanoseconds} ${z.startOfDay()} ${z.getTimeZoneTransition("next")} ${z.getTimeZoneTransition("previous")}`]; },
  "a time zone and a duration"() { const z = zoned(), u = duration(); return [`${z} ${u}`, () => `${z.add(u)} ${z.subtract(u)}`]; },
  "between two in a time zone"() { const a = zoned(), b = a.add({ days: int(-500, 500) }).add({ minutes: int(-3000, 3000) }), o = units(0, 9); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "in a time zone, rounded"() { const z = zoned(), o = rounding(3, [1, 1, 2, 5, 15, 20]); return [`${z} ${text(o)}`, () => z.round(o)]; },
  "in a time zone, changed"() {
    const z = zoned(), o: any = {}, how = { offset: pick(["use", "prefer", "ignore", "reject"]), disambiguation: pick(["compatible", "earlier", "later", "reject"]), ...overflow() };
    if (often(0.5)) o.hour = int(0, 24);
    if (often(0.5)) o.minute = int(0, 60);
    if (often(0.3)) o.day = int(1, 32);
    return [`${z} ${text(o)} ${text(how)}`, () => z.with(o, how)];
  },
  "in a time zone, read"() {
    const z = zoned(), s = `${z.toPlainDateTime().toString({ calendarName: "never" })}${pick(["", z.offset, "Z", "+03:00"])}[${z.timeZoneId}]`;
    const how = { offset: pick(["use", "prefer", "ignore", "reject"]), disambiguation: pick(["compatible", "earlier", "later", "reject"]) };
    return [`${s} ${text(how)}`, () => T.ZonedDateTime.from(s, how)];
  },
  "in a time zone, written"() {
    const z = zoned(), o: any = { offset: pick(["auto", "never"]), timeZoneName: pick(["auto", "never", "critical"]), calendarName: pick(["auto", "always", "never", "critical"]), roundingMode: pick(MODES) };
    if (often(0.5)) o.fractionalSecondDigits = int(0, 9);
    else if (often(0.5)) o.smallestUnit = pick(UNITS);
    return [`${z} ${text(o)}`, () => z.toString(o)];
  },
  "between two instants"() { const a = zoned().toInstant(), b = a.add({ hours: int(-1e5, 1e5) }).add({ nanoseconds: int(-1e9, 1e9) }), o = units(4, 9); return [`${a} ${b} ${text(o)}`, () => both(a, b, o)]; },
  "an instant, rounded"() { const a = zoned().toInstant(), o = rounding(4, [1, 2, 6, 7, 24, 90, 720, 86400, 1000]); return [`${a} ${text(o)}`, () => a.round(o)]; },
  "a duration, rounded"() { const u = duration(often(0.6), true), o = relative(units(0, 9)); return [`${u} ${text(o)}`, () => u.round(o)]; },
  "a duration in one unit"() { const u = duration(often(0.6), true), o = relative({ unit: named(UNITS[int(2, 9)]!) }); return [`${u} ${text(o)}`, () => u.total(o)]; },
  "a duration in months"() { const u = duration(), o = { unit: pick(["year", "month"]), relativeTo: date("iso8601").toString() }; return [`${u} ${text(o)}`, () => u.total(o)]; },
  "two durations"() { const a = duration(often(0.6), true), b = duration(often(0.6), true), o = relative({}); return [`${a} ${b} ${text(o)}`, () => T.Duration.compare(a, b, o)]; },
  "a duration and another"() { const a = duration(false, true), b = duration(often(0.1), true); return [`${a} ${b}`, () => `${a.add(b)} ${a.subtract(b)}`]; },
  "a duration, written"() { const u = duration(true, true), o = { roundingMode: pick(MODES), ...pick<any>([{}, { fractionalSecondDigits: int(0, 8) }, { smallestUnit: UNITS[int(0, 8)] }]) }; return [`${u} ${text(o)}`, () => u.toString(o)]; },
  "a date from fields"() { const o = fields(pick(CALENDARS)), how = overflow(); return [`${text(o)} ${text(how)}`, () => T.PlainDate.from(o, how)]; },
  "a month from fields"() { const o = fields(pick(CALENDARS)), how = overflow(); return [`${text(o)} ${text(how)}`, () => T.PlainYearMonth.from(o, how)]; },
  "a birthday from fields"() { const o = fields(pick(CALENDARS)), how = overflow(); if (often(0.5)) delete o.year; return [`${text(o)} ${text(how)}`, () => T.PlainMonthDay.from(o, how)]; },
  "a date, changed"() {
    const d = date(), { calendar, ...o } = fields(d.calendarId), how = overflow();
    for (const name of Object.keys(o)) if (often(0.4)) delete o[name];
    return [`${d} ${text(o)} ${text(how)}`, () => d.with(o, how)];
  },
  "a text, read"() { const s = written(), what = pick(["PlainDate", "PlainTime", "PlainDateTime", "PlainYearMonth", "PlainMonthDay", "ZonedDateTime", "Instant", "Duration"]); const from = what === "PlainTime" ? s.replace(/\[u-.*/, "") : s; return [`${what} ${from}`, () => T[what].from(from)]; },
  "a month and a duration"() { const m = date().toPlainYearMonth(), way = pick([1, -1]), u = new T.Duration(way * int(1, 20), way * int(0, 50) + 0); return [`${m} ${u}`, () => `${m.add(u)} ${m.subtract(u)}`]; },
  "between two months"() { const a = date(), b = a.add({ days: int(-800, 800) }).toPlainYearMonth(), o = units(0, 1); return [`${a} ${b} ${text(o)}`, () => both(a.toPlainYearMonth(), b, o)]; },
  "a birthday"() { const d = date(); return [`${d}`, () => { const m = d.toPlainMonthDay(); return `${m} ${m.monthCode} ${m.day} ${m.toPlainDate({ year: d.year + 1 })}`; }]; },
  "in words"() {
    const d = new T.PlainDate(int(1000, 2400), int(1, 12), int(1, 28)).withCalendar(pick(CALENDARS)), language = `${pick(["en", "de", "ar-SA", "ja", "fr-CA", "he"])}-u-ca-${d.calendarId === "iso8601" ? "gregory" : d.calendarId}`;
    const what = pick<any>([d, d.toPlainDateTime(time()), d.toZonedDateTime({ timeZone: pick(ZONES), plainTime: time() }), d.toPlainYearMonth()]);
    const o: any = pick<any>([{}, { dateStyle: "long" }, { month: "short", day: "numeric" }, { year: "numeric", month: "long" }]);
    return [`${what} ${language} ${text(o)}`, () => what.toLocaleString(language, o)];
  },
};

/** So many questions of a kind and their answers. Of an error only its type counts: they're worded differently. */
export function ask(kind: string, from: number, count: number): [string, string][] {
  seed = from;
  const all: [string, string][] = [];
  while (all.length < count) {
    let asked: ReturnType<Ask>;
    try {
      asked = KINDS[kind]!();
    } catch {
      continue; // A duration that is too long to exist, or the like.
    }
    try {
      all.push([asked[0], String(asked[1]())]);
    } catch (e) {
      all.push([asked[0], (e as Error).name]);
    }
  }
  return all;
}

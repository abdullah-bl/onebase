/**
 * Questions about languages for both servers: numbers, dates, sorting, names. Which options go together is drawn, always the same way.
 * Each gives lines of a question and its answer, or of what was thrown.
 */

export const LANGUAGES = (
  "en-US en-GB en-IN en-CA en de-DE de-CH de-AT fr-FR fr-CA es-ES es-MX pt-BR pt-PT it-IT nl-NL sv-SE da-DK nb-NO fi-FI pl-PL cs-CZ hu-HU ro-RO bg-BG ru-RU uk-UA " +
  "el-GR tr-TR he-IL ar-SA ar-EG ar fa-IR ur-PK hi-IN bn-BD ta-IN mr-IN ne-NP my-MM th-TH vi-VN id-ID ms-MY ja-JP ko-KR zh-CN zh-TW zh-HK sw-KE ka-GE lt-LT lv-LV et-EE " +
  "sk-SK sl-SI hr-HR sr-RS gu-IN de-DE-u-nu-arab th-TH-u-nu-thai en-u-ca-buddhist ja-JP-u-ca-japanese he-IL-u-ca-hebrew ar-SA-u-ca-islamic-umalqura fa-IR-u-ca-gregory " +
  "zh-u-ca-chinese en-US-u-hc-h23 de-u-co-phonebk xx en-XX zz-ZZ"
).split(" ");
export const KINDS = ["numbers", "dates", "sorting", "words", "lengths"] as const;

type Lines = [question: string, answer: string][];
type Draw = { up: (to: number) => number; one: <T>(of: readonly T[]) => T; in: (often: number) => boolean };

function drawing(text: string): Draw {
  let seed = 7;
  for (const c of text) seed = (Math.imul(seed, 31) + c.charCodeAt(0)) & 0x7fffffff;
  const up = (to: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 8) % to;
  return { up, one: (of) => of[up(of.length)]!, in: (often) => up(often) === 0 };
}
const json = JSON.stringify;

const NUMBERS = [0, -0, 1, -1, 1.5, -1.005, 12, 99.995, 1234.5678, 1234567.891, -9876543.21, 1e21, 1.5e-7, 0.000123456, NaN, Infinity, -Infinity, 123456789012345, 2.5, 3.5, 1000, 10000, 999999, 21, 101];
const CURRENCIES = "USD EUR JPY SAR GBP INR KWD CNY BRL TRY CHF PLN XXX AED EGP".split(" "), UNITS = "meter kilometer-per-hour liter byte gigabyte celsius day hour minute percent mile-per-gallon kilogram foot".split(" ");

function numberOptions(d: Draw) {
  const o: any = {};
  if (d.in(2)) o.style = d.one(["decimal", "percent", "currency", "unit"]);
  if (o.style === "currency") {
    o.currency = d.one(CURRENCIES);
    if (d.in(2)) o.currencyDisplay = d.one(["code", "symbol", "narrowSymbol", "name"]);
    if (d.in(3)) o.currencySign = "accounting";
  }
  if (o.style === "unit") {
    o.unit = d.one(UNITS);
    if (d.in(2)) o.unitDisplay = d.one(["short", "narrow", "long"]);
  }
  if (d.in(4)) o.notation = d.one(["scientific", "engineering", "compact", "compact"]);
  if (o.notation === "compact" && d.in(2)) o.compactDisplay = d.one(["short", "long"]);
  if (d.in(3)) o.minimumFractionDigits = d.up(4);
  if (d.in(3)) o.maximumFractionDigits = d.up(6);
  if (d.in(6)) o.minimumSignificantDigits = 1 + d.up(4);
  if (d.in(5)) o.maximumSignificantDigits = 1 + d.up(6);
  if (d.in(5)) o.minimumIntegerDigits = 1 + d.up(5);
  if (d.in(4)) o.useGrouping = d.one([true, false, "min2", "auto", "always"]);
  if (d.in(4)) o.signDisplay = d.one(["auto", "never", "always", "exceptZero", "negative"]);
  if (d.in(5)) o.roundingMode = d.one(["ceil", "floor", "expand", "trunc", "halfCeil", "halfFloor", "halfExpand", "halfTrunc", "halfEven"]);
  if (d.in(8)) o.roundingPriority = d.one(["auto", "morePrecision", "lessPrecision"]);
  if (d.in(8)) o.trailingZeroDisplay = "stripIfInteger";
  if (d.in(10)) o.roundingIncrement = d.one([1, 2, 5, 10, 25, 50, 100]);
  if (d.in(12)) o.numberingSystem = d.one(["arab", "latn", "deva", "thai", "hanidec", "fullwide"]);
  return o;
}

const DATES = [0, 1.8e12, 1798459445123, 951782400000, -1e12, -2e13, -6.3e13, 1743200000000, 1719838800000, 253402300799000, -8.64e15, 8.64e15];
const ZONES = "UTC America/New_York Asia/Riyadh Asia/Kolkata Europe/London Asia/Tokyo Australia/Lord_Howe America/Sao_Paulo +05:45 -08 Asia/Calcutta Africa/Cairo Pacific/Apia".split(" ");
const WORDS = ["narrow", "short", "long"], DIGITS = ["2-digit", "numeric"], STYLES = ["full", "long", "medium", "short"];

function dateOptions(d: Draw) {
  const o: any = { timeZone: d.one(ZONES) };
  if (d.in(3)) {
    if (!d.in(3)) o.dateStyle = d.one(STYLES);
    if (d.in(2) || !o.dateStyle) o.timeStyle = d.one(STYLES);
  } else {
    if (d.in(3)) o.weekday = d.one(WORDS);
    if (d.in(9)) o.era = d.one(WORDS);
    if (d.in(2)) o.year = d.one(DIGITS);
    if (!d.in(3)) o.month = d.one([...DIGITS, ...WORDS]);
    if (d.in(2)) o.day = d.one(DIGITS);
    if (d.in(2)) {
      o.hour = d.one(DIGITS);
      if (!d.in(3)) o.minute = d.one(DIGITS);
      if (o.minute && d.in(2)) o.second = d.one(DIGITS);
      if (d.in(9)) o.dayPeriod = d.one(WORDS);
      if (d.in(6)) o.fractionalSecondDigits = 1 + d.up(3);
    }
    if (d.in(5)) o.timeZoneName = d.one(["short", "long", "shortOffset", "longOffset", "shortGeneric", "longGeneric"]);
  }
  if (d.in(6)) o.hour12 = d.in(2);
  if (d.in(6)) o.hourCycle = d.one(["h11", "h12", "h23", "h24"]);
  if (d.in(15)) o.calendar = d.one(["buddhist", "chinese", "japanese", "hebrew", "islamic-umalqura", "persian", "iso8601", "coptic", "roc", "indian"]);
  return o;
}

const TEXTS = "banana Apple apple Äpfel zebra Zoo éclair eclair 10 9 2 _x a-b ab a.b ß ss ñ n o ö ø å aa أحمد باسم 日本 a1 a10 a2 Ab aB co-op coop 😀 é e\u0301 ch cz h č c d đ I ı i İ š s ž z ll l ő ü u y ý ア あ ｱ 가 나 中 文 я Я б".split(" ").concat("a b", "");
const PROSE = "Hello, world! 日本語のテキスト。 สวัสดีครับ 👨‍👩‍👧 don't 3.14 é e\u0301. Mr. X went. नमस्ते";
const NAMES = {
  language: "en en-US pt-BR zh-Hans zh-Hant-TW ar de-CH qq fr-CA es-419 sr-Latn", region: "US SA GB 419 001 EU XK QQ HK TR", script: "Latn Arab Hans Cyrl Qqqq", currency: "USD EUR SAR JPY XXX QQQ TRY GBP",
  calendar: "gregory buddhist islamic-umalqura ethioaa iso8601 qqqq", dateTimeField: "era year quarter month weekOfYear weekday day dayPeriod hour minute second timeZoneName",
};

export function ask(kind: string, l: string): Lines {
  const lines: Lines = [], d = drawing(kind + l);
  const say = (question: string, answer: () => unknown) => {
    let text: string;
    try {
      const got = answer();
      text = typeof got === "string" ? got : json(got);
    } catch (e: any) {
      text = `${e.name}: ${e.message}`;
    }
    lines.push([question, text]);
  };
  const I = Intl as any;

  if (kind === "numbers") {
    for (const n of [1234567.891, -0.5, 0]) say(`${n}.toLocaleString()`, () => n.toLocaleString(l));
    for (let i = 0; i < 60; i++) {
      const o = numberOptions(d), n = d.one(NUMBERS), to = d.one(NUMBERS), f = () => new I.NumberFormat(l, o);
      say(`${Object.is(n, -0) ? "-0" : n} ${json(o)}`, () => n.toLocaleString(l, o));
      if (i % 4 === 0) say(`parts of ${n} ${json(o)}`, () => f().formatToParts(n));
      if (i % 4 === 1) say(`options ${json(o)}`, () => f().resolvedOptions());
      if (i % 4 === 2) say(`${n} to ${to} ${json(o)}`, () => [f().formatRange(n, to), f().formatRangeToParts(n, to)]);
    }
    for (const n of ["12345678901234567890.123456789", "1e30", "-0", "0x1f", "", "  42 ", "1_0", "abc", 12345678901234567890n, -5n, true, null, "1e-20", ".5", "5."]) say(`${typeof n} ${n}`, () => new I.NumberFormat(l).format(n));
  } else if (kind === "dates") {
    for (const ms of DATES.slice(0, 3)) for (const as of ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const) say(`${ms} ${as}`, () => new Date(ms)[as](l, { timeZone: "UTC" }));
    for (let i = 0; i < 60; i++) {
      // Known to differ, and in the README: years before a calendar's first, ranges backwards, and the Chinese New Year of 2027.
      const o = dateOptions(d), drawn = d.one(DATES), ms = drawn < -2e13 && /islamic|coptic/.test(o.calendar ?? l) ? 1.8e12 : drawn, f = () => new I.DateTimeFormat(l, o);
      say(`${ms} ${json(o)}`, () => f().format(ms));
      if (i % 4 === 0) say(`parts of ${ms} ${json(o)}`, () => f().formatToParts(ms));
      if (i % 4 === 1) say(`options ${json(o)}`, () => f().resolvedOptions());
      const to = d.one([ms + 1000, ms + 3.6e6, ms + 8.64e7, ms + 1e9, d.one(DATES), ms]), [from, till] = ms < to ? [ms, to] : [to, ms];
      if (i % 3 === 2) say(`${from} to ${till} ${json(o)}`, () => [f().formatRange(from, till), f().formatRangeToParts(from, till)]);
      if (i % 6 === 0) say(`methods, ${ms} ${json(o)}`, () => [new Date(ms).toLocaleString(l, o), new Date(ms).toLocaleDateString(l, o)]);
      if (i % 6 === 1) say(`time of ${ms} ${json(o)}`, () => new Date(ms).toLocaleTimeString(l, o));
    }
  } else if (kind === "sorting") {
    for (const o of [undefined, { numeric: true }, { sensitivity: "base" }, { sensitivity: "accent" }, { sensitivity: "case" }, { ignorePunctuation: true }, { caseFirst: "upper" }, { caseFirst: "lower", numeric: true }, { usage: "search" }, { collation: "phonebk" }, { collation: "pinyin" }, { collation: "emoji" }] as any[]) {
      say(`sorted ${json(o)}`, () => TEXTS.slice().sort(new I.Collator(l, o).compare).join(" "));
      say(`compared ${json(o)}`, () => ["a", "A", "á", "Á", "a-", "ß", "I"].flatMap((a) => ["a", "A", "á", "ss", "i"].map((b) => a.localeCompare(b, l, o))).join());
      say(`options ${json(o)}`, () => new I.Collator(l, o).resolvedOptions());
    }
    // Letters of one byte take a way of their own.
    const LETTERS = "aAäÄbBzZ éèêëEe-_1 2oöøœsßñnyÿý·lLæ\t";
    const text = () => Array.from({ length: d.up(6) }, () => (d.in(4) ? String.fromCharCode(1 + d.up(255)) : d.one([...LETTERS]))).join("");
    const compare = new I.Collator(l).compare;
    say("pairs", () => Array.from({ length: 1500 }, () => [text(), text()] as const).map(([a, b]) => (a.localeCompare(b, l) === compare(a, b) ? compare(a, b) + 1 : json([a, b]))).join(""));
    say("large and small", () => ["İstanbul ısı i I ÌĨ ß ǅ Άλφα ὀδός և Į̃".toLocaleUpperCase(l), "İSTANBUL I ΑΣ Ì".toLocaleLowerCase(l)]);
    for (const granularity of ["grapheme", "word", "sentence"]) say(`by ${granularity}`, () => [...new I.Segmenter(l, { granularity }).segment(PROSE)].map((s: any) => [s.segment, s.index, s.isWordLike]));
  } else if (kind === "words") {
    for (const type of ["cardinal", "ordinal"])
      for (const o of [{}, { minimumFractionDigits: 1 }, { notation: "compact" }]) {
        const f = () => new I.PluralRules(l, { type, ...o });
        say(`${type} ${json(o)}`, () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 20, 21, 22, 42, 100, 101, 1.5, 1e6, 0.5, NaN, -1].map((n) => f().select(n)).join());
        say(`${type} options ${json(o)}`, () => f().resolvedOptions());
      }
    say("plural of ranges", () => [[0, 1], [1, 2], [2, 5], [1, 1], [1.5, 3], [100, 102]].map(([a, b]) => new I.PluralRules(l).selectRange(a, b)));
    for (const style of WORDS) {
      for (const numeric of ["always", "auto"]) {
        const f = new I.RelativeTimeFormat(l, { style, numeric });
        say(`ago ${style} ${numeric}`, () => ["year", "quarters", "month", "weeks", "day", "hours", "minute", "second"].flatMap((unit) => [-1, 1, 0, -2.5, 1234, -0].map((n) => f.format(n, unit))));
        say(`parts of ago ${style} ${numeric}`, () => [f.formatToParts(-1, "day"), f.formatToParts(12345.678, "month")]);
      }
      for (const type of ["conjunction", "disjunction", "unit"]) {
        const f = new I.ListFormat(l, { type, style });
        say(`list ${type} ${style}`, () => [[], ["a"], ["a", "b"], ["a", "b", "c"], ["ياء", "i", "ele", "hielo"]].map((x) => [f.format(x), f.formatToParts(x)]));
      }
      for (const [type, codes] of Object.entries(NAMES)) {
        const a = new I.DisplayNames(l, { type, style }), b = new I.DisplayNames(l, { type, style, fallback: "none", languageDisplay: "standard" });
        say(`names ${type} ${style}`, () => codes.split(" ").map((c) => [a.of(c), b.of(c)]));
      }
    }
    say("locale", () => {
      const x = new I.Locale(l);
      return [x, x.maximize(), x.minimize(), x.baseName, x.getCalendars(), x.getCollations(), x.getHourCycles(), x.getNumberingSystems(), x.getTimeZones(), x.getTextInfo(), x.getWeekInfo(), x.language, x.script, x.region, x.calendar, x.numberingSystem].map((v) => (v instanceof I.Locale ? `${v}` : v));
    });
  } else if (kind === "lengths") {
    const times = [{ hours: 1, minutes: 2, seconds: 3 }, { years: 1, months: 2, weeks: 3, days: 4, hours: 5, minutes: 6, seconds: 7, milliseconds: 8, microseconds: 9, nanoseconds: 10 }, { minutes: -5, seconds: -1 }, { seconds: 0 }, { hours: -1, milliseconds: -20 }, { days: 1000, seconds: 5 }];
    for (const o of [{}, { style: "long" }, { style: "narrow" }, { style: "digital" }, { style: "digital", fractionalDigits: 3 }, { hours: "numeric" }, { hours: "2-digit", hoursDisplay: "always" }, { seconds: "numeric" }, { milliseconds: "numeric" }, { minutes: "numeric", secondsDisplay: "auto" }]) {
      say(`options ${json(o)}`, () => new I.DurationFormat(l, o).resolvedOptions());
      for (const time of times) say(`${json(time)} ${json(o)}`, () => [new I.DurationFormat(l, o).format(time), new I.DurationFormat(l, o).formatToParts(time)]);
    }
  }
  return lines;
}

/** What there is, and what it's called: every value of `Intl.supportedValuesOf`, and every time zone's name and time. */
export function askAll(): Lines {
  const kinds = ["calendar", "collation", "currency", "numberingSystem", "unit", "timeZone"] as const;
  const lines: Lines = kinds.flatMap((kind) => Intl.supportedValuesOf(kind).map((v): [string, string] => [`${kind} ${v}`, "there"]));
  for (const zone of [...Intl.supportedValuesOf("timeZone"), "US/Pacific", "Asia/Calcutta", "Etc/GMT+5", "utc", "GMT"]) {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "short", timeStyle: "full" });
    lines.push([`time in ${zone}`, json([f.resolvedOptions().timeZone, f.format(1.8e12), f.format(1.72e12), f.format(0)])]);
  }
  for (const [what, make] of Object.entries({
    "a wrong zone": () => new Intl.DateTimeFormat("en", { timeZone: "Mars/Base" }), "a wrong tag": () => new Intl.NumberFormat("en_US"), "no currency": () => new Intl.NumberFormat("en", { style: "currency" }),
    "a wrong option": () => new Intl.NumberFormat("en", { style: "x" as any }), "no date": () => new Intl.DateTimeFormat("en").format(NaN), "a style and a field": () => new Intl.DateTimeFormat("en", { dateStyle: "short", year: "numeric" }),
    "many digits": () => (1).toLocaleString("en", { maximumFractionDigits: 101 }), "without new": () => (Intl.PluralRules as any)("en"), "a wrong unit": () => new Intl.RelativeTimeFormat("en").format(1, "x" as any),
  }))
    try {
      lines.push([what, `no error: ${make()}`]);
    } catch (e: any) {
      lines.push([what, `${e.name}: ${e.message}`]);
    }
  lines.push(["a list", [1234.5, new Date(1e12), null, "x", [1e6]].toLocaleString()], ["a date", new Date(1.8e12).toString()]);
  return lines;
}

/* What js/intl.ts asks ICU, which knows how each language writes numbers and dates, sorts and counts. Included by quickjs.c.

   These functions decide nothing: which language, which pattern and which skeleton is the script's business, and so are the errors.
   They throw only what ICU couldn't do. All of them are in `onebaseNative.icu`. */

#include <unicode/ubrk.h>
#include <unicode/ucal.h>
#include <unicode/ucol.h>
#include <unicode/ucurr.h>
#include <unicode/udat.h>
#include <unicode/udateintervalformat.h>
#include <unicode/udatpg.h>
#include <unicode/udisplaycontext.h>
#include <unicode/uenum.h>
#include <unicode/uldnames.h>
#include <unicode/ulistformatter.h>
#include <unicode/uloc.h>
#include <unicode/unorm2.h>
#include <unicode/unum.h>
#include <unicode/unumberformatter.h>
#include <unicode/unumberrangeformatter.h>
#include <unicode/unumsys.h>
#include <unicode/upluralrules.h>
#include <unicode/ures.h>
#include <unicode/ureldatefmt.h>
#include <unicode/ustring.h>
#include <unicode/uversion.h>

#define ICU(name) static JSValue icu_##name(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)

/* ---------- Texts ---------- */

/* A text as ICU wants it. Short ones need no memory of their own. */
typedef struct Wide {
    const UChar *at;
    int32_t length;
    UChar *own, few[128];
    JSValue flat;
} Wide;

static int wide(JSContext *ctx, JSValueConst v, Wide *w) {
    w->own = NULL;
    w->flat = JS_ToString(ctx, v);
    if (JS_IsException(w->flat)) return -1;
    if (JS_VALUE_GET_TAG(w->flat) == JS_TAG_STRING_ROPE) {
        JSValue flat = js_linearize_string_rope(ctx, w->flat);
        JS_FreeValue(ctx, w->flat);
        w->flat = flat;
        if (JS_IsException(flat)) return -1;
    }
    JSString *s = JS_VALUE_GET_STRING(w->flat);
    w->length = s->len;
    if (s->is_wide_char) return w->at = (const UChar *)str16(s), 0;
    UChar *to = w->few;
    if (s->len > countof(w->few) && !(to = w->own = js_malloc(ctx, s->len * sizeof *to))) return JS_FreeValue(ctx, w->flat), -1;
    const uint8_t *from = str8(s);
    for (uint32_t i = 0; i < s->len; i++) to[i] = from[i];
    return w->at = to, 0;
}

static void wide_end(JSContext *ctx, Wide *w) {
    js_free(ctx, w->own);
    JS_FreeValue(ctx, w->flat);
}

/* A text from ICU, a byte for each letter if that's enough. */
static JSValue narrow(JSContext *ctx, const UChar *s, int32_t n) {
    UChar all = 0;
    for (int32_t i = 0; i < n; i++) all |= s[i];
    if (all > 255) return js_new_string16_len(ctx, (const uint16_t *)s, n);
    char few[256], *to = n > (int32_t)sizeof few ? js_malloc(ctx, n) : few;
    if (!to) return JS_EXCEPTION;
    for (int32_t i = 0; i < n; i++) to[i] = (char)s[i];
    JSValue text = js_new_string8_len(ctx, to, n);
    if (to != few) js_free(ctx, to);
    return text;
}

/* A date. The narrow space before "PM" isn't what programs expect: JavaScript's engines agree on this. */
static JSValue plain(JSContext *ctx, UChar *s, int32_t n) {
    for (int32_t i = 0; i < n; i++)
        if (s[i] == 0x2009 || s[i] == 0x202f) s[i] = ' ';
    return narrow(ctx, s, n);
}

/* Not an InternalError: QuickJS lets nobody catch those. */
static JSValue icu_failed(JSContext *ctx, UErrorCode code) {
    return code == U_MEMORY_ALLOCATION_ERROR ? JS_ThrowOutOfMemory(ctx) : JS_ThrowTypeError(ctx, "ICU: %s", u_errorName(code));
}

/* What an ICU function writes that says how much room it needs: once more if it was too little. */
#define WRITTEN(call) WRITTEN_AS(call, narrow)
#define WRITTEN_AS(call, made) \
    UChar few[256], *out = few; \
    int32_t room = countof(few); \
    UErrorCode code = U_ZERO_ERROR; \
    int32_t n = (call); \
    if (code == U_BUFFER_OVERFLOW_ERROR && (out = js_malloc(ctx, (n + 1) * sizeof *out))) { \
        room = n + 1, code = U_ZERO_ERROR; \
        n = (call); \
    } \
    JSValue text = !out ? JS_EXCEPTION : U_FAILURE(code) ? icu_failed(ctx, code) : made(ctx, out, n); \
    if (out != few) js_free(ctx, out)

/* Into a new list, whatever a script has done to those of all lists. */
static void put_at(JSContext *ctx, JSValueConst list, uint32_t at, JSValue value) {
    JS_DefinePropertyValueUint32(ctx, list, at, value, JS_PROP_C_W_E);
}

/* ---------- What's open ---------- */

typedef enum IcuKind { ICU_NUMBER, ICU_NUMBERS, ICU_DATE, ICU_DATES, ICU_PATTERNS, ICU_COLLATOR, ICU_PLURALS, ICU_RELATIVE, ICU_LIST, ICU_NAMES, ICU_BREAKS } IcuKind;
/* `result`: where ICU puts what it has formatted. Of ICU_BREAKS, the text. */
typedef struct Icu {
    IcuKind kind;
    void *of, *result;
    /* Of a collator: letters_compared() knows its order too. */
    bool usual;
} Icu;

static void icu_shut(Icu i) {
    switch (i.kind) {
    case ICU_NUMBER: unumf_close(i.of), unumf_closeResult(i.result); break;
    case ICU_NUMBERS: unumrf_close(i.of), unumrf_closeResult(i.result); break;
    case ICU_DATE: udat_close(i.of); break;
    case ICU_DATES: udtitvfmt_close(i.of), udtitvfmt_closeResult(i.result); break;
    case ICU_PATTERNS: udatpg_close(i.of); break;
    case ICU_COLLATOR: ucol_close(i.of); break;
    case ICU_PLURALS: uplrules_close(i.of); break;
    case ICU_RELATIVE: ureldatefmt_close(i.of), ureldatefmt_closeResult(i.result); break;
    case ICU_LIST: ulistfmt_close(i.of), ulistfmt_closeResult(i.result); break;
    case ICU_NAMES: uldn_close(i.of); break;
    case ICU_BREAKS: ubrk_close(i.of), free(i.result); break;
    }
}

static void icu_close(JSRuntime *rt, JSValueConst v) {
    Icu *i = JS_GetOpaque(v, ((ObEngine *)JS_GetRuntimeOpaque(rt))->icu);
    if (i) icu_shut(*i), js_free_rt(rt, i);
}
static const JSClassDef icu_class = {"Formatter", .finalizer = icu_close};

static JSValue icu_opened(JSContext *ctx, IcuKind kind, void *of, void *result, UErrorCode code) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = js_malloc(ctx, sizeof *i);
    JSValue v = i ? JS_NewObjectProtoClass(ctx, JS_NULL, e->icu) : JS_EXCEPTION;
    if (JS_IsException(v)) return icu_shut((Icu){kind, of, result}), js_free(ctx, i), v;
    *i = (Icu){kind, of, result};
    JS_SetOpaque(v, i);
    if (U_SUCCESS(code)) return v;
    JS_FreeValue(ctx, v);
    return icu_failed(ctx, code);
}

static Icu *icu_of(JSContext *ctx, JSValueConst v, IcuKind kind) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = JS_GetOpaque(v, e->icu);
    if (i && i->kind == kind) return i;
    JS_ThrowTypeError(ctx, "not a formatter of this kind");
    return NULL;
}

/* What was formatted: the text, or with `parts` [text, category, field, from, to, category, ...]. */
static JSValue formatted(JSContext *ctx, const UFormattedValue *value, bool parts, UErrorCode code) {
    int32_t n = 0;
    const UChar *s = U_SUCCESS(code) ? ufmtval_getString(value, &n, &code) : NULL;
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    JSValue text = narrow(ctx, s, n);
    if (!parts || JS_IsException(text)) return text;
    JSValue all = JS_NewArray(ctx);
    if (JS_IsException(all)) return JS_FreeValue(ctx, text), all;
    uint32_t at = 0;
    put_at(ctx, all, at++, text);
    UConstrainedFieldPosition *pos = ucfpos_open(&code);
    while (ufmtval_nextPosition(value, pos, &code) && U_SUCCESS(code)) {
        int32_t from, to;
        ucfpos_getIndexes(pos, &from, &to, &code);
        put_at(ctx, all, at++, js_int32(ucfpos_getCategory(pos, &code)));
        put_at(ctx, all, at++, js_int32(ucfpos_getField(pos, &code)));
        put_at(ctx, all, at++, js_int32(from));
        put_at(ctx, all, at++, js_int32(to));
    }
    ucfpos_close(pos);
    if (U_SUCCESS(code)) return all;
    JS_FreeValue(ctx, all);
    return icu_failed(ctx, code);
}

/* ---------- Numbers ---------- */

/* number(locale, skeleton) */
ICU(number) {
    Wide skeleton;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[1], &skeleton)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = unumf_openForSkeletonAndLocale(skeleton.at, skeleton.length, locale, &code), *result = unumf_openResult(&code);
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &skeleton);
    return icu_opened(ctx, ICU_NUMBER, of, result, code);
}

/* A number goes as it is. One with more digits comes as a text. */
static int number_format(JSContext *ctx, Icu *i, JSValueConst v, UErrorCode *code) {
    double d;
    if (JS_IsNumber(v)) return JS_ToFloat64(ctx, &d, v), unumf_formatDouble(i->of, d, i->result, code), 0;
    size_t n;
    const char *digits = JS_ToCStringLen(ctx, &n, v);
    if (!digits) return -1;
    unumf_formatDecimal(i->of, digits, n, i->result, code);
    JS_FreeCString(ctx, digits);
    return 0;
}

/* formatNumber(number, value, parts?) */
ICU(formatNumber) {
    Icu *i = icu_of(ctx, argv[0], ICU_NUMBER);
    UErrorCode code = U_ZERO_ERROR;
    if (!i || number_format(ctx, i, argv[1], &code)) return JS_EXCEPTION;
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    return formatted(ctx, unumf_resultAsValue(i->result, &code), JS_ToBool(ctx, argv[2]), code);
}

/* numbers(locale, skeleton): for two numbers, from one to the other. */
ICU(numbers) {
    Wide skeleton;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[1], &skeleton)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UParseError where;
    void *of = unumrf_openForSkeletonWithCollapseAndIdentityFallback(skeleton.at, skeleton.length, UNUM_RANGE_COLLAPSE_AUTO, UNUM_IDENTITY_FALLBACK_APPROXIMATELY, locale, &where, &code);
    void *result = unumrf_openResult(&code);
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &skeleton);
    return icu_opened(ctx, ICU_NUMBERS, of, result, code);
}

static int numbers_format(JSContext *ctx, Icu *i, JSValueConst from, JSValueConst to, UErrorCode *code) {
    size_t n, m;
    if (JS_IsNumber(from) && JS_IsNumber(to)) {
        double a, b;
        JS_ToFloat64(ctx, &a, from), JS_ToFloat64(ctx, &b, to);
        unumrf_formatDoubleRange(i->of, a, b, i->result, code);
        return 0;
    }
    const char *a = JS_ToCStringLen(ctx, &n, from), *b = a ? JS_ToCStringLen(ctx, &m, to) : NULL;
    if (b) unumrf_formatDecimalRange(i->of, a, n, b, m, i->result, code);
    if (a) JS_FreeCString(ctx, a);
    if (b) JS_FreeCString(ctx, b);
    return b ? 0 : -1;
}

/* formatNumbers(numbers, from, to, parts?) */
ICU(formatNumbers) {
    Icu *i = icu_of(ctx, argv[0], ICU_NUMBERS);
    UErrorCode code = U_ZERO_ERROR;
    if (!i || numbers_format(ctx, i, argv[1], argv[2], &code)) return JS_EXCEPTION;
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    return formatted(ctx, unumrf_resultAsValue(i->result, &code), JS_ToBool(ctx, argv[3]), code);
}

/* digits(currency): how many it has after the point. */
ICU(digits) {
    Wide currency;
    if (wide(ctx, argv[0], &currency)) return JS_EXCEPTION;
    UChar three[4] = {0};
    for (int i = 0; i < 3 && i < currency.length; i++) three[i] = currency.at[i];
    wide_end(ctx, &currency);
    UErrorCode code = U_ZERO_ERROR;
    return js_int32(ucurr_getDefaultFractionDigits(three, &code));
}

/* ---------- Which form a number takes: one day, two days ---------- */

/* plurals(locale, ordinal) */
ICU(plurals) {
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = uplrules_openForType(locale, JS_ToBool(ctx, argv[1]) ? UPLURAL_TYPE_ORDINAL : UPLURAL_TYPE_CARDINAL, &code);
    JS_FreeCString(ctx, locale);
    return icu_opened(ctx, ICU_PLURALS, of, NULL, code);
}

/* plural(plurals, number, value): "one", "few" and so on. Or plural(plurals, numbers, from, to). */
ICU(plural) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = icu_of(ctx, argv[0], ICU_PLURALS), *number = i ? JS_GetOpaque(argv[1], e->icu) : NULL;
    if (!i) return JS_EXCEPTION;
    bool two = number && number->kind == ICU_NUMBERS;
    if (!two && !(number = icu_of(ctx, argv[1], ICU_NUMBER))) return JS_EXCEPTION;
    UErrorCode failed = U_ZERO_ERROR;
    if (two ? numbers_format(ctx, number, argv[2], argv[3], &failed) : number_format(ctx, number, argv[2], &failed)) return JS_EXCEPTION;
    if (U_FAILURE(failed)) return icu_failed(ctx, failed);
    WRITTEN(two ? uplrules_selectForRange(i->of, number->result, out, room, &code) : uplrules_selectFormatted(i->of, number->result, out, room, &code));
    return text;
}

/* ---------- Dates ---------- */

/* patterns(locale): what finds the pattern for a skeleton. */
ICU(patterns) {
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = udatpg_open(locale, &code);
    JS_FreeCString(ctx, locale);
    return icu_opened(ctx, ICU_PATTERNS, of, NULL, code);
}

/* pattern(patterns, skeleton) */
ICU(pattern) {
    Icu *i = icu_of(ctx, argv[0], ICU_PATTERNS);
    Wide skeleton;
    if (!i || wide(ctx, argv[1], &skeleton)) return JS_EXCEPTION;
    WRITTEN(udatpg_getBestPatternWithOptions(i->of, skeleton.at, skeleton.length, UDATPG_MATCH_HOUR_FIELD_LENGTH, out, room, &code));
    wide_end(ctx, &skeleton);
    return text;
}

/* skeleton(pattern) */
ICU(skeleton) {
    Wide pattern;
    if (wide(ctx, argv[0], &pattern)) return JS_EXCEPTION;
    WRITTEN(udatpg_getSkeleton(NULL, pattern.at, pattern.length, out, room, &code));
    wide_end(ctx, &pattern);
    return text;
}

/* stylePattern(locale, date style, time style): 0 is full, 3 short, -1 none. */
ICU(stylePattern) {
    int date, time;
    if (JS_ToInt32(ctx, &date, argv[1]) || JS_ToInt32(ctx, &time, argv[2])) return JS_EXCEPTION;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode failed = U_ZERO_ERROR;
    UDateFormat *format = udat_open(time, date, locale, u"UTC", 3, NULL, 0, &failed);
    JS_FreeCString(ctx, locale);
    if (U_FAILURE(failed)) return icu_failed(ctx, failed);
    WRITTEN(udat_toPattern(format, false, out, room, &code));
    udat_close(format);
    return text;
}

/* The Gregorian calendar all the way back, as JavaScript has it, and not the Julian one before 1582. Twenty days further than the
   first date there is: its month, which Temporal has, begins on the 1st. */
static void gregorian(UCalendar *calendar) {
    UErrorCode code = U_ZERO_ERROR;
    ucal_setGregorianChange(calendar, -8.64e15 - 20 * 864e5, &code);
}

/* date(locale, pattern, zone) */
ICU(date) {
    Wide pattern, zone;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[1], &pattern)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    if (wide(ctx, argv[2], &zone)) return JS_FreeCString(ctx, locale), wide_end(ctx, &pattern), JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UDateFormat *of = udat_open(UDAT_PATTERN, UDAT_PATTERN, locale, zone.at, zone.length, pattern.at, pattern.length, &code);
    if (U_SUCCESS(code)) {
        UErrorCode minor = U_ZERO_ERROR;
        UCalendar *calendar = ucal_clone(udat_getCalendar(of), &minor);
        if (U_SUCCESS(minor)) gregorian(calendar), udat_setCalendar(of, calendar);
        ucal_close(calendar);
    }
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &pattern), wide_end(ctx, &zone);
    return icu_opened(ctx, ICU_DATE, of, NULL, code);
}

/* formatDate(date, ms, parts?) */
static JSValue date_text(JSContext *ctx, const Icu *i, double ms) {
    WRITTEN_AS(udat_format(i->of, ms, out, room, NULL, &code), plain);
    return text;
}
ICU(formatDate) {
    Icu *i = icu_of(ctx, argv[0], ICU_DATE);
    double ms;
    if (!i || JS_ToFloat64(ctx, &ms, argv[1])) return JS_EXCEPTION;
    if (!JS_ToBool(ctx, argv[2])) {
        return date_text(ctx, i, ms);
    }
    UErrorCode opening = U_ZERO_ERROR;
    UFieldPositionIterator *fields = ufieldpositer_open(&opening);
    if (U_FAILURE(opening)) return icu_failed(ctx, opening);
    WRITTEN_AS(udat_formatForFields(i->of, ms, out, room, fields, &code), plain);
    /* Some calendars don't reach as far as JavaScript's dates. Without its parts, such a date is a text without numbers. */
    if (code == U_ILLEGAL_ARGUMENT_ERROR) JS_ThrowTypeError(ctx, "failed to format date value");
    JSValue all = JS_IsException(text) ? text : JS_NewArray(ctx);
    if (!JS_IsException(all)) {
        uint32_t at = 0;
        int32_t from, to, field;
        put_at(ctx, all, at++, text);
        while ((field = ufieldpositer_next(fields, &from, &to)) >= 0) {
            put_at(ctx, all, at++, js_int32(UFIELD_CATEGORY_DATE));
            put_at(ctx, all, at++, js_int32(field));
            put_at(ctx, all, at++, js_int32(from));
            put_at(ctx, all, at++, js_int32(to));
        }
    }
    ufieldpositer_close(fields);
    return all;
}

/* dates(locale, skeleton, zone): for two dates, from one to the other. */
ICU(dates) {
    Wide skeleton, zone;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[1], &skeleton)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    if (wide(ctx, argv[2], &zone)) return JS_FreeCString(ctx, locale), wide_end(ctx, &skeleton), JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = udtitvfmt_open(locale, skeleton.at, skeleton.length, zone.at, zone.length, &code), *result = udtitvfmt_openResult(&code);
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &skeleton), wide_end(ctx, &zone);
    return icu_opened(ctx, ICU_DATES, of, result, code);
}

/* formatDates(dates, from, to, locale, zone): always with its parts. The last two are for dates before 1582. */
ICU(formatDates) {
    Icu *i = icu_of(ctx, argv[0], ICU_DATES);
    double from, to;
    if (!i || JS_ToFloat64(ctx, &from, argv[1]) || JS_ToFloat64(ctx, &to, argv[2])) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    if (from >= -12219292800000.0 && to >= -12219292800000.0) udtitvfmt_formatToResult(i->of, from, to, i->result, &code);
    else {
        Wide zone;
        const char *locale = JS_ToCString(ctx, argv[3]);
        if (!locale) return JS_EXCEPTION;
        if (wide(ctx, argv[4], &zone)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
        UCalendar *a = ucal_open(zone.at, zone.length, locale, UCAL_DEFAULT, &code), *b = U_SUCCESS(code) ? ucal_clone(a, &code) : NULL;
        if (U_SUCCESS(code)) {
            gregorian(a), gregorian(b);
            ucal_setMillis(a, from, &code), ucal_setMillis(b, to, &code);
            udtitvfmt_formatCalendarToResult(i->of, a, b, i->result, &code);
        }
        if (a) ucal_close(a);
        if (b) ucal_close(b);
        JS_FreeCString(ctx, locale);
        wide_end(ctx, &zone);
    }
    if (code == U_ILLEGAL_ARGUMENT_ERROR) return JS_ThrowTypeError(ctx, "Failed to format date interval");
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    return formatted(ctx, udtitvfmt_resultAsValue(i->result, &code), true, code);
}

/* zone(name?): the time zone's name today, of this machine without one. undefined: there's no such zone. */
ICU(zone) {
    UChar host[128];
    UErrorCode code = U_ZERO_ERROR;
    if (JS_IsUndefined(argv[0])) {
        int32_t n = ucal_getHostTimeZone(host, countof(host), &code);
        return U_FAILURE(code) ? JS_UNDEFINED : narrow(ctx, host, n);
    }
    Wide name;
    if (wide(ctx, argv[0], &name)) return JS_EXCEPTION;
    int32_t n = ucal_getIanaTimeZoneID(name.at, name.length, host, countof(host), &code);
    wide_end(ctx, &name);
    return U_FAILURE(code) ? JS_UNDEFINED : narrow(ctx, host, n);
}

/* summer(zone, ms): whether it's summer time there. The zone is the same each time. */
ICU(summer) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    double ms;
    UErrorCode code = U_ZERO_ERROR;
    if (JS_ToFloat64(ctx, &ms, argv[1])) return JS_EXCEPTION;
    if (!e->here) {
        Wide zone;
        if (wide(ctx, argv[0], &zone)) return JS_EXCEPTION;
        e->here = ucal_open(zone.at, zone.length, "en-US", UCAL_DEFAULT, &code);
        wide_end(ctx, &zone);
        if (U_FAILURE(code)) return e->here = NULL, icu_failed(ctx, code);
    }
    ucal_setMillis(e->here, ms, &code);
    return js_bool(ucal_inDaylightTime(e->here, &code) && U_SUCCESS(code));
}

/* zoneName(locale, zone, summer): "Central European Summer Time". */
ICU(zoneName) {
    Wide zone;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[1], &zone)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    UErrorCode opening = U_ZERO_ERROR;
    UCalendar *calendar = ucal_open(zone.at, zone.length, locale, UCAL_DEFAULT, &opening);
    JSValue name = JS_UNDEFINED;
    if (U_SUCCESS(opening)) {
        WRITTEN(ucal_getTimeZoneDisplayName(calendar, JS_ToBool(ctx, argv[2]) ? UCAL_DST : UCAL_STANDARD, locale, out, room, &code));
        name = text;
        ucal_close(calendar);
    }
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &zone);
    return name;
}

/* separator(locale, numbering): what's between hours and minutes, mostly a colon. */
ICU(separator) {
    const char *locale = JS_ToCString(ctx, argv[0]), *numbering = locale ? JS_ToCString(ctx, argv[1]) : NULL;
    if (!numbering) return locale ? JS_FreeCString(ctx, locale) : (void)0, JS_EXCEPTION;
    char id[ULOC_FULLNAME_CAPACITY], up[ULOC_FULLNAME_CAPACITY];
    UErrorCode code = U_ZERO_ERROR;
    uloc_getBaseName(locale, id, sizeof id, &code);
    JSValue text = JS_UNDEFINED;
    const char *systems[] = {numbering, "latn"};
    for (int i = 0; i < 2 && JS_IsUndefined(text); i++)
        /* A language that says nothing of its own does as the one above it. */
        for (snprintf(up, sizeof up, "%s", U_SUCCESS(code) ? id : "root"); JS_IsUndefined(text);) {
            UErrorCode missing = U_ZERO_ERROR;
            int32_t n = 0;
            UResourceBundle *of = ures_openDirect(NULL, *up ? up : "root", &missing), *all = ures_getByKey(of, "NumberElements", NULL, &missing);
            UResourceBundle *system = ures_getByKey(all, systems[i], NULL, &missing), *symbols = ures_getByKey(system, "symbols", NULL, &missing);
            const UChar *found = ures_getStringByKey(symbols, "timeSeparator", &n, &missing);
            if (U_SUCCESS(missing)) text = narrow(ctx, found, n);
            ures_close(symbols), ures_close(system), ures_close(all), ures_close(of);
            if (!*up || !strcmp(up, "root")) break;
            char parent[sizeof up];
            UErrorCode none = U_ZERO_ERROR;
            uloc_getParent(up, parent, sizeof parent, &none);
            memcpy(up, parent, sizeof up);
        }
    JS_FreeCString(ctx, locale), JS_FreeCString(ctx, numbering);
    return JS_IsUndefined(text) ? js_new_string8_len(ctx, ":", 1) : text;
}

/* ---------- Sorting ---------- */

/* Most texts have only letters that Unicode's own order puts one by one: first by what they are, then by their accents, then small
   before large. It's the order of most languages, and for these letters it's here in a table: `is` each one's place, 0 if it has to be
   looked at together with others or isn't seen at all. */
static struct Letter {
    uint8_t is, accent, large;
} letters[256];
static pthread_once_t letters_once = PTHREAD_ONCE_INIT;

static UCollator *letters_by;
static int letter_order(const void *a, const void *b) {
    return ucol_strcoll(letters_by, a, 1, b, 1);
}
static void letters_find(void) {
    UErrorCode code = U_ZERO_ERROR;
    UChar all[95];
    letters_by = ucol_open("", &code);
    const UNormalizer2 *apart = unorm2_getNFCInstance(&code);
    if (U_FAILURE(code)) return;
    for (int i = 0; i < 95; i++) all[i] = ' ' + i;
    ucol_setStrength(letters_by, UCOL_PRIMARY);
    qsort(all, 95, sizeof *all, letter_order);
    for (int i = 0, place = 0; i < 95; i++) {
        if (!i || letter_order(&all[i - 1], &all[i])) place++;
        letters[all[i]] = (struct Letter){place, 0, all[i] >= 'A' && all[i] <= 'Z'};
    }
    /* Accents one after the other, by what they make of the same letter. */
    UChar marks[16], one[2] = {'a'}, other[2] = {'a'};
    int n = 0;
    ucol_setStrength(letters_by, UCOL_SECONDARY);
    for (int pass = 0; pass < 2; pass++)
        for (int c = 0xc0; c < 256; c++) {
            UChar both[4];
            if (unorm2_getRawDecomposition(apart, c, both, 4, &code) != 2 || U_FAILURE(code)) {
                code = U_ZERO_ERROR;
                continue;
            }
            int at = 0;
            while (at < n && marks[at] != both[1]) at++;
            if (pass) letters[c] = (struct Letter){letters[both[0]].is, at + 1, letters[both[0]].large};
            else if (at == n && n < 16) {
                for (one[1] = both[1]; at > 0 && (other[1] = marks[at - 1], ucol_strcoll(letters_by, one, 2, other, 2) < 0); at--) marks[at] = marks[at - 1];
                marks[at] = both[1], n++;
            }
        }
    ucol_close(letters_by);
}
/* Whether a collator goes by that order. */
static bool by_letters(const UCollator *of) {
    int32_t rules = 0;
    UErrorCode code = U_ZERO_ERROR;
    ucol_getRules(of, &rules);
    return !rules && !ucol_getReorderCodes(of, NULL, 0, &code) && ucol_getStrength(of) == UCOL_TERTIARY && ucol_getAttribute(of, UCOL_CASE_LEVEL, &code) == UCOL_OFF
        && ucol_getAttribute(of, UCOL_NUMERIC_COLLATION, &code) == UCOL_OFF && ucol_getAttribute(of, UCOL_ALTERNATE_HANDLING, &code) == UCOL_NON_IGNORABLE
        && ucol_getAttribute(of, UCOL_CASE_FIRST, &code) == UCOL_OFF && ucol_getAttribute(of, UCOL_FRENCH_COLLATION, &code) == UCOL_OFF;
}
/* -1, 0 or 1; or 2 if it takes more to know. */
static int letters_compared(JSValueConst left, JSValueConst right) {
    if (JS_VALUE_GET_TAG(left) != JS_TAG_STRING || JS_VALUE_GET_TAG(right) != JS_TAG_STRING) return 2;
    JSString *a = JS_VALUE_GET_STRING(left), *b = JS_VALUE_GET_STRING(right);
    if (a->is_wide_char || b->is_wide_char) return 2;
    const uint8_t *s = str8(a), *t = str8(b);
    uint32_t i = 0, both = min_uint32(a->len, b->len);
    int accent = 0, large = 0;
    for (; i < both; i++) {
        struct Letter x = letters[s[i]], y = letters[t[i]];
        if (!x.is || !y.is) return 2;
        if (x.is != y.is) return x.is < y.is ? -1 : 1;
        if (!accent) accent = x.accent - y.accent;
        if (!large) large = x.large - y.large;
    }
    if (a->len != b->len) return !letters[a->len > both ? s[i] : t[i]].is ? 2 : a->len < b->len ? -1 : 1;
    int order = accent ? accent : large;
    return (order > 0) - (order < 0);
}

/* collator(locale, strength, case level, numeric, ignore punctuation, case first). The last three: -1 is what the language does. */
ICU(collator) {
    int strength, level, numeric, punctuation, first;
    if (JS_ToInt32(ctx, &strength, argv[1]) || JS_ToInt32(ctx, &level, argv[2]) || JS_ToInt32(ctx, &numeric, argv[3]) || JS_ToInt32(ctx, &punctuation, argv[4]) || JS_ToInt32(ctx, &first, argv[5])) return JS_EXCEPTION;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UCollator *of = ucol_open(locale, &code);
    if (strength >= 0) ucol_setAttribute(of, UCOL_STRENGTH, strength, &code);
    if (level) ucol_setAttribute(of, UCOL_CASE_LEVEL, UCOL_ON, &code);
    if (numeric >= 0) ucol_setAttribute(of, UCOL_NUMERIC_COLLATION, numeric ? UCOL_ON : UCOL_OFF, &code);
    if (punctuation >= 0) ucol_setAttribute(of, UCOL_ALTERNATE_HANDLING, punctuation ? UCOL_SHIFTED : UCOL_NON_IGNORABLE, &code);
    if (first >= 0) ucol_setAttribute(of, UCOL_CASE_FIRST, first == 0 ? UCOL_OFF : first == 1 ? UCOL_UPPER_FIRST : UCOL_LOWER_FIRST, &code);
    ucol_setAttribute(of, UCOL_NORMALIZATION_MODE, UCOL_ON, &code);
    JS_FreeCString(ctx, locale);
    bool usual = U_SUCCESS(code) && by_letters(of);
    JSValue made = icu_opened(ctx, ICU_COLLATOR, of, NULL, code);
    if (!JS_IsException(made)) ((Icu *)JS_GetOpaque(made, ((ObEngine *)JS_GetRuntimeOpaque(JS_GetRuntime(ctx)))->icu))->usual = usual;
    return made;
}

/* shifted(collator): whether it ignores punctuation. */
ICU(shifted) {
    Icu *i = icu_of(ctx, argv[0], ICU_COLLATOR);
    UErrorCode code = U_ZERO_ERROR;
    return i ? js_bool(ucol_getAttribute(i->of, UCOL_ALTERNATE_HANDLING, &code) == UCOL_SHIFTED) : JS_EXCEPTION;
}

static JSValue compared(JSContext *ctx, const UCollator *of, bool usual, JSValueConst left, JSValueConst right) {
    int known = usual ? letters_compared(left, right) : 2;
    if (known != 2) return js_int32(known);
    Wide a, b;
    if (wide(ctx, left, &a)) return JS_EXCEPTION;
    if (wide(ctx, right, &b)) return wide_end(ctx, &a), JS_EXCEPTION;
    UCollationResult order = ucol_strcoll(of, a.at, a.length, b.at, b.length);
    wide_end(ctx, &a), wide_end(ctx, &b);
    return js_int32(order);
}

/* comparer(collator): a function that compares two texts with it. */
static JSValue icu_compare(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic, JSValueConst *data) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = JS_GetOpaque(data[0], e->icu);
    return compared(ctx, i->of, i->usual, argv[0], argv[1]);
}
ICU(comparer) {
    return icu_of(ctx, argv[0], ICU_COLLATOR) ? JS_NewCFunctionData(ctx, icu_compare, 2, 0, 1, argv) : JS_EXCEPTION;
}

/* localeCompare(that, locales, options). Without a language it's the default one, and a sort asks for the same one each time. */
static JSValue icu_locale_compare(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    if (JS_IsUndefined(this_val) || JS_IsNull(this_val)) return JS_ThrowTypeError(ctx, "String.prototype.localeCompare requires that |this| not be null or undefined");
    JSValueConst locale = argc > 1 ? argv[1] : JS_UNDEFINED, options = argc > 2 ? argv[2] : JS_UNDEFINED;
    if (JS_IsUndefined(locale) && JS_IsUndefined(options)) {
        if (!e->ordinary) {
            UErrorCode code = U_ZERO_ERROR;
            UCollator *of = ucol_open("en-US", &code);
            ucol_setAttribute(of, UCOL_NORMALIZATION_MODE, UCOL_ON, &code);
            if (U_FAILURE(code)) return ucol_close(of), icu_failed(ctx, code);
            e->ordinary = of;
        }
        return compared(ctx, e->ordinary, true, this_val, argv[0]);
    }
    bool simple = JS_VALUE_GET_TAG(locale) == JS_TAG_STRING && JS_IsUndefined(options);
    if (simple && JS_IsString(e->language) && js_string_eq(JS_VALUE_GET_STRING(e->language), JS_VALUE_GET_STRING(locale))) {
        Icu *last = JS_GetOpaque(e->collator, e->icu);
        return compared(ctx, last->of, last->usual, this_val, argv[0]);
    }
    /* The texts first: what they do to become texts can be seen. */
    JSValue a = JS_ToString(ctx, this_val), b = JS_IsException(a) ? JS_EXCEPTION : JS_ToString(ctx, argv[0]);
    JSValueConst asked[] = {locale, options};
    JSValue collator = JS_IsException(b) ? JS_EXCEPTION : JS_Call(ctx, e->collators, JS_UNDEFINED, 2, asked);
    Icu *i = JS_IsException(collator) ? NULL : icu_of(ctx, collator, ICU_COLLATOR);
    JSValue order = i ? compared(ctx, i->of, i->usual, a, b) : JS_EXCEPTION;
    JS_FreeValue(ctx, a), JS_FreeValue(ctx, b);
    if (!i || !simple) return JS_FreeValue(ctx, collator), order;
    JS_FreeValue(ctx, e->language), JS_FreeValue(ctx, e->collator);
    e->language = js_dup(locale), e->collator = collator;
    return order;
}
/* comparing(fn): localeCompare(). `fn(locales, options)` returns the collator for them. */
ICU(comparing) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    JS_FreeValue(ctx, e->collators);
    e->collators = js_dup(argv[0]);
    return JS_NewCFunction(ctx, icu_locale_compare, "localeCompare", 1);
}

/* ---------- What `format` returns ---------- */

/* One number, or one time that there is. Anything else is for the script, which knows how to read it and what's wrong with it. */
static JSValue icu_format(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic, JSValueConst *data) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = JS_GetOpaque(data[0], e->icu);
    double n;
    int tag = JS_VALUE_GET_NORM_TAG(argv[0]);
    if (tag == JS_TAG_INT) n = JS_VALUE_GET_INT(argv[0]);
    else if (tag == JS_TAG_FLOAT64) n = JS_VALUE_GET_FLOAT64(argv[0]);
    else return JS_Call(ctx, data[1], JS_UNDEFINED, 1, argv);
    if (i->kind == ICU_DATE) return fabs(n) <= 8.64e15 ? date_text(ctx, i, trunc(n) + 0) : JS_Call(ctx, data[1], JS_UNDEFINED, 1, argv);
    UErrorCode code = U_ZERO_ERROR;
    unumf_formatDouble(i->of, n, i->result, &code);
    return formatted(ctx, unumf_resultAsValue(i->result, &code), false, code);
}
/* formatter(formatter, otherwise): a function of one value. */
ICU(formatter) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    Icu *i = JS_GetOpaque(argv[0], e->icu);
    if (!i || (i->kind != ICU_NUMBER && i->kind != ICU_DATE)) return JS_ThrowTypeError(ctx, "not a formatter of this kind");
    return JS_NewCFunctionData(ctx, icu_format, 1, 0, 2, argv);
}

/* ---------- Lists, and how long ago ---------- */

/* list(locale, type, width) */
ICU(list) {
    int type, width;
    if (JS_ToInt32(ctx, &type, argv[1]) || JS_ToInt32(ctx, &width, argv[2])) return JS_EXCEPTION;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = ulistfmt_openForType(locale, type, width, &code), *result = ulistfmt_openResult(&code);
    JS_FreeCString(ctx, locale);
    return icu_opened(ctx, ICU_LIST, of, result, code);
}

/* formatList(list, texts, parts?) */
ICU(formatList) {
    Icu *i = icu_of(ctx, argv[0], ICU_LIST);
    int64_t n;
    if (!i || JS_GetLength(ctx, argv[1], &n)) return JS_EXCEPTION;
    if (n > 1 << 24) return JS_ThrowOutOfMemory(ctx);
    Wide *texts = js_malloc(ctx, (n + 1) * sizeof *texts);
    const UChar **at = js_malloc(ctx, (n + 1) * sizeof *at);
    int32_t *lengths = js_malloc(ctx, (n + 1) * sizeof *lengths);
    int64_t got = 0;
    bool ok = texts && at && lengths;
    for (; ok && got < n; got++) {
        JSValue text = JS_GetPropertyInt64(ctx, argv[1], got);
        ok = !JS_IsException(text) && !wide(ctx, text, &texts[got]);
        JS_FreeValue(ctx, text);
        if (!ok) break;
        at[got] = texts[got].at, lengths[got] = texts[got].length;
    }
    UErrorCode code = U_ZERO_ERROR;
    if (ok) ulistfmt_formatStringsToResult(i->of, at, lengths, n, i->result, &code);
    while (got--) wide_end(ctx, &texts[got]);
    js_free(ctx, texts), js_free(ctx, at), js_free(ctx, lengths);
    if (!ok) return JS_EXCEPTION;
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    return formatted(ctx, ulistfmt_resultAsValue(i->result, &code), JS_ToBool(ctx, argv[2]), code);
}

/* relative(locale, style) */
ICU(relative) {
    int style;
    if (JS_ToInt32(ctx, &style, argv[1])) return JS_EXCEPTION;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    /* The formatter closes it. */
    UNumberFormat *number = unum_open(UNUM_DECIMAL, NULL, 0, locale, NULL, &code);
    if (U_SUCCESS(code)) {
        unum_setAttribute(number, UNUM_MIN_INTEGER_DIGITS, 1), unum_setAttribute(number, UNUM_MIN_FRACTION_DIGITS, 0), unum_setAttribute(number, UNUM_MAX_FRACTION_DIGITS, 3);
        unum_setAttribute(number, UNUM_GROUPING_USED, 1), unum_setAttribute(number, UNUM_MINIMUM_GROUPING_DIGITS, UNUM_MINIMUM_GROUPING_DIGITS_AUTO), unum_setAttribute(number, UNUM_ROUNDING_MODE, UNUM_ROUND_HALFUP);
    }
    void *of = ureldatefmt_open(locale, number, style, UDISPCTX_CAPITALIZATION_NONE, &code), *result = ureldatefmt_openResult(&code);
    JS_FreeCString(ctx, locale);
    return icu_opened(ctx, ICU_RELATIVE, of, result, code);
}

/* formatRelative(relative, value, unit, always a number, parts?) */
ICU(formatRelative) {
    Icu *i = icu_of(ctx, argv[0], ICU_RELATIVE);
    double value;
    int unit;
    if (!i || JS_ToFloat64(ctx, &value, argv[1]) || JS_ToInt32(ctx, &unit, argv[2])) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    if (JS_ToBool(ctx, argv[3])) ureldatefmt_formatNumericToResult(i->of, value, unit, i->result, &code);
    else ureldatefmt_formatToResult(i->of, value, unit, i->result, &code);
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    return formatted(ctx, ureldatefmt_resultAsValue(i->result, &code), JS_ToBool(ctx, argv[4]), code);
}

/* ---------- Names ---------- */

/* names(locale, dialects, short) */
ICU(names) {
    UDisplayContext contexts[] = {JS_ToBool(ctx, argv[1]) ? UDISPCTX_DIALECT_NAMES : UDISPCTX_STANDARD_NAMES, UDISPCTX_CAPITALIZATION_FOR_STANDALONE,
        JS_ToBool(ctx, argv[2]) ? UDISPCTX_LENGTH_SHORT : UDISPCTX_LENGTH_FULL, UDISPCTX_NO_SUBSTITUTE};
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    void *of = uldn_openForContext(locale, contexts, countof(contexts), &code);
    JS_FreeCString(ctx, locale);
    return icu_opened(ctx, ICU_NAMES, of, NULL, code);
}

/* name(names, what, code): of a language, 0, a region, 1, a script, 2, or a calendar, 3. undefined: it hasn't one. */
ICU(name) {
    Icu *i = icu_of(ctx, argv[0], ICU_NAMES);
    int what;
    if (!i || JS_ToInt32(ctx, &what, argv[1])) return JS_EXCEPTION;
    const char *of = JS_ToCString(ctx, argv[2]);
    if (!of) return JS_EXCEPTION;
    UChar few[512];
    int32_t n = 0;
    UErrorCode code = U_ZERO_ERROR;
    switch (what) {
    case 0: n = uldn_localeDisplayName(i->of, of, few, countof(few), &code); break;
    case 1: n = uldn_regionDisplayName(i->of, of, few, countof(few), &code); break;
    case 2: n = uldn_scriptDisplayName(i->of, of, few, countof(few), &code); break;
    case 3: n = uldn_keyValueDisplayName(i->of, "calendar", of, few, countof(few), &code); break;
    }
    JS_FreeCString(ctx, of);
    return U_FAILURE(code) || n > countof(few) ? JS_UNDEFINED : narrow(ctx, few, n);
}

/* currency(locale, code, style): 0 the symbol, 1 its name, 2 the shortest symbol. undefined: it hasn't one. */
ICU(currency) {
    int style;
    Wide currency;
    UChar three[4] = {0};
    if (JS_ToInt32(ctx, &style, argv[2]) || wide(ctx, argv[1], &currency)) return JS_EXCEPTION;
    for (int i = 0; i < 3 && i < currency.length; i++) three[i] = currency.at[i];
    wide_end(ctx, &currency);
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    int32_t n = 0;
    const UChar *name = ucurr_getName(three, locale, style, NULL, &n, &code);
    JS_FreeCString(ctx, locale);
    /* The shortest symbols are the same in most languages, so ICU has them only once. */
    bool found = code != U_USING_DEFAULT_WARNING || (style == UCURR_NARROW_SYMBOL_NAME && u_strcmp(name, three));
    return U_FAILURE(code) || !found ? JS_UNDEFINED : narrow(ctx, name, n);
}

/* fieldName(patterns, field, width): what a language calls a month or an hour. */
ICU(fieldName) {
    Icu *i = icu_of(ctx, argv[0], ICU_PATTERNS);
    int field, width;
    if (!i || JS_ToInt32(ctx, &field, argv[1]) || JS_ToInt32(ctx, &width, argv[2])) return JS_EXCEPTION;
    WRITTEN(udatpg_getFieldDisplayName(i->of, field, width, out, room, &code));
    return text;
}

/* ---------- Languages ---------- */

/* locale(what, tag): 0, the tag as it should be written; 1, with what's likely; 2, without; 3, the name ICU has for it. undefined: it's no such tag. */
ICU(locale) {
    int what;
    if (JS_ToInt32(ctx, &what, argv[0])) return JS_EXCEPTION;
    size_t length;
    const char *tag = JS_ToCStringLen(ctx, &length, argv[1]);
    if (!tag) return JS_EXCEPTION;
    char id[1024], full[1024], back[1024];
    int32_t used = 0, n = 0;
    UErrorCode code = U_ZERO_ERROR;
    uloc_forLanguageTag(tag, id, sizeof id, &used, &code);
    bool ok = U_SUCCESS(code) && code != U_STRING_NOT_TERMINATED_WARNING && used == (int32_t)length;
    JS_FreeCString(ctx, tag);
    if (!ok) return JS_UNDEFINED;
    const char *from = id;
    if (what == 0) uloc_canonicalize(id, full, sizeof full, &code), from = full;
    if (what == 1) uloc_addLikelySubtags(id, full, sizeof full, &code), from = full;
    if (what == 2) uloc_minimizeSubtags(id, full, sizeof full, &code), from = full;
    if (U_FAILURE(code) || code == U_STRING_NOT_TERMINATED_WARNING) return JS_UNDEFINED;
    if (what == 3) return JS_NewString(ctx, from);
    n = uloc_toLanguageTag(from, back, sizeof back, true, &code);
    return U_FAILURE(code) || n >= (int32_t)sizeof back ? JS_UNDEFINED : js_new_string8_len(ctx, back, n);
}

/* keyword(key, value, legacy): the value of an extension as tags have it, or with `legacy` as ICU does. undefined: it's none. */
ICU(keyword) {
    const char *key = JS_ToCString(ctx, argv[0]), *value = key ? JS_ToCString(ctx, argv[1]) : NULL;
    if (!value) return key ? JS_FreeCString(ctx, key) : (void)0, JS_EXCEPTION;
    const char *is = JS_ToBool(ctx, argv[2]) ? uloc_toLegacyType(key, value) : uloc_toUnicodeLocaleType(key, value);
    JSValue text = is ? JS_NewString(ctx, is) : JS_UNDEFINED;
    JS_FreeCString(ctx, key), JS_FreeCString(ctx, value);
    return text;
}

/* tags(collator?): the languages there's data for. */
ICU(tags) {
    bool sorts = JS_ToBool(ctx, argv[0]);
    JSValue all = JS_NewArray(ctx);
    int32_t n = sorts ? ucol_countAvailable() : uloc_countAvailable();
    uint32_t at = 0;
    for (int32_t i = 0; i < n && !JS_IsException(all); i++) {
        char tag[200];
        UErrorCode code = U_ZERO_ERROR;
        int32_t length = uloc_toLanguageTag(sorts ? ucol_getAvailable(i) : uloc_getAvailable(i), tag, sizeof tag, true, &code);
        if (U_SUCCESS(code) && length < (int32_t)sizeof tag) put_at(ctx, all, at++, js_new_string8_len(ctx, tag, length));
    }
    return all;
}

/* values(what, locale): the calendars (0), ways to sort (1), time zones of a region (2), all time zones (3), currencies (4), digits (5) or ways to sort at
   all (6), or the forms that plurals() has (7). For the first two, those the language uses. */
ICU(values) {
    int what;
    if (JS_ToInt32(ctx, &what, argv[0])) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UEnumeration *list = NULL;
    if (what == 7) {
        Icu *i = icu_of(ctx, argv[1], ICU_PLURALS);
        if (!i) return JS_EXCEPTION;
        list = uplrules_getKeywords(i->of, &code);
    } else {
        const char *of = JS_ToCString(ctx, argv[1]);
        if (!of) return JS_EXCEPTION;
        switch (what) {
        case 0: list = ucal_getKeywordValuesForLocale("calendar", of, true, &code); break;
        case 1: list = ucol_getKeywordValuesForLocale("collation", of, true, &code); break;
        case 2: list = ucal_openTimeZoneIDEnumeration(UCAL_ZONE_TYPE_CANONICAL, of, NULL, &code); break;
        case 3: list = ucal_openTimeZoneIDEnumeration(UCAL_ZONE_TYPE_ANY, NULL, NULL, &code); break;
        case 4: list = ucurr_openISOCurrencies(UCURR_ALL, &code); break;
        case 5: list = unumsys_openAvailableNames(&code); break;
        case 6: list = ucol_getKeywordValues("collation", &code); break;
        }
        JS_FreeCString(ctx, of);
    }
    JSValue all = U_FAILURE(code) ? icu_failed(ctx, code) : JS_NewArray(ctx);
    if (!JS_IsException(all)) {
        int32_t n;
        const char *value;
        for (uint32_t at = 0; (value = uenum_next(list, &n, &code)) && U_SUCCESS(code);) put_at(ctx, all, at++, js_new_string8_len(ctx, value, n));
    }
    uenum_close(list);
    return all;
}

/* numbering(locale or name): [name, digits, whether it's only digits]. undefined: there's none. */
ICU(numbering) {
    const char *of = JS_ToCString(ctx, argv[0]);
    if (!of) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UNumberingSystem *system = JS_ToBool(ctx, argv[1]) ? unumsys_openByName(of, &code) : unumsys_open(of, &code);
    JS_FreeCString(ctx, of);
    if (U_FAILURE(code)) return JS_UNDEFINED;
    JSValue all = JS_NewArray(ctx);
    if (!JS_IsException(all)) {
        UChar digits[64];
        int32_t n = unumsys_getDescription(system, digits, countof(digits), &code);
        put_at(ctx, all, 0, JS_NewString(ctx, unumsys_getName(system)));
        put_at(ctx, all, 1, U_SUCCESS(code) && n <= countof(digits) ? narrow(ctx, digits, n) : JS_UNDEFINED);
        put_at(ctx, all, 2, js_bool(!unumsys_isAlgorithmic(system)));
    }
    unumsys_close(system);
    return all;
}

/* week(locale): [the first day, the days of the weekend...], Sunday is 1. */
ICU(week) {
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UCalendar *calendar = ucal_open(NULL, 0, locale, UCAL_DEFAULT, &code);
    JS_FreeCString(ctx, locale);
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    JSValue all = JS_NewArray(ctx);
    if (!JS_IsException(all)) {
        uint32_t at = 0;
        put_at(ctx, all, at++, js_int32(ucal_getAttribute(calendar, UCAL_FIRST_DAY_OF_WEEK)));
        for (int day = 1; day <= 7; day++) {
            UCalendarWeekdayType type = ucal_getDayOfWeekType(calendar, day, &code);
            if (type == UCAL_WEEKEND || type == UCAL_WEEKEND_ONSET) put_at(ctx, all, at++, js_int32(day));
        }
    }
    ucal_close(calendar);
    return all;
}

/* backwards(locale): whether it's written from right to left. */
ICU(backwards) {
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    bool is = uloc_isRightToLeft(locale);
    JS_FreeCString(ctx, locale);
    return js_bool(is);
}

/* cased(text, locale, large): in capital or small letters, as the language does it. */
ICU(cased) {
    Wide from;
    const char *locale = JS_ToCString(ctx, argv[1]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[0], &from)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    bool large = JS_ToBool(ctx, argv[2]);
    WRITTEN(large ? u_strToUpper(out, room, from.at, from.length, locale, &code) : u_strToLower(out, room, from.at, from.length, locale, &code));
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &from);
    return text;
}

/* ---------- Where words end ---------- */

/* breaks(locale, by, text): by letters, 0, words, 1, or sentences, 3. */
ICU(breaks) {
    int by;
    Wide on;
    if (JS_ToInt32(ctx, &by, argv[1])) return JS_EXCEPTION;
    const char *locale = JS_ToCString(ctx, argv[0]);
    if (!locale) return JS_EXCEPTION;
    if (wide(ctx, argv[2], &on)) return JS_FreeCString(ctx, locale), JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UChar *text = malloc((on.length + 1) * sizeof *text);
    if (text) memcpy(text, on.at, on.length * sizeof *text);
    else code = U_MEMORY_ALLOCATION_ERROR;
    void *of = ubrk_open(by, locale, text, on.length, &code);
    JS_FreeCString(ctx, locale);
    wide_end(ctx, &on);
    return icu_opened(ctx, ICU_BREAKS, of, text, code);
}

/* breakAt(breaks, place): [from, to, what ICU says of it] for the piece with that place. */
ICU(breakAt) {
    Icu *i = icu_of(ctx, argv[0], ICU_BREAKS);
    int place;
    if (!i || JS_ToInt32(ctx, &place, argv[1])) return JS_EXCEPTION;
    /* Not in the middle of a letter that takes two places. */
    const UChar *text = i->result;
    if (place && U16_IS_TRAIL(text[place]) && U16_IS_LEAD(text[place - 1])) place--;
    int32_t from = ubrk_isBoundary(i->of, place) ? place : ubrk_preceding(i->of, place), to = ubrk_following(i->of, place);
    JSValue all = JS_NewArray(ctx);
    if (JS_IsException(all)) return all;
    put_at(ctx, all, 0, js_int32(from)), put_at(ctx, all, 1, js_int32(to));
    put_at(ctx, all, 2, js_int32(ubrk_getRuleStatus(i->of)));
    return all;
}

/* ---------- Options ---------- */

/* key(options): what they say as one text, if it's a usual object with only usual values, so that nobody could tell it was read. Or undefined. */
ICU(key) {
    ObEngine *e = JS_GetRuntimeOpaque(JS_GetRuntime(ctx));
    if (!JS_IsObject(argv[0])) return JS_UNDEFINED;
    JSObject *p = JS_VALUE_GET_OBJ(argv[0]);
    if (p->class_id != JS_CLASS_OBJECT || p->is_exotic || p->shape->proto != JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_OBJECT])) return JS_UNDEFINED;
    char key[600];
    size_t n = 0;
    JSShapeProperty *names = get_shape_prop(p->shape);
    for (uint32_t i = 0; i < p->shape->prop_count; i++) {
        if (names[i].atom == JS_ATOM_NULL) continue;
        if (!is_key(e, &names[i]) || (names[i].flags & JS_PROP_TMASK)) return JS_UNDEFINED;
        JSValue v = p->prop[i].u.value;
        int tag = JS_VALUE_GET_NORM_TAG(v);
        char name[64];
        if (tag == JS_TAG_UNDEFINED) continue;
        JS_AtomGetStrRT(e->rt, name, sizeof name, names[i].atom);
        if (tag == JS_TAG_STRING) {
            JSString *s = JS_VALUE_GET_STRING(v);
            if (s->is_wide_char || s->len > 100 || memchr(str8(s), '|', s->len)) return JS_UNDEFINED;
            n += snprintf(key + n, sizeof key - n, "|%s:%.*s", name, (int)s->len, str8(s));
        } else if (tag == JS_TAG_INT) n += snprintf(key + n, sizeof key - n, "|%s=%d", name, JS_VALUE_GET_INT(v));
        else if (tag == JS_TAG_BOOL) n += snprintf(key + n, sizeof key - n, "|%s=%c", name, JS_VALUE_GET_BOOL(v) ? 't' : 'f');
        else return JS_UNDEFINED;
        if (n >= sizeof key) return JS_UNDEFINED;
    }
    return js_new_string8_len(ctx, key, n);
}

/* version(): of ICU. */
ICU(version) {
    return JS_NewString(ctx, U_ICU_VERSION);
}

static void icu_start(ObEngine *e, JSValue native) {
    pthread_once(&letters_once, letters_find);
    JSContext *ctx = e->ctx;
    static const struct { const char *name; JSCFunction *call; int args; } calls[] = {
        {"number", icu_number, 2}, {"formatNumber", icu_formatNumber, 3}, {"numbers", icu_numbers, 2}, {"formatNumbers", icu_formatNumbers, 4}, {"digits", icu_digits, 1},
        {"plurals", icu_plurals, 2}, {"plural", icu_plural, 4},
        {"patterns", icu_patterns, 1}, {"pattern", icu_pattern, 2}, {"skeleton", icu_skeleton, 1}, {"stylePattern", icu_stylePattern, 3},
        {"date", icu_date, 3}, {"formatDate", icu_formatDate, 3}, {"dates", icu_dates, 3}, {"formatDates", icu_formatDates, 5}, {"zone", icu_zone, 1}, {"summer", icu_summer, 2}, {"zoneName", icu_zoneName, 3}, {"separator", icu_separator, 2},
        {"collator", icu_collator, 6}, {"shifted", icu_shifted, 1}, {"comparer", icu_comparer, 1}, {"comparing", icu_comparing, 1},
        {"list", icu_list, 3}, {"formatList", icu_formatList, 3}, {"relative", icu_relative, 2}, {"formatRelative", icu_formatRelative, 5},
        {"names", icu_names, 3}, {"name", icu_name, 3}, {"currency", icu_currency, 3}, {"fieldName", icu_fieldName, 3},
        {"locale", icu_locale, 2}, {"keyword", icu_keyword, 3}, {"tags", icu_tags, 1}, {"values", icu_values, 2}, {"numbering", icu_numbering, 2}, {"week", icu_week, 1},
        {"backwards", icu_backwards, 1}, {"cased", icu_cased, 3}, {"breaks", icu_breaks, 3}, {"breakAt", icu_breakAt, 2}, {"formatter", icu_formatter, 2}, {"key", icu_key, 1}, {"version", icu_version, 0},
    };
    JS_NewClassID(e->rt, &e->icu);
    JS_NewClass(e->rt, e->icu, &icu_class);
    e->collators = e->language = e->collator = JS_UNDEFINED;
    JSValue icu = JS_NewObject(ctx);
    for (size_t i = 0; i < countof(calls); i++) JS_SetPropertyStr(ctx, icu, calls[i].name, JS_NewCFunction(ctx, calls[i].call, calls[i].name, calls[i].args));
    JS_SetPropertyStr(ctx, native, "icu", icu);
}

static void icu_end(ObEngine *e) {
    if (e->ordinary) ucol_close(e->ordinary);
    if (e->here) ucal_close(e->here);
    JS_FreeValue(e->ctx, e->collators), JS_FreeValue(e->ctx, e->language), JS_FreeValue(e->ctx, e->collator);
}

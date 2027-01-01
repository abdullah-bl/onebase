/* What's between js/temporal.ts and src/temporal.blood: numbers go to Blood and back in `r`, which the script sees as a list, and Blood
   asks here what only ICU knows. Included by quickjs.c. */

int32_t ob_blood_temporal(ObEngine *e, int32_t what, double *r, size_t n, const uint8_t *text, size_t len);
uint64_t ob_blood_temporal_text(int32_t what, const double *r, size_t n, uint8_t *out, size_t room);

enum { REGISTERS = 40, YEARS = 64, MOST_ZONES = 1000 };

typedef struct Temporal {
    double r[REGISTERS];
    /* The zones that were asked for. The first is UTC, which needs none. */
    struct TemporalZone {
        UCalendar *of;
        /* Between these two, in ms, its clocks were this far from UTC each time. */
        double from, to;
        int32_t offset;
    } *zones;
    int zones_used;
    UCalendar *calendars[16];
    /* The last years that ICU was asked for: working one out takes it a while. */
    struct { int32_t calendar, year, known, out[16]; } years[YEARS];
} Temporal;

static int32_t zone_offset(UCalendar *of, double ms) {
    UErrorCode code = U_ZERO_ERROR;
    ucal_setMillis(of, ms, &code);
    int32_t offset = ucal_get(of, UCAL_ZONE_OFFSET, &code) + ucal_get(of, UCAL_DST_OFFSET, &code);
    return U_SUCCESS(code) ? offset : 0;
}

/* Clocks don't change twice within a day, so if they're as far from UTC now as half a day on, they are in between. */
int32_t ob_temporal_offset(ObEngine *e, int32_t zone, double ms) {
    struct TemporalZone *z = &e->temporal->zones[zone];
    if (ms >= z->from && ms <= z->to) return z->offset;
    int32_t offset = zone_offset(z->of, ms);
    double half = ms < z->from ? -432e5 : 432e5;
    if (zone_offset(z->of, ms + half) == offset) {
        z->from = half < 0 ? ms + half : ms, z->to = half < 0 ? ms : ms + half, z->offset = offset;
    }
    return offset;
}

double ob_temporal_change(ObEngine *e, int32_t zone, double ms, int32_t after) {
    UErrorCode code = U_ZERO_ERROR;
    UCalendar *of = e->temporal->zones[zone].of;
    UDate at;
    ucal_setMillis(of, ms, &code);
    return ucal_getTimeZoneTransitionDate(of, after ? UCAL_TZ_TRANSITION_NEXT : UCAL_TZ_TRANSITION_PREVIOUS, &at, &code) && U_SUCCESS(code) ? at : NAN;
}

/* By their numbers in temporal.blood. */
static const struct { int number; bool leaps; const char *locale; } from_icu[] = {
    {2, true, "en@calendar=chinese"}, {4, true, "en@calendar=dangi"}, {12, false, "en@calendar=islamic-umalqura"}, {14, false, "en@calendar=persian"},
};

int32_t ob_temporal_year(ObEngine *e, int32_t calendar, int32_t year, int32_t *out, size_t n) {
    Temporal *t = e->temporal;
    uint32_t place = ((uint32_t)year * 4 + (uint32_t)calendar / 4) % YEARS;
    if (!t->years[place].known || t->years[place].calendar != calendar || t->years[place].year != year) {
        int which = 0;
        while (which < (int)countof(from_icu) && from_icu[which].number != calendar) which++;
        if (which == (int)countof(from_icu) || n < 16) return 0;
        UErrorCode code = U_ZERO_ERROR;
        UCalendar *of = t->calendars[calendar];
        if (!of) of = t->calendars[calendar] = ucal_open(u"UTC", 3, from_icu[which].locale, UCAL_TRADITIONAL, &code);
        if (!of) return 0;
        int32_t *to = t->years[place].out;
        memset(to, 0, sizeof t->years[place].out);
        ucal_clear(of);
        ucal_set(of, UCAL_EXTENDED_YEAR, year);
        ucal_set(of, UCAL_MONTH, 0);
        ucal_set(of, UCAL_DATE, 1);
        double at = ucal_getMillis(of, &code);
        to[0] = (int32_t)floor(at / 864e5);
        /* Asked by the day: after adding a month, ICU can take the one after a leap month for it. */
        for (int month = 0; month < 13 && U_SUCCESS(code); month++) {
            ucal_setMillis(of, at, &code);
            if (ucal_get(of, UCAL_EXTENDED_YEAR, &code) != year) break;
            if (from_icu[which].leaps && ucal_get(of, UCAL_IS_LEAP_MONTH, &code)) to[2] = month + 1;
            int32_t days = 29;
            while (ucal_setMillis(of, at + days * 864e5, &code), days < 32 && ucal_get(of, UCAL_DATE, &code) != 1) days++;
            to[3 + month] = days, to[1] = month + 1;
            at += days * 864e5;
        }
        t->years[place].calendar = calendar, t->years[place].year = year;
        t->years[place].known = U_SUCCESS(code) && to[1] >= 12;
        if (!t->years[place].known) return 0;
    }
    memcpy(out, t->years[place].out, sizeof t->years[place].out);
    return 1;
}

/* Puts a number where the next one goes, or all that a list has. */
static int register_in(JSContext *ctx, double *r, int *at, JSValueConst v) {
    if (!JS_IsArray(v)) return *at < REGISTERS ? JS_ToFloat64(ctx, &r[(*at)++], v) : 0;
    int64_t n;
    if (JS_GetLength(ctx, v, &n)) return -1;
    for (int64_t i = 0; i < n && *at < REGISTERS; i++)
        if (JS_ToFloat64Free(ctx, &r[(*at)++], JS_GetPropertyInt64(ctx, v, i))) return -1;
    return 0;
}

/* temporal(what, ...numbers): 0, or what's wrong below zero. A text comes last, and the answer is in the list. */
NATIVE(temporal) {
    Temporal *t = engine_of(ctx)->temporal;
    const uint8_t *text = (const uint8_t *)"";
    size_t len = 0;
    JSValue flat = JS_UNDEFINED;
    int at = 0;
    for (int i = 1; i < argc; i++) {
        if (!JS_IsString(argv[i])) {
            if (register_in(ctx, t->r, &at, argv[i])) return JS_EXCEPTION;
            continue;
        }
        /* One that has more than a byte for each letter is none of those that are read here: it isn't ISO 8601. */
        if (JS_VALUE_GET_TAG(argv[i]) == JS_TAG_STRING_ROPE && JS_IsException(flat = js_linearize_string_rope(ctx, argv[i]))) return JS_EXCEPTION;
        JSString *s = JS_VALUE_GET_STRING(JS_IsUndefined(flat) ? argv[i] : flat);
        if (!s->is_wide_char) text = str8(s), len = s->len;
    }
    int32_t wrong = ob_blood_temporal(engine_of(ctx), JS_VALUE_GET_INT(argv[0]), t->r, REGISTERS, text, len);
    JS_FreeValue(ctx, flat);
    return js_int32(wrong);
}

/* temporalText(what, ...numbers) */
NATIVE(temporalText) {
    Temporal *t = engine_of(ctx)->temporal;
    uint8_t out[200];
    int at = 0;
    for (int i = 1; i < argc; i++)
        if (register_in(ctx, t->r, &at, argv[i])) return JS_EXCEPTION;
    uint64_t n = ob_blood_temporal_text(JS_VALUE_GET_INT(argv[0]), t->r, REGISTERS, out, sizeof out);
    return js_new_string8_len(ctx, (const char *)out, n);
}

/* temporalZone(name): the number of a zone that ICU knows by that name, which stays the same. */
NATIVE(temporalZone) {
    Temporal *t = engine_of(ctx)->temporal;
    Wide name;
    if (t->zones_used == MOST_ZONES) return JS_ThrowOutOfMemory(ctx);
    if (!t->zones && !(t->zones = calloc(MOST_ZONES, sizeof *t->zones))) return JS_ThrowOutOfMemory(ctx);
    if (!t->zones_used) t->zones_used = 1;
    if (wide(ctx, argv[0], &name)) return JS_EXCEPTION;
    UErrorCode code = U_ZERO_ERROR;
    UCalendar *of = ucal_open(name.at, name.length, "en", UCAL_GREGORIAN, &code);
    wide_end(ctx, &name);
    if (U_FAILURE(code)) return icu_failed(ctx, code);
    t->zones[t->zones_used] = (struct TemporalZone){of, 1, 0, 0};
    return js_int32(t->zones_used++);
}

static void temporal_start(ObEngine *e, JSValue native) {
    JSContext *ctx = e->ctx;
    if (!(e->temporal = calloc(1, sizeof *e->temporal))) abort();
    JSValue args[1] = {JS_NewArrayBuffer(ctx, (uint8_t *)e->temporal->r, sizeof e->temporal->r, 0, NULL, NULL, false)};
    JS_SetPropertyStr(ctx, native, "registers", JS_NewTypedArray(ctx, 1, vc(args), JS_TYPED_ARRAY_FLOAT64));
    JS_FreeValue(ctx, args[0]);
}

/* When nothing of the script is left. */
static void temporal_end(Temporal *t) {
    for (int i = 1; i < t->zones_used; i++) ucal_close(t->zones[i].of);
    for (int i = 0; i < (int)countof(t->calendars); i++)
        if (t->calendars[i]) ucal_close(t->calendars[i]);
    free(t->zones), free(t);
}

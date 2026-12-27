/* QuickJS behind the calls engine.blood needs, and compiled in with it. The script gets direct access to
   SQLite, faster JSON, and what else it can't do itself: see `native` in js/native.ts.

   A document read from the database stays the JSON it's stored as, inside an object that looks like any
   other. The first time the app touches it, it becomes a plain object. If that never happens, the text goes
   into the answer as it is. This needs QuickJS's own structures, so quickjs-amalgam.c is included whole, and
   the version matters: 0.19.0. */
#define _GNU_SOURCE
#include "quickjs-amalgam.c"
#include "postgres.h"
#include "services.h"
#include "sqlite3.h"
#include <fcntl.h>
#include <malloc.h>
#include <pthread.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#define MAX_STATEMENTS 256
#define MAX_COLUMNS 32
#define MAX_KEYS 64
#define TEMPLATES 256
#define KEYS 512
#define DEPTH 200
#define GARBAGE (8 << 20) /* heap size below which nobody looks for garbage */

typedef struct {
    char *at;
    size_t len, room;
} Text;

typedef struct {
    sqlite3_stmt *s;
    int columns;
    int id, ct, doc;  /* which column is which, or -1 */
    int commits;
    JSShape *shape;   /* of a row */
} Statement;

/* The names in an object somebody parsed before, and its shape. Most objects have been seen before. */
typedef struct {
    JSShape *shape;
    uint32_t hash;
    int n;
} Template;

typedef struct {
    JSAtom atom;
    uint8_t len;
    char text[27];
} Key;

enum { KIND, OPTIONAL, TABLE, ELEMENT, FIELDS, VALUES, MEMBERS, VALUE, NAMES };

/* What fast.ts does for hot.c, and names hot.c looks up. */
enum { WHOLE, READY, SLOW, WELL_FORMED, NOT_UNIQUE, HOSTS };
enum { BUDGET, READS, EXCEEDED, READ, READ_SET, READ_KEYS, ID, CREATION, WRITES, BYTES, ATOMS };
#define PLANS 128
/* What one call may write, and has written. */
typedef struct {
    double document_bytes, most_writes, most_bytes, writes, bytes;
} Spent;

/* A promise that failed while nobody waited for it. */
typedef struct {
    JSValue promise, reason, context;
} Stray;

typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue step, idle, stopped;
    JSValue modules;  /* finds what the app's code imports, see `module` */
    int64_t owner;    /* what's added to its ids, see services.h */
    Text out;         /* what the script has to say to the server */
    const char *thrown;
    int64_t deadline; /* when to stop the running function, in ns, or 0 */
    int64_t hurry;    /* when to stop it if somebody else waits, or 0 */
    int others;       /* somebody does, whatever ob_calls() says */
    int own_time;     /* only the time this thread really runs counts */
    int late;         /* it was stopped then: 1, or for others 2 */
    int full;         /* it asked for more memory than it may have */
    size_t memory, most;

    sqlite3 *db, *reader; /* the second sees only what has been committed */
    Statement statements[MAX_STATEMENTS], own[14]; /* `own`: see own_sql */
    JSClassID document;
    JSShape *document_shape;

    Text spare;

    /* What AsyncLocalStorage holds now, and what it held when each waiting job was added, in their order. */
    JSValue context, *contexts;
    int contexts_first, contexts_used, contexts_room;
    struct list_head *newest_job; /* the last one with a context */

    ObDone *answer; /* of a Postgres database, that hasn't been looked at */
    Stray *strays;
    int strays_used, strays_room;

    double wake_at; /* when the script's next timer is due, in ms, or infinity */
    JSAtom names[NAMES]; /* of a validator's parts */

    /* The parser's. */
    const uint8_t *p, *end;
    int depth;
    JSValue *stack;
    int used, room;
    uint16_t *wide;
    size_t wide_room;
    Template templates[TEMPLATES];
    Template *last[8]; /* the last one at each depth */
    Key keys[KEYS];

    /* hot.c's. */
    JSClassID query;
    JSValue range, hosts[HOSTS];
    void *ranging;      /* the query whose range is being made */
    JSAtom atoms[ATOMS];
    double most_reads;  /* how many documents a call may read, or 0 */
    Spent limits;
    JSValue written;    /* what the last write changed, as keys */
    double bytes;       /* and how long its document is */
    Text made;          /* text that hot.blood puts together */
    uint32_t *words, tables; /* the tables, as hot.blood has written them down, and how often they've changed */
    uint8_t *names_text;
    size_t words_len, names_len;
    struct Planned {
        uint64_t plan;
        sqlite3_stmt *s;
    } plans[PLANS * 2]; /* on the first connection, then on the reader */

    /* call.c's. */
    struct Calls *calls;
} ObEngine;

/* A mutation the engine runs itself: see call.c. */
typedef struct Call Call;
static Call *call_of(ObEngine *e, JSValueConst v);
static JSValue context_out(ObEngine *e, JSValueConst v);
static void call_over(ObEngine *e, JSValueConst v);

static inline ObEngine *engine_of(JSContext *ctx) { return JS_GetRuntimeOpaque(ctx->rt); }

static int64_t now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000000000ll + t.tv_nsec;
}

static int64_t time_of(ObEngine *e) {
    if (!e->own_time) return now_ns();
    struct timespec t;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
    return t.tv_sec * 1000000000ll + t.tv_nsec;
}

static int is_late(ObEngine *e) {
    if (e->late) return 1;
    if (!e->deadline && !e->hurry) return 0;
    int64_t now = time_of(e);
    if (e->deadline && now >= e->deadline) e->late = 1;
    else if (e->hurry && now >= e->hurry && (e->others || ob_calls(0) > 0)) e->late = 2;
    return e->late;
}

/* ---------- Memory ----------

   Counted here and not by QuickJS, to learn when a script wanted too much. */

static int may_have(ObEngine *e, size_t more) {
    if (e->memory + more <= e->most) return 1;
    e->full = 1;
    return 0;
}
static void *counted(ObEngine *e, void *p) {
    if (p) e->memory += malloc_usable_size(p);
    return p;
}
static void *mem_malloc(void *e, size_t n) { return may_have(e, n) ? counted(e, malloc(n)) : NULL; }
static void *mem_calloc(void *e, size_t count, size_t n) { return may_have(e, count * n) ? counted(e, calloc(count, n)) : NULL; }
static void mem_free(void *e, void *p) {
    if (p) ((ObEngine *)e)->memory -= malloc_usable_size(p);
    free(p);
}
static void *mem_realloc(void *opaque, void *p, size_t n) {
    ObEngine *e = opaque;
    size_t old = p ? malloc_usable_size(p) : 0;
    if (n > old && !may_have(e, n - old)) return NULL;
    void *q = realloc(p, n);
    if (!q) return NULL;
    e->memory -= old;
    return counted(e, q);
}
static size_t mem_size(const void *p) { return malloc_usable_size((void *)p); }
static const JSMallocFunctions counted_memory = {mem_calloc, mem_malloc, mem_free, mem_realloc, mem_size};

/* ---------- Text ---------- */

static no_inline void text_grow(Text *t, size_t more) {
    size_t room = t->room ? t->room : 4096;
    while (room < t->len + more) room *= 2;
    if (!(t->at = realloc(t->at, room))) abort();
    t->room = room;
}
static inline char *text_room(Text *t, size_t more) {
    if (unlikely(t->room - t->len < more)) text_grow(t, more);
    return t->at + t->len;
}
static inline void text_add(Text *t, const void *from, size_t n) {
    memcpy(text_room(t, n), from, n);
    t->len += n;
}
static inline void text_byte(Text *t, char c) {
    *text_room(t, 1) = c;
    t->len++;
}
/* Gives back room that one big answer needed. */
static void text_clear(Text *t) {
    if (t->room > 1 << 20) {
        free(t->at);
        memset(t, 0, sizeof *t);
    }
    t->len = 0;
}

static void text_int(Text *t, int64_t x) {
    char b[24];
    int i = sizeof b;
    uint64_t u = x < 0 ? -(uint64_t)x : (uint64_t)x;
    do b[--i] = '0' + u % 10; while (u /= 10);
    if (x < 0) b[--i] = '-';
    text_add(t, b + i, sizeof b - i);
}

static void text_double(Text *t, double d) {
    if (!isfinite(d)) {
        text_add(t, "null", 4);
    } else if (fabs(d) < 9007199254740.0) {
        /* Creation times are often whole microseconds: much quicker to write than any other fraction. */
        double us = d * 1000.0;
        int64_t n = (int64_t)(us + (d < 0 ? -0.5 : 0.5));
        if ((double)n / 1000.0 != d) {
            /* Those of documents made in the same millisecond aren't, as 0.001 is added to the last one's. These
               numbers are 1/4096 apart, so that four digits are enough to tell one from the next. */
            if (!(d >= 1099511627776.0 && d < 2199023255552.0)) goto any;
            int64_t whole = (int64_t)d;
            int part = (int)((d - whole) * 4096) * 10000, digits = part >> 12, over = part & 4095;
            if (over > 2048 || (over == 2048 && digits & 1)) digits++;
            char b[5] = {'.', '0' + digits / 1000, '0' + digits / 100 % 10, '0' + digits / 10 % 10, '0' + digits % 10};
            text_int(t, whole);
            text_add(t, b, 5);
            return;
        }
        int rest = (int)(n % 1000);
        if (n < 0) {
            if (rest) goto any;
        }
        text_int(t, n / 1000);
        if (rest) {
            char b[4] = {'.', '0' + rest / 100, '0' + rest / 10 % 10, '0' + rest % 10};
            int k = 4;
            while (b[k - 1] == '0') k--;
            text_add(t, b, k);
        }
    } else {
        char b[64];
        JSDTOATempMem mem;
    any:
        text_add(t, b, js_dtoa(b, d, 10, 0, JS_DTOA_FORMAT_FREE, &mem));
    }
}

static const char hex[] = "0123456789abcdef";
/* What follows the backslash for a character that needs one, or 'u', or 0. */
static uint8_t escapes[256];

static void init_escapes(void) {
    for (int i = 0; i < 32; i++) escapes[i] = 'u';
    escapes['\b'] = 'b', escapes['\t'] = 't', escapes['\n'] = 'n', escapes['\f'] = 'f', escapes['\r'] = 'r';
    escapes['"'] = '"', escapes['\\'] = '\\';
}

static inline char *put_escape(char *o, unsigned c) {
    *o++ = '\\';
    if (c < 0x80 && escapes[c] != 'u') {
        *o++ = escapes[c];
        return o;
    }
    *o++ = 'u';
    *o++ = hex[c >> 12 & 15], *o++ = hex[c >> 8 & 15], *o++ = hex[c >> 4 & 15], *o++ = hex[c & 15];
    return o;
}

static inline int plain8(const uint8_t *s) { /* eight characters that go in as they are */
    uint64_t x;
    memcpy(&x, s, 8);
    const uint64_t ones = 0x0101010101010101, high = 0x8080808080808080;
    uint64_t quote = x ^ (ones * '"'), slash = x ^ (ones * '\\');
    return !((x | (x - ones * 0x20) | (quote - ones) | (slash - ones)) & high);
}

static void text_quoted8(Text *t, const uint8_t *s, size_t n) {
    char *o = text_room(t, n * 6 + 2);
    size_t i = 0;
    *o++ = '"';
    for (;;) {
        while (i + 8 <= n && plain8(s + i)) memcpy(o, s + i, 8), o += 8, i += 8;
        if (i == n) break;
        unsigned c = s[i++];
        if (c >= 0x80) *o++ = 0xc0 | c >> 6, *o++ = 0x80 | (c & 63);
        else if (escapes[c]) o = put_escape(o, c);
        else *o++ = c;
    }
    *o++ = '"';
    t->len = o - t->at;
}

static void text_quoted(Text *t, JSString *p) {
    if (!p->is_wide_char) return text_quoted8(t, str8(p), p->len);
    const uint16_t *s = str16(p);
    size_t n = p->len;
    char *o = text_room(t, n * 6 + 2);
    *o++ = '"';
    for (size_t i = 0; i < n; i++) {
        unsigned c = s[i];
        if (c < 0x80) {
            if (escapes[c]) o = put_escape(o, c);
            else *o++ = c;
        } else if (c < 0x800) {
            *o++ = 0xc0 | c >> 6, *o++ = 0x80 | (c & 63);
        } else if (c >= 0xd800 && c < 0xe000) {
            if (c < 0xdc00 && i + 1 < n && s[i + 1] >= 0xdc00 && s[i + 1] < 0xe000) {
                c = 0x10000 + ((c - 0xd800) << 10) + (s[++i] - 0xdc00);
                *o++ = 0xf0 | c >> 18, *o++ = 0x80 | (c >> 12 & 63), *o++ = 0x80 | (c >> 6 & 63), *o++ = 0x80 | (c & 63);
            } else {
                o = put_escape(o, c); /* half a character */
            }
        } else {
            *o++ = 0xe0 | c >> 12, *o++ = 0x80 | (c >> 6 & 63), *o++ = 0x80 | (c & 63);
        }
    }
    *o++ = '"';
    t->len = o - t->at;
}

/* ---------- Reading JSON ----------

   Strict, but it only says that a text is wrong: QuickJS's own parser then says why. */

static int push(ObEngine *e, JSValue v) {
    if (unlikely(e->used == e->room)) {
        e->room = e->room ? e->room * 2 : 256;
        if (!(e->stack = realloc(e->stack, e->room * sizeof(JSValue)))) abort();
    }
    e->stack[e->used++] = v;
    return 0;
}
static void pop_to(ObEngine *e, int mark) {
    while (e->used > mark) JS_FreeValue(e->ctx, e->stack[--e->used]);
}

static inline void skip_space(ObEngine *e) {
    while (e->p < e->end && (*e->p == ' ' || *e->p == '\n' || *e->p == '\t' || *e->p == '\r')) e->p++;
}

static int hex4(const uint8_t *s) {
    int x = 0;
    for (int i = 0; i < 4; i++) {
        int c = s[i], d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (d < 0) return -1;
        x = x << 4 | d;
    }
    return x;
}

/* A string that isn't plain ASCII, from its first character on. */
static no_inline JSValue parse_wide(ObEngine *e) {
    const uint8_t *s = e->p;
    size_t n = 0;
    unsigned all = 0;
    for (;;) {
        if (s >= e->end) return JS_EXCEPTION;
        if (e->wide_room < n + 2) {
            e->wide_room = e->wide_room ? e->wide_room * 2 : 1024;
            if (!(e->wide = realloc(e->wide, e->wide_room * 2))) abort();
        }
        unsigned c = *s++;
        if (c == '"') break;
        if (c < 0x20) return JS_EXCEPTION;
        if (c == '\\') {
            if (s >= e->end) return JS_EXCEPTION;
            switch (c = *s++) {
            case '"': case '\\': case '/': break;
            case 'b': c = '\b'; break;
            case 'f': c = '\f'; break;
            case 'n': c = '\n'; break;
            case 'r': c = '\r'; break;
            case 't': c = '\t'; break;
            case 'u': {
                int x = e->end - s >= 4 ? hex4(s) : -1;
                if (x < 0) return JS_EXCEPTION;
                c = x, s += 4;
                break;
            }
            default: return JS_EXCEPTION;
            }
        } else if (c >= 0x80) {
            int more = c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : 1;
            if (c < 0xc2 || c > 0xf4 || e->end - s < more) return JS_EXCEPTION;
            c &= 0x3f >> more;
            while (more--) {
                if ((*s & 0xc0) != 0x80) return JS_EXCEPTION;
                c = c << 6 | (*s++ & 63);
            }
            if (c >= 0x10000) {
                c -= 0x10000;
                e->wide[n++] = 0xd800 + (c >> 10);
                c = 0xdc00 + (c & 0x3ff);
                all = 0x100;
            }
        }
        all |= c;
        e->wide[n++] = c;
    }
    e->p = s;
    if (all >= 0x100) return js_new_string16_len(e->ctx, e->wide, n);
    uint8_t *narrow = (uint8_t *)e->wide;
    for (size_t i = 0; i < n; i++) narrow[i] = e->wide[i];
    return js_new_string8_len(e->ctx, (char *)narrow, n);
}

/* After the opening quote. */
static inline JSValue parse_string(ObEngine *e) {
    const uint8_t *s = e->p, *start = s;
    while (e->end - s >= 8 && plain8(s)) s += 8;
    while (s < e->end && *s < 0x80 && !escapes[*s]) s++;
    if (unlikely(s >= e->end)) return JS_EXCEPTION;
    if (*s != '"') return parse_wide(e);
    e->p = s + 1;
    return js_new_string8_len(e->ctx, (const char *)start, s - start);
}

static JSValue parse_number(ObEngine *e) {
    static const double tens[] = {1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18};
    const uint8_t *s = e->p, *start = s, *end = e->end;
    int negative = s < end && *s == '-';
    if (negative) s++;
    if (s >= end || *s < '0' || *s > '9') return JS_EXCEPTION;
    const uint8_t *digits = s;
    uint64_t m = 0;
    while (s < end && *s >= '0' && *s <= '9') m = m * 10 + (*s++ - '0');
    if (*digits == '0' && s - digits > 1) return JS_EXCEPTION;
    int count = s - digits, after = 0, hard = 0;
    if (s < end && *s == '.') {
        const uint8_t *f = ++s;
        while (s < end && *s >= '0' && *s <= '9') m = m * 10 + (*s++ - '0');
        after = s - f;
        if (!after) return JS_EXCEPTION;
        count += after;
    }
    if (s < end && (*s | 32) == 'e') {
        hard = 1;
        s++;
        if (s < end && (*s == '+' || *s == '-')) s++;
        const uint8_t *f = s;
        while (s < end && *s >= '0' && *s <= '9') s++;
        if (s == f) return JS_EXCEPTION;
    }
    e->p = s;
    double d;
    if (!hard && count <= 18 && m < 1ull << 53) {
        /* Both are exact, so this rounds once, as it should. */
        d = (double)m / tens[after];
    } else {
        char b[64], *copy = b;
        size_t n = s - start;
        if (n >= sizeof b && !(copy = malloc(n + 1))) abort();
        memcpy(copy, start, n);
        copy[n] = 0;
        d = strtod(copy, NULL);
        if (copy != b) free(copy);
        return js_number(d);
    }
    return js_number(negative ? -d : d);
}

static JSValue parse_value(ObEngine *e);

static JSAtom key_atom(ObEngine *e, const uint8_t *s, size_t n) {
    uint32_t h = n;
    if (n > sizeof e->keys[0].text) return JS_NewAtomLen(e->ctx, (const char *)s, n);
    for (size_t i = 0; i < n; i++) h = h * 31 + s[i];
    Key *k = &e->keys[(h ^ h >> 9) % KEYS];
    if (k->atom != JS_ATOM_NULL && k->len == n && !memcmp(k->text, s, n)) return JS_DupAtom(e->ctx, k->atom);
    JSAtom atom = JS_NewAtomLen(e->ctx, (const char *)s, n);
    if (atom == JS_ATOM_NULL) return atom;
    JS_FreeAtom(e->ctx, k->atom);
    k->atom = JS_DupAtom(e->ctx, atom);
    k->len = n;
    memcpy(k->text, s, n);
    return atom;
}

/* Whether the name of `atom` is what comes next, up to and with its closing quote. */
static inline int next_is(ObEngine *e, JSAtom atom) {
    if (__JS_AtomIsTaggedInt(atom)) return 0;
    JSString *k = e->rt->atom_array[atom];
    if (k->is_wide_char || (size_t)(e->end - e->p) <= k->len || e->p[k->len] != '"' || memcmp(str8(k), e->p, k->len)) return 0;
    for (uint32_t i = 0; i < k->len; i++)
        if (str8(k)[i] >= 0x80 || escapes[str8(k)[i]]) return 0;
    e->p += k->len + 1;
    return 1;
}

static JSValue parse_object(ObEngine *e) {
    JSContext *ctx = e->ctx;
    int mark = e->used, n = 0;
    JSAtom names[MAX_KEYS];
    JSValue made = JS_UNDEFINED; /* only for objects with many names */
    Template *guess = e->depth < 8 ? e->last[e->depth] : NULL;
    /* Held on to, since an object inside this one may take the template's place. */
    JSShape *shape = guess && guess->shape ? js_dup_shape(guess->shape) : NULL;
    int guessed = shape != NULL;
    uint32_t hash = 0;

    skip_space(e);
    if (e->p < e->end && *e->p == '}') {
        e->p++;
        js_free_shape_null(e->rt, shape);
        return JS_NewObject(ctx);
    }
    for (;;) {
        skip_space(e);
        if (e->p >= e->end || *e->p != '"') goto wrong;
        e->p++;
        JSAtom atom;
        if (guessed && n < shape->prop_count && next_is(e, get_shape_prop(shape)[n].atom)) {
            atom = JS_DupAtom(ctx, get_shape_prop(shape)[n].atom);
        } else {
            guessed = 0;
            const uint8_t *s = e->p;
            while (s < e->end && *s < 0x80 && !escapes[*s]) s++;
            if (s >= e->end) goto wrong;
            if (*s == '"') {
                atom = key_atom(e, e->p, s - e->p);
                e->p = s + 1;
            } else {
                JSValue name = parse_wide(e);
                if (JS_IsException(name)) goto wrong;
                atom = JS_ValueToAtom(ctx, name);
                JS_FreeValue(ctx, name);
            }
            if (atom == JS_ATOM_NULL) goto wrong;
        }
        skip_space(e);
        JSValue v = JS_EXCEPTION;
        if (e->p < e->end && *e->p == ':') {
            e->p++;
            v = parse_value(e);
        }
        if (JS_IsException(v)) {
            JS_FreeAtom(ctx, atom);
            goto wrong;
        }
        if (n == MAX_KEYS) {
            /* Too many to remember: put them in one by one. */
            if (JS_IsUndefined(made)) {
                made = JS_NewObject(ctx);
                for (int i = 0; i < n; i++) JS_DefinePropertyValue(ctx, made, names[i], e->stack[mark + i], JS_PROP_C_W_E);
                e->used = mark;
            }
            JS_DefinePropertyValue(ctx, made, atom, v, JS_PROP_C_W_E);
            JS_FreeAtom(ctx, atom);
        } else {
            names[n++] = atom;
            hash = (hash ^ atom) * 0x9e3779b1u;
            push(e, v);
        }
        skip_space(e);
        if (e->p >= e->end) goto wrong;
        if (*e->p == ',') {
            e->p++;
            continue;
        }
        if (*e->p != '}') goto wrong;
        e->p++;
        break;
    }
    if (!JS_IsUndefined(made)) {
        for (int i = 0; i < n; i++) JS_FreeAtom(ctx, names[i]);
        js_free_shape_null(e->rt, shape);
        return made;
    }

    if (!guessed || shape->prop_count != n) {
        js_free_shape_null(e->rt, shape);
        shape = NULL;
        Template *t = &e->templates[(hash ^ hash >> 15) % TEMPLATES];
        int same = t->shape && t->hash == hash && t->n == n;
        for (int i = 0; same && i < n; i++) same = get_shape_prop(t->shape)[i].atom == names[i];
        if (!same) {
            made = JS_NewObject(ctx);
            if (JS_IsException(made)) goto wrong;
            for (int i = 0; i < n; i++) JS_DefinePropertyValue(ctx, made, names[i], e->stack[mark + i], JS_PROP_C_W_E);
            e->used = mark;
            JSShape *sh = JS_VALUE_GET_OBJ(made)->shape;
            /* Fewer if a name came twice. */
            if (sh->is_hashed && sh->prop_count == n && !sh->deleted_prop_count) {
                for (int i = 0; i < 8; i++)
                    if (e->last[i] == t) e->last[i] = NULL;
                js_free_shape_null(e->rt, t->shape);
                *t = (Template){js_dup_shape(sh), hash, n};
                if (e->depth < 8) e->last[e->depth] = t;
            }
            for (int i = 0; i < n; i++) JS_FreeAtom(ctx, names[i]);
            return made;
        }
        if (e->depth < 8) e->last[e->depth] = t;
        shape = js_dup_shape(t->shape);
    }
    for (int i = 0; i < n; i++) JS_FreeAtom(ctx, names[i]);
    /* This may run the garbage collector, which counts references: the ones on the stack are safe. */
    e->used = mark;
    return JS_NewObjectFromShape(ctx, shape, JS_CLASS_OBJECT, (JSProperty *)&e->stack[mark]);

wrong:
    for (int i = 0; i < n; i++) JS_FreeAtom(ctx, names[i]);
    JS_FreeValue(ctx, made);
    js_free_shape_null(e->rt, shape);
    pop_to(e, mark);
    return JS_EXCEPTION;
}
_Static_assert(sizeof(JSProperty) == sizeof(JSValue), "a property is a value");

static JSValue parse_array(ObEngine *e) {
    int mark = e->used;
    skip_space(e);
    if (e->p < e->end && *e->p == ']') {
        e->p++;
        return JS_NewArray(e->ctx);
    }
    for (;;) {
        JSValue v = parse_value(e);
        if (JS_IsException(v)) break;
        push(e, v);
        skip_space(e);
        if (e->p >= e->end) break;
        int c = *e->p++;
        if (c == ',') continue;
        if (c != ']') break;
        int n = e->used - mark;
        e->used = mark;
        return JS_NewArrayFrom(e->ctx, n, e->stack + mark);
    }
    pop_to(e, mark);
    return JS_EXCEPTION;
}

static JSValue parse_value(ObEngine *e) {
    skip_space(e);
    if (e->p >= e->end) return JS_EXCEPTION;
    size_t left = e->end - e->p;
    JSValue v = JS_EXCEPTION;
    switch (*e->p) {
    case '"':
        e->p++;
        return parse_string(e);
    case '{':
    case '[':
        if (e->depth == DEPTH) return v;
        e->depth++;
        v = *e->p++ == '{' ? parse_object(e) : parse_array(e);
        e->depth--;
        return v;
    case 't':
        if (left >= 4 && !memcmp(e->p, "true", 4)) e->p += 4, v = JS_TRUE;
        return v;
    case 'f':
        if (left >= 5 && !memcmp(e->p, "false", 5)) e->p += 5, v = JS_FALSE;
        return v;
    case 'n':
        if (left >= 4 && !memcmp(e->p, "null", 4)) e->p += 4, v = JS_NULL;
        return v;
    default: return parse_number(e);
    }
}

/* `text` must end in a zero byte that `n` doesn't count. */
static JSValue parse(ObEngine *e, const char *text, size_t n) {
    e->p = (const uint8_t *)text;
    e->end = e->p + n;
    e->depth = 0;
    JSValue v = parse_value(e);
    skip_space(e);
    if (likely(!JS_IsException(v) && e->p == e->end)) return v;
    if (JS_IsException(v)) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    else JS_FreeValue(e->ctx, v);
    return JS_ParseJSON(e->ctx, text, n, "<input>");
}

/* ---------- Documents that are still text ---------- */

typedef struct {
    JSValue parsed; /* once somebody asked what's in it */
    size_t len;
    char text[];
} Document;

static Document *document_of(JSContext *ctx, JSValueConst v) { return JS_VALUE_GET_OBJ(v)->u.opaque; }

static int document_parsed(JSContext *ctx, JSValueConst v) {
    Document *d = document_of(ctx, v);
    if (JS_IsUndefined(d->parsed)) {
        JSValue parsed = parse(engine_of(ctx), d->text, d->len);
        if (JS_IsException(parsed)) return -1;
        d->parsed = parsed;
    }
    return 0;
}

/* Turns it into the plain object it stands for. Only where QuickJS doesn't look at it again right after. */
static int document_open(JSContext *ctx, JSValueConst v) {
    JSObject *p = JS_VALUE_GET_OBJ(v);
    if (p->class_id == JS_CLASS_OBJECT) return 0;
    if (document_parsed(ctx, v)) return -1;
    Document *d = p->u.opaque;
    JSObject *q = JS_VALUE_GET_OBJ(d->parsed);
    JSShape *shape = p->shape;
    JSProperty *prop = p->prop;
    p->shape = q->shape, p->prop = q->prop;
    q->shape = shape, q->prop = prop;
    p->class_id = JS_CLASS_OBJECT;
    p->is_exotic = 0;
    p->u.opaque = NULL;
    /* It may have been given another prototype. */
    int extensible = p->extensible;
    p->extensible = 1;
    int bad = shape->proto != p->shape->proto && JS_SetPrototypeInternal(ctx, v, shape->proto ? JS_MKPTR(JS_TAG_OBJECT, shape->proto) : JS_NULL, false) < 0;
    p->extensible = extensible;
    JS_FreeValue(ctx, d->parsed);
    js_free(ctx, d);
    return bad ? -1 : 0;
}

static int document_own(JSContext *ctx, JSPropertyDescriptor *desc, JSValueConst v, JSAtom prop) {
    if (document_parsed(ctx, v)) return -1;
    return JS_GetOwnPropertyInternal(ctx, desc, JS_VALUE_GET_OBJ(document_of(ctx, v)->parsed), prop);
}
static int document_names(JSContext *ctx, JSPropertyEnum **names, uint32_t *n, JSValueConst v) {
    if (document_parsed(ctx, v)) return -1;
    return JS_GetOwnPropertyNames(ctx, names, n, document_of(ctx, v)->parsed, JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK);
}
static int document_has(JSContext *ctx, JSValueConst v, JSAtom prop) { return document_open(ctx, v) ? -1 : JS_HasProperty(ctx, v, prop); }
static JSValue document_get(JSContext *ctx, JSValueConst v, JSAtom prop, JSValueConst receiver) {
    return document_open(ctx, v) ? JS_EXCEPTION : JS_GetPropertyInternal(ctx, v, prop, receiver, false);
}
static int document_set(JSContext *ctx, JSValueConst v, JSAtom prop, JSValueConst value, JSValueConst receiver, int flags) {
    return document_open(ctx, v) ? -1 : JS_SetPropertyInternal2(ctx, v, prop, js_dup(value), receiver, flags);
}
static int document_delete(JSContext *ctx, JSValueConst v, JSAtom prop) { return document_open(ctx, v) ? -1 : JS_DeleteProperty(ctx, v, prop, 0); }
static int document_define(JSContext *ctx, JSValueConst v, JSAtom prop, JSValueConst value, JSValueConst getter, JSValueConst setter, int flags) {
    return document_open(ctx, v) ? -1 : JS_DefineProperty(ctx, v, prop, value, getter, setter, flags);
}
static void document_free(JSRuntime *rt, JSValueConst v) {
    Document *d = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!d) return;
    JS_FreeValueRT(rt, d->parsed);
    js_free_rt(rt, d);
}
static void document_mark(JSRuntime *rt, JSValueConst v, JS_MarkFunc *mark) {
    Document *d = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (d) JS_MarkValue(rt, d->parsed, mark);
}

static JSClassExoticMethods document_methods = {
    .get_own_property = document_own, .get_own_property_names = document_names, .delete_property = document_delete,
    .define_own_property = document_define, .has_property = document_has, .get_property = document_get, .set_property = document_set,
};
static const JSClassDef document_class = {"Object", .finalizer = document_free, .gc_mark = document_mark, .exotic = &document_methods};

/* ---------- Writing JSON ---------- */

static int has_to_json(JSObject *p) {
    JSProperty *pr;
    return find_own_property(&pr, p, JS_ATOM_toJSON) != NULL;
}

/* Returns 0 for anything out of the ordinary, which QuickJS's own writer then takes care of. */
static int write_value(ObEngine *e, Text *t, JSValueConst v, int depth) {
    switch (JS_VALUE_GET_NORM_TAG(v)) {
    case JS_TAG_INT: text_int(t, JS_VALUE_GET_INT(v)); return 1;
    case JS_TAG_FLOAT64: text_double(t, JS_VALUE_GET_FLOAT64(v)); return 1;
    case JS_TAG_BOOL:
        if (JS_VALUE_GET_BOOL(v)) text_add(t, "true", 4);
        else text_add(t, "false", 5);
        return 1;
    case JS_TAG_NULL: text_add(t, "null", 4); return 1;
    case JS_TAG_STRING: text_quoted(t, JS_VALUE_GET_STRING(v)); return 1;
    case JS_TAG_STRING_ROPE: {
        JSValue s = js_linearize_string_rope(e->ctx, v);
        if (JS_IsException(s)) {
            JS_FreeValue(e->ctx, JS_GetException(e->ctx));
            return 0;
        }
        text_quoted(t, JS_VALUE_GET_STRING(s));
        JS_FreeValue(e->ctx, s);
        return 1;
    }
    case JS_TAG_OBJECT: break;
    default: return 0;
    }
    JSObject *p = JS_VALUE_GET_OBJ(v);
    if (depth == DEPTH) return 0; /* it may be a circle */
    if (p->class_id == e->document) {
        Document *d = p->u.opaque;
        /* Somebody who looked inside may have changed something further down. */
        if (p->shape != e->document_shape) return 0;
        if (!JS_IsUndefined(d->parsed)) return write_value(e, t, d->parsed, depth);
        text_add(t, d->text, d->len);
        return 1;
    }
    if (p->class_id == JS_CLASS_ARRAY) {
        if (!p->fast_array || p->shape != e->ctx->array_shape || JS_VALUE_GET_TAG(p->prop[0].u.value) != JS_TAG_INT ||
            JS_VALUE_GET_INT(p->prop[0].u.value) != p->u.array.count)
            return 0;
        text_byte(t, '[');
        for (uint32_t i = 0; i < p->u.array.count; i++) {
            if (i) text_byte(t, ',');
            JSValueConst x = p->u.array.u.values[i];
            if (JS_IsUndefined(x)) text_add(t, "null", 4);
            else if (!write_value(e, t, x, depth + 1)) return 0;
        }
        text_byte(t, ']');
        return 1;
    }
    JSShape *sh = p->shape;
    if (p->class_id != JS_CLASS_OBJECT || p->is_exotic || (sh->proto && sh->proto != JS_VALUE_GET_OBJ(e->ctx->class_proto[JS_CLASS_OBJECT]))) return 0;
    JSShapeProperty *names = get_shape_prop(sh);
    text_byte(t, '{');
    int first = 1;
    for (int i = 0; i < sh->prop_count; i++) {
        JSAtom atom = names[i].atom;
        if (atom == JS_ATOM_NULL) continue;
        /* Names that are numbers come first, whenever they were added. */
        if (__JS_AtomIsTaggedInt(atom) || atom == JS_ATOM_toJSON || (names[i].flags & JS_PROP_TMASK)) return 0;
        if (!(names[i].flags & JS_PROP_ENUMERABLE)) continue;
        JSString *name = e->rt->atom_array[atom];
        if (name->atom_type != JS_ATOM_TYPE_STRING) continue; /* a symbol */
        if (name->len && !name->is_wide_char && str8(name)[0] >= '0' && str8(name)[0] <= '9') return 0;
        JSValueConst x = p->prop[i].u.value;
        if (JS_IsUndefined(x)) continue;
        if (!first) text_byte(t, ',');
        first = 0;
        text_quoted(t, name);
        text_byte(t, ':');
        if (!write_value(e, t, x, depth + 1)) return 0;
    }
    text_byte(t, '}');
    return 1;
}

/* Appends `v` as JSON.stringify(v) gives it. Returns 0 if that's undefined, -1 if it throws. */
static int write_json(ObEngine *e, Text *t, JSValueConst v) {
    JSContext *ctx = e->ctx;
    size_t start = t->len;
    if (JS_IsUndefined(v)) return 0;
    if (!has_to_json(JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_OBJECT])) && !has_to_json(JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_ARRAY])) && write_value(e, t, v, 0))
        return 1;
    t->len = start;
    JSValue s = JS_JSONStringify(ctx, v, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(s)) return -1;
    if (JS_IsUndefined(s)) return 0;
    size_t n;
    const char *c = JS_ToCStringLen(ctx, &n, s);
    JS_FreeValue(ctx, s);
    if (!c) return -1;
    text_add(t, c, n);
    JS_FreeCString(ctx, c);
    return 1;
}

#define NATIVE(name) static JSValue native_##name(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)

/* ---------- SQLite ---------- */

/* The bytes of a typed array. Never NULL unless it isn't one. */
static uint8_t *bytes_of(JSContext *ctx, JSValueConst v, size_t *len) {
    static uint8_t none[1];
    size_t offset, each, size;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, v, &offset, len, &each);
    if (JS_IsException(buffer)) return NULL;
    uint8_t *at = JS_GetArrayBuffer(ctx, &size, buffer);
    JS_FreeValue(ctx, buffer);
    return at ? at + offset : none;
}

static JSValue sql_failed(ObEngine *e, sqlite3 *db) {
    JS_ThrowPlainError(e->ctx, "%s", sqlite3_errmsg(db));
    JSValue err = JS_GetException(e->ctx);
    if (JS_IsObject(err) && !JS_IsUncatchableError(err)) JS_DefinePropertyValueStr(e->ctx, err, "name", JS_NewString(e->ctx, "SQLiteError"), JS_PROP_C_W_E); /* as Bun's */
    JS_Throw(e->ctx, err);
    if (sqlite3_errcode(db) == SQLITE_FULL) {
        JSValue err = JS_GetException(e->ctx);
        JS_SetPropertyStr(e->ctx, err, "code", JS_NewString(e->ctx, "SQLITE_FULL"));
        JS_Throw(e->ctx, err);
    }
    if (db == e->db && sqlite3_get_autocommit(db)) {
        /* Not only the statement: there's no transaction now. */
        JSValue err = JS_GetException(e->ctx);
        JS_SetPropertyStr(e->ctx, err, "undone", JS_TRUE);
        JS_Throw(e->ctx, err);
    }
    return JS_EXCEPTION;
}

static void statement_end(ObEngine *e, Statement *st) {
    sqlite3_finalize(st->s);
    js_free_shape_null(e->rt, st->shape);
    memset(st, 0, sizeof *st);
}

static int statement_start(ObEngine *e, sqlite3 *db, Statement *st, JSValueConst sql) {
    JSContext *ctx = e->ctx;
    statement_end(e, st);
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, sql);
    if (!text) return -1;
    int bad = sqlite3_prepare_v3(db, text, (int)n, SQLITE_PREPARE_PERSISTENT, &st->s, NULL);
    st->commits = n == 6 && !memcmp(text, "COMMIT", 6);
    JS_FreeCString(ctx, text);
    if (bad) {
        sql_failed(e, db);
        return -1;
    }
    st->columns = sqlite3_column_count(st->s);
    st->id = st->ct = st->doc = -1;
    if (!st->columns) return 0;
    if (st->columns > MAX_COLUMNS) {
        JS_ThrowPlainError(ctx, "Too many columns.");
        return -1;
    }
    JSValue row = JS_NewObject(ctx);
    if (JS_IsException(row)) return -1;
    for (int i = 0; i < st->columns; i++) {
        const char *name = sqlite3_column_name(st->s, i);
        if (!strcmp(name, "id")) st->id = i;
        if (!strcmp(name, "ct")) st->ct = i;
        if (!strcmp(name, "doc")) st->doc = i;
        JS_DefinePropertyValueStr(ctx, row, name, JS_NULL, JS_PROP_C_W_E);
    }
    JSShape *sh = JS_VALUE_GET_OBJ(row)->shape;
    int fine = sh->is_hashed && sh->prop_count == st->columns;
    if (fine) st->shape = js_dup_shape(sh);
    JS_FreeValue(ctx, row);
    if (!fine) JS_ThrowPlainError(ctx, "Two columns have the same name.");
    return fine ? 0 : -1;
}

/* Returns whether it threw. */
static int bind_value(ObEngine *e, sqlite3_stmt *s, int at, JSValueConst v) {
    JSContext *ctx = e->ctx;
    int bad = 0;
    switch (JS_VALUE_GET_NORM_TAG(v)) {
    case JS_TAG_UNDEFINED:
    case JS_TAG_NULL: bad = sqlite3_bind_null(s, at); break;
    case JS_TAG_BOOL:
    case JS_TAG_INT: bad = sqlite3_bind_int64(s, at, JS_VALUE_GET_INT(v)); break;
    case JS_TAG_FLOAT64: {
        /* Whole numbers go in as such, as bun:sqlite does. */
        double d = JS_VALUE_GET_FLOAT64(v);
        if (d == floor(d) && fabs(d) < 9e18) bad = sqlite3_bind_int64(s, at, (int64_t)d);
        else if (isnan(d)) bad = sqlite3_bind_null(s, at);
        else bad = sqlite3_bind_double(s, at, d);
        break;
    }
    case JS_TAG_STRING:
    case JS_TAG_STRING_ROPE: {
        size_t len;
        const char *text = JS_ToCStringLen(ctx, &len, v);
        if (!text) return -1;
        bad = sqlite3_bind_text(s, at, text, (int)len, SQLITE_TRANSIENT);
        JS_FreeCString(ctx, text);
        break;
    }
    case JS_TAG_SHORT_BIG_INT:
    case JS_TAG_BIG_INT: {
        int64_t n;
        if (JS_ToBigInt64(ctx, &n, v)) return -1;
        bad = sqlite3_bind_int64(s, at, n);
        break;
    }
    default: {
        size_t len;
        const uint8_t *bytes = JS_GetTypedArrayType(v) >= 0 ? bytes_of(ctx, v, &len) : NULL;
        if (!bytes) {
            JS_ThrowTypeError(ctx, "A value of this kind can't go into a query.");
            return -1;
        }
        bad = sqlite3_bind_blob(s, at, bytes, (int)len, SQLITE_TRANSIENT);
    }
    }
    if (bad) sql_failed(e, sqlite3_db_handle(s));
    return bad ? -1 : 0;
}
static int statement_bind(ObEngine *e, Statement *st, JSValueConst params) {
    JSContext *ctx = e->ctx;
    int64_t n;
    if (JS_GetLength(ctx, params, &n)) return -1;
    for (int64_t i = 0; i < n; i++) {
        JSValue v = JS_GetPropertyInt64(ctx, params, i);
        int bad = bind_value(e, st->s, (int)i + 1, v);
        JS_FreeValue(ctx, v);
        if (bad) return -1;
    }
    return 0;
}

static JSValue column_text(ObEngine *e, sqlite3_stmt *s, int i) {
    const char *text = (const char *)sqlite3_column_text(s, i);
    int n = sqlite3_column_bytes(s, i);
    for (int k = 0; k < n; k++)
        if ((unsigned char)text[k] >= 0x80) return JS_NewStringLen(e->ctx, text, n);
    return js_new_string8_len(e->ctx, text, n);
}

static JSValue document_from(ObEngine *e, const Text *t) {
    JSContext *ctx = e->ctx;
    Document *d = js_malloc(ctx, sizeof *d + t->len + 1);
    if (!d) return JS_EXCEPTION;
    d->parsed = JS_UNDEFINED;
    d->len = t->len;
    memcpy(d->text, t->at, t->len);
    d->text[d->len] = 0;
    JSValue v = JS_NewObjectFromShape(ctx, js_dup_shape(e->document_shape), e->document, NULL);
    if (JS_IsException(v)) js_free(ctx, d);
    else JS_VALUE_GET_OBJ(v)->u.opaque = d;
    return v;
}

/* A stored document, with its id and creation time in front, as onebase hands it out. */
static JSValue whole_document(ObEngine *e, const uint8_t *id, size_t id_len, double ct, const char *json, size_t n) {
    JSContext *ctx = e->ctx;
    if (n < 2 || json[0] != '{') return parse(e, json, n);
    Text *t = &e->spare;
    text_clear(t);
    text_add(t, "{\"_id\":", 7);
    text_quoted8(t, id, id_len);
    text_add(t, ",\"_creationTime\":", 17);
    text_double(t, ct);
    if (json[1] != '}') text_byte(t, ',');
    Document *d = js_malloc(ctx, sizeof *d + t->len + n);
    if (!d) return JS_EXCEPTION;
    d->parsed = JS_UNDEFINED;
    d->len = t->len + n - 1;
    memcpy(d->text, t->at, t->len);
    memcpy(d->text + t->len, json + 1, n - 1);
    d->text[d->len] = 0;
    if (n > 2 && json[2] >= '0' && json[2] <= '9') {
        /* A name that's a number comes before the others in an object, so the text isn't in the right order. */
        JSValue v = parse(e, d->text, d->len);
        js_free(ctx, d);
        return v;
    }
    JSValue v = JS_NewObjectFromShape(ctx, js_dup_shape(e->document_shape), e->document, NULL);
    if (JS_IsException(v)) {
        js_free(ctx, d);
        return v;
    }
    JS_VALUE_GET_OBJ(v)->u.opaque = d;
    return v;
}
static JSValue column_document(ObEngine *e, Statement *st) {
    const char *json = (const char *)sqlite3_column_text(st->s, st->doc);
    size_t n = sqlite3_column_bytes(st->s, st->doc);
    if (!json) return JS_NULL;
    if (st->id < 0 || st->ct < 0) return parse(e, json, n);
    return whole_document(e, sqlite3_column_text(st->s, st->id), sqlite3_column_bytes(st->s, st->id), sqlite3_column_double(st->s, st->ct), json, n);
}

/* `before`: the row before, or undefined. */
static JSValue statement_row(ObEngine *e, Statement *st, JSValueConst before) {
    JSContext *ctx = e->ctx;
    JSProperty props[MAX_COLUMNS];
    for (int i = 0; i < st->columns; i++) {
        JSValue v;
        if (i == st->doc) {
            v = column_document(e, st);
        } else {
            switch (sqlite3_column_type(st->s, i)) {
            case SQLITE_INTEGER: v = JS_NewInt64(ctx, sqlite3_column_int64(st->s, i)); break;
            case SQLITE_FLOAT: v = js_number(sqlite3_column_double(st->s, i)); break;
            case SQLITE_TEXT: {
                /* Sort keys are often the same as in the row before, or as the id. */
                JSValue same = JS_IsUndefined(before) ? JS_UNDEFINED : JS_VALUE_GET_OBJ(before)->prop[i].u.value;
                const char *text = (const char *)sqlite3_column_text(st->s, i);
                uint32_t n = sqlite3_column_bytes(st->s, i);
                if (JS_VALUE_GET_TAG(same) == JS_TAG_STRING) {
                    JSString *p = JS_VALUE_GET_STRING(same);
                    if (!p->is_wide_char && p->len == n && !memcmp(str8(p), text, n)) {
                        v = js_dup(same);
                        break;
                    }
                }
                v = column_text(e, st->s, i);
                break;
            }
            default: v = JS_NULL;
            }
        }
        props[i].u.value = v;
        if (JS_IsException(v)) {
            while (i--) JS_FreeValue(ctx, props[i].u.value);
            return v;
        }
    }
    return JS_NewObjectFromShape(ctx, js_dup_shape(st->shape), JS_CLASS_OBJECT, props);
}

static int statement_late(void *opaque) { return is_late(opaque); }

/* sql(kind, number, sql | null, params): kinds and numbers as in runtime.ts. */
static JSValue native_sql(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    int32_t kind, number;
    if (JS_ToInt32(ctx, &kind, argv[0]) || JS_ToInt32(ctx, &number, argv[1])) return JS_EXCEPTION;
    sqlite3 *db = kind & 4 ? e->reader : e->db;
    kind &= 3;
    if (number < 0 || number >= MAX_STATEMENTS || !db) return JS_ThrowPlainError(ctx, "Unknown statement.");
    Statement *st = &e->statements[number];
    if (JS_IsString(argv[2]) && statement_start(e, db, st, argv[2])) {
        statement_end(e, st);
        return JS_EXCEPTION;
    }
    if (!st->s) return JS_ThrowPlainError(ctx, "Unknown statement.");

    JSValue result = JS_EXCEPTION;
    int mark = e->used, got = SQLITE_DONE;
    if (statement_bind(e, st, argv[3])) goto end;
    /* A write that's interrupted would undo the whole transaction, with other calls' writes in it. */
    if (e->deadline && sqlite3_stmt_readonly(st->s)) sqlite3_progress_handler(db, 10000, statement_late, e);
    if (st->commits) ob_wal_gather(1);
    while ((got = sqlite3_step(st->s)) == SQLITE_ROW) {
        if (kind == 0) continue;
        JSValue row = statement_row(e, st, e->used > mark ? e->stack[e->used - 1] : JS_UNDEFINED);
        if (JS_IsException(row)) goto end;
        push(e, row);
        if (kind == 1) {
            got = SQLITE_DONE;
            break;
        }
    }
    if (st->commits) ob_wal_gather(0);
    if (got != SQLITE_DONE) {
        sql_failed(e, db);
        goto end;
    }
    if (kind == 0) {
        result = js_int32(sqlite3_changes(db));
    } else {
        int n = e->used - mark;
        e->used = mark;
        result = JS_NewArrayFrom(ctx, n, n ? e->stack + mark : NULL);
    }
end:
    pop_to(e, mark);
    if (e->deadline) sqlite3_progress_handler(db, 0, NULL, NULL);
    sqlite3_reset(st->s);
    sqlite3_clear_bindings(st->s);
    return result;
}

/* What ctx.db.get() and the writes run. These are always prepared: the first for each connection. */
static const char *const own_sql[] = {
    "SELECT id, tbl, ct, doc FROM documents WHERE id = ?", "INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?)",
    "UPDATE documents SET doc = ? WHERE id = ?", "DELETE FROM documents WHERE id = ?",
    NULL, /* the first for the reader */
    /* For call.c, which writes what it has just read: this way it's looked for once. The id too, as the row may be another's by then. */
    "SELECT id, tbl, ct, doc, rowid FROM documents WHERE id = ?", "UPDATE documents SET doc = ? WHERE rowid = ? AND id = ?",
    NULL, /* the same, when no index changes by it */
    "SELECT id, tbl, ct, doc FROM documents WHERE id = ?", /* call.c's for the reader */
    "BEGIN", "COMMIT", /* of ob_js_together */
    "INSERT INTO _scheduled (id, fn, run_at, args, state) VALUES (?, ?, ?, ?, 'pending')",
    "SELECT 1 FROM _storage WHERE id = ?", "SELECT 1 FROM _storage WHERE id = ?", /* the second for the reader */
};
static Statement *own_statement(ObEngine *e, int which, int committed) {
    Statement *st = &e->own[committed && which < 4 ? 4 : which];
    if (st->s) return st;
    JSValue sql = JS_NewString(e->ctx, own_sql[which]);
    int bad = JS_IsException(sql) || statement_start(e, committed ? e->reader : e->db, st, sql);
    JS_FreeValue(e->ctx, sql);
    return bad ? statement_end(e, st), NULL : st;
}

/* row(on, id): a document's row, or null. `on`: 0, or 4 for what has been committed. undefined: it has to be read the usual way, which
   says what's wrong. */
NATIVE(row) {
    ObEngine *e = engine_of(ctx);
    int committed = JS_VALUE_GET_INT(argv[0]) >> 2;
    Statement *st = own_statement(e, 0, committed);
    JSValue row = JS_UNDEFINED;
    if (st && !bind_value(e, st->s, 1, argv[1])) {
        int got = sqlite3_step(st->s);
        row = got == SQLITE_ROW ? statement_row(e, st, JS_UNDEFINED) : got == SQLITE_DONE ? JS_NULL : JS_UNDEFINED;
    }
    if (JS_IsUndefined(row) && JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
    if (st) sqlite3_reset(st->s), sqlite3_clear_bindings(st->s);
    return row;
}

/* put(which, params): one of the statements that write. */
NATIVE(put) {
    ObEngine *e = engine_of(ctx);
    Statement *st = own_statement(e, JS_VALUE_GET_INT(argv[0]), 0);
    if (!st) return JS_EXCEPTION;
    int bad = statement_bind(e, st, argv[1]);
    if (!bad && sqlite3_step(st->s) != SQLITE_DONE) sql_failed(e, e->db), bad = 1;
    sqlite3_reset(st->s);
    sqlite3_clear_bindings(st->s);
    return bad ? JS_EXCEPTION : JS_UNDEFINED;
}

/* ---------- What Postgres answers ---------- */

/* Adds JSON as Postgres writes it to a text, without the spaces after commas and colons. Returns where it ends, or NULL if it
   doesn't. `differs`: JavaScript would write it in another way. */
static const uint8_t *add_compact(Text *t, const uint8_t *s, const uint8_t *end, int *differs) {
    const uint8_t *from = s;
    for (int depth = 0; s < end;) {
        int c = *s;
        if (c == '"') {
            const uint8_t *text = ++s;
            for (;; s++) {
                while (end - s >= 8 && plain8(s)) s += 8;
                while (s < end && *s != '"' && *s != '\\') s++;
                if (s >= end) return NULL;
                if (*s == '"') break;
                if (++s >= end) return NULL;
            }
            s++;
            /* Names that are numbers come first in an object. */
            if (s < end && *s == ':' && *text >= '0' && *text <= '9') *differs = 1;
        } else if (c == ' ') {
            text_add(t, (const char *)from, s - from);
            from = ++s;
            continue;
        } else if (c == '{' || c == '[') {
            depth++, s++;
            continue;
        } else if (c == '}' || c == ']') {
            depth--, s++;
        } else if (c == ',' || c == ':') {
            s++;
            continue;
        } else {
            const uint8_t *word = s;
            int point = 0;
            while (s < end && *s != ',' && *s != '}' && *s != ']' && *s != ' ') point |= *s++ == '.';
            /* A number that's very large, very small, or not written as short as it can be. */
            size_t n = s - word;
            if (n > (point ? 18 : 15) || (point && s[-1] == '0') || (n > 8 && !memcmp(word + (*word == '-'), "0.00000", 7))) *differs = 1;
        }
        if (depth <= 0) return text_add(t, (const char *)from, s - from), depth < 0 ? NULL : s;
    }
    return NULL;
}

static int expect(ObEngine *e, const char *text) {
    size_t n = strlen(text);
    if ((size_t)(e->end - e->p) < n || memcmp(e->p, text, n)) return 0;
    e->p += n;
    return 1;
}

/* A column of an answer. `at` and `len`: the text of its last value, which is often the same in the next row, or in another
   column of the same one. */
typedef struct {
    const uint8_t *name, *at;
    size_t name_len, len;
    JSAtom atom;
} Seen;

/* The next value, if it's the same as `seen`. */
static int is_same(ObEngine *e, const Seen *seen) {
    if (!seen->len || (size_t)(e->end - e->p) <= seen->len || memcmp(e->p, seen->at, seen->len)) return 0;
    int after = e->p[seen->len];
    return after == ',' || after == '}';
}

/* {"rows":[{"id":"a","ct":5,"doc":{...}}],"count":1}, exactly as postgres.blood and postgres.c write it. The document in a row with
   an id and a creation time gets these and stays text, as from SQLite. */
static JSValue parse_answer(ObEngine *e, const char *text, size_t len) {
    JSContext *ctx = e->ctx;
    e->p = (const uint8_t *)text;
    e->end = e->p + len;
    e->depth = 0;
    int mark = e->used, columns = 0, id = -1, ct = -1, doc = -1;
    Seen seen[MAX_COLUMNS];
    JSShape *shape = NULL;
    JSValue count = JS_UNDEFINED, rows, out;
    if (!expect(e, "{\"rows\":[")) goto wrong;
    for (int row = 0; e->p < e->end && *e->p != ']'; row++) {
        int first = e->used;
        if ((row && *e->p++ != ',') || e->p >= e->end || *e->p++ != '{') goto wrong;
        for (int i = 0; row ? i < columns : e->p < e->end && *e->p != '}'; i++) {
            Seen *s = &seen[i];
            if (i && (e->p >= e->end || *e->p++ != ',')) goto wrong;
            if (row) {
                if ((size_t)(e->end - e->p) <= s->name_len || memcmp(e->p, s->name, s->name_len)) goto wrong;
                e->p += s->name_len;
            } else {
                if (i == MAX_COLUMNS || *e->p != '"') goto wrong;
                *s = (Seen){.name = e->p++};
                while (e->p < e->end && *e->p != '"' && *e->p != '\\') e->p++;
                size_t n = e->p - s->name - 1;
                if (!expect(e, "\":")) goto wrong;
                s->name_len = e->p - s->name;
                s->atom = key_atom(e, s->name + 1, n);
                if (s->atom == JS_ATOM_NULL) goto wrong;
                columns++;
                if (n == 2 && !memcmp(s->name + 1, "id", 2)) id = i;
                else if (n == 2 && !memcmp(s->name + 1, "ct", 2)) ct = i;
                else if (n == 3 && !memcmp(s->name + 1, "doc", 3)) doc = i;
            }
            JSValue v;
            const uint8_t *at = e->p;
            if (i == doc && id >= 0 && ct >= 0 && id < i && ct < i && e->p < e->end && *e->p == '{' && *seen[id].at == '"' && JS_IsNumber(e->stack[first + ct])) {
                Text *t = &e->spare;
                int differs = 0;
                double created;
                JS_ToFloat64(ctx, &created, e->stack[first + ct]);
                text_clear(t);
                text_add(t, "{\"_id\":", 7);
                text_add(t, (const char *)seen[id].at, seen[id].len);
                text_add(t, ",\"_creationTime\":", 17);
                text_double(t, created);
                if (e->p + 1 < e->end && e->p[1] != '}') text_byte(t, ',');
                size_t brace = t->len;
                const uint8_t *next = add_compact(t, e->p, e->end, &differs);
                if (!next) goto wrong;
                memmove(t->at + brace, t->at + brace + 1, --t->len - brace); /* its own opening brace */
                if (differs) {
                    text_byte(t, 0);
                    const uint8_t *end = e->end;
                    v = parse(e, t->at, t->len - 1);
                    e->end = end;
                } else {
                    v = document_from(e, t);
                }
                e->p = next;
            } else {
                Seen *same = row && is_same(e, s) ? s : id >= 0 && id < i && is_same(e, &seen[id]) ? &seen[id] : ct >= 0 && ct < i && is_same(e, &seen[ct]) ? &seen[ct] : NULL;
                if (same) {
                    /* What's in this row yet, or in the one before. */
                    int column = same - seen;
                    v = js_dup(column < i ? e->stack[first + column] : JS_VALUE_GET_OBJ(e->stack[first - 1])->prop[column].u.value);
                    e->p += same->len;
                } else {
                    v = parse_value(e);
                }
                s->at = at, s->len = e->p - at;
            }
            if (JS_IsException(v)) goto wrong;
            push(e, v);
        }
        if (e->p >= e->end || *e->p++ != '}') goto wrong;
        JSValue made;
        if (row) {
            e->used = first;
            made = JS_NewObjectFromShape(ctx, js_dup_shape(shape), JS_CLASS_OBJECT, (JSProperty *)&e->stack[first]);
        } else {
            made = JS_NewObject(ctx);
            if (JS_IsException(made)) goto wrong;
            for (int i = 0; i < columns; i++) JS_DefinePropertyValue(ctx, made, seen[i].atom, e->stack[first + i], JS_PROP_C_W_E);
            e->used = first;
            shape = js_dup_shape(JS_VALUE_GET_OBJ(made)->shape);
            if (shape->prop_count != columns) {
                /* A name came twice. */
                JS_FreeValue(ctx, made);
                goto wrong;
            }
        }
        if (JS_IsException(made)) goto wrong;
        push(e, made);
    }
    if (!expect(e, "],\"count\":") || JS_IsException(count = parse_number(e)) || !expect(e, "}") || e->p != e->end) goto wrong;
    int n = e->used - mark;
    e->used = mark;
    rows = JS_NewArrayFrom(ctx, n, n ? e->stack + mark : NULL);
    if (JS_IsException(rows)) goto wrong;
    out = rows;
    if (JS_DefinePropertyValueStr(ctx, out, "count", count, JS_PROP_C_W_E) < 0) JS_FreeValue(ctx, out), out = JS_EXCEPTION;
    goto end;
wrong:
    JS_FreeValue(ctx, count);
    pop_to(e, mark);
    out = JS_HasException(ctx) ? JS_EXCEPTION : JS_ThrowPlainError(ctx, "The database's answer can't be read.");
end:
    js_free_shape_null(e->rt, shape);
    for (int i = 0; i < columns; i++) JS_FreeAtom(ctx, seen[i].atom);
    return out;
}

/* documents(rows): the document in each row `native_sql` returned. */
static JSValue native_documents(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    if (JS_GetClassID(argv[0]) != JS_CLASS_ARRAY || !JS_VALUE_GET_OBJ(argv[0])->fast_array) return JS_ThrowTypeError(ctx, "not rows");
    JSObject *rows = JS_VALUE_GET_OBJ(argv[0]);
    int mark = e->used;
    for (uint32_t i = 0; i < rows->u.array.count; i++) push(e, JS_GetPropertyStr(ctx, rows->u.array.u.values[i], "doc"));
    int n = e->used - mark;
    e->used = mark;
    return JS_NewArrayFrom(ctx, n, e->stack + mark);
}

/* ---------- What else the script gets ---------- */

/* Two lengths and a line end, which come before each message. */
#define HEAD 22

/* emit(about, value): a message to the server: `about`, which is JSON already, and then a value, which goes as
   it is if it's bytes and as JSON if not. */
NATIVE(emit) {
    ObEngine *e = engine_of(ctx);
    size_t n, start = e->out.len;
    const char *about = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!about) return JS_EXCEPTION;
    text_add(&e->out, "                      ", HEAD);
    text_add(&e->out, about, n);
    JS_FreeCString(ctx, about);
    size_t from = e->out.len;
    if (JS_IsObject(argv[1]) && JS_GetTypedArrayType(argv[1]) >= 0) {
        size_t len;
        const uint8_t *bytes = bytes_of(ctx, argv[1], &len);
        if (!bytes) goto undo;
        text_add(&e->out, (const char *)bytes, len);
    } else {
        int r = write_json(e, &e->out, argv[1]);
        if (r < 0) goto undo;
        if (!r) text_add(&e->out, "null", 4);
    }
    char head[HEAD + 1];
    snprintf(head, sizeof head, "%010zu %010zu\n", n, e->out.len - from);
    memcpy(e->out.at + start, head, HEAD);
    return JS_UNDEFINED;
undo:
    e->out.len = start;
    return JS_EXCEPTION;
}

/* ---------- What a function was called with stays with it ---------- */

/* Gives the jobs added since last time the context they were added in. */
static void contexts_keep(ObEngine *e) {
    struct list_head *head = &e->rt->job_list, *el;
    int new = 0;
    for (el = head->prev; el != head && el != e->newest_job; el = el->prev) new++;
    if (!new) return;
    e->newest_job = head->prev;
    if (e->contexts_first && e->contexts_first == e->contexts_used) e->contexts_first = e->contexts_used = 0;
    if (e->contexts_used + new > e->contexts_room) {
        int waiting = e->contexts_used - e->contexts_first;
        if (waiting) memmove(e->contexts, e->contexts + e->contexts_first, waiting * sizeof(JSValue));
        e->contexts_first = 0, e->contexts_used = waiting;
        if (waiting + new > e->contexts_room / 2) {
            e->contexts_room = (waiting + new) * 2 + 64;
            if (!(e->contexts = realloc(e->contexts, e->contexts_room * sizeof(JSValue)))) abort();
        }
    }
    while (new--) e->contexts[e->contexts_used++] = js_dup(e->context);
}

/* context(), context(value): what AsyncLocalStorage holds. */
NATIVE(context) {
    ObEngine *e = engine_of(ctx);
    if (!argc) return context_out(e, e->context);
    contexts_keep(e);
    JSValue old = context_out(e, e->context);
    JS_FreeValue(ctx, e->context);
    e->context = js_dup(argv[0]);
    return old;
}

/* Runs everything that promises are waiting for. Returns whether something failed. */
static int run_jobs(ObEngine *e) {
    JSContext *of;
    int r = 1;
    contexts_keep(e);
    while (!list_empty(&e->rt->job_list)) {
        JSValue old = e->context;
        if (e->newest_job == e->rt->job_list.next) e->newest_job = NULL;
        e->context = e->contexts[e->contexts_first++];
        JS_FreeValue(e->ctx, old);
        r = JS_ExecutePendingJob(e->rt, &of);
        contexts_keep(e);
        if (r < 0 || e->late || e->full) return 1;
    }
    return 0;
}
static void drop_jobs(ObEngine *e) {
    struct list_head *el, *next;
    contexts_keep(e);
    list_for_each_safe(el, next, &e->rt->job_list) {
        JSJobEntry *job = list_entry(el, JSJobEntry, link);
        for (int i = 0; i < job->argc; i++) JS_FreeValue(e->ctx, job->argv[i]);
        js_free_rt(e->rt, job);
    }
    init_list_head(&e->rt->job_list);
    while (e->contexts_first < e->contexts_used) JS_FreeValue(e->ctx, e->contexts[e->contexts_first++]);
    e->newest_job = NULL;
}

/* ---------- Errors nobody handled ---------- */

/* Called when a promise fails that nobody waits for, and again if somebody does later. */
static void track_rejection(JSContext *ctx, JSValueConst promise, JSValueConst reason, bool handled, void *opaque) {
    ObEngine *e = opaque;
    if (!handled) {
        if (e->strays_used == e->strays_room) {
            e->strays_room = e->strays_room * 2 + 16;
            if (!(e->strays = realloc(e->strays, e->strays_room * sizeof *e->strays))) abort();
        }
        e->strays[e->strays_used++] = (Stray){js_dup(promise), js_dup(reason), js_dup(e->context)};
        return;
    }
    for (int i = e->strays_used; i-- > 0;) {
        Stray s = e->strays[i];
        if (JS_VALUE_GET_PTR(s.promise) != JS_VALUE_GET_PTR(promise)) continue;
        memmove(e->strays + i, e->strays + i + 1, (--e->strays_used - i) * sizeof s);
        JS_FreeValue(ctx, s.promise), JS_FreeValue(ctx, s.reason), JS_FreeValue(ctx, s.context);
        return;
    }
}
static void drop_strays(ObEngine *e) {
    while (e->strays_used) {
        Stray s = e->strays[--e->strays_used];
        JS_FreeValue(e->ctx, s.promise), JS_FreeValue(e->ctx, s.reason), JS_FreeValue(e->ctx, s.context);
    }
}
/* strays(): all of them, each an error and what AsyncLocalStorage held. undefined if there are none. */
NATIVE(strays) {
    ObEngine *e = engine_of(ctx);
    if (!e->strays_used) return JS_UNDEFINED;
    JSValue list = JS_NewArray(ctx);
    for (int i = 0, n = 0; i < e->strays_used; i++) {
        if (JS_SetPropertyUint32(ctx, list, n++, js_dup(e->strays[i].reason)) < 0 || JS_SetPropertyUint32(ctx, list, n++, context_out(e, e->strays[i].context)) < 0) {
            JS_FreeValue(ctx, list);
            list = JS_EXCEPTION;
            break;
        }
    }
    drop_strays(e);
    return list;
}

/* wakeAt(ms): when the next timer is due. */
NATIVE(wake_at) { return JS_ToFloat64(ctx, &engine_of(ctx)->wake_at, argv[0]) ? JS_EXCEPTION : JS_UNDEFINED; }

static double clock_ms(clockid_t which) {
    struct timespec t;
    clock_gettime(which, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
/* now(): ms since some moment. The clock never goes back. */
NATIVE(now) { return JS_NewFloat64(ctx, clock_ms(CLOCK_MONOTONIC)); }

/* ---------- Bytes and text ---------- */

static JSValue new_bytes(JSContext *ctx, const void *at, size_t n) {
    JSValue buffer = JS_NewArrayBufferCopy(ctx, at ? at : "", n);
    if (JS_IsException(buffer)) return buffer;
    JSValue bytes = JS_NewTypedArray(ctx, 1, vc(&buffer), JS_TYPED_ARRAY_UINT8);
    JS_FreeValue(ctx, buffer);
    return bytes;
}
/* encode(text), decode(bytes) */
NATIVE(encode) {
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!text) return JS_EXCEPTION;
    /* Half of a pair comes as three bytes that aren't UTF-8. The standard wants U+FFFD, which has three as well. */
    JSValue bytes = new_bytes(ctx, text, n);
    JS_FreeCString(ctx, text);
    if (JS_IsException(bytes)) return bytes;
    uint8_t *b = bytes_of(ctx, bytes, &n);
    for (size_t i = 0; i + 2 < n; i++)
        if (b[i] == 0xed && b[i + 1] >= 0xa0) b[i] = 0xef, b[i + 1] = 0xbf, b[i + 2] = 0xbd;
    return bytes;
}
NATIVE(decode) {
    size_t n;
    const uint8_t *b = bytes_of(ctx, argv[0], &n);
    return b ? JS_NewStringLen(ctx, (const char *)b, n) : JS_EXCEPTION;
}

/* ---------- Files ---------- */

static JSValue file_failed(JSContext *ctx, const char *path) {
    JS_ThrowPlainError(ctx, "%s: %s", path, strerror(errno));
    JSValue err = JS_GetException(ctx);
    JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, errno == ENOENT ? "ENOENT" : errno == ENOSPC ? "ENOSPC" : "EIO"));
    return JS_Throw(ctx, err);
}
/* writeFile(path, bytes, mode): all or nothing. */
NATIVE(write_file) {
    size_t n, done = 0;
    char tmp[4096];
    const uint8_t *b = bytes_of(ctx, argv[1], &n);
    const char *path = b ? JS_ToCString(ctx, argv[0]) : NULL;
    if (!path) return JS_EXCEPTION;
    JSValue result = JS_UNDEFINED;
    snprintf(tmp, sizeof tmp, "%s.part", path);
    int mode = 0644;
    if (argc > 2 && JS_ToInt32(ctx, &mode, argv[2])) mode = 0600;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, mode);
    while (fd >= 0 && done < n) {
        ssize_t w = write(fd, b + done, n - done);
        if (w < 0 && errno == EINTR) continue;
        if (w < 0) break;
        done += w;
    }
    if (fd < 0 || done < n || rename(tmp, path)) {
        result = file_failed(ctx, path);
        if (fd >= 0) unlink(tmp);
    }
    if (fd >= 0) close(fd);
    JS_FreeCString(ctx, path);
    return result;
}
/* readFile(path, from, to): all of it, or a part. */
NATIVE(read_file) {
    double from = 0, to = 9e15;
    if ((argc > 1 && JS_ToFloat64(ctx, &from, argv[1])) || (argc > 2 && JS_ToFloat64(ctx, &to, argv[2]))) return JS_EXCEPTION;
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    struct stat st;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    int fine = fd >= 0 && !fstat(fd, &st) && S_ISREG(st.st_mode);
    ssize_t all = fine ? (to < st.st_size ? (ssize_t)to : st.st_size) - (ssize_t)from : 0, n = 0, got = 0;
    char *b = fine ? malloc((all > 0 ? all : 0) + 1) : NULL;
    while (b && n < all && (got = pread(fd, b + n, all - n, (off_t)from + n)) > 0) n += got;
    JSValue result = !b || got < 0 ? file_failed(ctx, path) : new_bytes(ctx, b, n);
    free(b);
    if (fd >= 0) close(fd);
    JS_FreeCString(ctx, path);
    return result;
}
/* file(path, what): what 0, its size, or -1 if there's none; 1, removes it; 2, makes a folder and those above it;
   3, how many bytes the disk has left; 4, and has in all; 5 and 6: what append() has made of it is all of it, or isn't wanted;
   7: a folder where append() may have been cut short. */
NATIVE(file) {
    int what;
    if (JS_ToInt32(ctx, &what, argv[1])) return JS_EXCEPTION;
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    double got = 0;
    struct stat st;
    struct statvfs disk;
    if (what == 0) got = stat(path, &st) || !S_ISREG(st.st_mode) ? -1 : (double)st.st_size;
    else if (what == 1) got = unlink(path) && errno != ENOENT ? -1 : 0;
    else if (what == 2) {
        char *copy = strdup(path);
        for (char *p = copy + 1; *p; p++) {
            if (*p != '/') continue;
            *p = 0, mkdir(copy, 0755), *p = '/';
        }
        got = mkdir(copy, 0755) && errno != EEXIST ? -1 : 0;
        free(copy);
    } else if (what == 7) ob_file_tidy(path);
    else if (what > 4) {
        char tmp[4096];
        snprintf(tmp, sizeof tmp, "%s.part", path);
        got = what == 5 ? rename(tmp, path) : unlink(tmp) && errno != ENOENT ? -1 : 0;
    } else got = statvfs(path, &disk) ? -1 : (double)(what == 3 ? disk.f_bavail : disk.f_blocks) * disk.f_frsize;
    JSValue result = got < 0 && what ? file_failed(ctx, path) : JS_NewFloat64(ctx, got);
    JS_FreeCString(ctx, path);
    return result;
}

/* env(): the environment, as an object. */
NATIVE(env) {
    JSValue all = JS_NewObject(ctx);
    for (char **at = environ; at && *at; at++) {
        char *is = strchr(*at, '=');
        if (!is) continue;
        JSAtom name = JS_NewAtomLen(ctx, *at, is - *at);
        JS_DefinePropertyValue(ctx, all, name, JS_NewString(ctx, is + 1), JS_PROP_C_W_E);
        JS_FreeAtom(ctx, name);
    }
    return all;
}

/* log(line, isError) */
NATIVE(log) {
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!text) return JS_EXCEPTION;
    FILE *to = JS_ToBool(ctx, argv[1]) ? stderr : stdout;
    flockfile(to);
    fwrite(text, 1, n, to), fputc('\n', to), fflush(to);
    funlockfile(to);
    JS_FreeCString(ctx, text);
    return JS_UNDEFINED;
}

/* ---------- What services.c does ---------- */

static JSValue refused(JSContext *ctx, const char *why) { return JS_ThrowPlainError(ctx, "%s", why); }

/* The id something gets outside this engine. Only the first waits for things once it has started. */
static int own_id(JSContext *ctx, int64_t *id, JSValueConst v) {
    ObEngine *e = engine_of(ctx);
    if (JS_ToInt64(ctx, id, v)) return -1;
    if (e->db == e->reader && !e->owner) return refused(ctx, "This engine only answers queries: nothing can be fetched here."), -1;
    *id |= e->owner << OB_OWN;
    return 0;
}

/* fetch(id, method, url, headers, body, redirects): the answer comes from finished(). fetch(id): gives it up. */
NATIVE(fetch) {
    int64_t id;
    if (own_id(ctx, &id, argv[0])) return JS_EXCEPTION;
    if (argc < 6 || JS_IsUndefined(argv[1])) {
        ob_fetch_stop(id);
        return JS_UNDEFINED;
    }
    size_t n = 0;
    const uint8_t *body = JS_IsNull(argv[4]) ? NULL : bytes_of(ctx, argv[4], &n);
    if (!body && !JS_IsNull(argv[4])) return JS_EXCEPTION;
    const char *method = JS_ToCString(ctx, argv[1]), *url = JS_ToCString(ctx, argv[2]), *headers = JS_ToCString(ctx, argv[3]);
    if (method && url && headers) ob_fetch(id, method, url, headers, body, n, JS_ToBool(ctx, argv[5]));
    JS_FreeCString(ctx, method), JS_FreeCString(ctx, url), JS_FreeCString(ctx, headers);
    return method && url && headers ? JS_UNDEFINED : JS_EXCEPTION;
}
/* append(id, path, bytes, first): to what's there of a file that comes in pieces, on another thread. It has its name only once
   `file(path, 5)` says it's whole. */
NATIVE(append) {
    int64_t id;
    size_t n;
    char tmp[4096];
    const uint8_t *b = bytes_of(ctx, argv[2], &n);
    const char *path = b && !own_id(ctx, &id, argv[0]) ? JS_ToCString(ctx, argv[1]) : NULL;
    if (!path) return JS_EXCEPTION;
    snprintf(tmp, sizeof tmp, "%s.part", path);
    JS_FreeCString(ctx, path);
    ob_file_append(id, tmp, b, n, JS_ToBool(ctx, argv[3]));
    return JS_UNDEFINED;
}
/* password(id, bytes, hash): checks it, or without a hash makes one. */
NATIVE(password) {
    int64_t id;
    size_t n;
    const uint8_t *b = bytes_of(ctx, argv[1], &n);
    if (!b || own_id(ctx, &id, argv[0])) return JS_EXCEPTION;
    if (!JS_IsString(argv[2])) return ob_password_hash(id, b, n), JS_UNDEFINED;
    const char *hash = JS_ToCString(ctx, argv[2]);
    if (!hash) return JS_EXCEPTION;
    ob_password_verify(id, b, n, hash);
    JS_FreeCString(ctx, hash);
    return JS_UNDEFINED;
}
/* postgres(id, what, conn, sql, params, seconds): see native.ts and postgres.c. */
NATIVE(postgres) {
    int64_t id, count, owner = engine_of(ctx)->owner;
    int what, conn, seconds;
    if (JS_ToInt64(ctx, &id, argv[0]) || JS_ToInt32(ctx, &what, argv[1]) || JS_ToInt32(ctx, &conn, argv[2])) return JS_EXCEPTION;
    if (id || what == 4) id |= owner << OB_OWN;
    switch (what) {
    case 0: return js_int32(ob_pg_open(id));
    case 2: return ob_pg_notified(id, conn), JS_UNDEFINED;
    case 3: return ob_pg_close(conn), JS_UNDEFINED;
    case 4: return js_int32(ob_pg_borrow(id, conn));
    case 5: return ob_pg_give(owner, conn), JS_UNDEFINED;
    case 6: return ob_pg_renew(), JS_UNDEFINED;
    }
    const char *sql = JS_ToCString(ctx, argv[3]);
    if (!sql) return JS_EXCEPTION;
    if (what == 7) {
        ob_pg_forget(conn, sql);
        JS_FreeCString(ctx, sql);
        return JS_UNDEFINED;
    }
    int fine = argc >= 6 && !JS_GetLength(ctx, argv[4], &count) && !JS_ToInt32(ctx, &seconds, argv[5]), fresh = 0;
    if (fine && count > 65535) fine = 0, refused(ctx, "Too many parameters.");
    const char *few[16], **values = !fine || count <= 16 ? few : malloc(count * sizeof *values);
    if (!values) abort();
    int64_t n = 0;
    for (; fine && n < count; n++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[4], n); /* text or null */
        size_t len;
        values[n] = NULL;
        if (!JS_IsNull(v)) {
            fine = (values[n] = JS_ToCStringLen(ctx, &len, v)) != NULL;
            if (fine && strlen(values[n]) != len) fine = 0, refused(ctx, "Postgres can't store text with a zero character (\\u0000) in it.");
        }
        JS_FreeValue(ctx, v);
    }
    if (fine) fresh = ob_pg_query(id, conn, sql, count > 0, seconds, count, values);
    while (n--) if (values[n]) JS_FreeCString(ctx, values[n]);
    if (values != few) free(values);
    JS_FreeCString(ctx, sql);
    return fine ? js_int32(fresh) : JS_EXCEPTION;
}
/* postgresNow(sql): waits for the answer. null: there's no Postgres database, undefined: it didn't work. */
NATIVE(postgres_now) {
    const char *sql = JS_ToCString(ctx, argv[0]);
    if (!sql) return JS_EXCEPTION;
    char *text;
    int status = ob_pg_now(sql, &text);
    JSValue out = status < 0 ? JS_NULL : status && text ? JS_NewString(ctx, text) : JS_UNDEFINED;
    free(text);
    JS_FreeCString(ctx, sql);
    return out;
}
/* finished(): [id, status, head, body] of something that has ended, or undefined. With status 2, only rows() says what the
   answer is, and with 3, a message from another engine, only message(): that's for whoever asked to call, as it may take more
   time or memory than there is. */
NATIVE(finished) {
    ObEngine *e = engine_of(ctx);
    ObDone *d = ob_done(e->owner);
    if (!d) return JS_UNDEFINED;
    if (d->status == 2 || d->status == 3) {
        if (e->answer) ob_done_free(e->answer);
        e->answer = d;
        JSValue parts[3] = {JS_NewInt64(ctx, d->id & ((1ll << OB_OWN) - 1)), js_int32(d->status), JS_NewStringLen(ctx, d->status == 3 ? d->head : "", d->status == 3 ? d->head_len : 0)};
        return JS_NewArrayFrom(ctx, 3, parts);
    }
    JSValue parts[4] = {JS_NewInt64(ctx, d->id & ((1ll << OB_OWN) - 1)), js_int32(d->status), JS_NewStringLen(ctx, d->head ? d->head : "", d->head_len), new_bytes(ctx, d->body, d->body_len)};
    ob_done_free(d);
    if (JS_IsException(parts[2]) || JS_IsException(parts[3])) {
        JS_FreeValue(ctx, parts[2]), JS_FreeValue(ctx, parts[3]);
        return JS_EXCEPTION;
    }
    return JS_NewArrayFrom(ctx, 4, parts);
}
/* rows(): the rows of the answer that finished() has just told of. Their `count` is how many they are, or how many were changed. */
NATIVE(rows) {
    ObEngine *e = engine_of(ctx);
    ObDone *d = e->answer;
    if (!d) return refused(ctx, "There's no answer.");
    e->answer = NULL;
    JSValue v = parse_answer(e, d->head, d->head_len);
    ob_done_free(d);
    return v;
}

/* ---------- Messages between engines ---------- */

/* Bytes that are longer go next to a message, not in it, so that they're copied fewer times. */
#define LARGE 65536

/* Whether a value can go to another engine as it is. If not, workers.ts makes one that can: it knows files and the like. */
static int can_go(ObEngine *e, JSValueConst v, int depth) {
    JSContext *ctx = e->ctx;
    if (!JS_IsObject(v)) return !JS_IsSymbol(v);
    if (depth == DEPTH) return 0; /* it may be a circle */
    JSObject *p = JS_VALUE_GET_OBJ(v);
    if (p->class_id == e->document && document_open(ctx, v)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return 0;
    }
    if (p->class_id == JS_CLASS_ARRAY) {
        if (!p->fast_array) return 0;
        for (uint32_t i = 0; i < p->u.array.count; i++)
            if (!can_go(e, p->u.array.u.values[i], depth + 1)) return 0;
        return 1;
    }
    if (p->class_id == JS_CLASS_DATE) return 1;
    if (p->class_id == JS_CLASS_ARRAY_BUFFER) return p->u.array_buffer->byte_length <= LARGE;
    if (is_typed_array(p->class_id)) {
        JSTypedArray *t = p->u.typed_array;
        size_t all = t->buffer->u.array_buffer->byte_length;
        return all <= LARGE && t->length == all;
    }
    JSShape *sh = p->shape;
    if (p->class_id != JS_CLASS_OBJECT || p->is_exotic || (sh->proto && sh->proto != JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_OBJECT]))) return 0;
    JSShapeProperty *names = get_shape_prop(sh);
    for (int i = 0; i < sh->prop_count; i++) {
        if (names[i].atom == JS_ATOM_NULL) continue;
        if ((names[i].flags & JS_PROP_TMASK) || !can_go(e, p->prop[i].u.value, depth + 1)) return 0;
    }
    return 1;
}

/* post(owner, id, about, value, large): `value` for what enqueue() called `id` in the engine that calls itself `owner`: see
   ob_own(). It's a copy, as for a thread of Bun's. `about` is a short text, and `large` a list of bytes that go with it. Without
   that list it first looks whether the value can go like this, and returns false if not. */
NATIVE(post) {
    ObEngine *e = engine_of(ctx);
    int64_t owner, id;
    if (JS_ToInt64(ctx, &owner, argv[0]) || JS_ToInt64(ctx, &id, argv[1])) return JS_EXCEPTION;
    int64_t n = 0;
    if (JS_IsUndefined(argv[4])) {
        if (!can_go(e, argv[3], 0)) return JS_FALSE;
    } else if (JS_GetLength(ctx, argv[4], &n)) return JS_EXCEPTION;
    size_t len, about_len, room;
    uint8_t *text = JS_WriteObject(ctx, &len, argv[3], JS_WRITE_OBJ_REFERENCE);
    if (!text) return JS_EXCEPTION;
    const char *about = JS_ToCStringLen(ctx, &about_len, argv[2]);
    char *head = about ? malloc(about_len + 1) : NULL, *body = NULL;
    if (!head) goto fail;
    memcpy(head, about, about_len + 1);
    room = 16 + len;
    for (int64_t i = 0; i < n; i++) {
        JSValue one = JS_GetPropertyInt64(ctx, argv[4], i);
        size_t size;
        const uint8_t *bytes = bytes_of(ctx, one, &size);
        JS_FreeValue(ctx, one); /* the list still has it */
        if (!bytes) goto fail;
        room += 8 + size;
    }
    if (!(body = malloc(room))) {
        JS_ThrowOutOfMemory(ctx);
        goto fail;
    }
    /* How many large ones there are, how long the value is, the value, and then the large ones, each after its length. */
    char *to = body;
    uint64_t sizes[2] = {n, len};
    memcpy(to, sizes, 16), to += 16;
    memcpy(to, text, len), to += len;
    for (int64_t i = 0; i < n; i++) {
        JSValue one = JS_GetPropertyInt64(ctx, argv[4], i);
        size_t size;
        const uint8_t *bytes = bytes_of(ctx, one, &size);
        uint64_t size64 = size;
        memcpy(to, &size64, 8), to += 8;
        memcpy(to, bytes, size), to += size;
        JS_FreeValue(ctx, one);
    }
    JS_FreeCString(ctx, about);
    js_free(ctx, text);
    ob_done_pass(owner << OB_OWN | id, 3, head, about_len, body, room);
    return JS_TRUE;
fail:
    if (about) JS_FreeCString(ctx, about);
    free(head);
    js_free(ctx, text);
    return JS_EXCEPTION;
}
/* message(): the value that finished() has just told of, and the large bytes: [value, ...bytes]. */
NATIVE(message) {
    ObEngine *e = engine_of(ctx);
    ObDone *d = e->answer;
    if (!d) return refused(ctx, "There's no message.");
    e->answer = NULL;
    uint64_t sizes[2];
    const uint8_t *at = (const uint8_t *)d->body + 16;
    memcpy(sizes, d->body, 16);
    JSValue all = JS_NewArray(ctx), v = JS_ReadObject(ctx, at, sizes[1], JS_READ_OBJ_REFERENCE);
    int bad = JS_IsException(all) || JS_IsException(v) || JS_DefinePropertyValueInt64(ctx, all, 0, v, JS_PROP_C_W_E) < 0;
    at += sizes[1];
    for (uint64_t i = 0; i < sizes[0] && !bad; i++) {
        uint64_t size;
        memcpy(&size, at, 8), at += 8;
        v = new_bytes(ctx, at, size);
        bad = JS_IsException(v) || JS_DefinePropertyValueInt64(ctx, all, i + 1, v, JS_PROP_C_W_E) < 0;
        at += size;
    }
    ob_done_free(d);
    if (!bad) return all;
    JS_FreeValue(ctx, all);
    return JS_EXCEPTION;
}
/* owner(): what this engine calls itself for post(). The first engine is 0. */
NATIVE(owner) { return JS_NewInt64(ctx, engine_of(ctx)->owner); }

/* digest(name, bytes), hmac(key, bytes) */
NATIVE(digest) {
    size_t n;
    unsigned len = 32;
    uint8_t out[64];
    const uint8_t *b = bytes_of(ctx, argv[1], &n);
    const char *name = b ? JS_ToCString(ctx, argv[0]) : NULL, *why = NULL;
    if (!name) return JS_EXCEPTION;
    if (!strcmp(name, "SHA256")) ob_sha256(b, n, out);
    else why = ob_digest(name, b, n, out, &len);
    JS_FreeCString(ctx, name);
    return why ? refused(ctx, why) : new_bytes(ctx, out, len);
}
/* sha256(): a hash to be made bit by bit. sha256(it, bytes) adds some, and sha256(it, null) ends it. */
NATIVE(sha256) {
    _Alignas(16) uint8_t state[OB_SHA256] = {0};
    size_t n;
    if (argc < 1 || JS_IsUndefined(argv[0])) {
        ob_sha256_start(state);
        return new_bytes(ctx, state, sizeof state);
    }
    uint8_t *it = (uint8_t *)bytes_of(ctx, argv[0], &n), out[32];
    if (!it) return JS_EXCEPTION;
    if (n != sizeof state) return refused(ctx, "That's no hash.");
    memcpy(state, it, sizeof state);
    if (argc < 2 || JS_IsNull(argv[1])) return ob_sha256_end(state, out), new_bytes(ctx, out, 32);
    const uint8_t *b = bytes_of(ctx, argv[1], &n);
    if (!b) return JS_EXCEPTION;
    ob_sha256_add(state, b, n);
    memcpy(it, state, sizeof state);
    return JS_UNDEFINED;
}
NATIVE(hmac) {
    size_t kn, n;
    uint8_t out[32];
    const uint8_t *k = bytes_of(ctx, argv[0], &kn), *b = k ? bytes_of(ctx, argv[1], &n) : NULL;
    if (!b) return JS_EXCEPTION;
    ob_hmac_sha256(k, kn, b, n, out);
    return new_bytes(ctx, out, 32);
}
/* verify(digest or null, pss, key, signature, data), sign(digest or null, key, data) */
NATIVE(verify) {
    size_t kn, sn, n;
    int valid;
    const uint8_t *k = bytes_of(ctx, argv[2], &kn), *sig = k ? bytes_of(ctx, argv[3], &sn) : NULL, *b = sig ? bytes_of(ctx, argv[4], &n) : NULL;
    if (!b) return JS_EXCEPTION;
    const char *name = JS_IsNull(argv[0]) ? NULL : JS_ToCString(ctx, argv[0]);
    const char *why = ob_verify(name, JS_ToBool(ctx, argv[1]), k, kn, sig, sn, b, n, &valid);
    JS_FreeCString(ctx, name);
    return why ? refused(ctx, why) : js_bool(valid);
}
NATIVE(sign) {
    size_t kn, n, len = 1024;
    uint8_t out[1024];
    const uint8_t *k = bytes_of(ctx, argv[1], &kn), *b = k ? bytes_of(ctx, argv[2], &n) : NULL;
    if (!b) return JS_EXCEPTION;
    const char *name = JS_IsNull(argv[0]) ? NULL : JS_ToCString(ctx, argv[0]);
    const char *why = ob_sign(name, k, kn, b, n, out, &len);
    JS_FreeCString(ctx, name);
    return why ? refused(ctx, why) : new_bytes(ctx, out, len);
}
/* aes(seal, key, iv, more, data): the result, or null if it was tampered with. */
NATIVE(aes) {
    int seal = JS_ToBool(ctx, argv[0]), valid = 0;
    size_t len[4];
    const uint8_t *at[4];
    for (int i = 0; i < 4; i++)
        if (!(at[i] = bytes_of(ctx, argv[i + 1], &len[i]))) return JS_EXCEPTION;
    if (len[0] != 32 || len[1] != 12) return refused(ctx, "AES-GCM takes a key of 32 bytes and an iv of 12 here");
    uint8_t *out = malloc(len[3] + 16);
    if (!out) return JS_ThrowOutOfMemory(ctx);
    const char *why = ob_aes_gcm(seal, at[0], at[1], at[2], len[2], at[3], len[3], out, &valid);
    JSValue result = why ? refused(ctx, why) : valid ? new_bytes(ctx, out, seal ? len[3] + 16 : len[3] - 16) : JS_NULL;
    free(out);
    return result;
}

static JSValue text_string(JSContext *ctx, Text *t) {
    for (size_t i = 0; i < t->len; i++)
        if ((unsigned char)t->at[i] >= 0x80) return JS_NewStringLen(ctx, t->at, t->len);
    return js_new_string8_len(ctx, t->at, t->len);
}

/* JSON.stringify and JSON.parse. With a replacer, spaces or a reviver they do what they did before. */
static JSValue native_stringify(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    if (!JS_IsUndefined(argv[1]) || !JS_IsUndefined(argv[2])) return JS_JSONStringify(ctx, argv[0], argv[1], argv[2]);
    /* A toJSON() may call this again, so each call has a buffer of its own. */
    Text t = {0};
    int r = write_json(e, &t, argv[0]);
    JSValue s = r < 0 ? JS_EXCEPTION : r ? text_string(ctx, &t) : JS_UNDEFINED;
    free(t.at);
    return s;
}
static JSValue native_parse(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (!JS_IsUndefined(argv[1])) return js_json_parse(ctx, this_val, argc, argv);
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!text) return JS_EXCEPTION;
    JSValue v = parse(engine_of(ctx), text, n);
    JS_FreeCString(ctx, text);
    return v;
}

/* Bytes from the operating system. */
static int random_bytes(JSContext *ctx, uint8_t *to, size_t len) {
    static _Thread_local uint8_t pool[4096];
    static _Thread_local size_t used = sizeof pool;
    for (size_t i = 0; i < len;) {
        if (used == sizeof pool) {
            for (size_t have = 0; have < sizeof pool;) {
                ssize_t got = getrandom(pool + have, sizeof pool - have, 0);
                if (got < 0 && errno != EINTR) return JS_ThrowPlainError(ctx, "No random bytes from the system."), -1;
                if (got > 0) have += got;
            }
            used = 0;
        }
        size_t n = min_int(sizeof pool - used, len - i);
        memcpy(to + i, pool + used, n);
        memset(pool + used, 0, n);
        used += n, i += n;
    }
    return 0;
}

/* random(view): fills a view with them. */
static JSValue native_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    size_t offset, len, each, size;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &len, &each);
    if (JS_IsException(buffer)) return buffer;
    uint8_t *to = JS_GetArrayBuffer(ctx, &size, buffer);
    JS_FreeValue(ctx, buffer);
    if ((!to && len) || random_bytes(ctx, to + offset, len)) return JS_EXCEPTION;
    return js_dup(argv[0]);
}

/* byteLength(text): how long it is as UTF-8. */
static JSValue native_byte_length(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!text) return JS_EXCEPTION;
    JS_FreeCString(ctx, text);
    return JS_NewInt64(ctx, n);
}

/* ---------- What onebase does for every call, without the script ---------- */

static const char alphabet[] = "0123456789abcdefghjkmnpqrstvwxyz";

/* tableTag() in ids.ts: the end of every id in a table. */
static void table_tag(JSString *table, char *tag) {
    uint32_t h = 0x811c9dc5;
    for (uint32_t i = 0; i < table->len; i++) h = (h ^ string_get(table, i)) * 0x01000193;
    for (int i = 0; i < 4; i++, h >>= 5) tag[i] = alphabet[h & 31];
}

/* id(table): newId() there. */
NATIVE(id) {
    uint8_t random[20];
    int tagged = JS_IsString(argv[0]), n = tagged ? 16 : 20;
    if (random_bytes(ctx, random, n)) return JS_EXCEPTION;
    for (int i = 0; i < n; i++) random[i] = alphabet[random[i] & 31];
    if (tagged) {
        JSValue table = JS_VALUE_GET_TAG(argv[0]) == JS_TAG_STRING ? js_dup(argv[0]) : js_linearize_string_rope(ctx, argv[0]);
        if (JS_IsException(table)) return table;
        table_tag(JS_VALUE_GET_STRING(table), (char *)random + 16);
        JS_FreeValue(ctx, table);
    }
    return js_new_string8_len(ctx, (char *)random, 20);
}

/* The object in a value if it's a usual one, with a document opened. */
static JSObject *usual(ObEngine *e, JSValueConst v) {
    if (!JS_IsObject(v)) return NULL;
    JSObject *p = JS_VALUE_GET_OBJ(v);
    if (p->class_id == e->document && document_open(e->ctx, v)) return JS_FreeValue(e->ctx, JS_GetException(e->ctx)), NULL;
    return p->class_id == JS_CLASS_OBJECT && !p->is_exotic ? p : NULL;
}

/* Whether Object.keys() has it. */
static inline int is_key(ObEngine *e, JSShapeProperty *name) {
    return name->atom != JS_ATOM_NULL && (name->flags & JS_PROP_ENUMERABLE) && (__JS_AtomIsTaggedInt(name->atom) || e->rt->atom_array[name->atom]->atom_type == JS_ATOM_TYPE_STRING);
}

static JSValueConst part(ObEngine *e, JSObject *validator, int which) {
    JSProperty *found;
    JSShapeProperty *name = find_own_property(&found, validator, e->names[which]);
    return name && !(name->flags & JS_PROP_TMASK) ? found->u.value : JS_UNDEFINED;
}

static int is_id(JSString *id) {
    if (id->len != 20 || id->is_wide_char) return 0;
    for (int i = 0; i < 20; i++)
        if (!str8(id)[i] || !strchr(alphabet, str8(id)[i])) return 0;
    return 1;
}

/* isIdForTable(). `tables`: which table a name stands for: a function, or null if it's that one. */
static int fits_id(ObEngine *e, JSObject *validator, JSString *id, JSValueConst tables) {
    JSContext *ctx = e->ctx;
    JSValueConst named = part(e, validator, TABLE);
    if (!is_id(id) || JS_VALUE_GET_TAG(named) != JS_TAG_STRING) return 0;
    if (JS_VALUE_GET_STRING(named)->len && string_get(JS_VALUE_GET_STRING(named), 0) == '_') return 1;
    JSValue table = JS_IsNull(tables) ? js_dup(named) : JS_Call(ctx, tables, JS_UNDEFINED, 1, &named);
    if (JS_VALUE_GET_TAG(table) == JS_TAG_STRING_ROPE) {
        JSValue rope = table;
        table = js_linearize_string_rope(ctx, rope);
        JS_FreeValue(ctx, rope);
    }
    char tag[4];
    int r = JS_IsException(table) ? -1 : JS_VALUE_GET_TAG(table) == JS_TAG_STRING;
    if (r > 0) table_tag(JS_VALUE_GET_STRING(table), tag), r = !memcmp(tag, str8(id) + 16, 4);
    JS_FreeValue(ctx, table);
    return r;
}

/* Whether validate() in values.ts finds nothing wrong. 0: it does, or something here is out of the ordinary and only
   onebase's own code can tell. -1: something was thrown. */
static int fits(ObEngine *e, JSValueConst validator, JSValueConst v, JSValueConst tables) {
    static const char *const kinds[] = {"any", "string", "number", "boolean", "null", "id", "literal", "object", "array", "record", "union"};
    enum { ANY, STRING, NUMBER, BOOLEAN, NOTHING, ID, LITERAL, OBJECT, ARRAY, RECORD, UNION, KINDS };
    JSObject *val = JS_IsObject(validator) ? JS_VALUE_GET_OBJ(validator) : NULL, *p;
    if (!val || val->class_id != JS_CLASS_OBJECT) return 0;
    if (JS_IsUndefined(v)) return JS_VALUE_GET_TAG(part(e, val, OPTIONAL)) == JS_TAG_BOOL && JS_VALUE_GET_BOOL(part(e, val, OPTIONAL));
    JSValueConst named = part(e, val, KIND);
    if (JS_VALUE_GET_TAG(named) != JS_TAG_STRING || JS_VALUE_GET_STRING(named)->is_wide_char) return 0;
    JSString *text = JS_VALUE_GET_STRING(named);
    int kind = 0, r;
    while (kind < KINDS && (strlen(kinds[kind]) != text->len || memcmp(kinds[kind], str8(text), text->len))) kind++;
    switch (kind) {
    case ANY: return 1;
    case STRING: return JS_IsString(v);
    case NUMBER: return JS_VALUE_GET_NORM_TAG(v) == JS_TAG_INT || (JS_VALUE_GET_NORM_TAG(v) == JS_TAG_FLOAT64 && !isnan(JS_VALUE_GET_FLOAT64(v)));
    case BOOLEAN: return JS_VALUE_GET_TAG(v) == JS_TAG_BOOL;
    case NOTHING: return JS_IsNull(v);
    case ID:
        if (JS_VALUE_GET_TAG(v) != JS_TAG_STRING || !JS_VALUE_GET_STRING(v)->len) return 0;
        return JS_IsUndefined(tables) ? 1 : fits_id(e, val, JS_VALUE_GET_STRING(v), tables);
    case LITERAL: return JS_IsStrictEqual(e->ctx, v, part(e, val, VALUE));
    case ARRAY:
        if (!JS_IsObject(v) || (p = JS_VALUE_GET_OBJ(v))->class_id != JS_CLASS_ARRAY || !p->fast_array) return 0;
        for (uint32_t i = 0; i < p->u.array.count; i++)
            if ((r = fits(e, part(e, val, ELEMENT), p->u.array.u.values[i], tables)) <= 0) return r;
        return 1;
    case RECORD:
        if (!(p = usual(e, v))) return 0;
        for (int i = 0; i < p->shape->prop_count; i++) {
            JSShapeProperty *name = &get_shape_prop(p->shape)[i];
            if (!is_key(e, name)) continue;
            if (name->flags & JS_PROP_TMASK) return 0;
            if ((r = fits(e, part(e, val, VALUES), p->prop[i].u.value, tables)) <= 0) return r;
        }
        return 1;
    case OBJECT: {
        JSProperty *found;
        JSObject *fields = usual(e, part(e, val, FIELDS));
        if (!fields || !(p = usual(e, v))) return 0;
        int there = 0;
        for (int i = 0; i < fields->shape->prop_count; i++) {
            JSShapeProperty *name = &get_shape_prop(fields->shape)[i], *own;
            if (!is_key(e, name)) continue;
            if (name->flags & JS_PROP_TMASK) return 0;
            if ((own = find_own_property(&found, p, name->atom))) {
                if (own->flags & JS_PROP_TMASK) return 0;
                there++;
            }
            if ((r = fits(e, fields->prop[i].u.value, own ? found->u.value : JS_UNDEFINED, tables)) <= 0) return r;
        }
        if (there == p->shape->prop_count) return 1;
        for (int i = 0; i < p->shape->prop_count; i++) {
            JSShapeProperty *name = &get_shape_prop(p->shape)[i];
            if (is_key(e, name) && ((name->flags & JS_PROP_TMASK) || !JS_IsUndefined(p->prop[i].u.value)) && !find_own_property(&found, fields, name->atom)) return 0;
        }
        return 1;
    }
    case UNION:
        if (!(p = JS_IsObject(part(e, val, MEMBERS)) ? JS_VALUE_GET_OBJ(part(e, val, MEMBERS)) : NULL) || p->class_id != JS_CLASS_ARRAY || !p->fast_array) return 0;
        for (uint32_t i = 0; i < p->u.array.count; i++)
            if ((r = fits(e, p->u.array.u.values[i], v, tables))) return r;
    }
    return 0;
}
NATIVE(fits) {
    int r = fits(engine_of(ctx), argv[0], argv[1], argv[2]);
    return r < 0 ? JS_EXCEPTION : js_bool(r);
}

/* Whether checkStorable() in database.ts has nothing against it. 0: it has, or only that can tell. */
static int storable(ObEngine *e, JSValueConst v, int depth) {
    switch (JS_VALUE_GET_NORM_TAG(v)) {
    case JS_TAG_INT: case JS_TAG_BOOL: case JS_TAG_NULL: case JS_TAG_STRING: case JS_TAG_STRING_ROPE: return 1;
    case JS_TAG_FLOAT64: return isfinite(JS_VALUE_GET_FLOAT64(v));
    case JS_TAG_OBJECT: break;
    default: return 0;
    }
    JSObject *p = JS_VALUE_GET_OBJ(v);
    if (depth == DEPTH) return 0;
    if (p->class_id == JS_CLASS_ARRAY) {
        if (!p->fast_array || p->shape != e->ctx->array_shape) return 0;
        for (uint32_t i = 0; i < p->u.array.count; i++)
            if (!storable(e, p->u.array.u.values[i], depth + 1)) return 0;
        return 1;
    }
    if (!(p = usual(e, v)) || (p->shape->proto && p->shape->proto != JS_VALUE_GET_OBJ(e->ctx->class_proto[JS_CLASS_OBJECT]))) return 0;
    for (int i = 0; i < p->shape->prop_count; i++) {
        JSShapeProperty *name = &get_shape_prop(p->shape)[i];
        if (!is_key(e, name)) continue;
        if (name->flags & JS_PROP_TMASK) return 0;
        if (!JS_IsUndefined(p->prop[i].u.value) && !storable(e, p->prop[i].u.value, depth + 1)) return 0;
    }
    return 1;
}

/* stored(document): the text it's stored as. undefined if there's anything about it that onebase's own code has to look at. */
NATIVE(stored) {
    ObEngine *e = engine_of(ctx);
    if (!usual(e, argv[0]) || !storable(e, argv[0], 0)) return JS_UNDEFINED;
    Text t = {0};
    int r = write_json(e, &t, argv[0]);
    /* Half a character: see wellFormedJson() in database.ts. */
    JSValue s = r < 0 ? JS_EXCEPTION : !r || memmem(t.at, t.len, "\\ud", 3) ? JS_UNDEFINED : text_string(ctx, &t);
    free(t.at);
    return s;
}

/* copy(object, value): another with the same properties, but for the last one, which gets the value. Its getters aren't
   called, they're the same ones. */
NATIVE(copy) {
    JSObject *from = JS_VALUE_GET_OBJ(argv[0]);
    if (!from->shape->is_hashed) return JS_ThrowTypeError(ctx, "can't be copied");
    JSValue v = JS_NewObjectFromShape(ctx, js_dup_shape(from->shape), JS_CLASS_OBJECT, NULL);
    if (JS_IsException(v)) return v;
    JSProperty *to = JS_VALUE_GET_OBJ(v)->prop;
    int last = from->shape->prop_count - 1;
    to[last].u.value = js_dup(argv[1]);
    for (int i = 0; i < last; i++) {
        to[i] = from->prop[i];
        if ((get_shape_prop(from->shape)[i].flags & JS_PROP_TMASK) != JS_PROP_GETSET) js_dup(to[i].u.value);
        else {
            if (to[i].u.getset.getter) js_dup(JS_MKPTR(JS_TAG_OBJECT, to[i].u.getset.getter));
            if (to[i].u.getset.setter) js_dup(JS_MKPTR(JS_TAG_OBJECT, to[i].u.getset.setter));
        }
    }
    return v;
}

/* ---------- Answers that come some places further back in the queue ----------

   onebase's functions wait for each other, each `await` once around the queue of jobs. What an app does side by side
   runs in the order that makes, so doing the same with fewer functions has to take as many rounds. When nothing else
   is queued nobody can tell, and the rest are left out. */

static JSValue new_promise(JSContext *ctx) {
    JSValue v = JS_NewObjectClass(ctx, JS_CLASS_PROMISE);
    if (JS_IsException(v)) return v;
    JSPromiseData *s = js_mallocz(ctx, sizeof *s);
    if (!s) return JS_FreeValue(ctx, v), JS_EXCEPTION;
    s->promise_state = JS_PROMISE_PENDING;
    init_list_head(&s->promise_reactions[0]);
    init_list_head(&s->promise_reactions[1]);
    s->promise_result = JS_UNDEFINED;
    JS_SetOpaqueInternal(v, s);
    return v;
}

/* Whether a job has more rounds to wait, and then queues it again. Its first argument is how many. */
static int again(JSContext *ctx, JSJobFunc *job, int argc, JSValueConst *argv) {
    int rounds = JS_VALUE_GET_INT(argv[0]) - 1;
    if (rounds <= 0 || list_empty(&ctx->rt->job_list)) return 0;
    JSValueConst args[10] = {js_int32(rounds)};
    for (int i = 1; i < argc; i++) args[i] = argv[i];
    return JS_EnqueueJob(ctx, job, argc, args) ? -1 : 1;
}

/* Settles argv[1] with argv[2], which is an error if argv[3]. Before that it calls argv[4], if that's a function, and waits
   argv[5] rounds more. If it's a call of call.c, one of its writes is over. */
static JSValue answer_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, answer_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    if (JS_IsObject(argv[4])) {
        if (call_of(engine_of(ctx), argv[4])) {
            call_over(engine_of(ctx), argv[4]);
        } else {
            JSValue v = JS_Call(ctx, argv[4], JS_UNDEFINED, 0, NULL);
            if (JS_IsException(v)) return v;
            JS_FreeValue(ctx, v);
        }
        if (JS_VALUE_GET_INT(argv[5]) && !list_empty(&ctx->rt->job_list)) {
            JSValueConst args[6] = {argv[5], argv[1], argv[2], argv[3], JS_UNDEFINED, js_int32(0)};
            return JS_EnqueueJob(ctx, answer_job, 6, args) ? JS_EXCEPTION : JS_UNDEFINED;
        }
    }
    fulfill_or_reject_promise(ctx, argv[1], argv[2], JS_VALUE_GET_BOOL(argv[3]));
    return JS_UNDEFINED;
}
static int answer(JSContext *ctx, JSValueConst rounds, JSValueConst promise, JSValueConst value, bool failed, JSValueConst over, JSValueConst left) {
    JSValueConst args[6] = {rounds, promise, value, js_bool(failed), over, JS_IsNumber(left) ? left : js_int32(0)};
    return JS_EnqueueJob(ctx, answer_job, 6, args);
}

/* soon(rounds, value): a promise for the value. It mustn't be a promise itself.
   soon(rounds, value, over, left, failed): calls over() then, and answers `left` rounds later. */
NATIVE(soon) {
    JSValue promise = new_promise(ctx);
    if (JS_IsException(promise)) return promise;
    if (!JS_VALUE_GET_INT(argv[0])) return fulfill_or_reject_promise(ctx, promise, argv[1], false), promise;
    if (answer(ctx, argv[0], promise, argv[1], JS_IsBool(argv[4]) && JS_VALUE_GET_BOOL(argv[4]), argv[2], argv[3])) return JS_FreeValue(ctx, promise), JS_EXCEPTION;
    return promise;
}

/* settle(rounds, promise, error): fails a promise that new_promise() made. */
NATIVE(settle) { return answer(ctx, argv[0], argv[1], argv[2], true, JS_UNDEFINED, JS_UNDEFINED) ? JS_EXCEPTION : JS_UNDEFINED; }

static JSValue call_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, call_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    JSValue v = JS_Call(ctx, argv[2], JS_UNDEFINED, 0, NULL);
    if (JS_IsException(v)) {
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return v;
        v = JS_GetException(ctx);
        if (JS_IsFunction(ctx, argv[4])) r = answer(ctx, js_int32(1), argv[1], v, true, argv[4], js_int32(0));
        else fulfill_or_reject_promise(ctx, argv[1], v, true);
    } else {
        r = answer(ctx, argv[3], argv[1], v, false, argv[4], js_int32(0));
    }
    JS_FreeValue(ctx, v);
    return r ? JS_EXCEPTION : JS_UNDEFINED;
}

/* after(rounds, fn, more): calls fn, and answers with what it returned `more` rounds later.
   after(rounds, fn, more, over): calls over() just before that, or a round after fn failed. */
NATIVE(after) {
    JSValue promise = new_promise(ctx);
    if (JS_IsException(promise)) return promise;
    JSValueConst args[5] = {argv[0], promise, argv[1], argv[2], argv[3]};
    if (JS_EnqueueJob(ctx, call_job, 5, args)) return JS_FreeValue(ctx, promise), JS_EXCEPTION;
    return promise;
}

static JSValue wait_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, wait_job, argc, argv);
    return r ? r < 0 ? JS_EXCEPTION : JS_UNDEFINED : JS_Call(ctx, argv[1], JS_UNDEFINED, 0, NULL);
}

/* wait(rounds, fn): calls fn then. Returns false if nothing is queued: the caller can go on right away. */
NATIVE(wait) {
    if (list_empty(&ctx->rt->job_list)) return JS_FALSE;
    return JS_EnqueueJob(ctx, wait_job, 2, argv) ? JS_EXCEPTION : JS_TRUE;
}

static JSValue last_job(JSContext *ctx, int argc, JSValueConst *argv) {
    struct list_head *el;
    list_for_each(el, &ctx->rt->job_list) {
        if (list_entry(el, JSJobEntry, link)->job_func != last_job) return JS_EnqueueJob(ctx, last_job, 1, argv) ? JS_EXCEPTION : JS_UNDEFINED;
    }
    return JS_Call(ctx, argv[0], JS_UNDEFINED, 0, NULL);
}

/* last(fn): calls fn once nothing else is queued. Returns false if that's now: the caller can go on right away. */
NATIVE(last) {
    if (list_empty(&ctx->rt->job_list)) return JS_FALSE;
    return JS_EnqueueJob(ctx, last_job, 1, argv) ? JS_EXCEPTION : JS_TRUE;
}

/* settled(promise, ok, failed): promise.then(ok, failed), without another promise. Returns false if it isn't one. */
NATIVE(settled) {
    JSValueConst none[2] = {JS_UNDEFINED, JS_UNDEFINED};
    if (!JS_GetOpaque(argv[0], JS_CLASS_PROMISE)) return JS_FALSE;
    return perform_promise_then(ctx, argv[0], none, argv + 1) ? JS_EXCEPTION : JS_TRUE;
}

/* ---------- Code that was deployed ----------

   It's a module, and comes while the server runs. What it imports are objects the script already has: see js/deploy.ts. */

static char *module_name(JSContext *ctx, const char *base, const char *name, void *opaque) { return js_strdup(ctx, name); }

static int module_fill(JSContext *ctx, JSModuleDef *m) {
    JSValueConst from = m->private_value;
    for (int i = 0; i < m->export_entries_count; i++) {
        JSExportEntry *me = &m->export_entries[i];
        JSValue v = JS_GetProperty(ctx, from, me->export_name);
        if (JS_IsException(v)) return -1;
        set_value(ctx, me->u.local.var_ref->pvalue, v);
    }
    return 0;
}

static JSModuleDef *module_find(JSContext *ctx, const char *name, void *opaque) {
    ObEngine *e = opaque;
    JSPropertyEnum *names;
    uint32_t n;
    JSValue wanted = JS_NewString(ctx, name);
    JSValue from = JS_Call(ctx, e->modules, JS_UNDEFINED, 1, vc(&wanted));
    JS_FreeValue(ctx, wanted);
    if (JS_IsException(from)) return NULL;
    JSModuleDef *m = NULL;
    if (!JS_GetOwnPropertyNames(ctx, &names, &n, from, JS_GPN_STRING_MASK)) {
        m = JS_NewCModule(ctx, name, module_fill);
        for (uint32_t i = 0; m && i < n; i++)
            if (!add_export_entry2(ctx, NULL, m, JS_ATOM_NULL, names[i].atom, JS_EXPORT_TYPE_LOCAL)) js_free_module_def(ctx, m), m = NULL;
        JS_FreePropertyEnum(ctx, names, n);
    }
    if (m) m->private_value = from;
    else JS_FreeValue(ctx, from);
    return m;
}

/* module(code, name, meta, modules): runs a module, and returns the promise for that. `meta`: its import.meta; `modules`: returns
   the exports of what's imported by a name, or throws. No two may have the same name. */
NATIVE(module) {
    ObEngine *e = engine_of(ctx);
    size_t n;
    set_value(ctx, &e->modules, js_dup(argv[3]));
    const char *code = JS_ToCStringLen(ctx, &n, argv[0]), *name = JS_ToCString(ctx, argv[1]);
    JSValue m = code && name ? JS_Eval(ctx, code, n, name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY) : JS_EXCEPTION;
    JS_FreeCString(ctx, code), JS_FreeCString(ctx, name);
    if (JS_IsException(m)) return m;
    set_value(ctx, &((JSModuleDef *)JS_VALUE_GET_PTR(m))->meta_obj, js_dup(argv[2]));
    return JS_EvalFunction(ctx, m);
}

/* moduleOver(name): returns the exports of one that has run, or couldn't. QuickJS would keep it for good: this leaves only what
   import.meta needs. Its functions have the rest, for as long as somebody has them. */
NATIVE(module_over) {
    JSAtom name = JS_ValueToAtom(ctx, argv[0]);
    if (name == JS_ATOM_NULL) return JS_EXCEPTION;
    JSModuleDef *m = js_find_loaded_module_by_name(ctx, name);
    if (!m) return JS_FreeAtom(ctx, name), JS_UNDEFINED;
    JSValue out = m->status == JS_MODULE_STATUS_EVALUATED && !m->eval_has_exception ? JS_GetModuleNamespace(ctx, m) : JS_UNDEFINED, meta = js_dup(m->meta_obj);
    js_free_module_def(ctx, m);
    if ((m = js_new_module_def(ctx, name))) {
        m->meta_obj = meta;
        m->resolved = true;
        m->status = JS_MODULE_STATUS_EVALUATED;
    } else {
        JS_FreeValue(ctx, meta);
    }
    return out;
}

/* patience(ms): what runs now may go on for so long from now, or with 0 without end. Returns how long it could have before. */
NATIVE(patience) {
    ObEngine *e = engine_of(ctx);
    double ms, before = e->deadline ? fmax(1, (e->deadline - time_of(e)) / 1e6) : 0;
    if (JS_ToFloat64(ctx, &ms, argv[0])) return JS_EXCEPTION;
    if (!e->late) e->deadline = ms > 0 ? time_of(e) + (int64_t)(ms * 1e6) : 0;
    return JS_NewFloat64(ctx, before);
}

/* hurry(ms, others): what runs now is stopped after so long if anybody waits for the engine, and stopped() is told 5. With 0
   it isn't. `others`: somebody does wait. */
NATIVE(hurry) {
    ObEngine *e = engine_of(ctx);
    int ms = JS_VALUE_GET_INT(argv[0]);
    e->hurry = ms ? time_of(e) + ms * 1000000ll : 0;
    e->others = JS_VALUE_GET_BOOL(argv[1]);
    return JS_UNDEFINED;
}

#include "hot.c"
#include "call.c"
#include "web.c"

/* ---------- The calls engine.blood makes ---------- */

/* Stops the script. No `catch` in it can prevent that. */
static int interrupt(JSContext *ctx, void *opaque) {
    ObEngine *e = opaque;
    return e->full || is_late(e);
}

/* How much of the stack a script may use: this may be a thread with a small one. */
static size_t stack_room(void) {
    static _Thread_local size_t room;
    pthread_attr_t attr;
    void *bottom;
    size_t size;
    if (room) return room;
    room = JS_DEFAULT_STACK_SIZE;
    if (!pthread_getattr_np(pthread_self(), &attr)) {
        if (!pthread_attr_getstack(&attr, &bottom, &size)) {
            size_t left = (char *)&attr - (char *)bottom;
            left -= left / 4; /* for what's called from the script */
            if (left < room) room = left;
        }
        pthread_attr_destroy(&attr);
    }
    return room;
}

/* `memory`: how much the script may use, in bytes. */
ObEngine *ob_js_new(sqlite3 *db, sqlite3 *reader, uint64_t memory) {
    ObEngine *e = calloc(1, sizeof *e);
    if (!e) abort();
    e->most = memory;
    if (!(e->rt = JS_NewRuntime2(&counted_memory, e))) abort();
    init_escapes();
    JS_SetRuntimeOpaque(e->rt, e);
    JS_SetInterruptHandler(e->rt, interrupt, e);
    JS_SetHostPromiseRejectionTracker(e->rt, track_rejection, e);
    if (!(e->ctx = JS_NewContext(e->rt))) abort();
    JSContext *ctx = e->ctx;
    e->db = db, e->reader = reader;
    e->step = e->idle = e->stopped = e->context = e->modules = JS_UNDEFINED;
    JS_SetModuleLoaderFunc(e->rt, module_name, module_find, e);
    e->wake_at = INFINITY;
    JS_NewClassID(e->rt, &e->document);
    JS_NewClass(e->rt, e->document, &document_class);
    JSValue plain = JS_NewObject(ctx);
    e->document_shape = js_dup_shape(JS_VALUE_GET_OBJ(plain)->shape);
    JS_FreeValue(ctx, plain);

    JSValue global = JS_GetGlobalObject(ctx), native = JS_NewObject(ctx), json = JS_GetPropertyStr(ctx, global, "JSON");
    static const struct { const char *name; JSCFunction *call; int args; } calls[] = {
        {"sql", native_sql, 4}, {"documents", native_documents, 1}, {"emit", native_emit, 2}, {"random", native_random, 1}, {"byteLength", native_byte_length, 1},
        {"context", native_context, 0}, {"wakeAt", native_wake_at, 1}, {"now", native_now, 0}, {"encode", native_encode, 1}, {"decode", native_decode, 1},
        {"writeFile", native_write_file, 2}, {"readFile", native_read_file, 1}, {"append", native_append, 4}, {"sha256", native_sha256, 2}, {"file", native_file, 2}, {"env", native_env, 0}, {"log", native_log, 2},
        {"fetch", native_fetch, 1}, {"password", native_password, 3}, {"finished", native_finished, 0}, {"digest", native_digest, 2}, {"hmac", native_hmac, 2},
        {"verify", native_verify, 5}, {"sign", native_sign, 3}, {"aes", native_aes, 5}, {"postgres", native_postgres, 6}, {"rows", native_rows, 0}, {"post", native_post, 5}, {"message", native_message, 0}, {"owner", native_owner, 0}, {"postgresNow", native_postgres_now, 1},
        {"id", native_id, 1}, {"fits", native_fits, 3}, {"stored", native_stored, 1}, {"copy", native_copy, 2}, {"soon", native_soon, 5}, {"after", native_after, 4}, {"strays", native_strays, 0},
        {"wait", native_wait, 2}, {"last", native_last, 1}, {"settled", native_settled, 3},
        {"module", native_module, 4}, {"moduleOver", native_module_over, 1}, {"patience", native_patience, 1}, {"hurry", native_hurry, 2},
        {"query", native_query, 2}, {"tables", native_tables, 7}, {"settle", native_settle, 3},
        {"plain", native_plain, 1}, {"change", native_change, 6}, {"written", native_written, 0}, {"spend", native_spend, 1}, {"rewrite", native_rewrite, 7}, {"row", native_row, 2}, {"put", native_put, 2},
        {"runs", native_runs, 1}, {"knows", native_knows, 9}, {"impure", native_impure, 0}, {"nested", native_nested, 1}, {"part", native_part, 1}, {"full", native_full, 1}, {"yields", native_yields, 0}, {"noted", native_noted, 0}, {"redo", native_redo, 2}, {"forget", native_forget, 0},
        {"cut", native_cut, 0}, {"answer", native_answer, 0}, {"kept", native_kept, 0}, {"counts", native_counts, 1},
        {"header", native_header, 2}, {"url", native_url, 1}, {"promise", native_promise, 0}, {"fulfil", native_fulfil, 3},
    };
    static const char *const names[NAMES] = {"kind", "isOptional", "tableName", "element", "fields", "values", "members", "value"};
    for (int i = 0; i < NAMES; i++) e->names[i] = JS_NewAtom(ctx, names[i]);
    for (size_t i = 0; i < countof(calls); i++) JS_SetPropertyStr(ctx, native, calls[i].name, JS_NewCFunction(ctx, calls[i].call, calls[i].name, calls[i].args));
    hot_start(e);
    calls_start(e);
    JS_SetPropertyStr(ctx, global, "onebaseNative", native);
    JS_SetPropertyStr(ctx, json, "stringify", JS_NewCFunction(ctx, native_stringify, "stringify", 3));
    JS_SetPropertyStr(ctx, json, "parse", JS_NewCFunction(ctx, native_parse, "parse", 2));
    JS_FreeValue(ctx, json);
    JS_FreeValue(ctx, global);
    return e;
}

static void drop_thrown(ObEngine *e) {
    if (e->thrown) JS_FreeCString(e->ctx, e->thrown);
    e->thrown = NULL;
}

void ob_js_free(ObEngine *e) {
    drop_thrown(e);
    drop_jobs(e);
    JS_SetHostPromiseRejectionTracker(e->rt, NULL, NULL);
    drop_strays(e);
    for (int i = 0; i < MAX_STATEMENTS; i++) statement_end(e, &e->statements[i]);
    for (int i = 0; i < countof(e->own); i++) statement_end(e, &e->own[i]);
    calls_end(e);
    hot_end(e);
    for (int i = 0; i < TEMPLATES; i++) js_free_shape_null(e->rt, e->templates[i].shape);
    for (int i = 0; i < KEYS; i++) JS_FreeAtom(e->ctx, e->keys[i].atom);
    for (int i = 0; i < NAMES; i++) JS_FreeAtom(e->ctx, e->names[i]);
    js_free_shape(e->rt, e->document_shape);
    JS_FreeValue(e->ctx, e->step);
    JS_FreeValue(e->ctx, e->idle);
    JS_FreeValue(e->ctx, e->stopped);
    JS_FreeValue(e->ctx, e->context);
    JS_FreeValue(e->ctx, e->modules);
    ob_disown(e->owner);
    if (e->answer) ob_done_free(e->answer);
    JS_FreeContext(e->ctx);
    /* What a call that never ended holds on to is only garbage once the call is gone, which is too late for the one time that
       JS_FreeRuntime() looks for it. */
    JS_RunGC(e->rt);
    JS_FreeRuntime(e->rt);
    free(e->stack), free(e->wide), free(e->out.at), free(e->spare.at), free(e->contexts), free(e->strays), free(e->calls), free(e);
}

/* One that only answers queries, with its connection. */
void ob_js_end(ObEngine *e) {
    sqlite3 *db = e->db, *reader = e->reader;
    ob_js_free(e);
    if (db != reader) sqlite3_close_v2(db);
    sqlite3_close_v2(reader);
}

/* The time others take from its thread no longer counts for its limit. */
void ob_js_own_time(ObEngine *e) { e->own_time = 1; }
/* How much of that its thread has had, in ms. */
uint64_t ob_js_time(ObEngine *e) { return time_of(e) / 1000000; }
int ob_private_snapshot(sqlite3 *db, int take);
int ob_js_snapshot(ObEngine *e, int take) { return ob_private_snapshot(e->db, take); }

/* The queries from here on see one state of the database, the one that the first of them finds, so that it's locked once for all of
   them and not for each statement. With 0 no longer. */
void ob_js_together(ObEngine *e, int on) {
    /* The transaction may have ended with an error. If one can't be had, each statement has its own. */
    if (on != sqlite3_get_autocommit(e->reader)) return;
    Statement *st = own_statement(e, on ? 9 : 10, 1);
    int got = st ? sqlite3_step(st->s) : SQLITE_NOMEM;
    if (st) sqlite3_reset(st->s);
    else JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    if (!on && got != SQLITE_DONE) sqlite3_exec(e->reader, "ROLLBACK", NULL, NULL, NULL);
}

/* What its code asks for from outside comes to it from now on, and rings `bell`, if that's above 0. Below 0: no longer. */
void ob_js_waits(ObEngine *e, int bell) {
    ob_disown(e->owner);
    e->owner = bell < 0 ? 0 : ob_own(bell);
}
/* It answers queries for a Postgres database, as one of `of` engines. */
void ob_js_shares(ObEngine *e, int of) { ob_pg_share(e->owner, of); }

static void start_turn(ObEngine *e, uint64_t ms) {
    drop_thrown(e);
    e->late = e->full = e->others = 0;
    e->hurry = 0;
    e->deadline = ms ? time_of(e) + ms * 1000000 : 0;
    JS_SetMaxStackSize(e->rt, stack_room());
    JS_UpdateStackTop(e->rt);
    JSValue old = e->context;
    e->context = JS_UNDEFINED;
    JS_FreeValue(e->ctx, old);
}

/* Runs a script, which must end in a zero byte that `len` doesn't count. Returns whether it threw. */
int ob_js_load(ObEngine *e, const char *script, size_t len) {
    start_turn(e, 0);
    JSValue v = JS_Eval(e->ctx, script, len, "app.js", JS_EVAL_TYPE_GLOBAL);
    int threw = JS_IsException(v);
    JS_FreeValue(e->ctx, v);
    if (threw) return 1;
    JSValue global = JS_GetGlobalObject(e->ctx);
    e->step = JS_GetPropertyStr(e->ctx, global, "step");
    e->idle = JS_GetPropertyStr(e->ctx, global, "idle");
    e->stopped = JS_GetPropertyStr(e->ctx, global, "stopped");
    JS_FreeValue(e->ctx, global);
    return 0;
}

int ob_js_ready(ObEngine *e) { return JS_IsFunction(e->ctx, e->step) && JS_IsFunction(e->ctx, e->idle) && JS_IsFunction(e->ctx, e->stopped); }

/* Calls a function of the script, and then runs whatever promises wait for. idle() is told when nothing is left
   to do, and may find something. Returns whether something was thrown. */
static int turn(ObEngine *e, JSValueConst function, int argc, JSValueConst *argv) {
    int own = argc == 2 && JS_IsUndefined(argv[1]) ? call_start(e, argv[0]) : 0;
    if (own < 0) return 1;
    JSValue v = own ? JS_UNDEFINED : JS_Call(e->ctx, function, JS_UNDEFINED, argc, argv);
    for (;;) {
        if (JS_IsException(v) || e->late || e->full || run_jobs(e)) return JS_FreeValue(e->ctx, v), 1;
        JS_FreeValue(e->ctx, v);
        int rests = own ? call_rests(e, 0) : 0;
        if (rests) return rests < 0;
        own = 0;
        v = JS_Call(e->ctx, e->idle, JS_UNDEFINED, 0, NULL);
        if (JS_IsException(v)) return 1;
        if (JS_VALUE_GET_TAG(v) != JS_TAG_BOOL || !JS_VALUE_GET_BOOL(v)) break;
    }
    JS_FreeValue(e->ctx, v);
    return 0;
}

/* step(message, body), with the message as an object. The text must end in a zero byte that `len` doesn't count.
   `ms`: how long it may run, or 0. Returns 0, or why it didn't get to the end: 1, it threw; 2, its time was up; 3, it
   wanted too much memory; 5, others waited, see `hurry`. After 2, 3 and 5 the script has been told, and has said what there is to say. The engine is
   fit for more calls after any of these. */
int ob_js_step(ObEngine *e, const char *text, size_t len, const uint8_t *body, size_t body_len, uint64_t ms) {
    text_clear(&e->out);
    start_turn(e, ms);
    /* Saving frees what the calls in it hold, so it mustn't fail because they hold too much. */
    size_t usual = e->most;
    if (len == sizeof "{\"commit\":1}" - 1 && !memcmp(text, "{\"commit\":1}", len)) e->most += 16 << 20;
    JSValue args[2] = {parse(e, text, len), JS_UNDEFINED};
    if (body_len) args[1] = new_bytes(e->ctx, body, body_len);
    int threw = JS_IsException(args[0]) || JS_IsException(args[1]) || turn(e, e->step, 2, vc(args));
    JS_FreeValue(e->ctx, args[0]);
    JS_FreeValue(e->ctx, args[1]);
    e->most = usual;
    int why = e->full ? 3 : e->late == 2 ? 5 : e->late ? 2 : threw;
    if (why > 1) {
        /* What it left to be done isn't done. The script gets a little more to say so. */
        size_t most = e->most;
        JS_FreeValue(e->ctx, JS_GetException(e->ctx));
        drop_jobs(e);
        drop_strays(e);
        JS_RunGC(e->rt);
        start_turn(e, 1000);
        e->most += 16 << 20;
        call_stopped(e);
        JSValue reason = js_int32(why);
        if (turn(e, e->stopped, 1, vc(&reason))) {
            JS_FreeValue(e->ctx, JS_GetException(e->ctx));
            drop_jobs(e);
            why = 4;
        }
        e->most = most;
    }
    if (e->calls->own) {
        /* Something went wrong in the engine itself. */
        JSValue err = JS_GetException(e->ctx);
        call_stopped(e);
        JS_Throw(e->ctx, err);
    }
    e->deadline = e->hurry = 0;
    /* Left alone, it looks for garbage each time the heap has grown by half, and the heap is small. */
    if (e->rt->malloc_gc_threshold < GARBAGE) e->rt->malloc_gc_threshold = GARBAGE;
    ob_pg_ring();
    return why;
}

/* What the script had to say: for each message two lengths, `about` and the value (see `emit`). */
const char *ob_js_out(ObEngine *e, size_t *len) {
    *len = e->out.len;
    return e->out.at ? e->out.at : "";
}

/* What was thrown, as text. NULL if it can't be shown. */
const char *ob_js_thrown(ObEngine *e, size_t *len) {
    drop_thrown(e);
    JSValue v = JS_GetException(e->ctx);
    e->thrown = JS_ToCStringLen(e->ctx, len, v);
    JS_FreeValue(e->ctx, v);
    if (!e->thrown) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    return e->thrown;
}

/* How many ms until the script has something to do on its own: 0, it has already; -1, never. */
int64_t ob_js_due(ObEngine *e) {
    if (ob_done_waiting(e->owner)) return 0;
    if (e->wake_at == INFINITY) return -1;
    double left = e->wake_at - clock_ms(CLOCK_MONOTONIC);
    return left <= 0 ? 0 : left > 1e9 ? 1000000000 : (int64_t)ceil(left);
}

/* How much memory the script holds. */
uint64_t ob_js_memory(ObEngine *e) { return e->memory; }

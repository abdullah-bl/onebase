/* What hot.blood does, for JavaScript: its values go in and out here. Part of quickjs.c.

   ctx.db.query() of an app's own table is an object of this file. It takes the usual calls itself: withIndex(), order(), collect(),
   take(), first() and unique(). At the first one that isn't, or that's wrong, it makes the query onebase would have made
   and hands everything over to that. */

/* hot.blood */
int32_t ob_blood_tables(ObEngine *e, const uint8_t *json, size_t len);
int32_t ob_blood_index(const uint32_t *words, size_t n, const uint8_t *text, size_t len, uint32_t table, const uint8_t *name, size_t name_len);
typedef struct {
    uint32_t op, null;
    const uint8_t *name;
    uint64_t len;
} Condition;
uint64_t ob_blood_plan(const uint32_t *words, size_t n, const uint8_t *text, size_t len, uint32_t table, uint32_t index, int32_t descending, int64_t limit, const Condition *conditions, size_t count);
void ob_blood_sql(ObEngine *e, const uint32_t *words, size_t n, const uint8_t *text, size_t len, uint64_t plan, int32_t by_name);
sqlite3_stmt *ob_blood_prepare(const uint32_t *words, size_t n, const uint8_t *text, size_t len, sqlite3 *db, uint64_t plan);
int32_t ob_blood_read_key(ObEngine *e, const uint32_t *words, size_t n, const uint8_t *text, size_t len, uint64_t plan, const JSValue *values, size_t count);
int32_t ob_blood_rows(ObEngine *e, sqlite3_stmt *s, uint64_t most);
int32_t ob_blood_write_keys(ObEngine *e, const uint32_t *words, size_t n, const uint8_t *text, size_t len, uint32_t table, const uint8_t *id, size_t id_len, const JSValue *docs, size_t count);
int32_t ob_blood_may_write(Spent b, double size);
#define TABLES e->words, e->words_len, e->names_text, e->names_len

enum { NO_INDEX = 255, MOST_BOUNDS = 12 };
enum { COLLECT, TAKE, FIRST, UNIQUE };

typedef struct {
    int op; /* 0 eq, 1 gt, 2 gte, 3 lt, 4 lte */
    JSValue field, value;
} Bound;

typedef struct {
    JSValue db;
    JSValue whole; /* onebase's query, once that has taken over */
    uint32_t table, index, tables;
    int descending;
    int odd; /* it compares with a value that only onebase's code turns into SQL */
    int n, room;
    Bound *bounds;
} Query;

/* call.c's, for a query of a call that the engine runs. */
static int call_runs(ObEngine *e, JSValueConst db);           /* it does so now */
static JSValue call_db(ObEngine *e, JSValueConst db);         /* from here on fast.ts does: its database */
static int call_read(ObEngine *e, JSValueConst db, int n);    /* counts documents it has read, or 0: that isn't up to the engine */
static double call_reads_left(ObEngine *e, JSValueConst db);  /* or -1, for the same reason */
static int is_query(ObEngine *e, JSValueConst db);            /* and no mutation */
static int call_noted(ObEngine *e, JSValueConst db, const char *key, size_t n); /* notes what it has read, or 0: that's for fast.ts */

/* ---------- For hot.blood ---------- */

uint32_t ob_hot_name(ObEngine *e, const uint8_t *text, size_t n) { return JS_NewAtomLen(e->ctx, (const char *)text, n); }

static void plans_end(ObEngine *e) {
    for (int i = 0; i < PLANS * 2; i++) {
        sqlite3_finalize(e->plans[i].s);
        e->plans[i].s = NULL;
    }
}

void ob_hot_keep(ObEngine *e, const uint32_t *words, size_t n, const uint8_t *text, size_t len) {
    plans_end(e);
    free(e->words), free(e->names_text);
    e->words = malloc(n * sizeof *words + 1), e->names_text = malloc(len + 1);
    if (!e->words || !e->names_text) abort();
    memcpy(e->words, words, (e->words_len = n) * sizeof *words);
    memcpy(e->names_text, text, e->names_len = len);
    e->tables++;
}

/* A value in a key: see keyValue() in fast.ts. */
int32_t ob_hot_write(ObEngine *e, JSValueConst v) {
    int tag = JS_VALUE_GET_NORM_TAG(v);
    JSString *s = tag == JS_TAG_STRING ? JS_VALUE_GET_STRING(v) : NULL;
    int first = s && s->len ? s->is_wide_char ? str16(s)[0] : str8(s)[0] : 0;
    if (tag == JS_TAG_BOOL) return text_byte(&e->made, JS_VALUE_GET_BOOL(v) ? '1' : '0'), 1;
    if (tag == JS_TAG_UNDEFINED) v = JS_NULL;
    if (tag == JS_TAG_OBJECT || first == '{' || first == '[') return text_add(&e->made, "{}", 2), 1;
    int r = write_json(e, &e->made, v);
    if (r < 0) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    return r > 0;
}
void ob_hot_add(ObEngine *e, const uint8_t *text, size_t n) { text_add(&e->made, text, n); }

uint64_t ob_hot_made(ObEngine *e) { return e->made.len; }
void ob_hot_again(ObEngine *e, uint64_t from, uint64_t to) {
    text_room(&e->made, to - from);
    text_add(&e->made, e->made.at + from, to - from);
}
void ob_hot_drop_same(ObEngine *e, uint64_t from, uint64_t middle) {
    Text *t = &e->made;
    if (middle - from == t->len - middle && !memcmp(t->at + from, t->at + middle, middle - from)) t->len = middle;
}

void ob_hot_part(ObEngine *e, JSValueConst v, uint32_t name, JSValue *out) {
    JSObject *p = usual(e, v);
    JSProperty *found;
    JSShapeProperty *own = p ? find_own_property(&found, p, name) : NULL;
    *out = own && !(own->flags & JS_PROP_TMASK) ? found->u.value : JS_UNDEFINED;
}

int32_t ob_hot_document(ObEngine *e, const uint8_t *id, int32_t id_len, double ct, const char *text, int32_t len) {
    JSValue v = text ? whole_document(e, id, id_len, ct, text, len) : JS_NULL;
    return JS_IsException(v) ? 0 : push(e, v) >= 0;
}

/* ---------- Queries ---------- */

static Query *query_of(JSContext *ctx, JSValueConst v) { return JS_GetOpaque(v, engine_of(ctx)->query); }

static void query_free(JSRuntime *rt, JSValueConst v) {
    Query *q = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!q) return;
    JS_FreeValueRT(rt, q->db);
    JS_FreeValueRT(rt, q->whole);
    for (int i = 0; i < q->n; i++) JS_FreeValueRT(rt, q->bounds[i].field), JS_FreeValueRT(rt, q->bounds[i].value);
    js_free_rt(rt, q->bounds);
    js_free_rt(rt, q);
}
static void query_mark(JSRuntime *rt, JSValueConst v, JS_MarkFunc *mark) {
    Query *q = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!q) return;
    JS_MarkValue(rt, q->db, mark);
    JS_MarkValue(rt, q->whole, mark);
    for (int i = 0; i < q->n; i++) JS_MarkValue(rt, q->bounds[i].value, mark);
}
static const JSClassDef query_class = {"QueryImpl", .finalizer = query_free, .gc_mark = query_mark};
static const JSClassDef range_class = {"Object"};

/* query(database, table): the table by its number. */
NATIVE(query) {
    ObEngine *e = engine_of(ctx);
    Query *q = js_mallocz(ctx, sizeof *q);
    if (!q) return JS_EXCEPTION;
    JSValue v = JS_NewObjectClass(ctx, e->query);
    if (JS_IsException(v)) return js_free(ctx, q), v;
    q->db = js_dup(argv[0]);
    q->whole = JS_UNDEFINED;
    q->table = JS_VALUE_GET_INT(argv[1]);
    q->index = NO_INDEX;
    q->tables = e->tables;
    JS_VALUE_GET_OBJ(v)->u.opaque = q;
    return v;
}

/* The database a query belongs to, for fast.ts. A call that the engine runs goes on there. */
static JSValue query_db(ObEngine *e, Query *q) { return call_of(e, q->db) ? call_db(e, q->db) : js_dup(q->db); }

/* Hands over to onebase's query. Returns -1 if that threw: what's wrong with the range, for one. */
static int query_whole(ObEngine *e, Query *q) {
    JSContext *ctx = e->ctx;
    if (!JS_IsUndefined(q->whole)) return 0;
    JSValue bounds = JS_NewArray(ctx);
    if (JS_IsException(bounds)) return -1;
    for (int i = 0; i < q->n; i++) {
        Bound *b = &q->bounds[i];
        if (JS_SetPropertyUint32(ctx, bounds, i * 3, js_int32(b->op)) < 0 || JS_SetPropertyUint32(ctx, bounds, i * 3 + 1, js_dup(b->field)) < 0 || JS_SetPropertyUint32(ctx, bounds, i * 3 + 2, js_dup(b->value)) < 0) {
            JS_FreeValue(ctx, bounds);
            return -1;
        }
    }
    JSValue db = query_db(e, q);
    if (JS_IsException(db)) return JS_FreeValue(ctx, bounds), -1;
    JSValue args[5] = {db, js_int32(q->table), js_int32(q->index), bounds, js_bool(q->descending)};
    JSValue whole = JS_Call(ctx, e->hosts[WHOLE], JS_UNDEFINED, 5, vc(args));
    for (int i = 0; i < 5; i++) JS_FreeValue(ctx, args[i]);
    if (JS_IsException(whole)) return -1;
    q->whole = whole;
    return 0;
}

static void bounds_clear(JSContext *ctx, Query *q) {
    while (q->n) q->n--, JS_FreeValue(ctx, q->bounds[q->n].field), JS_FreeValue(ctx, q->bounds[q->n].value);
}

/* The same call of onebase's query. What returns the query itself there returns this one. */
static JSValue query_forward(JSContext *ctx, JSValueConst this_val, const char *method, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    Query *q = query_of(ctx, this_val);
    if (!q) return JS_ThrowTypeError(ctx, "%s() needs the query it belongs to", method);
    if (query_whole(e, q)) return JS_EXCEPTION;
    JSAtom name = JS_NewAtom(ctx, method);
    JSValue whole = js_dup(q->whole), v = JS_Invoke(ctx, whole, name, argc, argv);
    JS_FreeAtom(ctx, name);
    if (JS_IsObject(v) && JS_VALUE_GET_OBJ(v) == JS_VALUE_GET_OBJ(whole)) {
        JS_FreeValue(ctx, v);
        v = js_dup(this_val);
    }
    JS_FreeValue(ctx, whole);
    return v;
}
/* For an async method: what goes wrong is its promise's. */
static JSValue query_forward_async(JSContext *ctx, JSValueConst this_val, const char *method, int argc, JSValueConst *argv) {
    JSValue v = query_forward(ctx, this_val, method, argc, argv);
    if (!JS_IsException(v) || JS_IsUncatchableError(ctx->rt->current_exception)) return v;
    JSValue err = JS_GetException(ctx), promise = new_promise(ctx);
    if (!JS_IsException(promise)) fulfill_or_reject_promise(ctx, promise, err, true);
    JS_FreeValue(ctx, err);
    return promise;
}
static const char *const forwarded[] = {"withSearchIndex", "filter", "fullTableScan"};
static JSValue query_other(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int which) { return query_forward(ctx, this_val, forwarded[which], argc, argv); }
static JSValue query_paginate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) { return query_forward_async(ctx, this_val, "paginate", argc, argv); }
static JSValue query_iterate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Query *q = query_of(ctx, this_val);
    if (!q) return JS_ThrowTypeError(ctx, "not a query");
    if (query_whole(engine_of(ctx), q)) return JS_EXCEPTION;
    JSValue method = JS_GetProperty(ctx, q->whole, JS_ATOM_Symbol_asyncIterator);
    if (JS_IsException(method)) return method;
    JSValue v = JS_Call(ctx, method, q->whole, 0, NULL);
    JS_FreeValue(ctx, method);
    return v;
}
/* An app that returns a query itself, or prints it, gets what it did before. */
static JSValue query_to_json(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Query *q = query_of(ctx, this_val);
    if (!q || query_whole(engine_of(ctx), q)) return q ? JS_EXCEPTION : JS_UNDEFINED;
    return js_dup(q->whole);
}

/* Text that's one piece of one byte a character. */
static JSString *plain_text(JSValueConst v) {
    if (JS_VALUE_GET_TAG(v) != JS_TAG_STRING) return NULL;
    JSString *s = JS_VALUE_GET_STRING(v);
    return s->is_wide_char ? NULL : s;
}

/* q.eq(field, value) and the others, in the function given to withIndex(). */
static JSValue range_add(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int op) {
    ObEngine *e = engine_of(ctx);
    Query *q = e->ranging;
    if (!q) return js_dup(e->range); /* the range has been made already */
    JSValue value = js_dup(argv[1]);
    int tag = JS_VALUE_GET_NORM_TAG(value);
    if (tag != JS_TAG_INT && tag != JS_TAG_FLOAT64 && tag != JS_TAG_BOOL && tag != JS_TAG_NULL && tag != JS_TAG_UNDEFINED && !plain_text(value)) {
        if (tag != JS_TAG_STRING && tag != JS_TAG_STRING_ROPE) q->odd = 1;
        JSValue fine = JS_Call(ctx, e->hosts[WELL_FORMED], JS_UNDEFINED, 1, vc(&value));
        JS_FreeValue(ctx, value);
        value = JS_VALUE_GET_TAG(fine) == JS_TAG_STRING_ROPE ? js_linearize_string_rope(ctx, fine) : js_dup(fine);
        JS_FreeValue(ctx, fine);
        if (JS_IsException(value)) return value;
    }
    if (q->n == q->room) {
        Bound *more = js_realloc(ctx, q->bounds, (q->room * 2 + 3) * sizeof *more);
        if (!more) return JS_FreeValue(ctx, value), JS_EXCEPTION;
        q->bounds = more, q->room = q->room * 2 + 3;
    }
    q->bounds[q->n++] = (Bound){op, js_dup(argv[0]), value};
    return js_dup(e->range);
}

/* The plan as it is now. 0: onebase has to look at it. `limit`: below 0, none. */
static uint64_t query_plan(ObEngine *e, Query *q, int64_t limit) {
    Condition c[MOST_BOUNDS];
    if (q->tables != e->tables || q->odd || q->n > MOST_BOUNDS) return 0;
    for (int i = 0; i < q->n; i++) {
        JSString *field = plain_text(q->bounds[i].field);
        if (!field) return 0;
        c[i] = (Condition){q->bounds[i].op, JS_IsNull(q->bounds[i].value) || JS_IsUndefined(q->bounds[i].value), str8(field), field->len};
    }
    return ob_blood_plan(TABLES, q->table, q->index, q->descending, limit, c, q->n);
}

static JSValue query_with_index(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    Query *q = query_of(ctx, this_val);
    JSString *name = plain_text(argv[0]);
    int has_range = JS_ToBool(ctx, argv[1]);
    int index = !q || !name || !JS_IsUndefined(q->whole) || q->index != NO_INDEX || e->ranging || q->tables != e->tables || (has_range && !JS_IsFunction(ctx, argv[1])) ? -1
        : ob_blood_index(TABLES, q->table, str8(name), name->len);
    if (index < 0) return query_forward(ctx, this_val, "withIndex", argc, argv);
    q->index = index;
    if (has_range) {
        e->ranging = q;
        JSValue v = JS_Call(ctx, argv[1], JS_UNDEFINED, 1, vc(&e->range));
        e->ranging = NULL;
        if (JS_IsException(v)) return bounds_clear(ctx, q), v;
        JS_FreeValue(ctx, v);
        /* If there's something wrong with it, onebase says so now. */
        if (!query_plan(e, q, -1) && query_whole(e, q)) return bounds_clear(ctx, q), JS_EXCEPTION;
    }
    return js_dup(this_val);
}

static JSValue query_order(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    Query *q = query_of(ctx, this_val);
    JSString *way = plain_text(argv[0]);
    int descending = way && way->len == 4 && !memcmp(str8(way), "desc", 4);
    if (!q || !JS_IsUndefined(q->whole) || !(descending || (way && way->len == 3 && !memcmp(str8(way), "asc", 3)))) return query_forward(ctx, this_val, "order", argc, argv);
    q->descending = descending;
    return js_dup(this_val);
}

/* A property that's a number, or -1. */
static double number_of(JSContext *ctx, JSValueConst object, JSAtom name) {
    JSValue v = JS_GetProperty(ctx, object, name);
    double d = JS_VALUE_GET_TAG(v) == JS_TAG_INT ? JS_VALUE_GET_INT(v) : JS_TAG_IS_FLOAT64(JS_VALUE_GET_TAG(v)) ? JS_VALUE_GET_FLOAT64(v) : -1;
    JS_FreeValue(ctx, v);
    return d;
}
/* How many documents the call may still read, or -1: it's over a limit, or something isn't as usual. */
static double reads_left(ObEngine *e, JSValueConst budget) {
    JSValue exceeded = JS_GetProperty(e->ctx, budget, e->atoms[EXCEEDED]);
    int fine = JS_IsNull(exceeded);
    JS_FreeValue(e->ctx, exceeded);
    double reads = fine ? number_of(e->ctx, budget, e->atoms[READS]) : -1;
    if (reads < 0) return -1;
    return !e->most_reads ? 1e15 : e->most_reads > reads ? e->most_reads - reads : 0;
}
/* Counts them, as CallBudget.read(). */
static int count_reads(ObEngine *e, Query *q, int n) {
    JSContext *ctx = e->ctx;
    if (call_read(e, q->db, n)) return 0;
    JSValue db = query_db(e, q);
    if (JS_IsException(db)) return -1;
    JSValue budget = JS_GetProperty(ctx, db, e->atoms[BUDGET]);
    JS_FreeValue(ctx, db);
    if (JS_IsException(budget)) return -1;
    int bad = 0;
    if (reads_left(e, budget) >= n) {
        bad = JS_SetProperty(ctx, budget, e->atoms[READS], js_number(number_of(ctx, budget, e->atoms[READS]) + n)) < 0;
    } else {
        JSValue arg = js_int32(n), v = JS_Invoke(ctx, budget, e->atoms[READ], 1, vc(&arg));
        bad = JS_IsException(v);
        JS_FreeValue(ctx, v);
    }
    JS_FreeValue(ctx, budget);
    return bad ? -1 : 0;
}

/* What was read, for the call's list of that. */
static int note_read(ObEngine *e, Query *q, uint64_t plan) {
    JSContext *ctx = e->ctx;
    JSValue values[MOST_BOUNDS], keys = JS_UNDEFINED, key = JS_UNDEFINED;
    int runs = call_runs(e, q->db);
    if (runs) {
        if (!is_query(e, q->db)) return 0; /* a mutation's aren't noted */
    } else {
        JSValue db = query_db(e, q), set = JS_IsException(db) ? JS_EXCEPTION : JS_GetProperty(ctx, db, e->atoms[READ_SET]);
        JS_FreeValue(ctx, db);
        if (!JS_IsObject(set)) return JS_IsException(set) ? -1 : 0;
        keys = JS_GetProperty(ctx, set, e->atoms[READ_KEYS]);
        JS_FreeValue(ctx, set);
        if (JS_IsException(keys)) return -1;
    }
    for (int i = 0; i < q->n; i++) values[i] = q->bounds[i].value;
    text_clear(&e->made);
    int bad = !ob_blood_read_key(e, TABLES, plan, values, q->n);
    if (bad) JS_ThrowInternalError(ctx, "a read that can't be noted"); /* never seen: what it compares with is plain */
    else if (runs && call_noted(e, q->db, e->made.at, e->made.len)) return 0;
    else bad = JS_IsException(key = text_string(ctx, &e->made));
    if (!bad) {
        JSValue v = JS_Invoke(ctx, keys, JS_ATOM_push, 1, vc(&key));
        bad = JS_IsException(v);
        JS_FreeValue(ctx, v);
    }
    JS_FreeValue(ctx, key);
    JS_FreeValue(ctx, keys);
    return bad ? -1 : 0;
}

/* Answers with the last `n` values on the stack, `rounds` from now. Takes them. */
static JSValue query_done(ObEngine *e, Query *q, JSValueConst promise, int kind, uint64_t plan, int mark, int rounds) {
    JSContext *ctx = e->ctx;
    int n = e->used - mark, failed = 0;
    JSValue value;
    if (count_reads(e, q, n) || note_read(e, q, plan)) {
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return pop_to(e, mark), JS_EXCEPTION;
        pop_to(e, mark);
        value = JS_GetException(ctx);
        failed = 1;
    } else if (kind == COLLECT || kind == TAKE || n > 1) {
        e->used = mark;
        value = JS_NewArrayFrom(ctx, n, e->stack + mark);
        if (JS_IsException(value)) return value;
    } else {
        value = n ? js_dup(e->stack[mark]) : JS_NULL;
        pop_to(e, mark);
    }
    JSValue result = JS_UNDEFINED;
    if (kind == UNIQUE && n > 1 && !failed) {
        /* onebase words this. */
        JSValue args[4] = {js_int32(q->table), value, js_dup(promise), js_int32(rounds - 2)};
        result = JS_Call(ctx, e->hosts[NOT_UNIQUE], JS_UNDEFINED, 4, vc(args));
        JS_FreeValue(ctx, args[2]);
    } else if (answer(ctx, js_int32(rounds), promise, value, failed, JS_UNDEFINED, js_int32(0))) {
        result = JS_EXCEPTION;
    }
    JS_FreeValue(ctx, value);
    return result;
}

static sqlite3_stmt **plan_statement(ObEngine *e, uint64_t plan, int committed) {
    uint64_t hash = plan * 0x9e3779b97f4a7c15;
    struct Planned *at = &e->plans[committed * PLANS + (hash >> 32) % PLANS];
    if (!at->s || at->plan != plan) {
        sqlite3_finalize(at->s);
        at->plan = plan;
        at->s = ob_blood_prepare(TABLES, committed ? e->reader : e->db, plan);
    }
    return &at->s;
}

/* The values a plan's SQL has places for, in their order: eq, then the lower end, then the upper. */
static int bind_bounds(ObEngine *e, Query *q, sqlite3_stmt *s) {
    int at = 1;
    for (int part = 0; part < 3; part++) {
        for (int i = 0; i < q->n; i++) {
            Bound *b = &q->bounds[i];
            if ((b->op + 1) / 2 != part || (!part && (JS_IsNull(b->value) || JS_IsUndefined(b->value)))) continue;
            if (bind_value(e, s, at++, b->value)) return -1;
        }
    }
    return 0;
}

/* The values again, for onebase's way to run a statement. */
static JSValue list_bounds(JSContext *ctx, Query *q) {
    JSValue list = JS_NewArray(ctx);
    int at = 0;
    for (int part = 0; part < 3 && !JS_IsException(list); part++) {
        for (int i = 0; i < q->n; i++) {
            Bound *b = &q->bounds[i];
            if ((b->op + 1) / 2 != part || (!part && (JS_IsNull(b->value) || JS_IsUndefined(b->value)))) continue;
            JSValue v = JS_VALUE_GET_TAG(b->value) == JS_TAG_BOOL ? js_int32(JS_VALUE_GET_BOOL(b->value)) : js_dup(b->value);
            if (JS_SetPropertyUint32(ctx, list, at++, v) < 0) {
                JS_FreeValue(ctx, list);
                list = JS_EXCEPTION;
                break;
            }
        }
    }
    return list;
}

static uint64_t plan_of(JSValueConst *argv) { return (uint32_t)JS_VALUE_GET_INT(argv[3]) | (uint64_t)(uint32_t)JS_VALUE_GET_INT(argv[4]) << 32; }

/* The rows are there, or the reason why not: data is promise, query, kind, and the plan's two halves. */
static JSValue query_rows(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int failed, JSValueConst *data) {
    ObEngine *e = engine_of(ctx);
    if (failed) return answer(ctx, js_int32(2), data[0], argv[0], true, JS_UNDEFINED, js_int32(0)) ? JS_EXCEPTION : JS_UNDEFINED;
    JSValue docs = native_documents(ctx, JS_UNDEFINED, 1, argv);
    if (JS_IsException(docs)) return docs;
    int mark = e->used;
    JSObject *list = JS_VALUE_GET_OBJ(docs);
    for (uint32_t i = 0; i < list->u.array.count; i++) push(e, js_dup(list->u.array.u.values[i]));
    JS_FreeValue(ctx, docs);
    return query_done(e, query_of(ctx, data[1]), data[0], JS_VALUE_GET_INT(data[2]), plan_of(data), mark, 2);
}

/* The statement has to wait for its turn, or something is wrong: onebase's transaction takes it. */
static JSValue query_slow(ObEngine *e, Query *q, JSValueConst *data, uint64_t plan, double most) {
    JSContext *ctx = e->ctx;
    JSValue args[7];
    for (int by_name = 0; by_name < 2; by_name++) {
        text_clear(&e->made);
        ob_blood_sql(e, TABLES, plan, by_name);
        args[1 + by_name] = text_string(ctx, &e->made);
    }
    args[0] = query_db(e, q);
    args[3] = list_bounds(ctx, q);
    args[4] = js_number(most);
    args[5] = JS_NewCFunctionData(ctx, query_rows, 1, 0, 5, data);
    args[6] = JS_NewCFunctionData(ctx, query_rows, 1, 1, 5, data);
    int bad = 0;
    for (int i = 0; i < 7; i++) bad |= JS_IsException(args[i]);
    JSValue v = bad ? JS_EXCEPTION : JS_Call(ctx, e->hosts[SLOW], JS_UNDEFINED, 7, vc(args));
    for (int i = 0; i < 7; i++) JS_FreeValue(ctx, args[i]);
    return v;
}

/* Runs the SQL, a round after the call as onebase does: promise, query, kind, the plan's two halves, and how many rows at most. */
static JSValue query_job(JSContext *ctx, int argc, JSValueConst *argv) {
    ObEngine *e = engine_of(ctx);
    Query *q = query_of(ctx, argv[1]);
    uint64_t plan = plan_of(argv);
    double most;
    JS_ToFloat64(ctx, &most, argv[5]);
    /* Which connection, if it needn't wait. */
    int kind = 0;
    if (call_runs(e, q->db)) {
        kind = is_query(e, q->db) ? 4 : 0;
    } else {
        JSValue db = query_db(e, q), on = JS_IsException(db) ? JS_EXCEPTION : JS_Call(ctx, e->hosts[READY], JS_UNDEFINED, 1, vc(&db));
        JS_FreeValue(ctx, db);
        if (JS_IsException(on)) return on;
        kind = JS_VALUE_GET_INT(on);
    }
    if (kind < 0 || q->tables != e->tables) return query_slow(e, q, argv, plan, most);
    sqlite3 *db = kind & 4 ? e->reader : e->db;
    sqlite3_stmt **s = plan_statement(e, plan, kind >> 2);
    if (!*s) return query_slow(e, q, argv, plan, most);
    int mark = e->used, got = SQLITE_ERROR;
    if (!bind_bounds(e, q, *s)) {
        if (e->deadline) sqlite3_progress_handler(db, 10000, statement_late, e);
        got = ob_blood_rows(e, *s, most);
        if (e->deadline) sqlite3_progress_handler(db, 0, NULL, NULL);
    }
    sqlite3_reset(*s);
    sqlite3_clear_bindings(*s);
    if (got == SQLITE_DONE || got == SQLITE_ROW) return query_done(e, q, argv[0], JS_VALUE_GET_INT(argv[2]), plan, mark, 5);
    pop_to(e, mark);
    if (got == -1) return JS_EXCEPTION;
    if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
    sqlite3_finalize(*s);
    *s = NULL;
    return query_slow(e, q, argv, plan, most);
}

static JSValue query_run(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int kind) {
    static const char *const names[] = {"collect", "take", "first", "unique"};
    ObEngine *e = engine_of(ctx);
    Query *q = query_of(ctx, this_val);
    if (!q || !JS_IsUndefined(q->whole)) goto whole;
    int64_t limit = kind == COLLECT ? -1 : kind;
    if (kind == TAKE) {
        if (JS_VALUE_GET_TAG(argv[0]) != JS_TAG_INT || JS_VALUE_GET_INT(argv[0]) < 0) goto whole;
        limit = JS_VALUE_GET_INT(argv[0]);
    } else if (kind != COLLECT) limit = kind - 1;
    double left = call_reads_left(e, q->db);
    if (left < 0) {
        JSValue db = query_db(e, q), budget = JS_IsException(db) ? JS_EXCEPTION : JS_GetProperty(ctx, db, e->atoms[BUDGET]);
        JS_FreeValue(ctx, db);
        if (JS_IsException(budget)) return budget;
        left = JS_IsObject(budget) ? reads_left(e, budget) : -1;
        JS_FreeValue(ctx, budget);
    }
    if (left < 0 || limit > left) goto whole;
    uint64_t plan = query_plan(e, q, limit);
    if (!plan) goto whole;
    JSValue promise = new_promise(ctx);
    if (JS_IsException(promise)) return promise;
    JSValueConst args[6] = {promise, this_val, js_int32(kind), js_int32((int32_t)(uint32_t)plan), js_int32((int32_t)(plan >> 32)), js_number(limit < 0 ? left + 1 : limit)};
    if (JS_EnqueueJob(ctx, query_job, 6, args)) return JS_FreeValue(ctx, promise), JS_EXCEPTION;
    return promise;
whole:
    return query_forward_async(ctx, this_val, names[kind], argc, argv);
}

/* ---------- Writes ---------- */

/* Copies a document's fields into a new object, but for its id and creation time. Undefined ones too if `all`; if not, they take
   the field away. Returns -1 if that can't be done here. */
static int copy_fields(ObEngine *e, JSValueConst to, JSValueConst from, int all) {
    JSContext *ctx = e->ctx;
    JSObject *p = usual(e, from);
    if (!p) return -1;
    for (int i = 0; i < p->shape->prop_count; i++) {
        JSShapeProperty *name = &get_shape_prop(p->shape)[i];
        if (!is_key(e, name)) continue;
        if (name->flags & JS_PROP_TMASK) return -1;
        JSValue v = p->prop[i].u.value;
        if (name->atom == e->atoms[ID] || name->atom == e->atoms[CREATION]) {
            if (!all && !JS_IsUndefined(v)) return -1;
            continue;
        }
        if (JS_IsUndefined(v) && !all) JS_DeleteProperty(ctx, to, name->atom, 0);
        else if (JS_DefinePropertyValue(ctx, to, name->atom, js_dup(v), JS_PROP_C_W_E) < 0) return JS_FreeValue(ctx, JS_GetException(ctx)), -1;
    }
    return 0;
}

static int is_plain(ObEngine *e, JSValueConst v) {
    JSObject *p = usual(e, v);
    return p && (!p->shape->proto || p->shape->proto == JS_VALUE_GET_OBJ(e->ctx->class_proto[JS_CLASS_OBJECT]));
}

/* Whether it's a plain object without an id or creation time: those are never the app's to give. */
static int is_nameless(ObEngine *e, JSValueConst v) {
    if (!is_plain(e, v)) return 0;
    for (int i = ID; i <= CREATION; i++) {
        JSProperty *found;
        JSShapeProperty *own = find_own_property(&found, JS_VALUE_GET_OBJ(v), e->atoms[i]);
        if (own && ((own->flags & JS_PROP_TMASK) || !JS_IsUndefined(found->u.value))) return 0;
    }
    return 1;
}
NATIVE(plain) { return js_bool(is_nameless(engine_of(ctx), argv[0])); }

/* What a write stores: 0, a new document; 1, `before` with the fields of `value`; 2, `value` in place of `before`; 3, nothing any
   more. The text goes to `text`, and what changes by it to e->made, as keys. Returns 0 if onebase's own code has to do it, and -1
   if something was thrown. */
static int changed(ObEngine *e, int how, int table, JSValueConst id_, JSValueConst before, JSValueConst value, JSValueConst validator, JSValue *text) {
    JSContext *ctx = e->ctx;
    JSString *id = plain_text(id_);
    JSValue next = JS_UNDEFINED, docs[2];
    Text t = {0};
    int n = 0, done = 0;
    *text = JS_NULL;
    if (!id) return 0;
    if (how) docs[n++] = (JSValue)before;
    if (how < 3) {
        next = how == 0 ? js_dup(value) : JS_NewObject(ctx);
        if (JS_IsException(next)) return -1;
        if ((how == 1 && copy_fields(e, next, before, 1)) || (how && copy_fields(e, next, value, how == 2)) || !is_nameless(e, next)) goto no;
        if (!storable(e, next, 0)) goto no;
        if (JS_IsObject(validator)) {
            int fine = fits(e, validator, next, JS_UNDEFINED);
            if (fine < 0) JS_FreeValue(ctx, JS_GetException(ctx));
            if (fine <= 0) goto no;
        }
        int r = write_json(e, &t, next);
        if (r < 0) JS_FreeValue(ctx, JS_GetException(ctx));
        /* Half a character: see wellFormedJson() in database.ts. */
        if (r <= 0 || memmem(t.at, t.len, "\\ud", 3)) goto no;
        docs[n++] = next;
    }
    text_clear(&e->made);
    if (!ob_blood_write_keys(e, TABLES, table, str8(id), id->len, docs, n)) goto no;
    e->bytes = t.len;
    if (how < 3) *text = text_string(ctx, &t);
    done = JS_IsException(*text) ? -1 : 1;
no:
    free(t.at);
    JS_FreeValue(ctx, next);
    return done;
}

/* change(how, table, id, before, value, validator): the text a write stores, or null, and written() has what changes by it. undefined:
   onebase's own code has to do it. */
NATIVE(change) {
    ObEngine *e = engine_of(ctx);
    JSValue text;
    int done = changed(e, JS_VALUE_GET_INT(argv[0]), JS_VALUE_GET_INT(argv[1]), argv[2], argv[3], argv[4], argv[5], &text);
    if (done <= 0) return done ? JS_EXCEPTION : JS_UNDEFINED;
    JS_FreeValue(ctx, e->written);
    e->written = text_string(ctx, &e->made);
    if (!JS_IsException(e->written)) return text;
    e->written = JS_UNDEFINED;
    JS_FreeValue(ctx, text);
    return JS_EXCEPTION;
}
NATIVE(written) {
    ObEngine *e = engine_of(ctx);
    JSValue v = e->written;
    e->written = JS_UNDEFINED;
    return v;
}

/* spend(budget): counts the document of the last change() as written, as CallBudget.write(). false: onebase's own code has to, which
   says what's wrong. */
NATIVE(spend) {
    ObEngine *e = engine_of(ctx);
    JSValue exceeded = JS_GetProperty(ctx, argv[0], e->atoms[EXCEEDED]);
    int fine = JS_IsNull(exceeded);
    JS_FreeValue(ctx, exceeded);
    if (!fine) return JS_FALSE;
    Spent b = e->limits;
    b.writes = number_of(ctx, argv[0], e->atoms[WRITES]), b.bytes = number_of(ctx, argv[0], e->atoms[BYTES]);
    if (b.writes < 0 || b.bytes < 0 || !ob_blood_may_write(b, e->bytes)) return JS_FALSE;
    if (JS_SetProperty(ctx, argv[0], e->atoms[WRITES], js_number(b.writes + 1)) < 0 || JS_SetProperty(ctx, argv[0], e->atoms[BYTES], js_number(b.bytes + e->bytes)) < 0) return JS_EXCEPTION;
    return JS_TRUE;
}

/* rewrite(how, table, id, before, value, validator, budget): change(), spend() and the UPDATE in one, for a document that's there. If one
   of the first two can't, nothing has happened, and it's undefined. */
NATIVE(rewrite) {
    ObEngine *e = engine_of(ctx);
    JSValue text = native_change(ctx, this_val, 6, argv);
    if (!JS_IsString(text)) return text;
    JSValue counted = native_spend(ctx, this_val, 1, argv + 6);
    if (JS_IsException(counted) || !JS_VALUE_GET_BOOL(counted)) return JS_FreeValue(ctx, text), JS_IsException(counted) ? counted : JS_UNDEFINED;
    Statement *st = own_statement(e, 2, 0);
    int bad = !st || bind_value(e, st->s, 1, text) || bind_value(e, st->s, 2, argv[2]);
    if (!bad && sqlite3_step(st->s) != SQLITE_DONE) sql_failed(e, e->db), bad = 1;
    if (st) sqlite3_reset(st->s), sqlite3_clear_bindings(st->s);
    if (bad) return JS_FreeValue(ctx, text), JS_EXCEPTION;
    return text;
}

/* tables(json, limits, whole, ready, slow, wellFormed, notUnique): see fast.ts. Returns whether hot.blood can use them. */
NATIVE(tables) {
    ObEngine *e = engine_of(ctx);
    size_t n;
    const char *json = JS_ToCStringLen(ctx, &n, argv[0]);
    if (!json) return JS_EXCEPTION;
    /* As CallLimits in limits.ts names them. */
    static const char *const names[] = {"documentsRead", "documentBytes", "documentsWritten", "bytesWritten"};
    double *to[] = {&e->most_reads, &e->limits.document_bytes, &e->limits.most_writes, &e->limits.most_bytes};
    for (int i = 0; i < countof(names); i++) {
        JSValue v = JS_GetPropertyStr(ctx, argv[1], names[i]);
        JS_ToFloat64(ctx, to[i], v);
        JS_FreeValue(ctx, v);
    }
    for (int i = 0; i < HOSTS; i++) {
        JS_FreeValue(ctx, e->hosts[i]);
        e->hosts[i] = js_dup(argv[2 + i]);
    }
    int fine = ob_blood_tables(e, (const uint8_t *)json, n);
    JS_FreeCString(ctx, json);
    return js_bool(fine);
}

static const JSCFunctionListEntry query_methods[] = {
    JS_CFUNC_DEF("withIndex", 2, query_with_index), JS_CFUNC_DEF("order", 1, query_order), JS_CFUNC_DEF("paginate", 1, query_paginate), JS_CFUNC_DEF("toJSON", 0, query_to_json),
    JS_CFUNC_DEF("[Symbol.asyncIterator]", 0, query_iterate),
    JS_CFUNC_MAGIC_DEF("collect", 0, query_run, COLLECT), JS_CFUNC_MAGIC_DEF("take", 1, query_run, TAKE), JS_CFUNC_MAGIC_DEF("first", 0, query_run, FIRST), JS_CFUNC_MAGIC_DEF("unique", 0, query_run, UNIQUE),
    JS_CFUNC_MAGIC_DEF("withSearchIndex", 2, query_other, 0), JS_CFUNC_MAGIC_DEF("filter", 1, query_other, 1), JS_CFUNC_MAGIC_DEF("fullTableScan", 0, query_other, 2),
};
static const JSCFunctionListEntry range_methods[] = {
    JS_CFUNC_MAGIC_DEF("eq", 2, range_add, 0), JS_CFUNC_MAGIC_DEF("gt", 2, range_add, 1), JS_CFUNC_MAGIC_DEF("gte", 2, range_add, 2), JS_CFUNC_MAGIC_DEF("lt", 2, range_add, 3), JS_CFUNC_MAGIC_DEF("lte", 2, range_add, 4),
};

static void hot_start(ObEngine *e) {
    static const char *const atoms[ATOMS] = {"budget", "reads", "exceeded", "read", "readSet", "keys", "_id", "_creationTime", "writes", "bytes"};
    JSContext *ctx = e->ctx;
    for (int i = 0; i < ATOMS; i++) e->atoms[i] = JS_NewAtom(ctx, atoms[i]);
    for (int i = 0; i < HOSTS; i++) e->hosts[i] = JS_UNDEFINED;
    e->written = JS_UNDEFINED;
    JS_NewClassID(e->rt, &e->query);
    JS_NewClass(e->rt, e->query, &query_class);
    JSValue proto = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, proto, query_methods, countof(query_methods));
    JS_SetClassProto(ctx, e->query, proto);
    /* The same one for every query: nothing can be changed in it. */
    e->range = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, e->range, range_methods, countof(range_methods));
}
static void hot_end(ObEngine *e) {
    plans_end(e);
    free(e->words), free(e->names_text), free(e->made.at);
    for (int i = 0; i < ATOMS; i++) JS_FreeAtom(e->ctx, e->atoms[i]);
    for (int i = 0; i < HOSTS; i++) JS_FreeValue(e->ctx, e->hosts[i]);
    JS_FreeValue(e->ctx, e->range), JS_FreeValue(e->ctx, e->written);
}

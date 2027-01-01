/* An ordinary query or mutation of a client, from its message to its answer, without the script around the app's function. Part of
   quickjs.c, like hot.c.

   It does what onebase's own code does, in as many rounds of the queue of jobs. As soon as anything is out of the ordinary, the call
   goes on there: it asks for something of ctx that isn't here, has an error or goes over a limit, or waits for something when the turn
   is over. take() in js/fast.ts makes a Query or Mutation of all there is about it by then, and onebase's own ctx does the rest. So
   between two turns none runs here, and nothing has to be done in both places but what nearly every call does.

   What an action calls runs here too, unless another call has the engine: see begin().

   With Postgres a call is only tried here: see attempt(). */

/* The parts of ctx.db, those of ctx, and those of these: as PARTS in fast.ts. */
enum { GET, QUERY, NORMALIZE, INSERT, PATCH, REPLACE, REMOVE, AUTH, STORAGE, SCHEDULER, RUN_QUERY, RUN_MUTATION, IDENTITY, FILE_URL, RUN_AFTER, RUN_AT, PARTS, RETURNED = PARTS, FAILED };
/* What it needs from fast.ts, in this order. */
enum { READY_, CONTEXT, TAKE_OVER, TURN, PART, FORWARD, DATABASE, WRITE, OVER, SQL_FAILED, SETTLED, CLOSE, FINISH, CHECKED, KEPT, SAVED, COUNTED, TAKE_QUERY, FIRST_COUNTED, POKE, LEARN, ARGS, CONTEXT_INSIDE, ASKING, TAKE_INSIDE, CLOSE_INSIDE, UNDO_INSIDE, END_INSIDE, ASKED, FREE, TRIED, SORTED, ANSWERED, SEARCH, REFUSED, CALL_HOSTS };
enum { A_CALL, A_KIND, A_ARGS, A_ID, A_FROM, A_DB, A_GENERATION, A_PRECHECK, A_LAST_TIME, A_OVER, A_QUERY, A_AS, A_WHO, A_SITE, A_ASKED, A_PATH, A_TBL, A_CT, A_TEXT, A_OWN, CALL_ATOMS };

/* As HURRY_MS in driver.ts. */
#define HURRY_NS 100000000ll
#define TRY_MOST (1 << 20) /* and write, in characters */
#define TRY_NS 20000000ll /* how long one that's tried may take. After that others may have to wait, and it's for the script to see to that */
#define RECORDS 1000 /* as many as onebase's call log holds */
#define QUERY_RECORDS 250 /* as MOST_RECORDS in log.ts */
#define SEEN 1024
#define BUCKETS 64

/* One of the app's functions. */
typedef struct Known {
    JSValueConst self; /* an object that has this one, for the garbage collector: the app's code can hold on to a call of its own function */
    int query, mutation;          /* it's one that can run here */
    int inside;                   /* only others may call it, and no client */
    JSAtom name;
    JSValue k, fn, handler, args; /* as fast.ts knows it, onebase's function, its handler, and what its arguments have to be */
    int returns;                  /* it says what it returns */
    double expected;              /* how many ms it may take before it counts as slow */
    /* What it has done in Counted.second. */
    uint32_t n, over, hist[BUCKETS];
    double most, last;
    struct Known *next;
} Known;

/* A document it has written. */
typedef struct {
    int table;
    double ct;
    JSValue id, before, text; /* null: there's none, before or any more */
    char *keys;               /* what changes by it, each on a line */
    size_t keys_len;
} Wrote;

/* Something that one that's tried waits for, as it isn't here: see wait_for(). */
typedef struct {
    JSValue promise, context;
    JSValue call, id; /* of ctx.db.get(): who asks for which document. undefined: the script asks again itself */
    int wanted;       /* the table it has to be in, or -1 */
} Wait;

/* A function that another one called is a Call too: what they've read and written is all in the outermost. */
struct Call {
    Known *k;
    JSValue known, message, context, full, value;
    JSValue parts[PARTS]; /* of ctx and ctx.db, once they've been asked for */
    JSValue outer, promise; /* the call that called it, and what that waits for */
    JSValue caller;       /* what e->context was then: a ctx that was kept may be used in another call */
    JSValue child;        /* a mutation it has called, for as long as it runs: `nesting`. Everything else waits meanwhile */
    int depth, nesting;
    int mark, was_scheduled; /* what there was in the outermost when it began: how many in `wrote`, and `scheduled` */
    int failed;
    double at, start, reads, writes, bytes;
    int writing;          /* its writes that run now */
    int closed;           /* the function has returned */
    int scheduled;        /* it has something to do for later */
    int last;             /* of a batch: see kept() in driver.ts */
    int trying, gone;     /* see attempt() */
    Wait *waits;
    int waits_n;
    double generation;    /* of the code, when it began */
    int64_t note;         /* where its notes begin */
    Wrote *wrote;
    int n, room;
};

typedef struct {
    JSValue name, validator;
    int number, simple;
} Table;

/* What the transaction has done: see `redo` in driver.ts. */
typedef struct {
    int which; /* as in own_sql. For NOTE_LATER they're when, the job's id, its function and its arguments. */
    double ct;
    JSValue id, table, text;
} Note;
#define NOTE_LATER 11

typedef struct {
    double at, ms;
    Known *k;
    JSValue source, context;
} Record;

/* What the call log hasn't heard of yet. */
typedef struct {
    int64_t second;
    Known *known;
    Record *records; /* of mutations the last ones, of queries the first */
    int n, at;
} Counted;

struct Calls {
    JSClassID class, part, known;
    JSAtom of, atoms[CALL_ATOMS];
    JSValue runtime, slow, ctx[2], db[2], hosts[CALL_HOSTS]; /* those of mutations, then of queries */
    JSValue groups[3][2];     /* ctx.auth, ctx.storage and ctx.scheduler, as those */
    int scope;                /* where that is in what AsyncLocalStorage holds */
    double generation;
    Known **knowns;           /* by their names; as many places as a power of two */
    uint32_t knowns_n, knowns_room;
    Table *tables;
    int tables_n, table;      /* the one that was looked for last */

    JSValue running;          /* the call that runs, or undefined */
    int own;                  /* the turn began with one */
    int awaited;              /* an action has called a mutation that begins once nothing else runs here */
    int looked;               /* somebody has asked for what AsyncLocalStorage holds: there may be timers and so on */
    JSValue turn;             /* the call it began with */

    int writes;               /* the next one may begin at once: driver.ts has said so, and nothing else has written since */
    int64_t left;             /* how much may still be noted. Below 0: the call has a savepoint instead, and the next one has to ask again */
    Note *notes;
    int64_t notes_n, notes_room;
    JSValue *kept;            /* calls that are answered once the transaction is saved */
    int kept_from, kept_n, kept_room;
    int batch, others;        /* the last one is part of a batch that others can join; there are any at all, here or in driver.ts */

    int tries;                /* the database is Postgres: see attempt() */
    int trying, untold;       /* it's called now; the one that runs has left, and the script hasn't heard of it */
    int stopped;              /* code of one that was tried has been stopped, and what that threw hasn't been taken away */
    JSValue there, loaded;    /* the documents that are here already, by their ids; and the ids of those that the call has asked for */
    JSValue missed;           /* the id of the one that wasn't there */
    int loaded_n;
    int64_t until;

    JSAtom *indexed;          /* fields that an index is on, in any table: see same_keys() */
    int indexed_n;

    Counted counted[2]; /* mutations, queries */
    Text keys;
    struct { uint32_t hash, at, len; } *seen;

    /* What the query that runs has read, each once, as readKeys() in runtime.ts names it. `of`: the query a place was last used in. */
    Text read;
    struct { uint32_t hash, at, len, of; } *reads;
    uint32_t reads_n, reads_room, reads_of;
};

static Call *call_of(ObEngine *e, JSValueConst v) {
    return JS_IsObject(v) && JS_VALUE_GET_OBJ(v)->class_id == e->calls->class ? JS_VALUE_GET_OBJ(v)->u.opaque : NULL;
}
/* The outermost: a client's call. */
static JSValueConst root_of(ObEngine *e, JSValueConst v) {
    for (Call *c = call_of(e, v); JS_IsObject(c->outer); c = call_of(e, v)) v = c->outer;
    return v;
}
static Call *root_call(ObEngine *e, JSValueConst v) { return call_of(e, root_of(e, v)); }
/* Whether fast.ts has gone on with it. */
static int has_left(ObEngine *e, JSValueConst v) { return !JS_IsUndefined(root_call(e, v)->full) || root_call(e, v)->gone; }

/* Whether it's tried here, or was: then fast.ts can't go on with it. */
static int is_try(ObEngine *e, JSValueConst v) { return root_call(e, v)->trying || root_call(e, v)->gone; }
static void waits_drop(JSRuntime *rt, Call *c) {
    Wait *all = c->waits;
    int n = c->waits_n;
    c->waits = NULL, c->waits_n = 0;
    for (int i = 0; i < n; i++) JS_FreeValueRT(rt, all[i].promise), JS_FreeValueRT(rt, all[i].context), JS_FreeValueRT(rt, all[i].call), JS_FreeValueRT(rt, all[i].id);
    js_free_rt(rt, all);
}
/* The call that's tried has asked for something that isn't here. If it isn't the one that runs, nobody has to hear of it. */
static void leave(ObEngine *e, Call *c) {
    if (!c->trying) return;
    c->trying = 0, c->gone = 1;
    if (call_of(e, e->calls->running) == c) e->calls->untold = 1;
}
/* Stops it there. No `catch` in it can prevent that. */
static JSValue stop_try(ObEngine *e, Call *root) {
    leave(e, root);
    e->calls->stopped = 1;
    JS_ThrowInternalError(e->ctx, "not here");
    JS_SetUncatchableError(e->ctx, e->ctx->rt->current_exception);
    return JS_EXCEPTION;
}
/* Whether the one that runs has had its time. */
static int is_try_late(ObEngine *e) {
    struct Calls *all = e->calls;
    if (!all || !all->tries || !JS_IsObject(all->running) || !call_of(e, e->context) || !is_try(e, e->context) || time_of(e) < all->until) return 0;
    leave(e, root_call(e, e->context));
    return 1;
}

static void known_end(JSRuntime *rt, JSValueConst v) {
    Known *k = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!k) return;
    JS_FreeAtomRT(rt, k->name);
    JS_FreeValueRT(rt, k->k), JS_FreeValueRT(rt, k->fn), JS_FreeValueRT(rt, k->handler), JS_FreeValueRT(rt, k->args);
    free(k);
}
static void known_mark(JSRuntime *rt, JSValueConst v, JS_MarkFunc *mark) {
    Known *k = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (k) JS_MarkValue(rt, k->k, mark), JS_MarkValue(rt, k->fn, mark), JS_MarkValue(rt, k->handler, mark), JS_MarkValue(rt, k->args, mark);
}
static const JSClassDef known_class = {"Known", .finalizer = known_end, .gc_mark = known_mark};
static Known *known_keep(Known *k) { return js_dup(k->self), k; }
static void known_free(JSRuntime *rt, Known *k) { JS_FreeValueRT(rt, unsafe_unconst(k->self)); }

static void call_free(JSRuntime *rt, JSValueConst v) {
    Call *c = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!c) return;
    JS_FreeValueRT(rt, c->message), JS_FreeValueRT(rt, c->context), JS_FreeValueRT(rt, c->full), JS_FreeValueRT(rt, c->value);
    JS_FreeValueRT(rt, c->outer), JS_FreeValueRT(rt, c->caller), JS_FreeValueRT(rt, c->promise), JS_FreeValueRT(rt, c->child);
    for (int i = 0; i < PARTS; i++) JS_FreeValueRT(rt, c->parts[i]);
    for (int i = 0; i < c->n; i++) {
        Wrote *w = &c->wrote[i];
        JS_FreeValueRT(rt, w->id), JS_FreeValueRT(rt, w->before), JS_FreeValueRT(rt, w->text);
        js_free_rt(rt, w->keys);
    }
    js_free_rt(rt, c->wrote);
    waits_drop(rt, c);
    JS_FreeValueRT(rt, c->known); /* not by way of c->k, which may be gone if both are garbage */
    js_free_rt(rt, c);
}
static void call_mark(JSRuntime *rt, JSValueConst v, JS_MarkFunc *mark) {
    Call *c = JS_VALUE_GET_OBJ(v)->u.opaque;
    if (!c) return;
    JS_MarkValue(rt, c->known, mark), JS_MarkValue(rt, c->message, mark), JS_MarkValue(rt, c->context, mark), JS_MarkValue(rt, c->full, mark), JS_MarkValue(rt, c->value, mark);
    JS_MarkValue(rt, c->outer, mark), JS_MarkValue(rt, c->caller, mark), JS_MarkValue(rt, c->promise, mark), JS_MarkValue(rt, c->child, mark);
    for (int i = 0; i < PARTS; i++) JS_MarkValue(rt, c->parts[i], mark);
    for (int i = 0; i < c->n; i++) JS_MarkValue(rt, c->wrote[i].before, mark);
    for (int i = 0; i < c->waits_n; i++) JS_MarkValue(rt, c->waits[i].promise, mark), JS_MarkValue(rt, c->waits[i].context, mark), JS_MarkValue(rt, c->waits[i].call, mark);
}
static const JSClassDef call_class = {"Call", .finalizer = call_free, .gc_mark = call_mark};

/* ---------- When the script goes on with it ---------- */

static Known *known_named(struct Calls *all, JSAtom name) {
    for (uint32_t i = name; all->knowns_room; i++) {
        Known *k = all->knowns[i & (all->knowns_room - 1)];
        if (!k || k->name == name) return k;
    }
    return NULL;
}

static JSValueConst own_value(JSObject *p, JSAtom name) {
    JSProperty *found;
    JSShapeProperty *own = find_own_property(&found, p, name);
    return own && !(own->flags & JS_PROP_TMASK) ? found->u.value : JS_UNDEFINED;
}

static JSValue host(ObEngine *e, int which, int n, JSValueConst *args) { return JS_Call(e->ctx, e->calls->hosts[which], JS_UNDEFINED, n, args); }

/* What AsyncLocalStorage holds in it, as enter() in fast.ts. Most never ask. */
static JSValueConst call_context(ObEngine *e, Call *c) {
    if (!JS_IsUndefined(c->context)) return c->context;
    Call *root = c;
    while (JS_IsObject(root->outer)) root = call_of(e, root->outer);
    if (root->trying || root->gone) return stop_try(e, root);
    if (!JS_IsObject(c->outer)) return c->context = host(e, CONTEXT, 2, (JSValueConst[]){c->k->k, c->message});
    Call *outer = call_of(e, c->outer);
    JSValueConst of = call_context(e, outer);
    if (JS_IsException(of)) return outer->context = JS_UNDEFINED, JS_EXCEPTION;
    return c->context = host(e, CONTEXT_INSIDE, 2, (JSValueConst[]){c->k->k, of});
}
static JSValue context_out(ObEngine *e, JSValueConst v) {
    Call *c = call_of(e, v);
    if (!c) return js_dup(v);
    e->calls->looked = 1;
    JSValueConst context = call_context(e, c);
    if (JS_IsException(context)) return c->context = JS_UNDEFINED, JS_EXCEPTION;
    return js_dup(context);
}

/* Whether it only sees what has been committed. A query that a mutation asked sees what that has written. */
static int is_query(ObEngine *e, JSValueConst v) { return root_call(e, v)->k->query; }

/* The query that runs has read this. */
static void read_place(struct Calls *all, uint32_t hash, uint32_t at, uint32_t len) {
    uint32_t i = hash;
    while (all->reads[i & (all->reads_room - 1)].of == all->reads_of) i++;
    all->reads[i & (all->reads_room - 1)] = (typeof(all->reads[0])){hash, at, len, all->reads_of};
}
static void read_note(struct Calls *all, const char *key, size_t n) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < n; i++) hash = (hash ^ (uint8_t)key[i]) * 16777619;
    if (all->reads_n * 2 >= all->reads_room) {
        typeof(all->reads) old = all->reads;
        uint32_t room = all->reads_room;
        all->reads_room = room ? room * 2 : 64;
        if (!(all->reads = calloc(all->reads_room, sizeof *old))) abort();
        for (uint32_t i = 0; i < room; i++)
            if (old[i].of == all->reads_of) read_place(all, old[i].hash, old[i].at, old[i].len);
        free(old);
    }
    for (uint32_t i = hash;; i++) {
        typeof(all->reads[0]) *r = &all->reads[i & (all->reads_room - 1)];
        if (r->of != all->reads_of) break;
        if (r->hash == hash && r->len == n && !memcmp(all->read.at + r->at, key, n)) return;
    }
    read_place(all, hash, all->read.len, n);
    all->reads_n++;
    text_add(&all->read, key, n);
    text_byte(&all->read, '\n'); /* there's none in a key: a value is there as JSON */
}
static void reads_clear(struct Calls *all) {
    text_clear(&all->read);
    all->reads_n = 0;
    if (++all->reads_of) return;
    memset(all->reads, 0, all->reads_room * sizeof *all->reads);
    all->reads_of = 1;
}

/* After as many reads, a call only tells their keys and no longer which part of an index each was, so what's kept of it stays small. */
enum { MOST_PARTS = 200 };

/* Notes what a query of ctx.db read, by its key. 0: it isn't up to the engine. */
static int call_noted(ObEngine *e, JSValueConst db, const char *key, size_t n) {
    if (!call_of(e, db) || has_left(e, db)) return 0;
    if (!is_query(e, db)) return 1;
    if (e->calls->reads_n >= MOST_PARTS && n > 2 && !memcmp(key, "w|", 2)) {
        const char *end = key + n;
        for (int i = 0; i < 2; i++) key = (const char *)memmem(key, end - key, "!|", 2) + 2;
        n = end - key;
    }
    read_note(e->calls, key, n);
    return 1;
}

static void drop_parts(ObEngine *e, Call *c) {
    for (int i = 0; i < PARTS; i++) {
        JSValue part = c->parts[i];
        c->parts[i] = JS_UNDEFINED;
        JS_FreeValue(e->ctx, part);
    }
}

static int is_running(ObEngine *e, JSValueConst v) { return JS_IsObject(e->calls->running) && JS_VALUE_GET_OBJ(e->calls->running) == JS_VALUE_GET_OBJ(v); }

/* A query's take(). */
static JSValue take_query(ObEngine *e, JSValueConst v, JSValueConst context) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = call_of(e, v);
    JSValue keys = JS_NewArray(ctx);
    int bad = JS_IsException(keys), runs = is_running(e, v);
    const char *key = all->read.at, *end = key + all->read.len;
    for (int at = 0; runs && !bad && key < end; at++) {
        const char *to = memchr(key, '\n', end - key);
        bad = JS_SetPropertyUint32(ctx, keys, at, JS_NewStringLen(ctx, key, to - key)) < 0;
        key = to + 1;
    }
    JSValue full = bad ? JS_EXCEPTION : host(e, TAKE_QUERY, 7, (JSValueConst[]){c->k->k, c->message, js_number(c->start), context, js_bool(runs), js_number(c->reads), keys});
    JS_FreeValue(ctx, keys);
    return full;
}

static JSValueConst call_full(ObEngine *e, JSValueConst v);

/* What it is from here on for a function that another one called: see inside() and asking() in fast.ts. */
static JSValueConst full_inside(ObEngine *e, JSValueConst v) {
    Call *c = call_of(e, v), *outer = call_of(e, c->outer);
    JSValueConst of = call_full(e, c->outer);
    if (JS_IsException(of) || !JS_IsUndefined(c->full)) return JS_IsException(of) ? of : c->full;
    JSValue full;
    if (c->k->query) {
        full = outer->k->query ? js_dup(of) : host(e, ASKING, 1, &of);
    } else {
        int runs = JS_IsObject(outer->child) && call_of(e, outer->child) == c;
        full = host(e, TAKE_INSIDE, 10, (JSValueConst[]){of, c->k->k, js_bool(runs), js_bool(c->closed), js_bool(c->failed), js_int32(c->writing), js_bool(c->nesting),
            js_int32(c->mark), js_int32(c->depth), js_bool(c->was_scheduled)});
    }
    if (JS_IsException(full)) return JS_EXCEPTION;
    c->full = full;
    drop_parts(e, c);
    return full;
}

/* Nothing runs here now. Whoever waits for that hears of it. */
static void call_next(ObEngine *e) {
    if (!e->calls->awaited) return;
    e->calls->awaited = 0;
    JSValue r = host(e, FREE, 0, NULL);
    if (JS_IsException(r) && !JS_IsUncatchableError(e->ctx->rt->current_exception)) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
}

/* The Query or Mutation it is from here on. An exception if it can't be made. */
static JSValueConst call_full(ObEngine *e, JSValueConst v) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = call_of(e, v);
    if (is_try(e, v)) return stop_try(e, root_call(e, v));
    if (all->tries) return JS_FreeValue(ctx, host(e, REFUSED, 0, NULL)), JS_EXCEPTION; /* one that was tried, and has returned */
    if (!JS_IsUndefined(c->full)) return c->full;
    if (JS_IsObject(c->outer)) return full_inside(e, v);
    JSValueConst context = call_context(e, c);
    if (JS_IsException(context)) return c->context = JS_UNDEFINED, JS_EXCEPTION;
    JSValue full, wrote = JS_UNDEFINED;
    if (c->k->query) {
        full = take_query(e, v, context);
        goto taken;
    }
    wrote = JS_NewArray(ctx);
    int bad = JS_IsException(wrote);
    for (int i = 0, at = 0; i < c->n && !bad; i++) {
        Wrote *w = &c->wrote[i];
        JSValue parts[] = {js_dup(all->tables[w->table].name), js_dup(w->id), js_dup(w->before), js_number(w->ct), js_dup(w->text), JS_NewStringLen(ctx, w->keys, w->keys_len)};
        for (int j = 0; j < countof(parts); j++) bad |= JS_SetPropertyUint32(ctx, wrote, at++, parts[j]) < 0;
    }
    /* Where the notes begin of each mutation that runs in it. */
    JSValue notes = JS_NewArray(ctx);
    bad |= JS_IsException(notes);
    for (Call *in = c; JS_IsObject(in->child) && !bad;) {
        in = call_of(e, in->child);
        bad |= JS_SetPropertyUint32(ctx, notes, in->depth - 1, js_number(in->note)) < 0;
    }
    JSValueConst args[] = {c->k->k, c->message, js_number(c->at), js_number(c->start), context, js_bool(is_running(e, v)), js_bool(c->closed), js_int32(c->writing),
        js_number(c->reads), js_number(c->writes), js_number(c->bytes), wrote, c->value, js_number(c->note), js_bool(c->nesting), js_bool(c->scheduled), notes};
    full = bad ? JS_EXCEPTION : host(e, TAKE_OVER, countof(args), args);
    JS_FreeValue(ctx, notes);
taken:
    JS_FreeValue(ctx, wrote);
    if (JS_IsException(full)) return JS_EXCEPTION;
    c->full = full;
    drop_parts(e, c);
    if (is_running(e, v)) {
        JSValue running = all->running;
        all->running = JS_UNDEFINED;
        JS_FreeValue(ctx, running); /* somebody has `v` */
        call_next(e);
    }
    for (Call *in = c; JS_IsObject(in->child); in = call_of(e, in->child))
        if (JS_IsException(call_full(e, in->child))) return JS_EXCEPTION;
    return full;
}

/* One of its writes is over. */
static void call_over(ObEngine *e, JSValueConst v) {
    if (!has_left(e, v)) {
        call_of(e, v)->writing--;
        return;
    }
    JSValueConst full = call_full(e, v);
    JSValue r = JS_IsException(full) ? JS_EXCEPTION : host(e, OVER, 1, &full);
    JS_FreeValue(e->ctx, JS_IsException(r) ? JS_GetException(e->ctx) : r);
}

static int call_runs(ObEngine *e, JSValueConst db) {
    Call *c = call_of(e, db), *root;
    if (!c || has_left(e, db)) return 0;
    if ((root = root_call(e, db))->trying && call_of(e, e->calls->running) != root) return 0; /* it waits, and another one's code has called its */
    /* What a query does goes by who asked. */
    while (c->k->query && JS_IsObject(c->outer)) c = call_of(e, c->outer);
    return !c->closed && !c->nesting;
}
static JSValue call_db(ObEngine *e, JSValueConst db) {
    JSValueConst full = call_full(e, db);
    return JS_IsException(full) ? JS_EXCEPTION : host(e, DATABASE, 1, &full);
}
static double call_reads_left(ObEngine *e, JSValueConst db) {
    if (!call_runs(e, db)) return -1;
    double reads = root_call(e, db)->reads;
    return !e->most_reads ? 1e15 : e->most_reads > reads ? e->most_reads - reads : 0;
}
static int call_read(ObEngine *e, JSValueConst db, int n) {
    if (call_reads_left(e, db) < n) return 0;
    root_call(e, db)->reads += n;
    return 1;
}

/* ---------- ctx.db ---------- */

static int same_text(JSValueConst v, const char *text, size_t n) {
    JSString *s = plain_text(v);
    return s && s->len == n && !memcmp(str8(s), text, n);
}
/* A table of the app's, or -1. */
static int table_named(ObEngine *e, const char *name, size_t n) {
    struct Calls *all = e->calls;
    if (all->table < all->tables_n && same_text(all->tables[all->table].name, name, n)) return all->table;
    for (int i = 0; i < all->tables_n; i++)
        if (same_text(all->tables[i].name, name, n)) return all->table = i;
    return -1;
}
static int table_of(ObEngine *e, JSValueConst name) {
    JSString *s = plain_text(name);
    return s ? table_named(e, (const char *)str8(s), s->len) : -1;
}

/* The same among those that are here already. -1: it isn't, so it has to be asked for. Postgres gives an object's fields back in an order
   of its own, and those of a document that has just been written aren't in it yet. */
static int find_there(ObEngine *e, JSValueConst id, JSValue *doc, double *ct, int *table) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = JS_IsObject(all->running) ? call_of(e, all->running) : NULL;
    JSString *s = plain_text(id);
    JSValue text = JS_UNDEFINED;
    if (!c || !c->trying || !s || c->n > 64) return -1;
    for (int i = c->n; i-- > 0 && JS_IsUndefined(text);) {
        Wrote *w = &c->wrote[i];
        if (!same_text(w->id, (const char *)str8(s), s->len)) continue;
        if (JS_IsNull(w->text)) return 0;
        *table = w->table, *ct = w->ct;
        text = host(e, SORTED, 1, vc(&w->text));
    }
    if (JS_IsUndefined(text)) {
        JSMapState *there = JS_GetOpaque(all->there, JS_CLASS_MAP);
        JSMapRecord *r = there ? map_find_record(ctx, there, id) : NULL;
        if (!r) return JS_FreeValue(ctx, all->missed), all->missed = js_dup(id), -1;
        if (JS_IsObject(all->loaded)) JS_SetPropertyUint32(ctx, all->loaded, all->loaded_n++, js_dup(id));
        if (!JS_IsObject(r->value)) return 0;
        JSObject *kept = JS_VALUE_GET_OBJ(r->value);
        if ((*table = table_of(e, own_value(kept, all->atoms[A_TBL]))) < 0) return -1;
        JS_ToFloat64(ctx, ct, own_value(kept, all->atoms[A_CT]));
        text = JS_ToBool(ctx, own_value(kept, all->atoms[A_OWN])) ? host(e, SORTED, 1, vc(&r->value)) : js_dup(own_value(kept, all->atoms[A_TEXT]));
    }
    size_t n;
    const char *json = JS_IsException(text) ? NULL : JS_ToCStringLen(ctx, &n, text);
    JS_FreeValue(ctx, text);
    *doc = json ? whole_document(e, str8(s), s->len, *ct, json, n) : JS_EXCEPTION;
    JS_FreeCString(ctx, json);
    if (!JS_IsException(*doc)) return 1;
    *doc = JS_NULL;
    JS_FreeValue(ctx, JS_GetException(ctx));
    return -1;
}

/* Finds a document. `committed`: as queries see it. 1: here it is; 0, there's none; -1, only fast.ts can tell. */
static int find_document(ObEngine *e, int committed, JSValueConst id, JSValue *doc, double *ct, int *table, int64_t *row) {
    JSContext *ctx = e->ctx;
    if (e->calls->tries) return *row = 0, find_there(e, id, doc, ct, table);
    Statement *st = own_statement(e, committed ? 8 : 5, committed);
    JSString *s = plain_text(id);
    int found = -1;
    if (st && s && s->len && !sqlite3_bind_text(st->s, 1, (const char *)str8(s), s->len, SQLITE_STATIC)) {
        int got = sqlite3_step(st->s);
        if (got == SQLITE_DONE) found = 0;
        if (got == SQLITE_ROW && (*table = table_named(e, (const char *)sqlite3_column_text(st->s, 1), sqlite3_column_bytes(st->s, 1))) >= 0) {
            *ct = sqlite3_column_double(st->s, st->ct);
            *doc = column_document(e, st);
            *row = sqlite3_column_int64(st->s, 4);
            if (!JS_IsException(*doc)) found = 1;
        }
    }
    if (st) sqlite3_reset(st->s), sqlite3_clear_bindings(st->s);
    if (found < 0 && JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
    return found;
}

static int may_write(ObEngine *e, Call *c, double size) {
    const Spent *most = &e->limits;
    return ob_blood_may_write(most->document_bytes, most->most_writes, most->most_bytes, c->writes, c->bytes, size);
}

/* ---------- Patches that change no index ----------

   Most patches change fields that no index is on. SQLite has a statement of its own for those, see engines/sqlite.patch, and it's for
   this file to use it only if that's so. Which fields have an index is read from the schema that the statement is made for. If that
   changes, by a deploy here or in another process, the statement fails before it does anything, and it's all done again. */

#define SAME_KEYS 0x40 /* SQLITE_PREPARE_SAME_KEYS */

static void forget_indexed(ObEngine *e) {
    struct Calls *all = e->calls;
    statement_end(e, &e->own[7]);
    while (all->indexed_n) JS_FreeAtom(e->ctx, all->indexed[--all->indexed_n]);
    free(all->indexed);
    all->indexed = NULL;
}
static int is_word(char c) { return isalnum((unsigned char)c) || c == '_' || c == '$'; }

/* Takes the fields from what made an index. As dialect.ts writes it: json_extract(doc, '$.a.b'). 0: there's something else in it. */
static int read_indexed(ObEngine *e, const char *sql) {
    struct Calls *all = e->calls;
    static const char before[] = "json_extract(", after[] = "doc, '$.";
    const char *end = strstr(sql, " WHERE tbl = '"), *at = strstr(sql, "documents");
    if (!at) return 0;
    if (!end) end = sql + strlen(sql);
    for (; (at = strstr(at, "doc")) && at < end; at += 3) {
        if (is_word(at[-1]) || is_word(at[3])) continue;
        if (at - sql < sizeof before || memcmp(at - (sizeof before - 1), before, sizeof before - 1) || strncmp(at, after, sizeof after - 1)) return 0;
        const char *name = at + sizeof after - 1;
        int n = 0;
        while (is_word(name[n])) n++;
        if (!n || (name[n] != '.' && name[n] != '\'')) return 0;
        if (!(all->indexed = realloc(all->indexed, (all->indexed_n + 1) * sizeof(JSAtom)))) abort();
        all->indexed[all->indexed_n++] = JS_NewAtomLen(e->ctx, name, n);
    }
    return 1;
}

/* The statement for them, or NULL. */
static Statement *same_statement(ObEngine *e) {
    Statement *st = &e->own[7];
    if (st->s) return st;
    forget_indexed(e);
    sqlite3_stmt *indexes = NULL;
    int fine = !sqlite3_prepare_v2(e->db, "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'documents' AND sql NOT NULL", -1, &indexes, NULL), got = SQLITE_DONE;
    while (fine && (got = sqlite3_step(indexes)) == SQLITE_ROW) fine = read_indexed(e, (const char *)sqlite3_column_text(indexes, 0));
    sqlite3_finalize(indexes);
    if (fine && got == SQLITE_DONE && !sqlite3_prepare_v3(e->db, own_sql[6], -1, SQLITE_PREPARE_PERSISTENT | SAME_KEYS, &st->s, NULL)) return st;
    forget_indexed(e);
    return NULL;
}

/* Whether a patch leaves all indexes as they are. */
static int same_keys(ObEngine *e, JSValueConst patch) {
    struct Calls *all = e->calls;
    if (!same_statement(e)) return 0;
    JSObject *p = JS_VALUE_GET_OBJ(patch);
    JSShapeProperty *own = get_shape_prop(p->shape);
    for (int i = 0; i < p->shape->prop_count; i++)
        for (int j = 0; j < all->indexed_n; j++)
            if (own[i].atom == all->indexed[j]) return 0;
    return 1;
}

/* The statement that a note stands for. `row`: where the document is, or 0. `same`: same_keys() has said so. Returns
   whether it failed. */
static int perform(ObEngine *e, const Note *n, int64_t row, int same) {
    if (e->calls->tries) return 0; /* held.ts sends it, with those of others */
    Statement *st = same ? same_statement(e) : own_statement(e, row ? 6 : n->which, 0);
    if (!st) return 1;
    int bad = n->which == 1 || n->which == NOTE_LATER ? bind_value(e, st->s, 1, n->id) || bind_value(e, st->s, 2, n->table) || sqlite3_bind_double(st->s, 3, n->ct) || bind_value(e, st->s, 4, n->text)
        : row ? bind_value(e, st->s, 1, n->text) || sqlite3_bind_int64(st->s, 2, row) || bind_value(e, st->s, 3, n->id)
        : n->which == 2 ? bind_value(e, st->s, 1, n->text) || bind_value(e, st->s, 2, n->id) : bind_value(e, st->s, 1, n->id);
    int got = bad ? SQLITE_DONE : sqlite3_step(st->s);
    if (same && got == SQLITE_SCHEMA) return forget_indexed(e), perform(e, n, row, 0);
    if (got != SQLITE_DONE) sql_failed(e, e->db), bad = 1;
    sqlite3_reset(st->s), sqlite3_clear_bindings(st->s);
    return bad;
}

/* A statement of its own has failed. What it means for the transaction, driver.ts says. */
static int write_failed(ObEngine *e, JSValueConst v) {
    JSContext *ctx = e->ctx;
    JSValue err = JS_GetException(ctx), why = JS_EXCEPTION;
    if (!JS_IsUncatchableError(err) && !JS_IsException(call_full(e, v))) why = host(e, SQL_FAILED, 1, vc(&err));
    else return JS_Throw(ctx, err), -1;
    JS_FreeValue(ctx, err);
    if (!JS_IsException(why)) JS_Throw(ctx, why);
    return -1;
}

static void note_free(ObEngine *e, Note *n) { JS_FreeValue(e->ctx, n->id), JS_FreeValue(e->ctx, n->table), JS_FreeValue(e->ctx, n->text); }
static void notes_drop(ObEngine *e) {
    while (e->calls->notes_n) note_free(e, &e->calls->notes[--e->calls->notes_n]);
}
/* Notes what it has done, if there's room: undoing a call takes only what was noted before it, so it doesn't matter if its own doesn't fit. */
static void note_keep(ObEngine *e, Note note, size_t size) {
    struct Calls *all = e->calls;
    if (all->left <= 0) return note_free(e, &note);
    if (all->notes_n == all->notes_room) {
        all->notes_room = all->notes_room * 2 + 64;
        if (!(all->notes = realloc(all->notes, all->notes_room * sizeof note))) abort();
    }
    all->notes[all->notes_n++] = note;
    all->left -= 1000 + (int64_t)size;
}

/* Writes a document, notes that for driver.ts, and what has changed for whoever reads it. What changed() found is still in e->made.
   Takes `text`. Returns -1 if it failed, and then the call goes on in fast.ts. */
static int write_document(ObEngine *e, JSValueConst v, int which, int table, JSValueConst id, JSValueConst before, double ct, JSValue text, int64_t row, int same) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = root_call(e, v);
    char *keys = js_malloc(ctx, e->made.len + 1);
    if (c->n == c->room) {
        Wrote *more = js_realloc(ctx, c->wrote, (c->room * 2 + 2) * sizeof *more);
        if (!more) keys = (js_free(ctx, keys), NULL);
        else c->wrote = more, c->room = c->room * 2 + 2;
    }
    Note note = {which, ct, js_dup(id), js_dup(all->tables[table].name), js_dup(text)};
    if (!keys || perform(e, &note, row, same)) {
        js_free(ctx, keys);
        note_free(e, &note), JS_FreeValue(ctx, text);
        return write_failed(e, v);
    }
    memcpy(keys, e->made.at, e->made.len);
    c->wrote[c->n++] = (Wrote){table, ct, js_dup(id), js_dup(before), text, keys, e->made.len};
    c->writes += 1;
    c->bytes += e->bytes;
    note_keep(e, note, e->bytes);
    return 0;
}

/* A promise for something that isn't here. Once there's nothing else to do in the call, it's told to the script: that it waits. Then resume() goes on. */
static JSValue wait_for(ObEngine *e, JSValueConst v, JSValueConst id, int wanted) {
    JSContext *ctx = e->ctx;
    Call *root = root_call(e, v);
    e->calls->missed = (JS_FreeValue(ctx, e->calls->missed), JS_UNDEFINED);
    Wait *more = js_realloc(ctx, root->waits, (root->waits_n + 1) * sizeof *more);
    if (!more) return JS_EXCEPTION;
    root->waits = more;
    JSValue promise = new_promise(ctx);
    if (!JS_IsException(promise)) more[root->waits_n++] = (Wait){js_dup(promise), js_dup(e->context), JS_IsUndefined(id) ? JS_UNDEFINED : js_dup(v), js_dup(id), wanted};
    return promise;
}

static JSValue get_document(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    int named = argc > 1, wanted = -1, table;
    JSValueConst id = argc ? argv[named] : JS_UNDEFINED;
    if (named) {
        char tag[4];
        JSString *s = plain_text(id);
        if ((wanted = table_of(e, argv[0])) < 0 || !s || !is_id(s)) return JS_UNDEFINED;
        table_tag(JS_VALUE_GET_STRING(argv[0]), tag);
        if (memcmp(tag, str8(s) + 16, 4)) return JS_UNDEFINED;
    }
    JSValue doc = JS_NULL, promise;
    double ct;
    int64_t row;
    int query = is_query(e, v), found = find_document(e, query, id, &doc, &ct, &table, &row);
    if (found < 0 && e->calls->tries && !JS_IsUndefined(e->calls->missed)) return wait_for(e, v, id, wanted);
    if (found < 0 || (found && named && table != wanted) || !call_read(e, v, found)) return JS_FreeValue(ctx, doc), JS_UNDEFINED;
    if (query) {
        Text *key = &e->made;
        text_clear(key);
        text_add(key, "i|", 2);
        text_add(key, (const char *)str8(plain_text(id)), plain_text(id)->len);
        read_note(e->calls, key->at, key->len);
    }
    promise = new_promise(ctx);
    if (!JS_IsException(promise) && answer(ctx, js_int32(4), promise, doc, false, JS_UNDEFINED, JS_UNDEFINED)) JS_FreeValue(ctx, promise), promise = JS_EXCEPTION;
    JS_FreeValue(ctx, doc);
    return promise;
}

/* What an insert says is over a round after the write is. */
static JSValue insert_document(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = call_of(e, v);
    int table = argc > 1 ? table_of(e, argv[0]) : -1;
    if (table < 0 || !all->tables[table].simple) return JS_UNDEFINED;
    JSValue id = native_id(ctx, JS_UNDEFINED, 1, argv), text, promise;
    if (JS_IsException(id)) return id;
    /* nextCreationTime(). It's only set if there is a document. */
    double ct = floor(clock_ms(CLOCK_REALTIME)), before = number_of(ctx, all->runtime, all->atoms[A_LAST_TIME]);
    if (ct <= before) ct = before + 0.001;
    int done = changed(e, 0, all->tables[table].number, id, JS_UNDEFINED, argv[1], all->tables[table].validator, ct, &text);
    if (done <= 0 || !may_write(e, root_call(e, v), e->bytes)) return JS_FreeValue(ctx, id), JS_FreeValue(ctx, text), done < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    if (JS_SetProperty(ctx, all->runtime, all->atoms[A_LAST_TIME], js_number(ct)) < 0) return JS_FreeValue(ctx, id), JS_FreeValue(ctx, text), JS_EXCEPTION;
    promise = new_promise(ctx);
    if (JS_IsException(promise)) return JS_FreeValue(ctx, id), JS_FreeValue(ctx, text), promise;
    c->writing++;
    int bad = write_document(e, v, 1, table, id, JS_NULL, ct, text, 0, 0);
    if (bad) {
        JS_FreeValue(ctx, id);
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return JS_FreeValue(ctx, promise), JS_EXCEPTION;
        id = JS_GetException(ctx);
    }
    if (answer(ctx, js_int32(bad ? 1 : 6), promise, id, bad, v, js_int32(1))) JS_FreeValue(ctx, promise), promise = JS_EXCEPTION;
    JS_FreeValue(ctx, id);
    return promise;
}

/* Patches, replaces or deletes a document, five rounds after the app has asked for it. The arguments: how many rounds, the promise,
   the call, what to do, the id, the document, the new value, its creation time, its table and its rowid. */
static JSValue change_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, change_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    ObEngine *e = engine_of(ctx);
    int how = JS_VALUE_GET_INT(argv[3]), table = JS_VALUE_GET_INT(argv[8]), done = 0;
    Table *t = &e->calls->tables[table];
    if (!has_left(e, argv[2])) {
        JSValue text;
        double ct, row;
        JS_ToFloat64(ctx, &ct, argv[7]), JS_ToFloat64(ctx, &row, argv[9]);
        done = changed(e, how, t->number, argv[4], argv[5], argv[6], t->validator, ct, &text);
        if (done > 0 && !may_write(e, root_call(e, argv[2]), e->bytes)) JS_FreeValue(ctx, text), done = 0;
        if (done > 0 && write_document(e, argv[2], how == 3 ? 3 : 2, table, argv[4], argv[5], ct, text, how == 3 ? 0 : (int64_t)row, how == 1 && !e->calls->tries && same_keys(e, argv[6]))) done = -1;
    }
    if (!done) {
        /* onebase's own code does it, or says what's wrong. */
        JSValueConst full = call_full(e, argv[2]), args[] = {full, argv[3], t->name, argv[5], argv[6]};
        JSValue v = JS_IsException(full) ? JS_EXCEPTION : host(e, WRITE, countof(args), args);
        done = JS_IsException(v) ? -1 : 1;
        JS_FreeValue(ctx, v);
    }
    if (done > 0) return answer(ctx, js_int32(how == 3 ? 6 : 7), argv[1], JS_UNDEFINED, false, argv[2], js_int32(0)) ? JS_EXCEPTION : JS_UNDEFINED;
    if (JS_IsUncatchableError(ctx->rt->current_exception)) return JS_EXCEPTION;
    JSValue err = JS_GetException(ctx);
    int bad = answer(ctx, js_int32(1), argv[1], err, true, argv[2], js_int32(0));
    JS_FreeValue(ctx, err);
    return bad ? JS_EXCEPTION : JS_UNDEFINED;
}

/* `how`: as for changed(). */
static JSValue change_document(ObEngine *e, JSValueConst v, int how, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    int most = how == 3 ? 1 : 2, named = argc > most, table;
    if (argc < most) return JS_UNDEFINED;
    JSValueConst id = argv[named], value = how == 3 ? JS_UNDEFINED : argv[named + 1];
    if (how < 3 && !is_nameless(e, value)) return JS_UNDEFINED;
    JSValue doc = JS_NULL, promise;
    double ct;
    int64_t row;
    if (find_document(e, 0, id, &doc, &ct, &table, &row) <= 0) return JS_UNDEFINED;
    /* Deleting a user ends their sign-ins too. */
    if (!all->tables[table].simple || (named && table_of(e, argv[0]) != table) || (how == 3 && same_text(all->tables[table].name, "users", 5))) return JS_FreeValue(ctx, doc), JS_UNDEFINED;
    promise = new_promise(ctx);
    JSValueConst args[] = {js_int32(5), promise, v, js_int32(how), id, doc, value, js_number(ct), js_int32(table), js_number(row)};
    if (!JS_IsException(promise) && JS_EnqueueJob(ctx, change_job, countof(args), args)) JS_FreeValue(ctx, promise), promise = JS_EXCEPTION;
    if (!JS_IsException(promise)) call_of(e, v)->writing++;
    JS_FreeValue(ctx, doc);
    return promise;
}

static JSValue start_query(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    int table = argc ? table_of(e, argv[0]) : -1;
    if (table < 0 || e->calls->tables[table].number < 0) return JS_UNDEFINED;
    if (e->calls->tries) return host(e, SEARCH, 1, argv);
    return native_query(e->ctx, JS_UNDEFINED, 2, (JSValueConst[]){v, js_int32(e->calls->tables[table].number)});
}

/* ---------- The rest of ctx ----------

   As with ctx.db, undefined means that nothing has happened, and it's for fast.ts. */

/* ctx.auth.getUserIdentity() */
static JSValue tell_who(ObEngine *e, JSValueConst v) {
    JSValueConst who = own_value(JS_VALUE_GET_OBJ(call_of(e, v)->message), e->calls->atoms[A_WHO]);
    JSValue promise = new_promise(e->ctx);
    if (JS_IsException(promise)) return promise;
    if (is_query(e, v) && is_running(e, root_of(e, v))) read_note(e->calls, "@", 1);
    fulfill_or_reject_promise(e->ctx, promise, JS_IsUndefined(who) ? JS_NULL : who, false);
    return promise;
}

/* ctx.storage.getUrl(id) */
static JSValue file_url(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    if (e->calls->tries) return JS_UNDEFINED;
    int query = is_query(e, v), got = SQLITE_ERROR;
    JSString *id = argc ? plain_text(argv[0]) : NULL;
    Statement *st = id ? own_statement(e, query ? 13 : 12, query) : NULL;
    if (st && !sqlite3_bind_text(st->s, 1, (const char *)str8(id), id->len, SQLITE_STATIC)) got = sqlite3_step(st->s);
    if (st) sqlite3_reset(st->s), sqlite3_clear_bindings(st->s);
    if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
    JSString *site = plain_text(own_value(JS_VALUE_GET_OBJ(e->calls->runtime), e->calls->atoms[A_SITE]));
    if ((got != SQLITE_ROW && got != SQLITE_DONE) || !site) return JS_UNDEFINED;
    Text *t = &e->made;
    text_clear(t);
    if (query) {
        text_add(t, "i|", 2);
        text_add(t, (const char *)str8(id), id->len);
        read_note(e->calls, t->at, t->len);
    }
    JSValue url = JS_NULL, promise;
    if (got == SQLITE_ROW) {
        static const char path[] = "/api/storage/";
        text_clear(t);
        text_add(t, (const char *)str8(site), site->len);
        text_add(t, path, sizeof path - 1);
        text_add(t, (const char *)str8(id), id->len);
        url = js_new_string8_len(ctx, t->at, t->len);
        if (JS_IsException(url)) return url;
    }
    promise = new_promise(ctx);
    if (!JS_IsException(promise) && answer(ctx, js_int32(4), promise, url, false, JS_UNDEFINED, JS_UNDEFINED)) JS_FreeValue(ctx, promise), promise = JS_EXCEPTION;
    JS_FreeValue(ctx, url);
    return promise;
}

/* The function that the app means, as `api.messages.list` or "messages:list". NULL: only onebase can tell, or it hasn't run yet. */
static Known *function_meant(ObEngine *e, JSValueConst ref) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    if (number_of(ctx, all->runtime, all->atoms[A_GENERATION]) != all->generation) return NULL;
    JSValue path = JS_IsObject(ref) ? JS_GetProperty(ctx, ref, all->atoms[A_PATH]) : js_dup(ref);
    Known *k = NULL;
    if (plain_text(path)) {
        JSAtom name = JS_ValueToAtom(ctx, path);
        if (!(k = known_named(all, name)) && name != JS_ATOM_NULL) {
            JS_FreeValue(ctx, host(e, LEARN, 1, vc(&path)));
            k = known_named(all, name);
        }
        JS_FreeAtom(ctx, name);
    }
    JS_FreeValue(ctx, path);
    if (JS_HasException(ctx) && !JS_IsUncatchableError(ctx->rt->current_exception)) JS_FreeValue(ctx, JS_GetException(ctx));
    return JS_HasException(ctx) ? NULL : k;
}

/* ctx.scheduler.runAfter(ms, function, args), or runAt(when, ...) */
static JSValue run_later(ObEngine *e, JSValueConst v, int after, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    if (argc < 2 || is_query(e, v)) return JS_UNDEFINED;
    JSValueConst when = argv[0];
    if (!after && JS_IsObject(when) && JS_VALUE_GET_OBJ(when)->class_id == JS_CLASS_DATE) when = JS_VALUE_GET_OBJ(when)->u.object_data;
    double at;
    if (!JS_IsNumber(when) || JS_ToFloat64(ctx, &at, when) || isnan(at)) return JS_UNDEFINED;
    if (after) at = floor(clock_ms(CLOCK_REALTIME)) + (at > 0 ? at : 0);
    Known *k = function_meant(e, argv[1]);
    if (!k) return JS_HasException(ctx) ? JS_EXCEPTION : JS_UNDEFINED;
    Text *t = &e->made;
    text_clear(t);
    int none = argc < 3 || JS_IsUndefined(argv[2]) || JS_IsNull(argv[2]), written = none ? 1 : write_json(e, t, argv[2]);
    if (none) text_add(t, "{}", 2);
    if (written < 0) {
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return JS_EXCEPTION;
        JS_FreeValue(ctx, JS_GetException(ctx));
    }
    /* toJSON() is the app's: it may have done anything. */
    if (written <= 0 || !call_runs(e, v)) return JS_UNDEFINED;
    Note note = {NOTE_LATER, at, JS_UNDEFINED, JS_AtomToString(ctx, k->name), JS_NewStringLen(ctx, t->at, t->len)};
    size_t size = t->len;
    note.id = native_id(ctx, JS_UNDEFINED, 1, vc(&note.id));
    JSValue promise = new_promise(ctx), id = js_dup(note.id);
    if (JS_IsException(note.id) || JS_IsException(note.table) || JS_IsException(note.text) || JS_IsException(promise)) return note_free(e, &note), JS_FreeValue(ctx, promise), JS_EXCEPTION;
    call_of(e, v)->writing++;
    int bad = perform(e, &note, 0, 0);
    if (bad) {
        note_free(e, &note), JS_FreeValue(ctx, id);
        write_failed(e, v);
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return JS_FreeValue(ctx, promise), JS_EXCEPTION;
        id = JS_GetException(ctx);
    } else {
        note_keep(e, note, size);
        root_call(e, v)->scheduled = 1;
    }
    if (answer(ctx, js_int32(4), promise, id, bad, v, js_int32(1))) JS_FreeValue(ctx, promise), promise = JS_EXCEPTION;
    JS_FreeValue(ctx, id);
    return promise;
}

/* ---------- Functions that call another ----------

   A query runs in the same turn as its caller, and its answer is there a round after its own. A mutation begins three rounds after it
   was asked for. When it has returned, or failed, what it still does has to end, and then what a failed one has written is undone:
   onebase has savepoints for that, but the notes are enough, and with none there's nothing to undo. All that's for fast.ts, as is
   whatever its caller does meanwhile. The rounds are counted here in any case. */

static JSValue make_part(ObEngine *e, JSValueConst v, int which);
static JSValue run_handler(ObEngine *e, JSValueConst v, JSValueConst args);
static JSValue new_call(ObEngine *e, Known *k, JSValueConst message);

static JSValue call_inside(ObEngine *e, JSValueConst v, Known *k) {
    Call *outer = call_of(e, v), *root = root_call(e, v), *c;
    JSValue in = new_call(e, k, outer->message);
    if (JS_IsException(in)) return in;
    c = call_of(e, in);
    c->outer = js_dup(v), c->caller = js_dup(e->context);
    c->promise = new_promise(e->ctx);
    if (JS_IsException(c->promise)) return c->promise = JS_UNDEFINED, JS_FreeValue(e->ctx, in), JS_EXCEPTION;
    c->depth = outer->depth + 1;
    c->mark = root->n, c->was_scheduled = root->scheduled;
    return in;
}

/* Whether checkArgs() in code.ts has nothing against them. 0: it has, or only that can tell. */
static int fit_args(ObEngine *e, const Known *k, JSValueConst args) {
    return !is_plain(e, args) ? 0 : JS_IsObject(k->args) ? fits(e, k->args, args, JS_NULL) : 1;
}

/* Runs its function, and has it say how it ended. */
static int start_inside(ObEngine *e, JSValueConst v, JSValueConst args) {
    JSContext *ctx = e->ctx;
    Call *c = call_of(e, v);
    JSValue before = e->context, checked = JS_IsObject(args) ? js_dup(args) : JS_UNDEFINED, result = JS_EXCEPTION;
    if (JS_IsUndefined(args) || JS_IsNull(args)) checked = JS_NewObject(ctx);
    int fine = JS_IsException(checked) ? -1 : JS_IsUndefined(checked) ? 0 : fit_args(e, c->k, checked);
    if (fine <= 0) {
        JS_FreeValue(ctx, checked);
        checked = fine < 0 ? JS_EXCEPTION : host(e, ARGS, 2, (JSValueConst[]){c->k->k, args});
    }
    if (!JS_IsException(checked)) {
        contexts_keep(e); /* what's queued so far is the caller's */
        e->context = js_dup(v);
        result = run_handler(e, v, checked);
        contexts_keep(e);
        JS_FreeValue(ctx, e->context);
        e->context = before;
        JS_FreeValue(ctx, checked);
    }
    if (!JS_IsException(result)) {
        JSValue promise = js_promise_resolve(ctx, ctx->promise_ctor, 1, vc(&result), 0);
        JSValue ok = make_part(e, v, RETURNED), failed = make_part(e, v, FAILED);
        JSValueConst none[2] = {JS_UNDEFINED, JS_UNDEFINED};
        int bad = JS_IsException(promise) || JS_IsException(ok) || JS_IsException(failed) || perform_promise_then(ctx, promise, none, (JSValueConst[]){ok, failed});
        JS_FreeValue(ctx, result), JS_FreeValue(ctx, promise), JS_FreeValue(ctx, ok), JS_FreeValue(ctx, failed);
        return bad ? -1 : 0;
    }
    return JS_IsUncatchableError(ctx->rt->current_exception) ? -1 : 1;
}

/* ctx.runQuery(function, args) */
static JSValue run_query(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    Known *k = argc ? function_meant(e, argv[0]) : NULL;
    if (!k || !k->query || !call_runs(e, v)) return JS_HasException(ctx) ? JS_EXCEPTION : JS_UNDEFINED;
    JSValue in = call_inside(e, v, k);
    if (JS_IsException(in)) return in;
    JSValue promise = js_dup(call_of(e, in)->promise);
    int threw = start_inside(e, in, argc > 1 ? argv[1] : JS_UNDEFINED);
    if (threw > 0) {
        JSValue err = JS_GetException(ctx);
        threw = answer(ctx, js_int32(2), promise, err, true, JS_UNDEFINED, JS_UNDEFINED);
        JS_FreeValue(ctx, err);
    }
    JS_FreeValue(ctx, in);
    return threw ? JS_FreeValue(ctx, promise), JS_EXCEPTION : promise;
}

/* Its caller hears how it ended, and goes on as itself. */
static int answer_inside(ObEngine *e, Call *c, JSValueConst value, int failed) {
    contexts_keep(e); /* what's queued so far is its own */
    JSValue before = e->context;
    e->context = js_dup(c->caller);
    int bad = answer(e->ctx, js_int32(1), c->promise, value, failed, JS_UNDEFINED, JS_UNDEFINED);
    contexts_keep(e);
    JS_FreeValue(e->ctx, e->context);
    e->context = before;
    return bad;
}
static int queue_inside(JSContext *ctx, JSJobFunc *job, int rounds, JSValueConst v) { return JS_EnqueueJob(ctx, job, 2, (JSValueConst[]){js_int32(rounds), v}); }

/* Its caller goes on. */
static JSValue end_inside_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, end_inside_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    ObEngine *e = engine_of(ctx);
    Call *c = call_of(e, argv[1]), *outer = call_of(e, c->outer);
    JSValue child = outer->child;
    if (has_left(e, argv[1])) {
        JSValueConst full = call_full(e, argv[1]);
        JSValue v = JS_IsException(full) ? JS_EXCEPTION : host(e, END_INSIDE, 1, &full);
        if (JS_IsException(v)) return v;
        JS_FreeValue(ctx, v);
    }
    outer->nesting = 0, outer->child = JS_UNDEFINED;
    drop_parts(e, c);
    r = answer_inside(e, c, c->value, c->failed);
    JS_FreeValue(ctx, child);
    return r ? JS_EXCEPTION : JS_UNDEFINED;
}
static JSValue undo_inside_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, undo_inside_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    ObEngine *e = engine_of(ctx);
    Call *c = call_of(e, argv[1]);
    if (has_left(e, argv[1]) || e->calls->notes_n > c->note || root_call(e, argv[1])->n > c->mark) {
        JSValueConst full = call_full(e, argv[1]);
        JSValue v = JS_IsException(full) ? JS_EXCEPTION : host(e, UNDO_INSIDE, 1, &full);
        if (JS_IsException(v)) return v;
        JS_FreeValue(ctx, v);
    }
    return queue_inside(ctx, end_inside_job, 9, argv[1]) ? JS_EXCEPTION : JS_UNDEFINED;
}
/* `rounds`: fewer if it had to wait for something. */
static int after_inside(JSContext *ctx, JSValueConst v, int waited) {
    int failed = call_of(engine_of(ctx), v)->failed;
    return queue_inside(ctx, failed ? undo_inside_job : end_inside_job, (failed ? 2 : 8) - waited, v);
}
static JSValue close_inside_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, close_inside_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    ObEngine *e = engine_of(ctx);
    Call *c = call_of(e, argv[1]);
    if (has_left(e, argv[1]) || c->writing || c->nesting) {
        int failed = c->failed;
        c->failed = 0; /* fast.ts isn't to take it for one that has ended */
        JSValueConst full = call_full(e, argv[1]);
        c->failed = failed;
        JSValue over = JS_IsException(full) ? JS_EXCEPTION : host(e, CLOSE_INSIDE, 3, (JSValueConst[]){full, js_bool(failed), argv[1]});
        if (JS_IsException(over)) return over;
        if (!JS_ToBool(ctx, over)) return JS_UNDEFINED; /* over_inside() */
    }
    c->closed = 1;
    return after_inside(ctx, argv[1], 0) ? JS_EXCEPTION : JS_UNDEFINED;
}
/* nested(call): what it still did is over. */
NATIVE(nested) { return after_inside(ctx, argv[0], 1) ? JS_EXCEPTION : JS_UNDEFINED; }

/* Its function has returned, or failed with what's thrown now. */
static JSValue inside_settled(ObEngine *e, JSValueConst v, JSValueConst value, int failed) {
    JSContext *ctx = e->ctx;
    Call *c = call_of(e, v);
    JSValue checked = failed || (!JS_IsUndefined(value) && !c->k->returns) ? js_dup(value) : c->k->returns ? host(e, CHECKED, 2, (JSValueConst[]){c->k->k, value}) : JS_NULL;
    if (JS_IsException(checked)) {
        if (JS_IsUncatchableError(ctx->rt->current_exception)) return checked;
        checked = JS_GetException(ctx), failed = 1;
    }
    int bad;
    if (c->k->query) {
        drop_parts(e, c);
        bad = answer_inside(e, c, checked, failed);
        JS_FreeValue(ctx, checked);
    } else {
        c->value = checked, c->failed = failed;
        bad = queue_inside(ctx, close_inside_job, 1, v);
    }
    return bad ? JS_EXCEPTION : JS_UNDEFINED;
}

static JSValue start_inside_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, start_inside_job, argc, argv);
    if (r) return r < 0 ? JS_EXCEPTION : JS_UNDEFINED;
    ObEngine *e = engine_of(ctx);
    r = start_inside(e, argv[1], argv[2]);
    if (r <= 0) return r ? JS_EXCEPTION : JS_UNDEFINED;
    JSValue err = JS_GetException(ctx), v = inside_settled(e, argv[1], err, 1);
    JS_FreeValue(ctx, err);
    return v;
}

/* ctx.runMutation(function, args) */
static JSValue run_mutation(ObEngine *e, JSValueConst v, int argc, JSValueConst *argv) {
    JSContext *ctx = e->ctx;
    Call *c = call_of(e, v);
    Known *k = argc && !c->k->query ? function_meant(e, argv[0]) : NULL;
    /* What it has written so far has to be noted, or it couldn't be done again without the other. */
    if (!k || !k->mutation || !call_runs(e, v) || c->writing || e->calls->left <= 0) return JS_HasException(ctx) ? JS_EXCEPTION : JS_UNDEFINED;
    JSValue in = call_inside(e, v, k), promise;
    if (JS_IsException(in)) return in;
    promise = js_dup(call_of(e, in)->promise);
    if (JS_EnqueueJob(ctx, start_inside_job, 3, (JSValueConst[]){js_int32(3), in, argc > 1 ? argv[1] : JS_UNDEFINED})) return JS_FreeValue(ctx, in), JS_FreeValue(ctx, promise), JS_EXCEPTION;
    c->nesting = 1, c->child = in;
    return promise;
}

/* ---------- The end of a call ---------- */

static JSValue free_result(ObEngine *e, JSValue v) { return JS_IsException(v) ? v : (JS_FreeValue(e->ctx, v), JS_UNDEFINED); }

/* It has failed, or fast.ts has to see what it returned. `how`: see settled() there. */
enum { FULFILLED, REJECTED, PLAIN, THROWN };
static JSValue call_settled(ObEngine *e, JSValueConst v, JSValueConst value, int how) {
    JSValueConst full = call_full(e, v);
    return JS_IsException(full) ? JS_EXCEPTION : free_result(e, host(e, SETTLED, 3, (JSValueConst[]){full, value, js_int32(how)}));
}

static int call_answer(ObEngine *e, Call *c);
/* The action that waits for it, as an Asked of fast.ts, or undefined. */
static JSValueConst asked_by(ObEngine *e, const Call *c) { return own_value(JS_VALUE_GET_OBJ(c->message), e->calls->atoms[A_ASKED]); }
/* Tells it. `later`: in a turn of its own. */
static int tell_asked(ObEngine *e, JSValueConst asked, JSValueConst value, int later) {
    JSValue r = host(e, ASKED, 3, (JSValueConst[]){asked, value, js_bool(later)});
    JS_FreeValue(e->ctx, r);
    return JS_IsException(r);
}
static void call_count(ObEngine *e, Call *c, double now);

/* As Query.finish(). */
static JSValue query_close(ObEngine *e, JSValueConst v, JSValueConst value) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = call_of(e, v);
    /* If somebody has asked for its context, it may have read the clock or who is calling. */
    if (JS_IsUndefined(c->full) && JS_IsUndefined(c->context)) {
        JSValue checked = c->k->returns ? host(e, CHECKED, 2, (JSValueConst[]){c->k->k, value}) : JS_IsUndefined(value) ? JS_NULL : js_dup(value);
        if (JS_IsException(checked)) {
            if (JS_IsUncatchableError(ctx->rt->current_exception)) return checked;
            JSValue err = JS_GetException(ctx), r = call_settled(e, v, err, REJECTED);
            JS_FreeValue(ctx, err);
            return r;
        }
        c->value = checked;
        if (JS_IsUndefined(c->full) && JS_IsUndefined(c->context) && (JS_IsObject(asked_by(e, c)) || call_answer(e, c))) {
            c->closed = 1;
            drop_parts(e, c);
            call_count(e, c, clock_ms(CLOCK_MONOTONIC));
            JSValue running = all->running;
            all->running = JS_UNDEFINED;
            int bad = JS_IsObject(asked_by(e, c)) && tell_asked(e, asked_by(e, c), c->value, 0);
            JS_FreeValue(ctx, running);
            if (!bad) call_next(e);
            return bad ? JS_EXCEPTION : JS_UNDEFINED;
        }
    }
    JSValueConst full = call_full(e, v);
    return JS_IsException(full) ? JS_EXCEPTION : free_result(e, host(e, CLOSE, 2, (JSValueConst[]){full, value}));
}

/* The one that was tried is done, or has left, or waits: writes.ts goes on, as itself. */
enum { LEFT, DONE, WAITS };
static void tell_tried(ObEngine *e, int how) {
    JSContext *ctx = e->ctx;
    contexts_keep(e); /* what's queued so far is the call's */
    JSValue before = e->context, running = how == DONE ? JS_UNDEFINED : e->calls->running;
    if (how != DONE) e->calls->running = JS_UNDEFINED, e->calls->untold = 0;
    if (how == LEFT && call_of(e, running)) waits_drop(e->rt, call_of(e, running));
    e->context = JS_UNDEFINED;
    JSValue r = host(e, TRIED, 1, (JSValueConst[]){how == WAITS ? (JSValueConst)running : js_bool(how)});
    contexts_keep(e);
    e->context = before;
    JS_FreeValue(ctx, JS_IsException(r) ? JS_GetException(ctx) : r);
    JS_FreeValue(ctx, running);
}

/* A job has ended. Returns whether a call that's tried has left in it: then that was all, whatever it threw. */
static int calls_left(ObEngine *e, int threw) {
    if (!e->calls || !e->calls->tries) return 0;
    int untold = e->calls->untold, stopped = e->calls->stopped;
    e->calls->stopped = 0;
    /* What it had begun side by side ends later, each with an error of its own. So does what others of its waited for. */
    if (!untold && !(threw && (stopped || (call_of(e, e->context) && root_call(e, e->context)->gone)))) return 0;
    if (threw) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    if (untold) tell_tried(e, LEFT);
    return 1;
}

/* As Mutation.close() and finish(). */
static JSValue call_close(ObEngine *e, JSValueConst v, JSValueConst value) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Call *c = call_of(e, v);
    if (c->gone) return JS_UNDEFINED;
    if (c->trying && call_of(e, all->running) != c) return leave(e, c), JS_UNDEFINED;
    if (c->k->query) return query_close(e, v, value);
    if (JS_IsUndefined(c->full) && !c->writing && !c->nesting) {
        JSValue checked = c->k->returns ? host(e, CHECKED, 2, (JSValueConst[]){c->k->k, value}) : JS_IsUndefined(value) ? JS_NULL : js_dup(value);
        if (JS_IsException(checked)) {
            if (JS_IsUncatchableError(ctx->rt->current_exception)) return checked;
            JSValue err = JS_GetException(ctx), r = call_settled(e, v, err, REJECTED);
            JS_FreeValue(ctx, err);
            return r;
        }
        c->value = checked;
        c->closed = 1;
        /* A deploy may be looking at all documents. */
        JSValue precheck = JS_GetProperty(ctx, all->runtime, all->atoms[A_PRECHECK]);
        int plain = JS_IsNull(precheck) || JS_IsUndefined(precheck);
        JS_FreeValue(ctx, precheck);
        if (!plain || !JS_IsUndefined(c->full)) {
            JSValueConst full = call_full(e, v);
            return JS_IsException(full) ? JS_EXCEPTION : free_result(e, host(e, FINISH, 1, &full));
        }
        if (c->trying && all->left <= 0) return leave(e, c), JS_UNDEFINED;
        drop_parts(e, c);
        if (all->kept_n == all->kept_room) {
            all->kept_room = all->kept_room * 2 + 64;
            if (!(all->kept = realloc(all->kept, all->kept_room * sizeof(JSValue)))) abort();
        }
        all->kept[all->kept_n++] = all->running;
        all->running = JS_UNDEFINED;
        if (c->trying) return c->trying = 0, all->batch = 1, waits_drop(e->rt, c), tell_tried(e, DONE), JS_UNDEFINED;
        e->hurry = 0;
        all->others = 1;
        call_next(e);
        if (all->batch) return JS_UNDEFINED;
        all->batch = 1;
        return free_result(e, host(e, KEPT, 0, NULL));
    }
    JSValueConst full = call_full(e, v);
    return JS_IsException(full) ? JS_EXCEPTION : free_result(e, host(e, CLOSE, 2, (JSValueConst[]){full, value}));
}
static JSValue close_job(JSContext *ctx, int argc, JSValueConst *argv) {
    int r = again(ctx, close_job, argc, argv);
    return r ? r < 0 ? JS_EXCEPTION : JS_UNDEFINED : call_close(engine_of(ctx), argv[1], argv[2]);
}

/* ---------- Functions that belong to a call ----------

   What ctx and ctx.db have, and what its promise calls. Each is an object with the call and which of these it is, where a function of
   QuickJS's own has its context and its number. */

static JSValue make_part(ObEngine *e, JSValueConst v, int which) {
    JSValue part = JS_NewObjectClass(e->ctx, e->calls->part);
    if (JS_IsException(part)) return part;
    JS_VALUE_GET_OBJ(part)->u.cfunc.realm = (void *)JS_VALUE_GET_OBJ(js_dup(v));
    JS_VALUE_GET_OBJ(part)->u.cfunc.magic = which;
    return part;
}
static JSValueConst part_call(JSValueConst part) {
    void *call = JS_VALUE_GET_OBJ(part)->u.cfunc.realm;
    return call ? JS_MKPTR(JS_TAG_OBJECT, call) : JS_UNDEFINED;
}
static void part_free(JSRuntime *rt, JSValueConst v) { JS_FreeValueRT(rt, (JSValue)part_call(v)); }
static void part_mark(JSRuntime *rt, JSValueConst v, JS_MarkFunc *mark) { JS_MarkValue(rt, part_call(v), mark); }

static JSValue part_run(JSContext *ctx, JSValueConst part, JSValueConst this_val, int argc, JSValueConst *argv, int flags) {
    ObEngine *e = engine_of(ctx);
    int which = JS_VALUE_GET_OBJ(part)->u.cfunc.magic;
    JSValueConst v = part_call(part);
    if (which >= RETURNED && JS_IsObject(call_of(e, v)->outer)) return inside_settled(e, v, argv[0], which == FAILED);
    if (which == RETURNED && JS_IsUndefined(call_of(e, v)->full)) {
        if (list_empty(&ctx->rt->job_list)) return call_close(e, v, argv[0]);
        return JS_EnqueueJob(ctx, close_job, 3, (JSValueConst[]){js_int32(is_query(e, v) ? 4 : 1), v, argv[0]}) ? JS_EXCEPTION : JS_UNDEFINED;
    }
    if (which >= RETURNED) return call_settled(e, v, argv[0], which == FAILED ? REJECTED : FULFILLED);
    JSValue r = JS_UNDEFINED;
    if (which == IDENTITY && !has_left(e, v)) return tell_who(e, v);
    if (call_runs(e, v)) {
        switch (which) {
        case GET: r = get_document(e, v, argc, argv); break;
        case QUERY: r = start_query(e, v, argc, argv); break;
        case INSERT: r = insert_document(e, v, argc, argv); break;
        case PATCH: case REPLACE: r = change_document(e, v, which == PATCH ? 1 : 2, argc, argv); break;
        case REMOVE: r = change_document(e, v, 3, argc, argv); break;
        case RUN_QUERY: r = run_query(e, v, argc, argv); break;
        case RUN_MUTATION: r = run_mutation(e, v, argc, argv); break;
        case FILE_URL: r = file_url(e, v, argc, argv); break;
        case RUN_AFTER: case RUN_AT: r = run_later(e, v, which == RUN_AFTER, argc, argv);
        }
        if (!JS_IsUndefined(r)) return r;
    }
    JSValueConst full = call_full(e, v), some[8], *args = argc + 2 <= countof(some) ? some : js_malloc(ctx, (argc + 2) * sizeof *args);
    if (!args) return JS_EXCEPTION;
    args[0] = full, args[1] = js_int32(which);
    for (int i = 0; i < argc; i++) args[i + 2] = argv[i];
    r = JS_IsException(full) ? JS_EXCEPTION : host(e, FORWARD, argc + 2, args);
    if (args != some) js_free(ctx, args);
    return r;
}
static const JSClassDef part_class = {"Function", .finalizer = part_free, .gc_mark = part_mark, .call = part_run};

/* The getters of ctx, ctx.db and so on. */
static JSValue db_part(JSContext *ctx, JSValueConst this_val, int which) {
    ObEngine *e = engine_of(ctx);
    JSValue v = JS_GetProperty(ctx, this_val, e->calls->of);
    Call *c = call_of(e, v);
    JSValue part = JS_UNDEFINED;
    if (!c) {
        if (JS_IsException(v)) return v;
    } else if (which < AUTH ? call_runs(e, v) : !has_left(e, v)) {
        if (JS_IsUndefined(c->parts[which])) {
            part = which < AUTH || which > SCHEDULER ? make_part(e, v, which) : native_copy(ctx, JS_UNDEFINED, 2, (JSValueConst[]){e->calls->groups[which - AUTH][c->k->query], v});
            if (JS_IsException(part)) return JS_FreeValue(ctx, v), part;
            c->parts[which] = part;
        }
        part = js_dup(c->parts[which]);
    } else {
        JSValueConst full = call_full(e, v);
        part = JS_IsException(full) ? JS_EXCEPTION : host(e, PART, 2, (JSValueConst[]){full, js_int32(which)});
    }
    JS_FreeValue(ctx, v);
    return part;
}

/* ---------- The beginning of a call ---------- */

static JSValue new_call(ObEngine *e, Known *k, JSValueConst message) {
    JSContext *ctx = e->ctx;
    Call *c = js_mallocz(ctx, sizeof *c);
    JSValue v = c ? JS_NewObjectClass(ctx, e->calls->class) : JS_EXCEPTION;
    if (JS_IsException(v)) return js_free(ctx, c), v;
    c->k = k, c->known = js_dup(k->self);
    c->message = js_dup(message);
    c->context = c->full = c->value = c->outer = c->caller = c->promise = c->child = JS_UNDEFINED;
    for (int i = 0; i < PARTS; i++) c->parts[i] = JS_UNDEFINED;
    c->note = e->calls->notes_n;
    JS_VALUE_GET_OBJ(v)->u.opaque = c;
    return v;
}

/* Calls the app's function with its ctx. */
static JSValue run_handler(ObEngine *e, JSValueConst v, JSValueConst args) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    Known *k = call_of(e, v)->k;
    JSValue context = native_copy(ctx, JS_UNDEFINED, 2, (JSValueConst[]){all->ctx[k->query], v}), result = JS_EXCEPTION;
    JSValue db = JS_IsException(context) ? JS_EXCEPTION : native_copy(ctx, JS_UNDEFINED, 2, (JSValueConst[]){all->db[k->query], v});
    if (!JS_IsException(db) && JS_SetProperty(ctx, context, all->atoms[A_DB], db) >= 0) result = JS_Call(ctx, k->handler, k->fn, 2, (JSValueConst[]){context, args});
    JS_FreeValue(ctx, context);
    return result;
}

/* Runs the query or mutation that a message asks for. 0: it isn't one, or it's for the script, and nothing has happened. -1: something was
   thrown. `inside`: an action has called it, in a turn of the script's. */
static int call_start(ObEngine *e, JSValueConst message, int inside) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    JSObject *m = JS_IsUndefined(all->runtime) || JS_IsObject(all->running) || all->tries != all->trying ? NULL : usual(e, message);
    if (!m) return 0;
    JSValueConst called = own_value(m, all->atoms[A_QUERY]);
    int query = !JS_IsUndefined(called);
    if (query) {
        /* null: whatever it is. */
        JSValueConst as = own_value(m, all->atoms[A_AS]);
        if (!JS_IsNull(as) && !same_text(as, "query", 5)) return 0;
    } else {
        if (!same_text(own_value(m, all->atoms[A_KIND]), "mutation", 8)) return 0;
        called = own_value(m, all->atoms[A_CALL]);
        /* Some may have to be tried elsewhere first. */
        JSMapState *slow = JS_GetOpaque(all->slow, JS_CLASS_SET);
        if (!slow || (slow->record_count && !all->tries)) return 0;
    }
    if (number_of(ctx, all->runtime, all->atoms[A_GENERATION]) != all->generation) return 0;
    JSAtom name = JS_ValueToAtom(ctx, called);
    Known *k = known_named(all, name);
    JS_FreeAtom(ctx, name);
    if (!k || (k->inside && !inside) || !(query ? k->query : k->mutation)) return JS_HasException(ctx) ? -1 : 0;
    JSValue args = js_dup(own_value(m, all->atoms[A_ARGS]));
    if (JS_IsUndefined(args) || JS_IsNull(args)) args = JS_NewObject(ctx);
    int fine = JS_IsException(args) ? -1 : fit_args(e, k, args);
    if (fine > 0 && !query && (!all->writes || all->left <= 0)) {
        JSValue left = host(e, READY_, 0, NULL);
        all->left = JS_VALUE_GET_TAG(left) == JS_TAG_INT ? JS_VALUE_GET_INT(left) : 0;
        if (JS_IsException(left)) fine = -1;
        all->writes = all->left > 0;
    }
    if (fine <= 0 || (!query && !all->left)) return JS_FreeValue(ctx, args), fine < 0 ? -1 : 0;

    JSValue v = new_call(e, k, message);
    if (JS_IsException(v)) return JS_FreeValue(ctx, args), -1;
    Call *c = call_of(e, v);
    c->at = floor(clock_ms(CLOCK_REALTIME)), c->start = clock_ms(CLOCK_MONOTONIC);
    c->trying = all->trying, c->generation = all->generation;
    all->running = js_dup(v);
    if (inside) contexts_keep(e); /* what's queued so far is the action's */
    else all->turn = js_dup(v), all->own = 1, all->looked = 0;
    JSValue before = e->context;
    e->context = js_dup(v);
    if (query) reads_clear(all);
    else if (!inside) e->hurry = time_of(e) + HURRY_NS, e->others = all->others;

    int bad = 0;
    JSValue result = run_handler(e, v, args);
    if (JS_IsException(result) && JS_IsUncatchableError(ctx->rt->current_exception)) {
        bad = -1;
    } else if (!JS_IsException(result) && JS_GetOpaque(result, JS_CLASS_PROMISE)) {
        JSValue ok = make_part(e, v, RETURNED), failed = make_part(e, v, FAILED);
        JSValueConst none[2] = {JS_UNDEFINED, JS_UNDEFINED};
        bad = JS_IsException(ok) || JS_IsException(failed) || perform_promise_then(ctx, result, none, (JSValueConst[]){ok, failed}) ? -1 : 0;
        JS_FreeValue(ctx, ok), JS_FreeValue(ctx, failed);
    } else {
        /* It isn't async, or has failed before it could be. */
        int failed = JS_IsException(result);
        if (failed) result = JS_GetException(ctx);
        bad = JS_IsException(call_settled(e, v, result, failed ? THROWN : PLAIN)) ? -1 : 0;
    }
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, args);
    JS_FreeValue(ctx, v);
    if (inside) {
        contexts_keep(e);
        JS_FreeValue(ctx, e->context);
        e->context = before;
    } else {
        JS_FreeValue(ctx, before);
    }
    return bad ? -1 : 1;
}
/* begin(message): runs what an action has called, and returns 1. Its answer goes to `asked`. 0: it can't. 2: a mutation can't yet, but FREE says when. */
NATIVE(begin) {
    ObEngine *e = engine_of(ctx);
    if (JS_IsObject(e->calls->running) && JS_IsUndefined(own_value(JS_VALUE_GET_OBJ(argv[0]), e->calls->atoms[A_QUERY]))) return e->calls->awaited = 1, js_int32(2);
    int began = call_start(e, argv[0], 1);
    return began < 0 ? JS_EXCEPTION : js_int32(began);
}
/* ---------- Postgres ----------

   There a call can't get a document right away, unless it's here already: see held.ts. So a mutation is only tried. If it needs anything
   that isn't here, or anything about it is out of the ordinary, that was all for nothing. It has changed nothing, and runs again by
   onebase's own code, as it would after a conflict with another server. */

/* One has begun, or goes on. What to tell the script if it has left already. */
static JSValue tried_now(ObEngine *e, int began) {
    struct Calls *all = e->calls;
    /* It has called a part of another one that was tried, and was stopped there. */
    if (all->stopped && call_of(e, all->running)) leave(e, call_of(e, all->running));
    if (!all->untold || e->late || e->full) return began < 0 ? JS_EXCEPTION : js_bool(began);
    if (began < 0) JS_FreeValue(e->ctx, JS_GetException(e->ctx));
    all->untold = all->stopped = 0;
    JSValue running = all->running;
    all->running = JS_UNDEFINED;
    if (call_of(e, running)) waits_drop(e->rt, call_of(e, running));
    JS_FreeValue(e->ctx, running);
    return JS_FALSE;
}
/* A document that one waited for. If it still isn't here, it never will be. */
static int document_came(ObEngine *e, const Wait *w) {
    JSContext *ctx = e->ctx;
    JSValue doc = JS_NULL;
    double ct;
    int table, found = find_there(e, w->id, &doc, &ct, &table);
    int fine = found >= 0 && (!found || w->wanted < 0 || table == w->wanted) && call_read(e, w->call, found);
    int bad = fine && answer(ctx, js_int32(4), w->promise, doc, false, JS_UNDEFINED, JS_UNDEFINED);
    if (!fine) leave(e, root_call(e, w->call));
    JS_FreeValue(ctx, doc);
    return bad;
}

/* attempt(message, there, look): runs a mutation. `there`: the documents that are here, a Map of what held.ts keeps by their ids. `look`: took() has to say
   which of them it asked for. False: it can't. Otherwise TRIED hears in the same turn whether it could,
   or gets the call: then it waits for something, and resume() goes on with it. */
NATIVE(attempt) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    if (!all->tries || JS_IsObject(all->running)) return JS_FALSE;
    JS_FreeValue(ctx, all->there), JS_FreeValue(ctx, all->loaded), JS_FreeValue(ctx, all->missed);
    all->missed = JS_UNDEFINED;
    all->there = js_dup(argv[1]), all->loaded = JS_ToBool(ctx, argv[2]) ? JS_NewArray(ctx) : JS_UNDEFINED, all->loaded_n = 0;
    notes_drop(e); /* what the one before had done until it left */
    all->stopped = 0;
    all->until = time_of(e) + TRY_NS, all->left = TRY_MOST, all->writes = 1;
    all->trying = 1;
    int began = call_start(e, argv[0], 1);
    all->trying = 0;
    return tried_now(e, began);
}
/* pause(): for the script, a promise for what one that's tried has searched for. */
NATIVE(pause) {
    ObEngine *e = engine_of(ctx);
    if (!e->calls || !call_of(e, e->context)) return JS_ThrowInternalError(ctx, "It's over");
    Call *root = root_call(e, e->context);
    return root->trying && call_runs(e, e->context) ? wait_for(e, e->context, JS_UNDEFINED, -1) : stop_try(e, root);
}
/* resume(call, there): what it has waited for is here, and it goes on where it was. As attempt(). */
NATIVE(resume) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    Call *c = call_of(e, argv[0]);
    if (!c || !c->trying || JS_IsObject(all->running)) return JS_FALSE;
    all->stopped = 0;
    /* A deploy came in between: what it knows of the tables is from before. */
    if (c->generation != all->generation || number_of(ctx, all->runtime, all->atoms[A_GENERATION]) != all->generation) return waits_drop(e->rt, c), leave(e, c), JS_FALSE;
    JS_FreeValue(ctx, all->there), JS_FreeValue(ctx, all->missed);
    all->missed = JS_UNDEFINED, all->there = js_dup(argv[1]);
    all->until = time_of(e) + TRY_NS;
    all->running = js_dup(argv[0]);
    Wait *waits = c->waits;
    int n = c->waits_n, bad = 0;
    c->waits = NULL, c->waits_n = 0;
    contexts_keep(e); /* what's queued so far is the script's */
    JSValue before = e->context;
    for (int i = 0; i < n; i++) {
        Wait *w = &waits[i];
        e->context = js_dup(w->context);
        if (!bad && c->trying) bad = JS_IsUndefined(w->id) ? fulfill_or_reject_promise(ctx, w->promise, JS_UNDEFINED, false), 0 : document_came(e, w);
        contexts_keep(e);
        JS_FreeValue(ctx, e->context);
        JS_FreeValue(ctx, w->promise), JS_FreeValue(ctx, w->context), JS_FreeValue(ctx, w->call), JS_FreeValue(ctx, w->id);
    }
    js_free(ctx, waits);
    e->context = before;
    return tried_now(e, bad ? -1 : 1);
}
/* awaited(call): the ids of the documents it waits for. */
NATIVE(awaited) {
    Call *c = call_of(engine_of(ctx), argv[0]);
    JSValue list = JS_NewArray(ctx);
    for (int i = 0, n = 0; c && i < c->waits_n; i++) if (!JS_IsUndefined(c->waits[i].id)) JS_SetPropertyUint32(ctx, list, n++, js_dup(c->waits[i].id));
    return list;
}
/* drop(call): it doesn't go on. */
NATIVE(drop) {
    ObEngine *e = engine_of(ctx);
    Call *c = call_of(e, argv[0]);
    if (c) leave(e, c), waits_drop(e->rt, c);
    return JS_UNDEFINED;
}

static int add_text(ObEngine *e, Text *t, JSValueConst v, size_t from) {
    size_t n;
    const char *s = JS_ToCStringLen(e->ctx, &n, v);
    if (!s) return 1;
    text_add(t, s + from, n - from);
    JS_FreeCString(e->ctx, s);
    return 0;
}

/* took(): what the last one has done: what it wrote, as onebase tells other servers; the ids of the documents that it asked for, or undefined; and
   then for each change five things, as in Note. */
NATIVE(took) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    Call *c = call_of(e, all->kept[all->kept_n - 1]);
    Text *t = &e->made;
    text_clear(t);
    for (int i = 0; i < c->n; i++) {
        Wrote *w = &c->wrote[i];
        text_add(t, ",{\"table\":" + !i, 10 - !i);
        if (write_json(e, t, all->tables[w->table].name) < 0) return JS_EXCEPTION;
        text_add(t, ",\"id\":", 6);
        text_quoted8(t, str8(plain_text(w->id)), plain_text(w->id)->len);
        text_add(t, ",\"before\":", 10);
        if (write_json(e, t, w->before) < 0) return JS_EXCEPTION;
        text_add(t, ",\"after\":", 9);
        if (JS_IsNull(w->text)) {
            text_add(t, "null", 4);
        } else {
            text_add(t, "{\"_id\":", 7);
            text_quoted8(t, str8(plain_text(w->id)), plain_text(w->id)->len);
            text_add(t, ",\"_creationTime\":", 17);
            text_double(t, w->ct);
            if (!same_text(w->text, "{}", 2)) text_byte(t, ',');
            if (add_text(e, t, w->text, 1)) return JS_EXCEPTION;
        }
        text_byte(t, '}');
    }
    JSValue list = JS_NewArray(ctx);
    if (JS_IsException(list)) return list;
    JS_SetPropertyUint32(ctx, list, 0, JS_NewStringLen(ctx, t->at ? t->at : "", t->len));
    JS_SetPropertyUint32(ctx, list, 1, all->loaded);
    all->loaded = JS_UNDEFINED;
    int at = 2;
    for (int64_t i = 0; i < all->notes_n; i++) {
        Note *n = &all->notes[i];
        JSValue parts[] = {js_int32(n->which), n->id, n->table, js_number(n->ct), n->text};
        for (int j = 0; j < countof(parts); j++) JS_SetPropertyUint32(ctx, list, at++, parts[j]);
    }
    all->notes_n = 0;
    return list;
}
/* own(table): what the one that's tried has written in this table so far: for each document the id, the creation time, and its fields as text or null. false: it
   can't search there. */
NATIVE(own) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    Call *c = call_of(e, e->context), *root = c ? root_call(e, e->context) : NULL;
    int table = table_of(e, argv[0]);
    /* What it's about to write, or what it has called, comes first or not: that's for onebase's own code. */
    if (!root || call_of(e, all->running) != root || !root->trying || table < 0 || c->nesting || c->writing || c->closed || root->n > 64) return JS_FALSE;
    JSValue list = JS_UNDEFINED;
    for (int i = 0, at = 0; i < root->n; i++) {
        Wrote *w = &root->wrote[i];
        if (w->table != table) continue;
        if (!at && JS_IsException(list = JS_NewArray(ctx))) return list;
        JSValue parts[] = {js_dup(w->id), js_number(w->ct), js_dup(w->text)};
        for (int j = 0; j < countof(parts); j++) JS_SetPropertyUint32(ctx, list, at++, parts[j]);
    }
    return list;
}
/* leave() */
NATIVE(leave) {
    ObEngine *e = engine_of(ctx);
    return e->calls && call_of(e, e->context) && is_try(e, e->context) ? stop_try(e, root_call(e, e->context)) : JS_ThrowInternalError(ctx, "It's over");
}
/* missed(): the id of the document that wasn't here, if that's why the last one left. */
NATIVE(missed) { return js_dup(engine_of(ctx)->calls->missed); }
/* loads(): how many documents the one that runs has got so far. */
NATIVE(loads) { return js_int32(engine_of(ctx)->calls->loaded_n); }
/* dropped(): those that are kept weren't saved, and run again. */
NATIVE(dropped) {
    struct Calls *all = engine_of(ctx)->calls;
    while (all->kept_from < all->kept_n) JS_FreeValue(ctx, all->kept[all->kept_from++]);
    all->kept_from = all->kept_n = all->batch = 0;
    return JS_UNDEFINED;
}

/* rests(): the mutation that runs here goes on in fast.ts, as something else wants to write. */
NATIVE(rests) {
    ObEngine *e = engine_of(ctx);
    if (!JS_IsObject(e->calls->running) || is_query(e, e->calls->running)) return JS_UNDEFINED;
    JSValue v = js_dup(e->calls->running);
    int bad = JS_IsException(call_full(e, v));
    JS_FreeValue(ctx, v);
    return bad ? JS_EXCEPTION : JS_UNDEFINED;
}

/* A turn is over. Whatever a call still waits for, fast.ts looks after. Returns whether there's nothing more to do, or -1: there
   wasn't enough memory for that, and it's still the call that runs. `last`: then it's forgotten. 2: writes.ts goes on with one that was tried. */
static int call_rests(ObEngine *e, int last) {
    struct Calls *all = e->calls;
    int done = 1;
    if (all->tries) {
        if (!JS_IsObject(all->running)) return 0;
        if (!last && call_of(e, all->running)->trying && call_of(e, all->running)->waits_n) return tell_tried(e, WAITS), 2;
        leave(e, call_of(e, all->running));
        if (!last) return tell_tried(e, LEFT), 2;
        JSValue v = all->running;
        all->running = JS_UNDEFINED, all->untold = 0;
        JS_FreeValue(e->ctx, v);
        return 0;
    }
    if (JS_IsObject(all->running)) {
        JSValue v = js_dup(all->running);
        int bad = JS_IsException(call_full(e, v));
        JS_FreeValue(e->ctx, v);
        if (bad && !last) return -1;
        if (bad) {
            JS_FreeValue(e->ctx, JS_GetException(e->ctx));
            v = all->running, all->running = JS_UNDEFINED;
            JS_FreeValue(e->ctx, v);
            call_next(e);
        }
    }
    if (!all->own) return 0;
    Call *c = call_of(e, all->turn);
    if (all->looked || e->strays_used || !JS_IsUndefined(c->full)) {
        JSValueConst context = call_context(e, c);
        if (JS_IsException(context)) c->context = JS_UNDEFINED, JS_FreeValue(e->ctx, JS_GetException(e->ctx));
        else JS_FreeValue(e->ctx, host(e, TURN, 2, (JSValueConst[]){context, js_number(c->start)}));
        done = 0;
    }
    all->own = 0;
    JSValue turn = all->turn;
    all->turn = JS_UNDEFINED;
    JS_FreeValue(e->ctx, turn);
    return done;
}
/* It was stopped: the script has to know what ran. */
static void call_stopped(ObEngine *e) {
    e->calls->looked = 1;
    call_rests(e, 1);
}

/* ---------- Once it's saved ---------- */

/* As CallLog.add(), but it goes there only when somebody looks or the second is over. */
static void call_count(ObEngine *e, Call *c, double now) {
    Known *k = c->k;
    Counted *all = &e->calls->counted[k->query];
    double ms = now - c->start, time = c->at + ms;
    int64_t second = (int64_t)floor(time / 1000);
    if (second != all->second && all->known) {
        JSValue v = host(e, COUNTED, 1, (JSValueConst[]){js_bool(k->query)});
        JS_FreeValue(e->ctx, JS_IsException(v) ? JS_GetException(e->ctx) : v);
    }
    all->second = second;
    if (!all->known) {
        JSValue v = host(e, FIRST_COUNTED, 1, (JSValueConst[]){js_bool(k->query)});
        JS_FreeValue(e->ctx, JS_IsException(v) ? JS_GetException(e->ctx) : v);
    }
    if (!k->n) k->next = all->known, all->known = known_keep(k);
    k->n++;
    k->last = time;
    if (ms > k->expected) k->over++;
    if (ms > k->most) k->most = ms;
    int bucket = ms <= 0.1 ? 0 : (int)ceil(2 * log2(ms / 0.1));
    k->hist[bucket < BUCKETS ? bucket : BUCKETS - 1]++;
    if (k->query && all->n == QUERY_RECORDS) return;
    Record *r = &all->records[(all->at + all->n) % RECORDS];
    if (all->n == RECORDS) {
        r = &all->records[all->at];
        all->at = (all->at + 1) % RECORDS;
        known_free(e->rt, r->k), JS_FreeValue(e->ctx, r->source), JS_FreeValue(e->ctx, r->context);
    } else {
        all->n++;
    }
    known_keep(k);
    *r = (Record){c->at, ms, k, js_dup(own_value(JS_VALUE_GET_OBJ(c->message), e->calls->atoms[A_FROM])), js_dup(c->context)};
}

/* counts(queries): what has been counted of them or of mutations since the last time, or undefined: the second, then for each function six things about it, and for
   each call that's told of five. See counted() in log.ts. */
NATIVE(counts) {
    ObEngine *e = engine_of(ctx);
    Counted *all = &e->calls->counted[JS_ToBool(ctx, argv[0])];
    if (!all->known) return JS_UNDEFINED;
    JSValue lists[3] = {JS_NewArray(ctx), JS_NewArray(ctx), JS_NewArray(ctx)};
    int at = 0;
    for (Known *k = all->known, *next; k; k = next) {
        JSValue hist[BUCKETS];
        for (int i = 0; i < BUCKETS; i++) hist[i] = js_number(k->hist[i]);
        JSValue parts[] = {js_dup(k->k), js_number(k->n), js_number(floor(k->last)), js_number(k->over), js_number(k->most), JS_NewArrayFrom(ctx, BUCKETS, hist)};
        for (int i = 0; i < countof(parts); i++) JS_SetPropertyUint32(ctx, lists[1], at++, parts[i]);
        next = k->next;
        k->n = k->over = 0, k->most = k->last = 0;
        memset(k->hist, 0, sizeof k->hist);
        known_free(e->rt, k);
    }
    all->known = NULL;
    at = 0;
    for (int i = 0; i < all->n; i++) {
        Record *r = &all->records[(all->at + i) % RECORDS];
        JSValue parts[] = {js_number(r->at), js_number(r->ms), js_dup(r->k->k), r->source, r->context};
        for (int j = 0; j < countof(parts); j++) JS_SetPropertyUint32(ctx, lists[2], at++, parts[j]);
        known_free(e->rt, r->k);
    }
    all->n = all->at = 0;
    JS_FreeValue(ctx, lists[0]);
    lists[0] = JS_NewInt64(ctx, all->second);
    return JS_NewArrayFrom(ctx, 3, lists);
}

/* A key as JSON. */
static void add_quoted(Text *t, const char *s, size_t n) {
    text_byte(t, '"');
    for (size_t from = 0, i = 0; i <= n; i++) {
        if (i < n && s[i] != '"' && s[i] != '\\') continue; /* what's below a space is a \u already */
        text_add(t, s + from, i - from);
        if (i < n) text_byte(t, '\\');
        from = i;
    }
    text_byte(t, '"');
}

/* The answer, as done() in runtime.ts. 0: it can't be written here. */
static int call_answer(ObEngine *e, Call *c) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    size_t start = e->out.len;
    if (JS_IsObject(c->context)) {
        /* It may have its answer, for what it did after it returned. */
        JSValue scope = JS_GetPropertyUint32(ctx, c->context, all->scope), over = JS_GetProperty(ctx, scope, all->atoms[A_OVER]);
        int answered = JS_ToBool(ctx, over);
        JS_FreeValue(ctx, scope), JS_FreeValue(ctx, over);
        if (answered) return 1;
    }
    if (JS_IsObject(c->value)) {
        int class = JS_VALUE_GET_OBJ(c->value)->class_id;
        if (class >= JS_CLASS_UINT8C_ARRAY && class <= JS_CLASS_DATAVIEW) return 0;
    }
    if (all->tries && JS_ToBool(ctx, own_value(JS_VALUE_GET_OBJ(c->message), all->atoms[A_OVER]))) return 1;
    double id = 0;
    JS_ToFloat64(ctx, &id, own_value(JS_VALUE_GET_OBJ(c->message), all->atoms[A_ID]));
    char head[HEAD + 40];
    text_add(&e->out, head, HEAD + snprintf(head + HEAD, sizeof head - HEAD, "{\"id\":%.0f", id));
    if (c->k->query) {
        text_add(&e->out, ",\"reads\":[", 10);
        for (const char *key = all->read.at, *end = key + all->read.len, *to; key < end; key = to + 1) {
            if (key > all->read.at) text_byte(&e->out, ',');
            add_quoted(&e->out, key, (to = memchr(key, '\n', end - key)) - key);
        }
        text_byte(&e->out, ']');
    }
    text_byte(&e->out, '}');
    size_t from = e->out.len;
    int r = write_json(e, &e->out, c->value);
    if (r < 0) return JS_FreeValue(ctx, JS_GetException(ctx)), e->out.len = start, 0;
    if (!r) text_add(&e->out, "null", 4);
    char lengths[HEAD + 1];
    snprintf(lengths, sizeof lengths, "%010zu %010zu\n", from - start - HEAD, e->out.len - from);
    memcpy(e->out.at + start, lengths, HEAD);
    return 1;
}

/* What it has written, once for each: many write the same. */
static void add_keys(struct Calls *all, const char *keys, size_t n) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < n; i++) hash = (hash ^ (uint8_t)keys[i]) * 16777619;
    for (uint32_t i = 0; i < 8; i++) {
        typeof(all->seen[0]) *s = &all->seen[(hash + i) % SEEN];
        if (s->len && s->hash == hash && s->len == n && !memcmp(all->keys.at + s->at, keys, n)) return;
        if (s->len) continue;
        s->hash = hash, s->at = all->keys.len, s->len = n;
        break;
    }
    text_add(&all->keys, keys, n);
    text_byte(&all->keys, '\n');
}

/* answer(): a batch of calls has been saved. Returns how many of them fast.ts hasn't counted. */
NATIVE(answer) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    double now = clock_ms(CLOCK_MONOTONIC);
    int n = 0, last = 0, bad = 0, scheduled = 0;
    text_clear(&all->keys);
    memset(all->seen, 0, SEEN * sizeof *all->seen);
    while (!last && all->kept_from < all->kept_n) {
        JSValue v = all->kept[all->kept_from++];
        Call *c = call_of(e, v);
        last = c->last;
        JSValueConst asked = asked_by(e, c);
        if (JS_IsUndefined(c->full) && (JS_IsObject(asked) || call_answer(e, c))) {
            n++;
            scheduled |= c->scheduled;
            for (int i = 0; i < c->n; i++) add_keys(all, c->wrote[i].keys, c->wrote[i].keys_len);
            call_count(e, c, now);
            if (JS_IsObject(asked) && tell_asked(e, asked, c->value, 1)) {
                if (JS_IsUncatchableError(ctx->rt->current_exception)) bad = 1;
                else JS_FreeValue(ctx, JS_GetException(ctx));
            }
        } else {
            JSValueConst full = all->tries ? JS_UNDEFINED : call_full(e, v);
            JSValue r = JS_IsException(full) ? JS_EXCEPTION : all->tries ? host(e, ANSWERED, 2, (JSValueConst[]){c->message, c->value}) : host(e, SAVED, 1, &full);
            if (all->tries) {
                n++;
                for (int i = 0; i < c->n; i++) add_keys(all, c->wrote[i].keys, c->wrote[i].keys_len);
                call_count(e, c, now);
            }
            if (JS_IsException(r)) {
                if (JS_IsUncatchableError(ctx->rt->current_exception)) bad = 1;
                else JS_FreeValue(ctx, JS_GetException(ctx));
            } else {
                JS_FreeValue(ctx, r);
            }
        }
        JS_FreeValue(ctx, v);
        if (bad) break;
    }
    if (all->kept_from == all->kept_n) all->kept_from = all->kept_n = 0;
    if (all->keys.len) {
        char head[HEAD + 1];
        snprintf(head, sizeof head, "%010d %010zu\n", 11, all->keys.len - 1);
        text_add(&e->out, head, HEAD);
        text_add(&e->out, "{\"wrote\":1}", 11);
        text_add(&e->out, all->keys.at, all->keys.len - 1);
    }
    if (scheduled && !bad) {
        JSValue r = host(e, POKE, 0, NULL);
        if (JS_IsException(r)) return r;
        JS_FreeValue(ctx, r);
    }
    return bad ? JS_EXCEPTION : js_int32(n);
}

/* impure(): the app has read the clock or a random number. False: that's for the script to note, see build.ts. */
NATIVE(impure) {
    ObEngine *e = engine_of(ctx);
    if (!call_of(e, e->context)) return JS_FALSE;
    JSValueConst root = root_of(e, e->context);
    Call *c = call_of(e, root);
    if (!JS_IsUndefined(c->full) || !JS_IsUndefined(c->context)) return JS_FALSE;
    if (c->k->query && is_running(e, root)) read_note(e->calls, "!", 1);
    return JS_TRUE;
}

/* kept(): a batch of calls, as Mutations: that wasn't saved, or somebody has to hear about each. */
NATIVE(kept) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    JSValue list = JS_NewArray(ctx);
    for (int n = 0, last = 0; !last && all->kept_from < all->kept_n;) {
        JSValue v = all->kept[all->kept_from++];
        last = call_of(e, v)->last;
        JSValueConst full = call_full(e, v);
        if (JS_IsException(full)) JS_FreeValue(ctx, JS_GetException(ctx));
        else JS_SetPropertyUint32(ctx, list, n++, js_dup(full));
        JS_FreeValue(ctx, v);
    }
    if (all->kept_from == all->kept_n) all->kept_from = all->kept_n = 0;
    return list;
}

/* ---------- For driver.ts and fast.ts ---------- */

/* cut(): no more calls join the last batch, as another write comes after it. */
NATIVE(cut) {
    struct Calls *all = engine_of(ctx)->calls;
    if (all->batch) call_of(engine_of(ctx), all->kept[all->kept_n - 1])->last = 1;
    all->batch = 0;
    all->others = 1;
    return JS_UNDEFINED;
}

/* yields(): how much may still be noted, or -1 if the engine hasn't written since it was last asked. It asks again before it does. */
NATIVE(yields) {
    struct Calls *all = engine_of(ctx)->calls;
    int64_t left = all->writes ? all->left > 0 ? all->left : 0 : -1;
    all->writes = 0;
    return JS_NewInt64(ctx, left);
}
/* noted(): how many statements it has noted. */
NATIVE(noted) { return JS_NewInt64(ctx, engine_of(ctx)->calls->notes_n); }

/* redo(from, to): does what it noted again. */
NATIVE(redo) {
    ObEngine *e = engine_of(ctx);
    for (int i = JS_VALUE_GET_INT(argv[0]); i < JS_VALUE_GET_INT(argv[1]); i++)
        if (perform(e, &e->calls->notes[i], 0, 0)) return JS_EXCEPTION;
    return JS_UNDEFINED;
}
/* forget(): the transaction is over. */
NATIVE(forget) {
    struct Calls *all = engine_of(ctx)->calls;
    notes_drop(engine_of(ctx));
    if (all->notes_room > 10000) free(all->notes), all->notes = NULL, all->notes_room = 0;
    all->writes = all->batch = all->others = 0;
    return JS_UNDEFINED;
}

/* full(call): the Mutation it is from here on. */
NATIVE(full) {
    ObEngine *e = engine_of(ctx);
    return call_of(e, argv[0]) ? js_dup(call_full(e, argv[0])) : JS_UNDEFINED;
}

static void knowns_clear(ObEngine *e) {
    struct Calls *all = e->calls;
    for (uint32_t i = 0; i < all->knowns_room; i++)
        if (all->knowns[i]) known_free(e->rt, all->knowns[i]);
    free(all->knowns);
    all->knowns = NULL, all->knowns_n = all->knowns_room = 0;
}

/* knows(null, generation, tables): the code is another. For each table its name, its number for hot.c, whether its documents can be
   written here, and what they have to be.
   knows(known, name, function, handler, args, returns, slow, type, inside): one of its functions. `type`: 0, a mutation that can run here;
   1, such a query; 2, any other. */
NATIVE(knows) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    if (JS_IsNull(argv[0])) {
        knowns_clear(e);
        /* Calls that aren't saved yet have the numbers of these. */
        for (int i = all->kept_from; i < all->kept_n; i++)
            if (JS_IsException(call_full(e, all->kept[i]))) return JS_EXCEPTION;
        for (int i = 0; i < all->tables_n; i++) JS_FreeValue(ctx, all->tables[i].name), JS_FreeValue(ctx, all->tables[i].validator);
        free(all->tables);
        all->tables = NULL, all->tables_n = 0;
        JS_ToFloat64(ctx, &all->generation, argv[1]);
        int64_t n;
        if (JS_GetLength(ctx, argv[2], &n)) return JS_EXCEPTION;
        if (!(all->tables = malloc((n / 4 + 1) * sizeof *all->tables))) abort();
        for (int i = 0; i < n / 4; i++) {
            Table *t = &all->tables[all->tables_n];
            JSValue number = JS_GetPropertyUint32(ctx, argv[2], i * 4 + 1), simple = JS_GetPropertyUint32(ctx, argv[2], i * 4 + 2);
            *t = (Table){JS_GetPropertyUint32(ctx, argv[2], i * 4), JS_GetPropertyUint32(ctx, argv[2], i * 4 + 3), JS_VALUE_GET_INT(number), JS_ToBool(ctx, simple)};
            all->tables_n++;
        }
        return JS_UNDEFINED;
    }
    JSValue self = JS_NewObjectClass(ctx, all->known);
    if (JS_IsException(self)) return self;
    Known *k = calloc(1, sizeof *k);
    if (!k) abort();
    JS_SetOpaque(self, k);
    k->self = vc(&self)[0];
    k->name = JS_ValueToAtom(ctx, argv[1]);
    k->k = js_dup(argv[0]), k->fn = js_dup(argv[2]), k->handler = js_dup(argv[3]), k->args = js_dup(argv[4]);
    k->returns = JS_ToBool(ctx, argv[5]);
    JS_ToFloat64(ctx, &k->expected, argv[6]);
    k->mutation = JS_VALUE_GET_INT(argv[7]) == 0, k->query = JS_VALUE_GET_INT(argv[7]) == 1;
    k->inside = JS_ToBool(ctx, argv[8]);
    if (known_named(all, k->name)) return known_free(e->rt, k), JS_UNDEFINED;
    if (all->knowns_n * 2 >= all->knowns_room) {
        Known **old = all->knowns;
        uint32_t room = all->knowns_room;
        all->knowns_room = room ? room * 2 : 64;
        if (!(all->knowns = calloc(all->knowns_room, sizeof *old))) abort();
        for (uint32_t i = 0; i < room; i++) {
            if (!old[i]) continue;
            uint32_t at = old[i]->name;
            while (all->knowns[at & (all->knowns_room - 1)]) at++;
            all->knowns[at & (all->knowns_room - 1)] = old[i];
        }
        free(old);
    }
    uint32_t at = k->name;
    while (all->knowns[at & (all->knowns_room - 1)]) at++;
    all->knowns[at & (all->knowns_room - 1)] = k;
    all->knowns_n++;
    return JS_UNDEFINED;
}

/* runs(needs, tries): `tries`: the database is Postgres. The needs:
   [runtime, slow, ctx, db, queries' ctx, queries' db, of, path, scope, auth, queries' auth, storage, queries', scheduler, scheduler, ...hosts]. From now on it runs them. See setUp() in fast.ts. */
NATIVE(runs) {
    ObEngine *e = engine_of(ctx);
    struct Calls *all = e->calls;
    JSValue v[15 + CALL_HOSTS];
    for (int i = 0; i < countof(v); i++) v[i] = JS_GetPropertyUint32(ctx, argv[0], i);
    all->runtime = v[0], all->slow = v[1];
    all->tries = e->postgres = argc > 1 && JS_ToBool(ctx, argv[1]);
    for (int i = 0; i < 2; i++) all->ctx[i] = v[2 + i * 2], all->db[i] = v[3 + i * 2];
    all->of = JS_ValueToAtom(ctx, v[6]);
    JS_FreeValue(ctx, v[6]);
    all->atoms[A_PATH] = JS_ValueToAtom(ctx, v[7]);
    JS_FreeValue(ctx, v[7]);
    all->scope = JS_VALUE_GET_INT(v[8]);
    for (int i = 0; i < 6; i++) all->groups[i / 2][i % 2] = v[9 + i];
    for (int i = 0; i < CALL_HOSTS; i++) all->hosts[i] = v[15 + i];
    all->seen = malloc(SEEN * sizeof *all->seen);
    for (int i = 0; i < 2; i++)
        if (!(all->counted[i].records = malloc((i ? QUERY_RECORDS : RECORDS) * sizeof(Record)))) abort();
    if (!all->seen) abort();
    return JS_UNDEFINED;
}

/* part(n): the getter for a part of ctx, for template() in fast.ts. */
static JSValue db_getter(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int which) { return db_part(ctx, this_val, which); }
NATIVE(part) { return JS_NewCFunctionMagic(ctx, db_getter, "get", 0, JS_CFUNC_generic_magic, JS_VALUE_GET_INT(argv[0])); }

static void calls_start(ObEngine *e) {
    static const char *const names[CALL_ATOMS] = {"call", "kind", "args", "id", "from", "db", "codeGeneration", "precheck", "lastCreationTime", "over", "query", "as", "who", "siteUrl", "asked", NULL, "tbl", "ct", "text", "own"};
    struct Calls *all = e->calls = calloc(1, sizeof *all);
    if (!all) abort();
    for (int i = 0; i < CALL_ATOMS; i++) all->atoms[i] = names[i] ? JS_NewAtom(e->ctx, names[i]) : JS_ATOM_NULL;
    all->runtime = all->slow = all->ctx[0] = all->ctx[1] = all->db[0] = all->db[1] = all->running = all->turn = all->there = all->loaded = all->missed = JS_UNDEFINED;
    for (int i = 0; i < CALL_HOSTS; i++) all->hosts[i] = JS_UNDEFINED;
    for (int i = 0; i < 6; i++) all->groups[i / 2][i % 2] = JS_UNDEFINED;
    JS_NewClassID(e->rt, &all->class);
    JS_NewClass(e->rt, all->class, &call_class);
    JS_NewClassID(e->rt, &all->known);
    JS_NewClass(e->rt, all->known, &known_class);
    JS_NewClassID(e->rt, &all->part);
    JS_NewClass(e->rt, all->part, &part_class);
    JS_SetClassProto(e->ctx, all->part, js_dup(e->ctx->function_proto));
}
static void calls_end(ObEngine *e) {
    JSContext *ctx = e->ctx;
    struct Calls *all = e->calls;
    forget_indexed(e);
    native_forget(ctx, JS_UNDEFINED, 0, NULL);
    JS_FreeValue(ctx, all->running), JS_FreeValue(ctx, all->turn), JS_FreeValue(ctx, all->there), JS_FreeValue(ctx, all->loaded), JS_FreeValue(ctx, all->missed);
    while (all->kept_from < all->kept_n) JS_FreeValue(ctx, all->kept[all->kept_from++]);
    for (int i = 0; i < 2; i++) JS_FreeValue(ctx, native_counts(ctx, JS_UNDEFINED, 1, (JSValueConst[]){js_bool(i)})), free(all->counted[i].records);
    knowns_clear(e);
    for (int i = 0; i < all->tables_n; i++) JS_FreeValue(ctx, all->tables[i].name), JS_FreeValue(ctx, all->tables[i].validator);
    JS_FreeValue(ctx, all->runtime), JS_FreeValue(ctx, all->slow);
    for (int i = 0; i < 2; i++) JS_FreeValue(ctx, all->ctx[i]), JS_FreeValue(ctx, all->db[i]);
    for (int i = 0; i < CALL_HOSTS; i++) JS_FreeValue(ctx, all->hosts[i]);
    for (int i = 0; i < 6; i++) JS_FreeValue(ctx, all->groups[i / 2][i % 2]);
    for (int i = 0; i < CALL_ATOMS; i++) JS_FreeAtom(ctx, all->atoms[i]);
    JS_FreeAtom(ctx, all->of);
    free(all->tables), free(all->notes), free(all->kept), free(all->keys.at), free(all->seen), free(all->read.at), free(all->reads);
}

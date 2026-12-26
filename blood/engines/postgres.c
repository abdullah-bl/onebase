/* Connections to Postgres, for js/postgres.ts, which looks after transactions. All engines share them, and take turns. Each request has a number, and its
   answer comes as in services.c: JSON, with the rows in it,

     {"rows":[{"id":"a","ct":5,"doc":{...}}],"count":1}        or when it failed        {"message":"...","code":"40001","lost":false}

   postgres.blood does the work: requests are written down for it here. What it can't do is left to libpq, in the second half
   of this file: settings it doesn't know, and some ways to sign in. libpq is only loaded for that. */
#define _GNU_SOURCE
#include "postgres.h"
#include "services.h"
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define CONNECT_SECONDS 10

static char *url;

typedef struct { char *at; size_t len, room; } Text;

static void add(Text *t, const char *from, size_t n) {
    if (t->len + n + 1 > t->room) {
        t->room = (t->len + n + 1) * 2;
        if (!(t->at = realloc(t->at, t->room))) abort();
    }
    memcpy(t->at + t->len, from, n);
    t->at[t->len += n] = 0;
}
/* ---------- Requests for postgres.blood ---------- */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static Text asked, taken;
static int bell = -1, rung;
/* Whether libpq has it all: from the start, or since postgres.blood met a server that it can't talk to. */
static int by_libpq = 1;

/* `what`: 0 opens, 1 is a query, 2 waits for a notification, 3 closes, 4 stops. Numbers stand as they do in Postgres's protocol. */
static void note(int what, int64_t id, int conn) {
    uint32_t n[] = {htonl((uint32_t)(id >> 32)), htonl((uint32_t)id), htonl(conn)};
    add(&asked, &(char){what}, 1), add(&asked, (char *)n, sizeof n);
}
static void note_number(uint32_t n) { n = htonl(n), add(&asked, (char *)&n, 4); }
static void note_text(const char *s) {
    size_t n = s ? strlen(s) : 0;
    note_number(s ? n : -1);
    if (n) add(&asked, s, n);
}

/* Has postgres.blood look at what was asked. That's at the end of a turn, so all of it goes to the database at once. */
void ob_pg_ring(void) {
    uint64_t one = 1;
    pthread_mutex_lock(&lock);
    if (asked.len && !rung) rung = write(bell, &one, sizeof one) > 0;
    pthread_mutex_unlock(&lock);
}

int ob_pg_bell(void) { return bell; }

/* All that was asked since the last time. It stays where it is until the next. */
const char *ob_pg_take(size_t *len) {
    uint64_t times;
    pthread_mutex_lock(&lock);
    if (rung && read(bell, &times, sizeof times) < 0) {}
    Text t = taken;
    taken = asked, asked = t;
    if (asked.room > 1 << 20) free(asked.at), asked = (Text){0}; /* somebody saved something large */
    rung = 0, asked.len = 0;
    pthread_mutex_unlock(&lock);
    *len = taken.len;
    return taken.len ? taken.at : "";
}

/* Notices within half a minute that the other side is gone, as libpq is told to. */
void ob_pg_tune(int fd) {
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &(int){1}, sizeof(int));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &(int){30}, sizeof(int));
    setsockopt(fd, IPPROTO_TCP, TCP_USER_TIMEOUT, &(int){30000}, sizeof(int));
}

/* ---------- Answers to whoever waits for them on the spot: see ob_pg_now ---------- */

typedef struct Wait { struct Wait *next; int64_t id; int fine; char *text; } Wait;
static Wait *waits;
static pthread_cond_t answered = PTHREAD_COND_INITIALIZER;

/* `fine`: 0, it failed; 2, it's rows; 1, anything else. */
void ob_pg_say(int64_t id, int fine, const char *text, size_t len) {
    if (id > 0) return ob_done_say(id, fine, text, len);
    pthread_mutex_lock(&lock);
    for (Wait *w = waits; w; w = w->next) {
        if (w->id != id || w->text) continue;
        w->fine = fine, w->text = strndup(text, len);
        if (!w->text) abort();
    }
    pthread_cond_broadcast(&answered);
    pthread_mutex_unlock(&lock);
}

/* ---------- Whose turn it is ---------- */

/* Statements each connection keeps prepared. Any others are planned each time. */
#define STATEMENTS 500
#define PLACES 1024
typedef struct Link {
    struct Link *next;
    int number;
    int64_t owner;           /* the engine that uses it; FREE, it waits for one */
    int count;               /* the statements it has seen: the number of each is its place in `sql` */
    char **sql;              /* NULL for one that may not have worked */
    uint16_t places[PLACES]; /* where to find them: their numbers plus one, by what the text comes to */
} Link;
enum { FREE = -2 };
static Link *links, *unused; /* the unused ones are in `unused`, the last to be used first */

/* An engine that waits for a connection. */
typedef struct Waiter { struct Waiter *next; int64_t id; } Waiter;
static Waiter *waiters, **last_waiter = &waiters;
static int places_taken, places_held[OB_OWNERS]; /* by all, those that opened connections keep; and by each engine */
static int places, places_used;                  /* how many there may be, and how many some engine has */
static int shares[OB_OWNERS];                    /* how many an engine for queries may have; 0 for the others */

/* Whether an engine may have another one. A query that never ends keeps all that its engine has until its time is up. So the
   engines for queries share them evenly, and the last one is for the first engine, which writes. If that has one already, nothing
   is kept back: under many writes, everybody takes turns. */
static int may_have(int owner) {
    int kept = owner && !places_held[0];
    return places - places_used > kept && (!shares[owner] || places_held[owner] < shares[owner]);
}
/* This engine answers queries, and is one of `of`. */
void ob_pg_share(int64_t owner, int of) {
    pthread_mutex_lock(&lock);
    int share = (places - 1 + of - 1) / of; /* rounded up */
    shares[owner % OB_OWNERS] = share > 1 ? share : 1;
    pthread_mutex_unlock(&lock);
}

static Link **find(Link **at, int number) {
    while (*at && (*at)->number != number) at = &(*at)->next;
    return at;
}
static void free_link(Link *l) {
    for (int i = 0; i < l->count; i++) free(l->sql[i]);
    free(l->sql), free(l);
}

/* These want `lock`, and give what's left to say to ob_pg_say, which takes it itself, in `told`. */
typedef struct { int64_t id; char text[16]; } Told;
/* The next engine in line that may have it gets this connection, or with none, the place of one. Returns whether there was any. */
static int pass_on(Link *l, Told *told) {
    Waiter **at = &waiters, *w;
    while ((w = *at) && !may_have((w->id >> OB_OWN) % OB_OWNERS)) at = &w->next;
    if (!w) return 0;
    if (!(*at = w->next)) last_waiter = at;
    told->id = w->id;
    snprintf(told->text, sizeof told->text, "%d", l ? l->number : -1);
    places_held[(w->id >> OB_OWN) % OB_OWNERS]++, places_used++;
    if (l) l->owner = w->id >> OB_OWN, l->next = links, links = l;
    free(w);
    return 1;
}
static void tell(const Told *told) {
    if (told->id) ob_pg_say(told->id, 1, told->text, strlen(told->text));
}

static int ask_blood(int what, int64_t id, int conn);
static void close_it(int conn);

/* A connection that nobody uses, or -1 for a place to open one in, of which there are `most`. If it can't have either, `id` hears
   of the next, and this returns 0. Only the engine matters in an `id` that has no number: then nobody hears. */
int ob_pg_borrow(int64_t id, int most) {
    int64_t owner = id >> OB_OWN;
    int nameless = !(id & ((1ll << OB_OWN) - 1)), got = 0;
    Told told = {0};
    pthread_mutex_lock(&lock);
    places = most;
    int may = may_have(owner % OB_OWNERS);
    Link *l = may ? unused : NULL;
    if (l) {
        unused = l->next;
        l->owner = owner, l->next = links, links = l;
        got = l->number;
    } else if (may && places_taken < most) {
        places_taken++;
        got = -1;
    }
    if (got) {
        places_held[owner % OB_OWNERS]++, places_used++;
        if (!nameless) told.id = id, snprintf(told.text, sizeof told.text, "%d", got);
    } else if (!nameless) {
        Waiter *w = malloc(sizeof *w);
        if (!w) abort();
        *w = (Waiter){.id = id};
        *last_waiter = w, last_waiter = &w->next;
    }
    pthread_mutex_unlock(&lock);
    tell(&told);
    return got;
}

/* Gives a connection back, or with 0, the place of one that was closed. */
void ob_pg_give(int64_t owner, int conn) {
    Told told = {0};
    pthread_mutex_lock(&lock);
    places_held[owner % OB_OWNERS]--, places_used--;
    Link **at = find(&links, conn), *l = conn ? *at : NULL;
    if (l) *at = l->next;
    if (!pass_on(l, &told)) {
        if (l) l->owner = FREE, l->next = unused, unused = l;
        else places_taken--;
    }
    pthread_mutex_unlock(&lock);
    tell(&told);
}

/* Closes those that nobody uses: they may be gone. */
void ob_pg_renew(void) {
    pthread_mutex_lock(&lock);
    Link *all = unused;
    unused = NULL;
    for (Link *l = all; l; l = l->next) places_taken--;
    pthread_mutex_unlock(&lock);
    for (Link *l; (l = all);) all = l->next, close_it(l->number), free_link(l);
}

/* An engine has ended, whatever it was doing. */
void ob_pg_leave(int64_t owner) {
    Link *mine = NULL;
    Told told[OB_OWNERS * 4] = {0};
    size_t n = 0;
    pthread_mutex_lock(&lock);
    for (Link **at = &links, *l; (l = *at);) {
        if (l->owner == owner) *at = l->next, l->next = mine, mine = l;
        else at = &l->next;
    }
    last_waiter = &waiters;
    for (Waiter *w; (w = *last_waiter);) {
        if (w->id >> OB_OWN == owner) *last_waiter = w->next, free(w);
        else last_waiter = &w->next;
    }
    int left = places_held[owner % OB_OWNERS];
    places_held[owner % OB_OWNERS] = shares[owner % OB_OWNERS] = 0;
    places_used -= left;
    for (; left; left--)
        if (n == sizeof told / sizeof *told || !pass_on(NULL, &told[n])) places_taken--;
        else n++;
    pthread_mutex_unlock(&lock);
    for (Link *l; (l = mine);) mine = l->next, close_it(l->number), free_link(l);
    for (size_t i = 0; i < n; i++) tell(&told[i]);
    ob_pg_ring();
}

/* The number of a statement on a connection, or -1 if it isn't kept. `fresh`: the database hasn't seen it there. */
static int name_of(int conn, const char *sql, int *fresh) {
    *fresh = 1;
    Link *l = *find(&links, conn);
    if (!l) return -1;
    uint64_t h = 14695981039346656037ull;
    for (const char *c = sql; *c; c++) h = (h ^ (unsigned char)*c) * 1099511628211ull;
    uint16_t *at = &l->places[(h ^ h >> 32) % PLACES];
    for (; *at; at = at == &l->places[PLACES - 1] ? l->places : at + 1)
        if (l->sql[*at - 1] && !strcmp(l->sql[*at - 1], sql)) return *fresh = 0, *at - 1;
    if (l->count == STATEMENTS) return -1;
    if (!l->sql && !(l->sql = calloc(STATEMENTS, sizeof *l->sql))) abort();
    if (!(l->sql[l->count] = strdup(sql))) abort();
    *at = l->count + 1;
    return l->count++;
}
/* It may not have been prepared. The next time it gets another number. */
void ob_pg_forget(int conn, const char *sql) {
    int fresh;
    pthread_mutex_lock(&lock);
    Link *l = *find(&links, conn);
    int name = l ? name_of(conn, sql, &fresh) : -1;
    if (name >= 0) free(l->sql[name]), l->sql[name] = NULL;
    pthread_mutex_unlock(&lock);
}

/* ---------- libpq, whose header isn't needed to run it, so not to build this either ---------- */

typedef struct PGconn PGconn;
typedef struct PGresult PGresult;
typedef struct PGcancel PGcancel;
typedef struct PGnotify { char *relname; int be_pid; char *extra; struct PGnotify *next; } PGnotify;
enum { CONNECTION_OK = 0, CONNECTION_BAD = 1 };
enum { PGRES_POLLING_FAILED = 0, PGRES_POLLING_READING = 1, PGRES_POLLING_WRITING = 2, PGRES_POLLING_OK = 3 };
enum { PGRES_EMPTY_QUERY = 0, PGRES_COMMAND_OK = 1, PGRES_TUPLES_OK = 2, PGRES_PIPELINE_SYNC = 10, PGRES_PIPELINE_ABORTED = 11 };

static struct {
    PGconn *(*connectStartParams)(const char *const *, const char *const *, int);
    int (*connectPoll)(PGconn *), (*status)(PGconn *), (*socket)(PGconn *);
    char *(*errorMessage)(PGconn *);
    void (*finish)(PGconn *);
    int (*setnonblocking)(PGconn *, int), (*flush)(PGconn *), (*consumeInput)(PGconn *), (*isBusy)(PGconn *);
    int (*sendPrepare)(PGconn *, const char *, const char *, int, const unsigned *);
    int (*sendQueryPrepared)(PGconn *, const char *, int, const char *const *, const int *, const int *, int);
    int (*sendQueryParams)(PGconn *, const char *, int, const unsigned *, const char *const *, const int *, const int *, int);
    PGresult *(*getResult)(PGconn *);
    int (*resultStatus)(PGresult *);
    char *(*resultErrorMessage)(PGresult *), *(*resultErrorField)(PGresult *, int), *(*cmdTuples)(PGresult *);
    int (*ntuples)(PGresult *), (*nfields)(PGresult *);
    char *(*fname)(PGresult *, int), *(*getvalue)(PGresult *, int, int);
    unsigned (*ftype)(PGresult *, int);
    int (*getisnull)(PGresult *, int, int), (*getlength)(PGresult *, int, int);
    void (*clear)(PGresult *);
    PGnotify *(*notifies)(PGconn *);
    void (*freemem)(void *);
    PGcancel *(*getCancel)(PGconn *);
    void (*freeCancel)(PGcancel *);
    int (*cancel)(PGcancel *, char *, int);
    void *(*setNoticeProcessor)(PGconn *, void (*)(void *, const char *), void *);
    char *(*cmdStatus)(PGresult *);
    int (*enterPipelineMode)(PGconn *), (*pipelineSync)(PGconn *);
} pq;
static const char *missing; /* why there is no libpq */

static void load(void) {
    static const char *const names[] = {
        "connectStartParams", "connectPoll", "status", "socket", "errorMessage", "finish", "setnonblocking", "flush",
        "consumeInput", "isBusy", "sendPrepare", "sendQueryPrepared", "sendQueryParams", "getResult", "resultStatus",
        "resultErrorMessage", "resultErrorField", "cmdTuples", "ntuples", "nfields", "fname", "getvalue", "ftype", "getisnull", "getlength",
        "clear", "notifies", "freemem", "getCancel", "freeCancel", "cancel", "setNoticeProcessor",
        "cmdStatus", "enterPipelineMode", "pipelineSync",
    };
    _Static_assert(sizeof pq == sizeof names, "one name for each function");
    void *lib = dlopen("libpq.so.5", RTLD_NOW);
    if (!lib) {
        missing = "This connection to Postgres needs the library libpq.so.5 (libpq5 on Debian and Ubuntu, libpq on Alpine).";
        return;
    }
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
        char name[40];
        snprintf(name, sizeof name, "PQ%s", names[i]);
        if (!(((void **)&pq)[i] = dlsym(lib, name))) missing = "This libpq.so.5 is too old: Postgres needs the one of version 14 or later.";
    }
}

static void quiet(void *of, const char *notice) { (void)of, (void)notice; } /* "relation already exists, skipping" */

static PGconn *start_connecting(void) {
    /* What the URL says comes last, so it wins. */
    const char *keys[] = {"client_encoding", "application_name", "connect_timeout", "keepalives_idle", "tcp_user_timeout", "dbname", NULL};
    const char *values[] = {"UTF8", "onebase", "10", "30", "30000", url, NULL};
    PGconn *pg = pq.connectStartParams(keys, values, 1);
    if (pg) pq.setNoticeProcessor(pg, quiet, NULL);
    return pg;
}

/* ---------- Answers ---------- */

static void add_text(Text *t, const char *s) { add(t, s, strlen(s)); }

static void add_json(Text *t, const char *s, size_t n) {
    add(t, "\"", 1);
    for (size_t i = 0, from = 0; i <= n; i++) {
        unsigned char c = i < n ? s[i] : 0;
        if (i < n && c >= ' ' && c != '"' && c != '\\') continue;
        add(t, s + from, i - from);
        from = i + 1;
        if (i == n) break;
        char out[8];
        add(t, out, snprintf(out, sizeof out, c == '"' || c == '\\' ? "\\%c" : "\\u%04x", c));
    }
    add(t, "\"", 1);
}

static void add_failure(Text *t, const char *message, const char *code, const char *detail, int lost) {
    size_t n = strlen(message);
    while (n && message[n - 1] == '\n') n--;
    add_text(t, "{\"message\":"), add_json(t, message, n);
    if (code) add_text(t, ",\"code\":"), add_json(t, code, strlen(code));
    if (detail) add_text(t, ",\"detail\":"), add_json(t, detail, strlen(detail));
    add_text(t, lost ? ",\"lost\":true}" : ",\"lost\":false}");
}

/* Returns whether it went well. */
static int add_result(Text *t, PGresult *r) {
    int status = pq.resultStatus(r);
    if (status != PGRES_TUPLES_OK && status != PGRES_COMMAND_OK && status != PGRES_EMPTY_QUERY) {
        const char *message = pq.resultErrorField(r, 'M');
        add_failure(t, message ? message : pq.resultErrorMessage(r), pq.resultErrorField(r, 'C'), pq.resultErrorField(r, 'D'), 0);
        return 0;
    }
    const char *count = pq.cmdTuples(r);
    add_text(t, "{\"rows\":[");
    int rows = pq.ntuples(r), columns = pq.nfields(r);
    enum { PLAIN, RAW, NUMBER, BOOL } kinds[columns + 1];
    Text names[columns + 1];
    for (int c = 0; c < columns; c++) {
        unsigned type = pq.ftype(r, c);
        /* json and jsonb; int2, int4, oid, float4 and float8. An int8 or numeric may not fit a JavaScript number: they stay text, as in Bun. */
        kinds[c] = type == 114 || type == 3802 ? RAW : type == 21 || type == 23 || type == 26 || type == 700 || type == 701 ? NUMBER : type == 16 ? BOOL : PLAIN;
        names[c] = (Text){0};
        if (c) add(&names[c], ",", 1);
        add_json(&names[c], pq.fname(r, c), strlen(pq.fname(r, c)));
        add(&names[c], ":", 1);
    }
    for (int i = 0; i < rows; i++) {
        add_text(t, i ? ",{" : "{");
        for (int c = 0; c < columns; c++) {
            const char *v = pq.getvalue(r, i, c);
            add(t, names[c].at, names[c].len);
            if (pq.getisnull(r, i, c)) add_text(t, "null");
            else if (kinds[c] == BOOL) add_text(t, *v == 't' ? "true" : "false");
            else if (kinds[c] == RAW || (kinds[c] == NUMBER && strcmp(v, "NaN") && !strstr(v, "Inf"))) add(t, v, pq.getlength(r, i, c));
            else add_json(t, v, pq.getlength(r, i, c));
        }
        add(t, "}", 1);
    }
    add_text(t, "],\"count\":"), add_text(t, *count ? count : "0"), add(t, "}", 1);
    for (int c = 0; c < columns; c++) free(names[c].at);
    return 1;
}

static void answer(int64_t *id, int fine, Text *t) {
    if (*id) ob_pg_say(*id, fine, t->at ? t->at : "", t->len);
    *id = 0;
    free(t->at);
    *t = (Text){0};
}
static void fail(int64_t *id, const char *message, int lost) {
    Text t = {0};
    add_failure(&t, message, NULL, NULL, lost);
    answer(id, 0, &t);
}

/* ---------- The thread ---------- */

typedef struct Order {
    struct Order *next;
    enum { OPEN, QUERY, NOTIFIED, CLOSE } what;
    int64_t id;
    int conn, name, fresh, count, seconds;
    char *sql, **values;
} Order; /* a query without an id: nobody waits for its answer */

typedef struct Conn {
    struct Conn *next;
    int number, polling;  /* polling: what PQconnectPoll waits for, or 0 once connected */
    PGconn *pg;
    time_t until;         /* when connecting, or the first query, has taken too long; 0 for never */
    int64_t id, notified; /* who waits for the connection, and for a notification */
    Order *first, *last;  /* the queries that were sent and haven't been answered, oldest first */
    int unsent;
    Text text;            /* the first one's answer */
    int fine;
    Text spoiled;         /* what went wrong with a query nobody waited for: everything after it fails, until ROLLBACK */
} Conn;

static Order *first_order, **last_order = &first_order;
static int pq_bell = -1;

static void free_order(Order *o) {
    if (!o) return;
    for (int i = 0; i < o->count; i++) free(o->values[i]);
    free(o->values), free(o->sql), free(o);
}

static void *cancel(void *of) {
    char why[256];
    pq.cancel(of, why, sizeof why);
    pq.freeCancel(of);
    return NULL;
}

static void end(Conn *c) {
    if (c->first && c->pg) {
        /* It would go on in the database. Telling it to stop takes a connection, so another thread does that. */
        PGcancel *how = pq.getCancel(c->pg);
        pthread_t t;
        if (how && !pthread_create(&t, NULL, cancel, how)) pthread_detach(t);
    }
    if (c->pg) pq.finish(c->pg);
    c->pg = NULL;
    for (Order *o; (o = c->first);) c->first = o->next, free_order(o);
    c->last = NULL;
    free(c->text.at), c->text = (Text){0};
    free(c->spoiled.at), c->spoiled = (Text){0};
}

/* Tells everyone who waits for this connection. */
static void fail_all(Conn *c, const char *message, const char *code) {
    for (Order *o = c->first; o; o = o->next) {
        Text t = {0};
        add_failure(&t, message, code, NULL, 1);
        answer(&o->id, 0, &t);
    }
    fail(&c->id, message, 1);
    fail(&c->notified, message, 1);
}

/* The connection is gone. */
static void lose(Conn *c, const char *why) {
    char message[600];
    if (!why || !*why) why = "it was closed";
    snprintf(message, sizeof message, "%s: %.*s", c->polling ? "Can't connect to the database" : "Lost the connection to the database", (int)strcspn(why, "\n"), why);
    fail_all(c, message, NULL);
    for (Order *o; (o = c->first);) c->first = o->next, free_order(o); /* nothing to cancel */
    end(c);
}

/* It doesn't answer. If it's only busy with this, it's told to stop. */
static void give_up(Conn *c) {
    fail_all(c, "The database didn't answer in time", "LATE");
    end(c);
}

static void begin_first(Conn *c) {
    c->fine = 1;
    c->text.len = 0;
    c->until = c->first && c->first->seconds ? time(NULL) + c->first->seconds : 0;
}

/* Sends a query, without waiting for those before it. Each is followed by a sync, so that one that fails doesn't take the
   next ones with it, other than by what that means for the transaction. */
static void send_query(Conn *c, Order *o) {
    char name[20];
    snprintf(name, sizeof name, "s%d", o->name);
    int sent = 1;
    if (o->fresh && o->name >= 0) sent = pq.sendPrepare(c->pg, name, o->sql, 0, NULL);
    if (sent && o->name >= 0) sent = pq.sendQueryPrepared(c->pg, name, o->count, (const char *const *)o->values, NULL, NULL, 0);
    else if (sent) sent = pq.sendQueryParams(c->pg, o->sql, o->count, NULL, (const char *const *)o->values, NULL, NULL, 0);
    o->next = NULL;
    if (c->last) c->last->next = o;
    else c->first = o;
    c->last = o;
    if (c->first == o) begin_first(c);
    if (!sent || !pq.pipelineSync(c->pg)) return lose(c, pq.errorMessage(c->pg));
    c->unsent = pq.flush(c->pg) == 1;
}

/* The first query has been answered. */
static void finish_first(Conn *c) {
    Order *o = c->first;
    if (!strcmp(o->sql, "ROLLBACK")) c->spoiled.len = 0;
    if (c->spoiled.len) {
        c->fine = 0;
        c->text.len = 0;
        add(&c->text, c->spoiled.at, c->spoiled.len);
    } else if (!o->id && !c->fine) {
        add(&c->spoiled, c->text.at, c->text.len - 1); /* without the brace at its end */
        add_text(&c->spoiled, ",\"spoiled\":true}");
    }
    answer(&o->id, c->fine ? 2 : 0, &c->text);
    if (!(c->first = o->next)) c->last = NULL;
    free_order(o);
    begin_first(c);
}

/* Takes what has arrived. */
static void receive(Conn *c) {
    if (!pq.consumeInput(c->pg)) return lose(c, pq.errorMessage(c->pg));
    while (c->first && !pq.isBusy(c->pg)) {
        PGresult *r = pq.getResult(c->pg);
        if (r) {
            int status = pq.resultStatus(r);
            if (status == PGRES_PIPELINE_SYNC) finish_first(c);
            else if (status != PGRES_PIPELINE_ABORTED && c->fine) {
                /* Of a statement that's prepared first, the second result, or what went wrong. */
                c->text.len = 0;
                c->fine = add_result(&c->text, r);
                if (c->fine && !strcmp(c->first->sql, "COMMIT") && !strcmp(pq.cmdStatus(r), "ROLLBACK")) {
                    c->fine = c->text.len = 0;
                    add_failure(&c->text, "The transaction had failed, so nothing was saved", "25P02", NULL, 0);
                }
            }
            pq.clear(r);
        }
        if (pq.status(c->pg) == CONNECTION_BAD) return lose(c, pq.errorMessage(c->pg));
    }
    if (c->notified) {
        PGnotify *n = pq.notifies(c->pg);
        if (n) {
            Text t = {0};
            add_text(&t, n->extra);
            answer(&c->notified, 1, &t);
            pq.freemem(n);
        }
    }
}

static void go_on_connecting(Conn *c) {
    c->polling = pq.connectPoll(c->pg);
    if (c->polling == PGRES_POLLING_FAILED) {
        c->polling = 1; /* for what lose() says */
        return lose(c, pq.errorMessage(c->pg));
    }
    if (c->polling != PGRES_POLLING_OK) return;
    c->polling = 0;
    c->until = 0;
    if (pq.setnonblocking(c->pg, 1) || !pq.enterPipelineMode(c->pg)) return lose(c, pq.errorMessage(c->pg));
    Text t = {0};
    answer(&c->id, 1, &t);
}

static void follow(Order *o, Conn **all) {
    Conn **at = all, *c;
    while (*at && (*at)->number != o->conn) at = &(*at)->next;
    c = *at;
    if (o->what == OPEN) {
        if (!(c = calloc(1, sizeof *c))) abort();
        *c = (Conn){.next = *all, .number = o->conn, .id = o->id, .polling = PGRES_POLLING_WRITING, .until = time(NULL) + CONNECT_SECONDS};
        *all = c;
        c->pg = start_connecting();
        if (!c->pg || pq.status(c->pg) == CONNECTION_BAD) lose(c, c->pg ? pq.errorMessage(c->pg) : "no memory");
    } else if (o->what == CLOSE) {
        if (c) {
            *at = c->next;
            fail_all(c, "Closed the connection to the database", NULL);
            end(c);
            free(c);
        }
    } else if (!c || !c->pg) {
        fail(&o->id, "Lost the connection to the database: it was closed", 1);
    } else if (o->what == NOTIFIED) {
        c->notified = o->id;
        receive(c); /* it may be here already */
    } else {
        return send_query(c, o);
    }
    free_order(o);
}

static void *connections_thread(void *unused) {
    Conn *all = NULL;
    struct pollfd *fds = NULL;
    size_t room = 0;
    for (;;) {
        uint64_t rung;
        if (read(pq_bell, &rung, sizeof rung) < 0) {} /* it hadn't */
        pthread_mutex_lock(&lock);
        Order *o = first_order;
        first_order = NULL, last_order = &first_order;
        pthread_mutex_unlock(&lock);
        for (Order *next; o; o = next) next = o->next, follow(o, &all);

        size_t n = 1;
        for (Conn *c = all; c; c = c->next) n++;
        if (n > room && !(fds = realloc(fds, (room = n * 2) * sizeof *fds))) abort();
        fds[0] = (struct pollfd){.fd = pq_bell, .events = POLLIN};
        n = 1;
        int limited = 0;
        for (Conn *c = all; c; c = c->next, n++) {
            int writes = c->polling ? c->polling == PGRES_POLLING_WRITING : c->unsent;
            limited |= c->polling || (c->first && c->until);
            fds[n] = (struct pollfd){.fd = c->pg ? pq.socket(c->pg) : -1, .events = (writes ? POLLOUT : 0) | (c->polling && writes ? 0 : POLLIN)};
        }
        if (poll(fds, n, limited ? 1000 : -1) < 0 && errno != EINTR) abort();
        n = 1;
        for (Conn *c = all; c; c = c->next, n++) {
            if (!c->pg) continue;
            if (c->polling) {
                if (fds[n].revents) go_on_connecting(c);
                else if (time(NULL) > c->until) lose(c, "no answer in 10 seconds");
            } else if (fds[n].revents) {
                if (c->unsent) c->unsent = pq.flush(c->pg) == 1;
                receive(c);
            } else if (c->first && c->until && time(NULL) > c->until) {
                give_up(c);
            }
        }
    }
    return unused;
}

static void order(Order from) {
    static int started;
    Order *o = malloc(sizeof *o);
    if (!o) abort();
    *o = from;
    pthread_mutex_lock(&lock);
    if (!started) {
        pthread_t t;
        started = 1;
        pq_bell = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
        if (pq_bell < 0 || pthread_create(&t, NULL, connections_thread, NULL)) abort();
        pthread_detach(t);
    }
    *last_order = o;
    last_order = &o->next;
    pthread_mutex_unlock(&lock);
    uint64_t one = 1;
    if (write(pq_bell, &one, sizeof one) < 0) {} /* it's ringing already */
}

/* ---------- For the script ---------- */

/* Whether variables that libpq reads say how to connect. postgres.blood doesn't know them; where to is in the URL. */
int ob_pg_environment(void) {
    extern char **environ;
    static const char *const known[] = {"PGHOST=", "PGPORT=", "PGUSER=", "PGDATABASE=", "PGDATA="};
    for (char **e = environ; *e; e++) {
        int ignored = strncmp(*e, "PG", 2) != 0;
        for (size_t i = 0; i < sizeof known / sizeof *known; i++) ignored |= !strncmp(*e, known[i], strlen(known[i]));
        if (!ignored) return 1;
    }
    return 0;
}

/* The database this server uses, and whether postgres.blood is there to talk to it. */
void ob_pg_use(const char *database, int blood) {
    url = strdup(database);
    by_libpq = !blood;
    bell = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    if (!url || bell < 0) abort();
    if (by_libpq) load();
}

/* postgres.blood can't talk to this server: that's for libpq now, and so is opening this connection, if there's an `id`. */
void ob_pg_hand_over(int64_t id, int conn) {
    pthread_mutex_lock(&lock);
    if (!by_libpq) load();
    by_libpq = 1;
    pthread_mutex_unlock(&lock);
    if (missing) fail(&id, missing, 0);
    else if (id) order((Order){.what = OPEN, .id = id, .conn = conn});
}

/* Writes a request down for postgres.blood and returns 1, unless libpq does it all. It may have changed hands since the
   connection was opened: then it's lost, as far as libpq knows, and postgres.blood is told to close it as well. */
static int ask_blood(int what, int64_t id, int conn) {
    pthread_mutex_lock(&lock);
    int mine = !by_libpq;
    if (mine || what == 3) note(what, id, conn);
    pthread_mutex_unlock(&lock);
    return mine;
}

/* Opens another connection, and returns its number. */
int ob_pg_open(int64_t id) {
    static _Atomic int count;
    if (!url) return fail(&id, "This server has no Postgres database.", 0), 0;
    int conn = ++count;
    Link *l = calloc(1, sizeof *l);
    if (!l) abort();
    l->number = conn, l->owner = id >> OB_OWN;
    pthread_mutex_lock(&lock);
    l->next = links, links = l;
    pthread_mutex_unlock(&lock);
    if (ask_blood(0, id, conn)) return conn;
    if (missing) fail(&id, missing, 0);
    else order((Order){.what = OPEN, .id = id, .conn = conn});
    return conn;
}

/* `kept`: the statement is worth preparing. Returns whether it is prepared now, and wasn't before: if this fails, that may not
   have worked. After `seconds` without an answer the connection is given up, unless that's 0. Queries on one connection run in
   order, and needn't wait for each other's answers. Without an `id` nobody hears of it, but if it fails, so does everything
   after it. */
int ob_pg_query(int64_t id, int conn, const char *sql, int kept, int seconds, int count, const char **values) {
    int fresh = 1;
    pthread_mutex_lock(&lock);
    int mine = !by_libpq, name = kept ? name_of(conn, sql, &fresh) : -1;
    if (!fresh) sql = "";
    if (mine) {
        note(1, id, conn), note_number(name), note_number(fresh), note_number(seconds), note_text(sql), note_number(count);
        size_t from = asked.len;
        note_number(0);
        for (int i = 0; i < count; i++) note_text(values[i]);
        uint32_t size = htonl(asked.len - from - 4);
        memcpy(asked.at + from, &size, 4);
    }
    pthread_mutex_unlock(&lock);
    fresh = fresh && name >= 0;
    if (mine) return fresh;
    Order o = {.what = QUERY, .id = id, .conn = conn, .name = name, .fresh = fresh, .seconds = seconds, .count = count, .sql = strdup(sql), .values = calloc(count + 1, sizeof(char *))};
    if (!o.sql || !o.values) abort();
    for (int i = 0; i < count; i++) o.values[i] = values[i] ? strdup(values[i]) : NULL;
    order(o);
    return fresh;
}

/* The next notification that comes over a connection, or that it was lost. */
void ob_pg_notified(int64_t id, int conn) {
    if (!ask_blood(2, id, conn)) order((Order){.what = NOTIFIED, .id = id, .conn = conn});
}

static void close_it(int conn) {
    if (!ask_blood(3, 0, conn)) order((Order){.what = CLOSE, .conn = conn});
}
/* Whatever it was doing ends. If it has a place among those that engines share, that's still taken. */
void ob_pg_close(int conn) {
    pthread_mutex_lock(&lock);
    Link **at = find(&links, conn), *l = *at;
    if (l) *at = l->next;
    pthread_mutex_unlock(&lock);
    if (l) free_link(l);
    close_it(conn);
}

/* The server stops, and postgres.blood with it. */
void ob_pg_stop(void) {
    pthread_mutex_lock(&lock);
    note(4, 0, 0);
    pthread_mutex_unlock(&lock);
    ob_pg_ring();
}

/* Asks one thing and waits for it: only for the start. Returns 1, 0 if it failed, or -1 without a Postgres database. */
int ob_pg_now(const char *sql, char **out) {
    static int64_t count;
    *out = NULL;
    if (!url) return -1;
    Wait w = {0};
    int conn = 0;
    for (int step = 0; step < 2 && (!step || w.fine); step++) { /* first the connection, then the question */
        free(w.text), w.text = NULL;
        pthread_mutex_lock(&lock);
        w.id = --count, w.next = waits, waits = &w;
        pthread_mutex_unlock(&lock);
        if (step) ob_pg_query(w.id, conn, sql, 0, 10, 0, NULL);
        else conn = ob_pg_open(w.id);
        ob_pg_ring();
        pthread_mutex_lock(&lock);
        while (!w.text) pthread_cond_wait(&answered, &lock);
        for (Wait **at = &waits; *at; at = &(*at)->next)
            if (*at == &w) { *at = w.next; break; }
        pthread_mutex_unlock(&lock);
    }
    ob_pg_close(conn);
    *out = w.text;
    return w.fine;
}

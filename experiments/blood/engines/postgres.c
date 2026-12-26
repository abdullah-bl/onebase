/* Connections to Postgres, through libpq, which is loaded when a server is given a database there. One thread waits for
   all of them. Each request has a number, and its answer comes as in services.c: JSON, with the rows in it,

     {"count":1,"rows":[{"id":"a","ct":5,"doc":{...}}]}        or when it failed        {"message":"...","code":"40001","lost":false}

   Pools and transactions are up to js/postgres.ts. */
#define _GNU_SOURCE
#include "postgres.h"
#include "services.h"
#include <dlfcn.h>
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

#define CONNECT_SECONDS 10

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
    PGconn *(*connectdbParams)(const char *const *, const char *const *, int);
    int (*connectPoll)(PGconn *), (*status)(PGconn *), (*socket)(PGconn *);
    char *(*errorMessage)(PGconn *);
    void (*finish)(PGconn *);
    int (*setnonblocking)(PGconn *, int), (*flush)(PGconn *), (*consumeInput)(PGconn *), (*isBusy)(PGconn *);
    int (*sendPrepare)(PGconn *, const char *, const char *, int, const unsigned *);
    int (*sendQueryPrepared)(PGconn *, const char *, int, const char *const *, const int *, const int *, int);
    int (*sendQueryParams)(PGconn *, const char *, int, const unsigned *, const char *const *, const int *, const int *, int);
    PGresult *(*getResult)(PGconn *), *(*exec)(PGconn *, const char *);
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
static char *url;

static void load(void) {
    static const char *const names[] = {
        "connectStartParams", "connectdbParams", "connectPoll", "status", "socket", "errorMessage", "finish", "setnonblocking", "flush",
        "consumeInput", "isBusy", "sendPrepare", "sendQueryPrepared", "sendQueryParams", "getResult", "exec", "resultStatus",
        "resultErrorMessage", "resultErrorField", "cmdTuples", "ntuples", "nfields", "fname", "getvalue", "ftype", "getisnull", "getlength",
        "clear", "notifies", "freemem", "getCancel", "freeCancel", "cancel", "setNoticeProcessor",
        "cmdStatus", "enterPipelineMode", "pipelineSync",
    };
    _Static_assert(sizeof pq == sizeof names, "one name for each function");
    void *lib = dlopen("libpq.so.5", RTLD_NOW);
    if (!lib) {
        missing = "Postgres needs the library libpq.so.5 (libpq5 on Debian and Ubuntu, libpq on Alpine).";
        return;
    }
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
        char name[40];
        snprintf(name, sizeof name, "PQ%s", names[i]);
        if (!(((void **)&pq)[i] = dlsym(lib, name))) missing = "This libpq.so.5 is too old: Postgres needs the one of version 14 or later.";
    }
}

static void quiet(void *of, const char *notice) { (void)of, (void)notice; } /* "relation already exists, skipping" */

static PGconn *connect_to(PGconn *(*how)(const char *const *, const char *const *, int)) {
    /* What the URL says comes last, so it wins. */
    const char *keys[] = {"client_encoding", "application_name", "connect_timeout", "keepalives_idle", "tcp_user_timeout", "dbname", NULL};
    const char *values[] = {"UTF8", "onebase", "10", "30", "30000", url, NULL};
    PGconn *pg = how(keys, values, 1);
    if (pg) pq.setNoticeProcessor(pg, quiet, NULL);
    return pg;
}

/* ---------- Answers ---------- */

typedef struct { char *at; size_t len, room; } Text;

static void add(Text *t, const char *from, size_t n) {
    if (t->len + n + 1 > t->room) {
        t->room = (t->len + n + 1) * 2;
        if (!(t->at = realloc(t->at, t->room))) abort();
    }
    memcpy(t->at + t->len, from, n);
    t->at[t->len += n] = 0;
}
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
    add_text(t, "{\"count\":"), add_text(t, *count ? count : "0"), add_text(t, ",\"rows\":[");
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
    add_text(t, "]}");
    for (int c = 0; c < columns; c++) free(names[c].at);
    return 1;
}

static void answer(int64_t *id, int fine, Text *t) {
    if (*id) ob_done_say(*id, fine, t->at ? t->at : "", t->len);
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

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static Order *first_order, **last_order = &first_order;
static int bell = -1;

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
    answer(&o->id, c->fine, &c->text);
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
        c->pg = connect_to(pq.connectStartParams);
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
        if (read(bell, &rung, sizeof rung) < 0) {} /* it hadn't */
        pthread_mutex_lock(&lock);
        Order *o = first_order;
        first_order = NULL, last_order = &first_order;
        pthread_mutex_unlock(&lock);
        for (Order *next; o; o = next) next = o->next, follow(o, &all);

        size_t n = 1;
        for (Conn *c = all; c; c = c->next) n++;
        if (n > room && !(fds = realloc(fds, (room = n * 2) * sizeof *fds))) abort();
        fds[0] = (struct pollfd){.fd = bell, .events = POLLIN};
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
        bell = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
        if (bell < 0 || pthread_create(&t, NULL, connections_thread, NULL)) abort();
        pthread_detach(t);
    }
    *last_order = o;
    last_order = &o->next;
    pthread_mutex_unlock(&lock);
    uint64_t one = 1;
    if (write(bell, &one, sizeof one) < 0) {} /* it's ringing already */
}

/* ---------- For the script ---------- */

/* The database this server uses. */
void ob_pg_use(const char *database) {
    url = strdup(database);
    load();
}

/* Opens another connection, and returns its number. */
int ob_pg_open(int64_t id) {
    static int count;
    if (missing || !url) return fail(&id, missing ? missing : "This server has no Postgres database.", 0), 0;
    order((Order){.what = OPEN, .id = id, .conn = ++count});
    return count;
}

/* `name`: the number to keep the statement under, -1 for not at all. `fresh`: the database hasn't seen it on this connection.
   After `seconds` without an answer the connection is given up, unless that's 0. Queries on one connection run in order, and
   needn't wait for each other's answers. Without an `id` nobody hears of it, but if it fails, so does everything after it. */
void ob_pg_query(int64_t id, int conn, const char *sql, int name, int fresh, int seconds, int count, const char **values) {
    Order o = {.what = QUERY, .id = id, .conn = conn, .name = name, .fresh = fresh, .seconds = seconds, .count = count, .sql = strdup(sql), .values = calloc(count + 1, sizeof(char *))};
    if (!o.sql || !o.values) abort();
    for (int i = 0; i < count; i++) o.values[i] = values[i] ? strdup(values[i]) : NULL;
    order(o);
}

/* The next notification that comes over a connection, or that it was lost. */
void ob_pg_notified(int64_t id, int conn) { order((Order){.what = NOTIFIED, .id = id, .conn = conn}); }

/* Whatever it was doing ends. */
void ob_pg_close(int conn) { order((Order){.what = CLOSE, .conn = conn}); }

/* Asks one thing and waits for it: only for the start. Returns 1, 0 if it failed, or -1 without a Postgres database. */
int ob_pg_now(const char *sql, char **out) {
    *out = NULL;
    if (!url) return -1;
    if (missing) return 0;
    PGconn *pg = connect_to(pq.connectdbParams);
    Text t = {0};
    int fine = 0;
    if (pg && pq.status(pg) == CONNECTION_OK) {
        PGresult *r = pq.exec(pg, sql);
        fine = r && add_result(&t, r);
        pq.clear(r);
    }
    if (pg) pq.finish(pg);
    *out = t.at;
    return fine;
}

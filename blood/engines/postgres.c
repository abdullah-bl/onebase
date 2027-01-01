/* Connections to Postgres, for js/postgres.ts, which looks after transactions. All engines share them, and take turns. Each request has a number, and its
   answer comes as in services.c: JSON, with the rows in it,

     {"rows":[{"id":"a","ct":5,"doc":{...}}],"count":1}        or when it failed        {"message":"...","code":"40001","lost":false}

   postgres.blood does the work: requests are written down for it here. */
#define _GNU_SOURCE
#include "postgres.h"
#include "services.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <pwd.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int there; /* there is a Postgres database */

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

/* Who sends and receives: postgres.blood on a thread of its own, or an engine that has been the only one to ask for a while, whenever
   it has nothing else to do. That spares it waking another thread and being woken by it, for every trip to the database. */
enum { ALONE = 16 };             /* turns in a row in which nobody else asked for anything */
static int64_t driver = -1;      /* that engine; -1, the thread */
static int64_t asker = -1;       /* who asked last, and how many times in a row */
static int times_asked, parked;  /* what the thread waits on meanwhile */
static int64_t willing[OB_OWNERS]; /* engines that wait with onebase.postgres.rest(), and so can do it. 1 more than their number */

static void ring(void) {
    if (!rung) rung = 1, ob_ring(bell);
}
/* The thread goes on. If the engine is waiting, it notices by the bell. Wants `lock`. */
static void take_back(void) {
    if (driver < 0) return;
    driver = -1, times_asked = 0;
    ring(), ob_ring(parked);
}

/* Has postgres.blood look at what `owner` asked. That's at the end of a turn, so all of it goes to the database at once. */
void ob_pg_ring(int64_t owner) {
    pthread_mutex_lock(&lock);
    if (asked.len) {
        if (owner != asker) asker = owner, times_asked = 0;
        else if (owner >= 0 && willing[owner % OB_OWNERS] == owner + 1 && times_asked < ALONE) times_asked++;
        if (driver != owner) take_back();
        if (driver < 0) ring();
    }
    pthread_mutex_unlock(&lock);
}
/* The engine that could do it, or -1. */
int64_t ob_pg_alone(void) {
    pthread_mutex_lock(&lock);
    int64_t who = times_asked == ALONE ? asker : -1;
    pthread_mutex_unlock(&lock);
    return who;
}
/* From now on that engine does, unless something has been asked meanwhile. Returns whether it does. */
int ob_pg_leave_to(int64_t owner) {
    pthread_mutex_lock(&lock);
    if (!asked.len && asker == owner && times_asked == ALONE) driver = owner;
    int left = driver == owner;
    pthread_mutex_unlock(&lock);
    return left;
}
/* Whether it's up to this engine. `asked_some`: and something was asked that hasn't been sent. Otherwise it's about to wait. */
int ob_pg_drives(int64_t owner, int asked_some) {
    if (!there) return 0;
    pthread_mutex_lock(&lock);
    if (!asked_some) willing[owner % OB_OWNERS] = owner + 1;
    int yes = driver == owner && (!asked_some || asked.len);
    pthread_mutex_unlock(&lock);
    return yes;
}
/* It's for the thread again. */
void ob_pg_take_back(void) {
    pthread_mutex_lock(&lock);
    take_back();
    pthread_mutex_unlock(&lock);
}
/* The thread waits here until it may be its turn. */
void ob_pg_park(void) { ob_rest(parked, -1); }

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

/* Whether to notice when the other side is gone, and when: after how many seconds without a word it's asked for one, how often,
   and how many of these may go unanswered. `patience`: how long something sent may stay without an answer, in ms. 0 leaves
   any of them to the system. */
void ob_pg_tune(int fd, int alive, int idle, int interval, int count, int patience) {
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &alive, sizeof alive);
    if (alive && idle > 0) setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof idle);
    if (alive && interval > 0) setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof interval);
    if (alive && count > 0) setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof count);
    if (patience > 0) setsockopt(fd, IPPROTO_TCP, TCP_USER_TIMEOUT, &patience, sizeof patience);
}

/* Connects to a socket of this machine, which has a path, or a name if that begins with "@". That works at once or it doesn't:
   then this returns the error, as a negative number. */
int ob_pg_local(const char *path) {
    struct sockaddr_un to = {.sun_family = AF_UNIX};
    size_t n = strlen(path);
    if (n >= sizeof to.sun_path) return -ENAMETOOLONG;
    memcpy(to.sun_path, path, n);
    if (*path == '@') to.sun_path[0] = 0;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -errno;
    if (!connect(fd, (struct sockaddr *)&to, offsetof(struct sockaddr_un, sun_path) + n + (*path != '@'))) return fd;
    int why = errno;
    close(fd);
    return -why;
}
const char *ob_pg_error(int number, size_t *len) {
    const char *text = strerror(number);
    return *len = strlen(text), text;
}

/* Who runs this: 0, the name; 1, the home folder. Empty if nobody knows. */
const char *ob_pg_self(int what, size_t *len) {
    static char text[4096];
    struct passwd p, *found = NULL;
    const char *home = what ? getenv("HOME") : NULL;
    if (home && *home) return *len = strlen(home), home;
    if (getpwuid_r(geteuid(), &p, text, sizeof text, &found) || !found) return *len = 0, "";
    const char *it = what ? p.pw_dir : p.pw_name;
    return *len = strlen(it), it;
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

static void request(int what, int64_t id, int conn);
static void close_it(int conn) { request(3, 0, conn); }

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
    if (driver == owner) take_back();
    if (asker == owner) asker = -1, times_asked = 0;
    willing[owner % OB_OWNERS] = 0;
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
    ob_pg_ring(-1);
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

/* ---------- For the script ---------- */

/* There is a Postgres database, and postgres.blood knows which. */
void ob_pg_use(void) {
    there = 1;
    bell = ob_bell(), parked = ob_bell();
}

/* Writes a request down for postgres.blood. */
static void request(int what, int64_t id, int conn) {
    pthread_mutex_lock(&lock);
    note(what, id, conn);
    pthread_mutex_unlock(&lock);
}

/* Opens another connection, and returns its number. */
int ob_pg_open(int64_t id) {
    static _Atomic int count;
    if (!there) {
        static const char none[] = "{\"message\":\"This server has no Postgres database.\",\"lost\":false}";
        return ob_pg_say(id, 0, none, sizeof none - 1), 0;
    }
    int conn = ++count;
    Link *l = calloc(1, sizeof *l);
    if (!l) abort();
    l->number = conn, l->owner = id >> OB_OWN;
    pthread_mutex_lock(&lock);
    l->next = links, links = l;
    pthread_mutex_unlock(&lock);
    request(0, id, conn);
    return conn;
}

/* `kept`: the statement is worth preparing. Returns whether it is prepared now, and wasn't before: if this fails, that may not
   have worked. After `seconds` without an answer the connection is given up, unless that's 0. Queries on one connection run in
   order, and needn't wait for each other's answers. Without an `id` nobody hears of it, but if it fails, so does everything
   after it. */
int ob_pg_query(int64_t id, int conn, const char *sql, int kept, int seconds, int count, const char **values) {
    int fresh = 1;
    pthread_mutex_lock(&lock);
    int name = kept ? name_of(conn, sql, &fresh) : -1;
    if (!fresh) sql = "";
    note(1, id, conn), note_number(name), note_number(fresh), note_number(seconds), note_text(sql), note_number(count);
    size_t from = asked.len;
    note_number(0);
    for (int i = 0; i < count; i++) note_text(values[i]);
    uint32_t size = htonl(asked.len - from - 4);
    memcpy(asked.at + from, &size, 4);
    pthread_mutex_unlock(&lock);
    return fresh && name >= 0;
}

/* The next notification that comes over a connection, or that it was lost. */
void ob_pg_notified(int64_t id, int conn) {
    request(2, id, conn);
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
    request(4, 0, 0);
    ob_pg_ring(-1);
}

/* Asks one thing and waits for it: only for the start. Returns 1, 0 if it failed, or -1 without a Postgres database. */
int ob_pg_now(const char *sql, char **out) {
    static int64_t count;
    *out = NULL;
    if (!there) return -1;
    Wait w = {0};
    int conn = 0;
    for (int step = 0; step < 2 && (!step || w.fine); step++) { /* first the connection, then the question */
        free(w.text), w.text = NULL;
        pthread_mutex_lock(&lock);
        w.id = --count, w.next = waits, waits = &w;
        pthread_mutex_unlock(&lock);
        if (step) ob_pg_query(w.id, conn, sql, 0, 10, 0, NULL);
        else conn = ob_pg_open(w.id);
        ob_pg_ring(-1);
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

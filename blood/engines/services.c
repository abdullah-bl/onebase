/* Network requests, passwords and signatures. The work is done by libraries people trust: libcurl, libcrypto
   and libargon2. Each is loaded the first time an app needs it, so a server that doesn't has neither the
   memory nor the dependency. Requests share one thread; a password gets one of its own. */
#define _GNU_SOURCE
#include "postgres.h"
#include "services.h"
#include <arpa/inet.h>
#include <sys/socket.h>
#include <dirent.h>
#include <dlfcn.h>
#include <malloc.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/uio.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_BODY (64 << 20)

/* ---------- What has finished ---------- */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
/* The engines that things come to, each at the place `id % OB_OWNERS`: see OB_OWN in services.h. The first is there from the start. */
static struct Owner {
    int64_t id;
    int bell; /* rung when something has finished for it, if it's above 0 */
    ObDone *first, **last;
} owners[OB_OWNERS];

static struct Owner *owner_of(int64_t id) {
    struct Owner *o = &owners[id % OB_OWNERS];
    return o->id == id ? o : NULL;
}

int ob_done_waiting(int64_t owner) {
    pthread_mutex_lock(&lock);
    struct Owner *o = owner_of(owner);
    int waiting = o && o->first;
    pthread_mutex_unlock(&lock);
    return waiting;
}

ObDone *ob_done(int64_t owner) {
    pthread_mutex_lock(&lock);
    struct Owner *o = owner_of(owner);
    ObDone *d = o ? o->first : NULL;
    if (d && !(o->first = d->next)) o->last = &o->first;
    pthread_mutex_unlock(&lock);
    return d;
}

/* What a thread waits on while it has nothing to do. Whoever has something for it says so first, and then rings. */
int ob_bell(void) {
    int fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    if (fd <= 0) abort();
    return fd;
}
void ob_ring(int bell) {
    uint64_t one = 1;
    if (write(bell, &one, sizeof one) < 0) {} /* it has been rung often enough */
}
/* For the thread with this engine. */
void ob_ring_owner(int64_t id) {
    pthread_mutex_lock(&lock);
    struct Owner *o = owner_of(id);
    if (o && o->bell > 0) ob_ring(o->bell);
    pthread_mutex_unlock(&lock);
}
/* For every thread with an engine: there's something new to see. */
void ob_ring_all(void) {
    pthread_mutex_lock(&lock);
    for (int i = 0; i < OB_OWNERS; i++) if (owners[i].bell > 0) ob_ring(owners[i].bell);
    pthread_mutex_unlock(&lock);
}
/* It has been heard. */
void ob_heard(int bell) {
    uint64_t n;
    if (read(bell, &n, sizeof n) < 0) {}
}
void ob_rest(int bell, int64_t ms) {
    struct pollfd p = {.fd = bell, .events = POLLIN};
    if (poll(&p, 1, ms < 0 || ms > 60000 ? 60000 : (int)ms) > 0) ob_heard(bell);
}
int ob_first_bell(void) {
    pthread_mutex_lock(&lock);
    if (!owners[0].bell) owners[0].bell = ob_bell();
    pthread_mutex_unlock(&lock);
    return owners[0].bell;
}

/* The event loop's bell. */
static int loop_wake;
int ob_loop_fd(void) {
    if (!loop_wake) loop_wake = ob_bell();
    return loop_wake;
}
void ob_loop_wake(void) { ob_ring(loop_wake); }
/* Whether the event loop has nothing to do, on a core of its own: then it can go on with what's finished right away. */
static atomic_int loop_waits;
void ob_loop_rests(int waits) { atomic_store_explicit(&loop_waits, waits, memory_order_relaxed); }
int ob_loop_idle(void) {
    static uint64_t cores;
    if (!cores) cores = ob_cores();
    return cores > 1 && atomic_load_explicit(&loop_waits, memory_order_relaxed);
}
static atomic_int calls;
int ob_calls(int n) { return atomic_fetch_add_explicit(&calls, n, memory_order_relaxed) + n; }
void ob_loop_woken(void) { ob_heard(loop_wake); }

void ob_done_free(ObDone *d) { free(d->head), free(d->body), free(d); }

/* ---------- Memory ---------- */

/* The first number in a file of the kernel's, or -1. With `name`, the one on the line that starts so. */
static int64_t number_in(const char *folder, const char *file, const char *name) {
    char path[600], line[300];
    int64_t found = -1;
    snprintf(path, sizeof path, "%s/%s", folder, file);
    FILE *f = fopen(path, "re");
    if (!f) return -1;
    size_t n = name ? strlen(name) : 0;
    while (found < 0 && fgets(line, sizeof line, f)) {
        if (!name) {
            if (line[0] >= '0' && line[0] <= '9') found = atoll(line); /* or "max" */
            break;
        }
        if (!strncmp(line, name, n) && line[n] == ' ') found = atoll(line + n + 1);
    }
    fclose(f);
    return found;
}

/* Where the kernel says how much memory the server may have: the nearest limit that Docker, Kubernetes or systemd
   set (cgroup v2). Empty if there's none. */
static char limited[500];
static void limit_look(void) {
    const char *guard = getenv("ONEBASE_MEMORY_GUARD");
    char line[300], group[300] = "";
    FILE *f = guard && (!strcmp(guard, "off") || !strcmp(guard, "0")) ? NULL : fopen("/proc/self/cgroup", "re");
    while (f && fgets(line, sizeof line, f)) {
        if (!strncmp(line, "0::/", 4)) snprintf(group, sizeof group, "%.*s", (int)strcspn(line + 3, "\n"), line + 3);
    }
    if (f) fclose(f);
    while (*group) {
        snprintf(limited, sizeof limited, "/sys/fs/cgroup%s", group);
        if (number_in(limited, "memory.max", NULL) > 0) break;
        limited[0] = 0;
        if (!strcmp(group, "/")) break;
        char *slash = strrchr(group, '/');
        slash[slash == group] = 0;
    }
}
static const char *limited_in(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, limit_look);
    return limited;
}

/* The most memory the server can have, in bytes. */
uint64_t ob_memory_limit(void) {
    const char *folder = limited_in();
    int64_t most = *folder ? number_in(folder, "memory.max", NULL) : -1;
    int64_t all = (int64_t)sysconf(_SC_PHYS_PAGES) * sysconf(_SC_PAGESIZE);
    return most > 0 && most < all ? most : all;
}

/* How full that is, in percent, or -1 if nothing limits it. As onebase counts it: without the cached files the kernel
   can take back. Above `trim_above` it first gives back what has been freed, at most once a second: that has to happen
   well before the server turns anyone away, or it could go on doing so with memory that nobody uses. */
int ob_memory_used(int trim_above) {
    static time_t trimmed;
    const char *folder = limited_in();
    if (!*folder) return -1;
    for (;;) {
        int64_t most = number_in(folder, "memory.max", NULL), now = number_in(folder, "memory.current", NULL);
        if (most <= 0 || now < 0) return -1;
        int64_t files = number_in(folder, "memory.stat", "active_file") + number_in(folder, "memory.stat", "inactive_file");
        int used = now > files ? (int)((now - files) * 100 / most) : 0;
        time_t at = time(NULL);
        if (used < trim_above || at == trimmed) return used;
        trimmed = at;
        malloc_trim(0);
    }
}

/* How many cores the server may run on. */
uint64_t ob_resident_mb(void) {
    unsigned long all = 0, resident = 0;
    FILE *f = fopen("/proc/self/statm", "r");
    if (!f) return 0;
    if (fscanf(f, "%lu %lu", &all, &resident) != 2) resident = 0;
    fclose(f);
    return (uint64_t)resident * (uint64_t)sysconf(_SC_PAGESIZE) >> 20;
}

/* The address at the other end of a connection, as an IPv6 one: its first half, and then the second. An IPv4 one is
   ::ffff:1.2.3.4, as the system has it for a socket that takes both. 0 if it's gone already. */
static _Thread_local uint64_t peer_low;
uint64_t ob_peer_low(void) { return peer_low; }
uint64_t ob_peer(int fd) {
    struct sockaddr_storage a;
    socklen_t n = sizeof a;
    uint64_t half[2];
    peer_low = 0xffffull << 32;
    if (getpeername(fd, (struct sockaddr *)&a, &n)) return 0;
    if (a.ss_family == AF_INET) peer_low |= ntohl(((struct sockaddr_in *)&a)->sin_addr.s_addr);
    if (a.ss_family != AF_INET6) return 0;
    memcpy(half, &((struct sockaddr_in6 *)&a)->sin6_addr, 16);
    peer_low = be64toh(half[1]);
    return be64toh(half[0]);
}

uint64_t ob_cores(void) {
    cpu_set_t cores;
    return sched_getaffinity(0, sizeof cores, &cores) ? 1 : (uint64_t)CPU_COUNT(&cores);
}

/* The last 16 bytes of the program are then the app's length and a mark. It's read from the file, as the program itself is. */
const char *ob_own_app(uint64_t *len) {
    struct stat about;
    unsigned char tail[16];
    const char *app = NULL;
    int file = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
    if (file < 0) return NULL;
    if (!fstat(file, &about) && about.st_size > 16 && pread(file, tail, 16, about.st_size - 16) == 16 && !memcmp(tail + 8, "OB-APP-1", 8)) {
        uint64_t size, room = (uint64_t)about.st_size - 16;
        memcpy(&size, tail, 8);
        size = le64toh(size);
        if (size && size <= room) {
            uint64_t from = room - size, page = from % (uint64_t)sysconf(_SC_PAGESIZE);
            char *all = mmap(NULL, size + page, PROT_READ, MAP_PRIVATE, file, (off_t)(from - page));
            if (all != MAP_FAILED) {
                app = all + page;
                *len = size;
            }
        }
    }
    close(file);
    return app;
}

/* A container's first process only ends on a signal that it handles. Without this, stopping the container would take 10 seconds. */
static void end_now(int signal) { _exit(128 + signal); }
__attribute__((constructor)) static void end_in_containers(void) {
    if (getpid() != 1) return;
    signal(SIGTERM, end_now);
    signal(SIGINT, end_now);
}

/* Once it serves, the first signal only asks it to stop: the event loop lets what runs end first. The second one ends it. */
static atomic_int stopping;
static void stop_soon(int signal) {
    int before = errno;
    if (atomic_exchange(&stopping, 1)) _exit(128 + signal);
    ob_ring(loop_wake);
    errno = before;
}
void ob_stops(void) {
    struct sigaction act = {.sa_handler = stop_soon, .sa_flags = SA_RESTART};
    ob_loop_fd();
    sigaction(SIGTERM, &act, NULL);
    sigaction(SIGINT, &act, NULL);
}
int ob_stopping(void) { return atomic_load_explicit(&stopping, memory_order_relaxed); }
/* Nobody can connect any more, and another server may listen there. */
void ob_deafen(int listener) { shutdown(listener, SHUT_RDWR); }
/* Whatever still runs by then is cut off, as by a crash: what was confirmed is saved, and jobs run again. 0: right now. */
static void cut_off(int signal) { (void)signal, _exit(0); }
void ob_end_within(int64_t ms) {
    if (ms <= 0) _exit(0);
    struct itimerval when = {.it_value = {.tv_sec = ms / 1000, .tv_usec = ms % 1000 * 1000}};
    signal(SIGALRM, cut_off);
    setitimer(ITIMER_REAL, &when, NULL);
}

/* Some tasks mostly wait: the first engine's, the background's, the one for pushed code and the two for slow queries, and those for actions. With
   Postgres, those of the engines for queries and the one that talks to the database take the place of these two.
   Each keeps a thread, so there have to be that many more than there are cores. Blood reads this before main(). */
__attribute__((constructor)) static void enough_threads(void) {
    char n[24];
    snprintf(n, sizeof n, "%d", (int)ob_cores() + 5 + OB_READERS + OB_ACTORS);
    setenv("BLOOD_THREADS", n, 1);
}

/* Large blocks go back to the system as soon as they're freed. Left alone, malloc stops doing that after the first
   few, and then the server looks full long after it has sent its large answers. Call it from main(): what's set before
   that doesn't last. */
void ob_give_back(void) { mallopt(M_MMAP_THRESHOLD, 1 << 20); }

int64_t ob_own(int bell) {
    static int64_t times;
    int64_t mine = 0;
    pthread_mutex_lock(&lock);
    for (int i = 1; i < OB_OWNERS && !mine; i++) {
        if (owners[i].id) continue;
        mine = ++times * OB_OWNERS + i;
        owners[i] = (struct Owner){.id = mine, .bell = bell, .last = &owners[i].first};
    }
    pthread_mutex_unlock(&lock);
    return mine;
}
void ob_disown(int64_t owner) {
    if (!owner) return;
    pthread_mutex_lock(&lock);
    struct Owner *o = owner_of(owner);
    ObDone *left = o ? o->first : NULL;
    if (o) *o = (struct Owner){0};
    pthread_mutex_unlock(&lock);
    for (ObDone *d; (d = left);) left = d->next, ob_done_free(d);
    ob_pg_leave(owner);
}

/* Takes over `head` and `body`. */
static void finish(int64_t id, int status, char *head, size_t head_len, char *body, size_t body_len) {
    ObDone *d = calloc(1, sizeof *d);
    if (!d) abort();
    *d = (ObDone){.id = id, .status = status, .head = head, .head_len = head_len, .body = body, .body_len = body_len};
    pthread_mutex_lock(&lock);
    struct Owner *o = owner_of(id >> OB_OWN);
    if (!o) {
        pthread_mutex_unlock(&lock);
        return ob_done_free(d);
    }
    if (!o->last) o->last = &o->first; /* the first engine's */
    *o->last = d;
    o->last = &d->next;
    if (o->bell > 0) ob_ring(o->bell);
    pthread_mutex_unlock(&lock);
}
static void finish_failed(int64_t id, const char *why) {
    char *body = strdup(why);
    finish(id, -1, NULL, 0, body, body ? strlen(body) : 0);
}

static int spawn(void *(*run)(void *), void *with) {
    pthread_t t;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 512 << 10);
    int failed = pthread_create(&t, &attr, run, with);
    pthread_attr_destroy(&attr);
    return failed;
}

/* ---------- Writing the WAL ----------

   A commit appends each page it changed to the WAL with two calls to the system, one for 24 bytes that say which page
   it is and one for the page. That was a fifth of what a small write cost. Here what one COMMIT appends is joined and
   goes in few calls.

   SQLite tells other connections of a commit once its last page is written, so nothing may be held back after that
   one, and that call has to say if any of it couldn't be written. The 24 bytes of the last page are the only ones
   with a number after the page's: see "WAL File Format" in SQLite's documentation. Only such pairs of calls, one after
   another, are joined. The first call that's anything else ends it for this commit, and goes straight through as
   everything does at any other time. */

#define GATHER (128 << 10)
#define HEAD 24
#define MAX_PAGE (64 << 10)

typedef struct {
    sqlite3_file file;
    sqlite3_file *real; /* right behind this */
    char *held;
    int len;
    int page; /* 1: what's held ends in the 24 bytes before a page; 2: before the last one */
    sqlite3_int64 at;
} WalFile;

static sqlite3_vfs *system_vfs, wal_vfs;
static _Thread_local int gathering;
static _Thread_local WalFile *gathered;

static int wal_flush(WalFile *f) {
    int n = f->len;
    f->len = f->page = 0;
    return n ? f->real->pMethods->xWrite(f->real, f->held, n, f->at) : SQLITE_OK;
}
/* Nothing more is held back. */
static int wal_end(WalFile *f) {
    if (gathered != f) return SQLITE_OK;
    gathering = 0;
    return wal_flush(f);
}
static void wal_hold(WalFile *f, const void *from, int n) {
    memcpy(f->held + f->len, from, n);
    f->len += n;
}
static int wal_write(sqlite3_file *file, const void *from, int n, sqlite3_int64 at) {
    WalFile *f = (WalFile *)file;
    const unsigned char *b = from;
    int bad, next = f->len && at == f->at + f->len;
    if (gathering && n == HEAD && !f->page && (next || !f->len)) {
        if (f->len + HEAD + MAX_PAGE > GATHER && (bad = wal_flush(f))) return bad;
        if (f->held || (f->held = malloc(GATHER))) {
            if (!f->len) f->at = at;
            wal_hold(f, from, n);
            f->page = b[4] || b[5] || b[6] || b[7] ? 2 : 1;
            gathered = f;
            return SQLITE_OK;
        }
    } else if (gathering && f->page && next && n <= MAX_PAGE) {
        int last = f->page == 2;
        wal_hold(f, from, n);
        f->page = 0;
        return last ? wal_end(f) : SQLITE_OK;
    }
    if ((bad = wal_end(f))) return bad;
    return f->real->pMethods->xWrite(f->real, from, n, at);
}
static int wal_read(sqlite3_file *file, void *to, int n, sqlite3_int64 at) {
    WalFile *f = (WalFile *)file;
    int bad = wal_end(f);
    return bad ? bad : f->real->pMethods->xRead(f->real, to, n, at);
}
static int wal_truncate(sqlite3_file *file, sqlite3_int64 size) {
    WalFile *f = (WalFile *)file;
    int bad = wal_end(f);
    return bad ? bad : f->real->pMethods->xTruncate(f->real, size);
}
static int wal_sync(sqlite3_file *file, int flags) {
    WalFile *f = (WalFile *)file;
    int bad = wal_end(f);
    return bad ? bad : f->real->pMethods->xSync(f->real, flags);
}
static int wal_size(sqlite3_file *file, sqlite3_int64 *size) {
    WalFile *f = (WalFile *)file;
    int bad = wal_end(f);
    return bad ? bad : f->real->pMethods->xFileSize(f->real, size);
}
static int wal_close(sqlite3_file *file) {
    WalFile *f = (WalFile *)file;
    if (gathered == f) gathered = NULL;
    free(f->held);
    return f->real->pMethods->xClose(f->real);
}
static int wal_control(sqlite3_file *file, int op, void *arg) { return ((WalFile *)file)->real->pMethods->xFileControl(((WalFile *)file)->real, op, arg); }
static int wal_sector(sqlite3_file *file) { return ((WalFile *)file)->real->pMethods->xSectorSize(((WalFile *)file)->real); }
static int wal_device(sqlite3_file *file) { return ((WalFile *)file)->real->pMethods->xDeviceCharacteristics(((WalFile *)file)->real); }
/* A WAL needs no locks: those are on the database file. */
static sqlite3_io_methods wal_methods = {
    .iVersion = 1, .xClose = wal_close, .xRead = wal_read, .xWrite = wal_write, .xTruncate = wal_truncate, .xSync = wal_sync,
    .xFileSize = wal_size, .xFileControl = wal_control, .xSectorSize = wal_sector, .xDeviceCharacteristics = wal_device,
};

static int wal_open(sqlite3_vfs *vfs, const char *name, sqlite3_file *file, int flags, int *got) {
    if (!(flags & SQLITE_OPEN_WAL)) return system_vfs->xOpen(system_vfs, name, file, flags, got);
    WalFile *f = (WalFile *)file;
    memset(f, 0, sizeof *f);
    f->real = (sqlite3_file *)(f + 1);
    int bad = system_vfs->xOpen(system_vfs, name, f->real, flags, got);
    if (f->real->pMethods) f->file.pMethods = &wal_methods;
    return bad;
}
/* Every connection opened after this uses it. */
__attribute__((constructor)) static void use_wal_vfs(void) {
    if (sqlite3_initialize() || !(system_vfs = sqlite3_vfs_find(NULL))) return;
    wal_vfs = *system_vfs;
    wal_vfs.zName = "onebase";
    wal_vfs.szOsFile = sizeof(WalFile) + system_vfs->szOsFile;
    wal_vfs.xOpen = wal_open;
    sqlite3_vfs_register(&wal_vfs, 1);
}

/* `on`: a COMMIT begins on this thread. 0: it's over. If it failed something may be left: it doesn't count, and by the
   next commit another's may be in its place. */
void ob_wal_gather(int on) {
    gathering = on;
    if (gathered) gathered->len = gathered->page = 0;
    gathered = NULL;
}

/* ---------- Checkpoints ---------- */

/* What's written goes to SQLite's WAL, and from there to the database file: a checkpoint, which waits for the disk
   several times. Left alone, SQLite does one after every 1000 pages, on the thread that commits. Here another thread
   does them, while writes go on. But the WAL only starts from the front again when a checkpoint has reached its end,
   which that one never does while there's always more. So when the WAL is full, the writer does the last bit itself. */
#define COPY_EVERY 10000 /* pages. A page that has changed several times by then is copied once. */
#define COPY_LAST 4000   /* from so many before the WAL is full it copies again and again, */
#define COPY_FEW 1000    /* until no more than these are left for the writer */
#define WAL_FULL 16384   /* 64 MB, as onebase's journal_size_limit */
/* The WAL file is cut back after nothing much was written for this long. */
#define QUIET_S 300

static sqlite3 *writer_db;
static int wal_pages, wal_full = WAL_FULL;
/* Held during a checkpoint. It guards `copied`, how much of the WAL is in the database, and `more`: there's more to do. */
static pthread_mutex_t copying = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake_copier = PTHREAD_COND_INITIALIZER;
static int copied, more, has_copier;

static int committed(void *with, sqlite3 *db, const char *name, int pages) {
    wal_pages = pages;
    return SQLITE_OK;
}

static void *copier(void *with) {
    sqlite3 *db;
    int broken = sqlite3_open_v2(sqlite3_db_filename(writer_db, "main"), &db, SQLITE_OPEN_READWRITE, NULL);
    if (!broken) sqlite3_exec(db, "PRAGMA synchronous = NORMAL", NULL, NULL, NULL);
    pthread_mutex_lock(&copying);
    while (!broken) {
        struct timespec until;
        clock_gettime(CLOCK_REALTIME, &until);
        until.tv_sec += QUIET_S;
        int quiet = 0;
        while (!more && !quiet) quiet = pthread_cond_timedwait(&wake_copier, &copying, &until);
        more = 0;
        /* One that fails is tried again after the next commit. */
        sqlite3_wal_checkpoint_v2(db, NULL, quiet ? SQLITE_CHECKPOINT_TRUNCATE : SQLITE_CHECKPOINT_PASSIVE, NULL, &copied);
        /* SQLite leaves this to whoever reaches the end of the WAL: the writer, which would wait for all of it. */
        sqlite3_file *file = NULL;
        sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &file);
        if (file && file->pMethods) file->pMethods->xSync(file, SQLITE_SYNC_NORMAL | SQLITE_SYNC_DATAONLY);
    }
    has_copier = 0;
    pthread_mutex_unlock(&copying);
    sqlite3_close(db);
    return NULL;
}

/* Takes over the checkpoints of the connection that writes. */
void ob_wal_watch(sqlite3 *db) {
    writer_db = db;
    sqlite3_wal_hook(db, committed, NULL);
}

/* When all other threads are done, at the end: the database is one file again, that can be copied. */
void ob_wal_end(void) {
    if (!writer_db) return;
    pthread_mutex_lock(&copying);
    sqlite3_busy_timeout(writer_db, 500);
    sqlite3_wal_checkpoint_v2(writer_db, NULL, SQLITE_CHECKPOINT_TRUNCATE, NULL, NULL);
}

/* While a backup copies the database, the WAL can't start over. So that writes going flat out don't fill the disk
   meanwhile, it may grow by LOG_FREE at any speed and by LOG_PER_MS from then on, as in onebase (LogBudget in snapshot.ts).
   Only what makes the WAL larger than it was counts, so once the copy is there, writes are no longer held back. */
#define LOG_PAGE 4120 /* a page in the WAL, and what's before it */
#define LOG_FREE (256 << 20)
#define LOG_PER_MS 16000
#define LOG_WAIT_MS 250 /* at a time */
static atomic_int backing;

static void hold_writes(int pages) {
    static int counting, most;
    static int64_t room, owed;
    static struct timespec before;
    struct timespec now;
    if (!atomic_load(&backing)) { counting = 0; return; }
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (!counting) {
        counting = 1, most = pages, room = LOG_FREE, owed = 0, before = now;
        return;
    }
    int64_t grown = pages > most ? (int64_t)(pages - most) * LOG_PAGE : 0, passed = (now.tv_sec - before.tv_sec) * 1000000 + (now.tv_nsec - before.tv_nsec) / 1000;
    int64_t over = grown > room ? grown - room : 0;
    if (pages > most) most = pages;
    room -= grown - over;
    owed += over * 1000 / LOG_PER_MS - passed; /* µs */
    if (owed < 0) owed = 0;
    before = now;
    int64_t wait = owed < LOG_WAIT_MS * 1000 ? owed : LOG_WAIT_MS * 1000;
    if (wait >= 1000) nanosleep(&(struct timespec){.tv_sec = wait / 1000000, .tv_nsec = wait % 1000000 * 1000}, NULL);
}

/* For the writer's thread, between transactions. */
void ob_wal_tend(void) {
    static int seen, again; /* it has started from the front again */
    if (wal_pages == seen || !sqlite3_get_autocommit(writer_db)) return;
    if (wal_pages < seen) again = 1, wal_full = WAL_FULL;
    seen = wal_pages;
    hold_writes(seen);
    int full = seen >= wal_full;
    if (full) pthread_mutex_lock(&copying);
    /* If the other thread is at work, the next commit will do. */
    else if (pthread_mutex_trylock(&copying)) return;
    if (again) again = copied = 0;
    int left = seen - copied, ends = seen >= wal_full - COPY_LAST;
    if (full || (ends && left <= COPY_FEW)) {
        /* Whoever still reads an old part of the WAL keeps it from starting again. The larger it is, the longer it's
           worth waiting for them: 10 ms at first, 500 at most. If it's no use, it's tried again after another 64 MB. */
        int ms = seen / (WAL_FULL / 10);
        sqlite3_busy_timeout(writer_db, ms < 500 ? ms : 500);
        sqlite3_wal_checkpoint_v2(writer_db, NULL, SQLITE_CHECKPOINT_RESTART, NULL, &copied);
        sqlite3_busy_timeout(writer_db, 5000);
        wal_full = seen + WAL_FULL;
    } else if (left >= COPY_EVERY || ends) {
        if (!has_copier) has_copier = !spawn(copier, NULL);
        more = 1;
        pthread_cond_signal(&wake_copier);
    }
    pthread_mutex_unlock(&copying);
}

/* Takes over `head` and `body`, which came from malloc. */
void ob_done_pass(int64_t id, int status, char *head, size_t head_len, char *body, size_t body_len) { finish(id, status, head, head_len, body, body_len); }

/* For work done in Blood: `text` is the answer, or if `fine` is 0, what went wrong. */
void ob_done_say(int64_t id, int fine, const char *text, size_t len) {
    char *head = malloc(len + 1);
    if (!head) abort();
    memcpy(head, text, len);
    head[len] = 0;
    finish(id, fine, head, len, NULL, 0);
}

/* ---------- Requests ---------- */

/* From curl/curl.h, so that building this doesn't need it. */
enum {
    OPT_NOBODY = 44, OPT_FOLLOWLOCATION = 52, OPT_MAXREDIRS = 68, OPT_NOSIGNAL = 99, OPT_CONNECTTIMEOUT_MS = 156,
    OPT_WRITEDATA = 10001, OPT_URL = 10002, OPT_ERRORBUFFER = 10010, OPT_HTTPHEADER = 10023, OPT_HEADERDATA = 10029,
    OPT_CUSTOMREQUEST = 10036, OPT_ACCEPT_ENCODING = 10102, OPT_COPYPOSTFIELDS = 10165,
    OPT_PROTOCOLS_STR = 10318, OPT_REDIR_PROTOCOLS_STR = 10319, OPT_WRITEFUNCTION = 20011, OPT_HEADERFUNCTION = 20079,
    OPT_POSTFIELDSIZE_LARGE = 30120, INFO_RESPONSE_CODE = 0x200002, INFO_EFFECTIVE_URL = 0x100001, MSG_DONE = 1,
};
typedef struct {
    int msg;
    void *easy;
    union { void *whatever; int result; } data;
} CurlMsg;

static struct {
    int (*global_init)(long);
    void *(*easy_init)(void);
    int (*easy_setopt)(void *, int, ...);
    int (*easy_getinfo)(void *, int, ...);
    void (*easy_cleanup)(void *);
    const char *(*easy_strerror)(int);
    void *(*slist_append)(void *, const char *);
    void (*slist_free_all)(void *);
    void *(*multi_init)(void);
    int (*multi_add_handle)(void *, void *);
    int (*multi_remove_handle)(void *, void *);
    int (*multi_perform)(void *, int *);
    int (*multi_poll)(void *, void *, unsigned, int, int *);
    int (*multi_wakeup)(void *);
    CurlMsg *(*multi_info_read)(void *, int *);
    void *multi;
} curl;

typedef struct Request {
    struct Request *next;
    int64_t id;
    void *easy, *headers;
    int stop, too_big;
    char *head, *body;
    size_t head_len, body_len, body_room;
    char error[256];
} Request;

/* Under `lock`: requests the thread hasn't seen, and ids of those to stop. */
static Request *fresh;
static struct Stop { struct Stop *next; int64_t id; } *stops;

static int load(void *lib, const char *prefix, const char *const *names, void **into, int n) {
    char name[64];
    for (int i = 0; i < n; i++) {
        snprintf(name, sizeof name, "%s%s", prefix, names[i]);
        if (!(into[i] = dlsym(lib, name))) return 0;
    }
    return 1;
}

static size_t on_body(char *data, size_t size, size_t n, void *of) {
    Request *r = of;
    n *= size;
    if (r->body_len + n > MAX_BODY) return r->too_big = 1, 0;
    if (r->body_len + n > r->body_room) {
        size_t room = (r->body_len + n) * 2;
        char *body = realloc(r->body, room);
        if (!body) return 0;
        r->body = body, r->body_room = room;
    }
    memcpy(r->body + r->body_len, data, n);
    r->body_len += n;
    return n;
}
static size_t on_header(char *data, size_t size, size_t n, void *of) {
    Request *r = of;
    n *= size;
    /* Only the last answer's: there's one for each redirect. */
    if (n > 5 && !memcmp(data, "HTTP/", 5)) r->head_len = 0;
    char *head = realloc(r->head, r->head_len + n);
    if (!head || r->head_len + n > 1 << 20) return 0;
    r->head = head;
    memcpy(head + r->head_len, data, n);
    r->head_len += n;
    return n;
}

static void request_end(Request *r, int result) {
    long status = 0;
    curl.easy_getinfo(r->easy, INFO_RESPONSE_CODE, &status);
    char *url = NULL; /* where it ended up; it goes with the handle */
    curl.easy_getinfo(r->easy, INFO_EFFECTIVE_URL, &url);
    url = strdup(url ? url : "");
    if (!url) abort();
    curl.multi_remove_handle(curl.multi, r->easy);
    curl.easy_cleanup(r->easy);
    curl.slist_free_all(r->headers);
    if (r->stop) {
        free(r->head), free(r->body); /* nobody waits for it */
    } else if (result) {
        finish_failed(r->id, r->too_big ? "the answer is larger than 64 MB" : r->error[0] ? r->error : curl.easy_strerror(result));
        free(r->head), free(r->body);
    } else {
        /* The URL goes on a line of its own before the headers. */
        size_t n = strlen(url);
        char *head = malloc(n + 2 + r->head_len + 1);
        if (!head) abort();
        memcpy(head, url, n);
        memcpy(head + n, "\r\n", 2);
        if (r->head_len) memcpy(head + n + 2, r->head, r->head_len);
        free(r->head);
        finish(r->id, (int)status, head, n + 2 + r->head_len, r->body, r->body_len);
    }
    free(url), free(r);
}

static void *requests_thread(void *unused) {
    Request *all = NULL;
    for (;;) {
        pthread_mutex_lock(&lock);
        Request *new = fresh;
        struct Stop *stop = stops;
        fresh = NULL, stops = NULL;
        pthread_mutex_unlock(&lock);
        while (new) {
            Request *r = new;
            new = r->next;
            r->next = all, all = r;
            curl.multi_add_handle(curl.multi, r->easy);
        }
        while (stop) {
            struct Stop *s = stop;
            stop = s->next;
            for (Request *r = all; r; r = r->next)
                if (r->id == s->id) r->stop = 1;
            free(s);
        }
        int running, left;
        curl.multi_perform(curl.multi, &running);
        for (CurlMsg *m; (m = curl.multi_info_read(curl.multi, &left));) {
            if (m->msg != MSG_DONE) continue;
            void *easy = m->easy;
            int result = m->data.result;
            for (Request **at = &all; *at; at = &(*at)->next) {
                if ((*at)->easy != easy) continue;
                Request *r = *at;
                *at = r->next;
                request_end(r, result);
                break;
            }
        }
        for (Request **at = &all; *at;) {
            Request *r = *at;
            if (!r->stop) {
                at = &r->next;
                continue;
            }
            *at = r->next;
            request_end(r, 1);
        }
        curl.multi_poll(curl.multi, NULL, 0, all ? 1000 : 60000, NULL);
    }
    return unused;
}

/* Libraries are looked for when somebody needs them. Several engines may do so at once. */
static int curl_there, argon2_there, evp_there;

static void curl_look(void) {
    static const char *const names[] = {
        "global_init", "easy_init", "easy_setopt", "easy_getinfo", "easy_cleanup", "easy_strerror", "slist_append", "slist_free_all",
        "multi_init", "multi_add_handle", "multi_remove_handle", "multi_perform", "multi_poll", "multi_wakeup", "multi_info_read",
    };
    void *lib = dlopen("libcurl.so.4", RTLD_NOW);
    if (!lib) lib = dlopen("libcurl-gnutls.so.4", RTLD_NOW);
    if (!lib || !load(lib, "curl_", names, (void **)&curl, sizeof names / sizeof *names)) return;
    if (curl.global_init(3) || !(curl.multi = curl.multi_init()) || spawn(requests_thread, NULL)) return;
    curl_there = 1;
}
static int curl_ready(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, curl_look);
    return curl_there;
}

/* `headers`: one to a line. */
void ob_fetch(int64_t id, const char *method, const char *url, const char *headers, const void *body, size_t len, int redirects) {
    if (!curl_ready()) return finish_failed(id, "fetch() needs libcurl on this server (libcurl4 in Debian and Ubuntu)");
    Request *r = calloc(1, sizeof *r);
    if (!r || !(r->easy = curl.easy_init())) abort();
    r->id = id;
    char *lines = strdup(headers), *rest = lines, *line;
    while ((line = strsep(&rest, "\n")))
        if (*line) r->headers = curl.slist_append(r->headers, line);
    free(lines);
    r->headers = curl.slist_append(r->headers, "Expect:"); /* or a big body waits a second for permission */
    void *c = r->easy;
    curl.easy_setopt(c, OPT_URL, url);
    curl.easy_setopt(c, OPT_PROTOCOLS_STR, "http,https");
    curl.easy_setopt(c, OPT_REDIR_PROTOCOLS_STR, "http,https");
    curl.easy_setopt(c, OPT_NOSIGNAL, 1L);
    curl.easy_setopt(c, OPT_CONNECTTIMEOUT_MS, 30000L);
    curl.easy_setopt(c, OPT_ACCEPT_ENCODING, "");
    curl.easy_setopt(c, OPT_HTTPHEADER, r->headers);
    curl.easy_setopt(c, OPT_ERRORBUFFER, r->error);
    curl.easy_setopt(c, OPT_WRITEFUNCTION, on_body);
    curl.easy_setopt(c, OPT_WRITEDATA, r);
    curl.easy_setopt(c, OPT_HEADERFUNCTION, on_header);
    curl.easy_setopt(c, OPT_HEADERDATA, r);
    curl.easy_setopt(c, OPT_FOLLOWLOCATION, (long)redirects);
    curl.easy_setopt(c, OPT_MAXREDIRS, 20L);
    if (body) {
        curl.easy_setopt(c, OPT_POSTFIELDSIZE_LARGE, (int64_t)len);
        curl.easy_setopt(c, OPT_COPYPOSTFIELDS, body);
    }
    if (!strcmp(method, "HEAD")) curl.easy_setopt(c, OPT_NOBODY, 1L);
    /* A POST that's sent on becomes a GET, unless curl is told the method. */
    else if (strcmp(method, body ? "POST" : "GET")) curl.easy_setopt(c, OPT_CUSTOMREQUEST, method);
    pthread_mutex_lock(&lock);
    r->next = fresh, fresh = r;
    pthread_mutex_unlock(&lock);
    curl.multi_wakeup(curl.multi);
}

void ob_fetch_stop(int64_t id) {
    struct Stop *s = malloc(sizeof *s);
    if (!s || !curl_ready()) return free(s);
    s->id = id;
    pthread_mutex_lock(&lock);
    s->next = stops, stops = s;
    pthread_mutex_unlock(&lock);
    curl.multi_wakeup(curl.multi);
}

/* ---------- Passwords: Argon2id, with the settings Bun uses ---------- */

static struct {
    int (*hash_encoded)(uint32_t, uint32_t, uint32_t, const void *, size_t, const void *, size_t, size_t, char *, size_t);
    int (*verify)(const char *, const void *, size_t);
    const char *(*error_message)(int);
} argon2;

typedef struct {
    int64_t id;
    char *hash; /* to compare with, or NULL to make one */
    size_t len;
    char password[];
} Password;

static void *password_thread(void *with) {
    Password *p = with;
    int bad;
    if (p->hash) {
        bad = argon2.verify(p->hash, p->password, p->len);
        finish(p->id, !bad, NULL, 0, NULL, 0);
    } else {
        uint8_t salt[32];
        char *out = calloc(1, 256);
        if (!out || getrandom(salt, sizeof salt, 0) != sizeof salt) abort();
        bad = argon2.hash_encoded(2, 65536, 1, p->password, p->len, salt, sizeof salt, 32, out, 256);
        if (bad) {
            finish_failed(p->id, argon2.error_message(bad));
            free(out);
        } else {
            finish(p->id, 1, NULL, 0, out, strlen(out));
        }
    }
    explicit_bzero(p->password, p->len);
    free(p->hash), free(p);
    return NULL;
}

static void argon2_look(void) {
    void *lib = dlopen("libargon2.so.1", RTLD_NOW);
    argon2_there = lib && (argon2.hash_encoded = dlsym(lib, "argon2id_hash_encoded")) && (argon2.verify = dlsym(lib, "argon2id_verify")) &&
                   (argon2.error_message = dlsym(lib, "argon2_error_message"));
}
static void password_start(int64_t id, const void *password, size_t len, const char *hash) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, argon2_look);
    if (!argon2_there) return finish_failed(id, "Passwords need libargon2 on this server (libargon2-1 in Debian and Ubuntu)");
    Password *p = malloc(sizeof *p + len);
    if (!p) abort();
    p->id = id, p->len = len, p->hash = hash ? strdup(hash) : NULL;
    memcpy(p->password, password, len);
    if (spawn(password_thread, p)) {
        finish_failed(id, "no thread to check the password on");
        free(p->hash), free(p);
    }
}
void ob_password_hash(int64_t id, const void *password, size_t len) { password_start(id, password, len, NULL); }
void ob_password_verify(int64_t id, const void *password, size_t len, const char *hash) { password_start(id, password, len, hash); }

/* ---------- Waiting for the disk ----------

   The system lets whoever writes more than the disk can take wait for it, for seconds at times, and whoever reads what isn't
   in memory too. That may be neither the thread that all writes to the database go through nor the event loop. */

#define FILE_THREADS 4

typedef struct Piece {
    struct Piece *next;
    int64_t id;
    int first;
    size_t len;
    char *path;  /* after the bytes; or NULL, and then it's to read some of `fd` */
    int fd;
    int64_t at;
    char bytes[];
} Piece;

/* Which clients' files can go on: `id` as the event loop gave it. */
static Piece *fetched;

static void fetch_piece(Piece *p) {
    char scratch[64 << 10];
    ssize_t n = 1;
    for (int64_t at = p->at, end = at + p->len; at < end && (n > 0 || errno == EINTR); at += n > 0 ? n : 0) n = pread(p->fd, scratch, sizeof scratch, at);
    close(p->fd);
    pthread_mutex_lock(&lock);
    p->next = fetched, fetched = p;
    pthread_mutex_unlock(&lock);
    ob_loop_wake();
}
int64_t ob_file_fetched(void) {
    pthread_mutex_lock(&lock);
    Piece *p = fetched;
    if (p) fetched = p->next;
    pthread_mutex_unlock(&lock);
    int64_t id = p ? p->id : -1;
    free(p);
    return id;
}

static struct {
    pthread_mutex_t lock;
    pthread_cond_t more;
    Piece *first, **last;
    int threads, idle, waiting;
} pieces = {.lock = PTHREAD_MUTEX_INITIALIZER, .more = PTHREAD_COND_INITIALIZER, .last = &pieces.first};

static void write_piece(Piece *p) {
    if (!p->path) return fetch_piece(p);
    size_t done = 0;
    int fd = open(p->path, O_WRONLY | O_CLOEXEC | (p->first ? O_CREAT | O_TRUNC : O_APPEND), 0644), bad = fd < 0 ? errno : 0;
    while (!bad && done < p->len) {
        ssize_t n = write(fd, p->bytes + done, p->len - done);
        if (n >= 0) done += n;
        else if (errno != EINTR) bad = errno;
    }
    /* Everybody who writes has to wait once too much is on its way to the disk, the database too. So this waits for its own. */
    if (!bad && p->len) sync_file_range(fd, lseek(fd, 0, SEEK_CUR) - (off_t)p->len, p->len, SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER);
    /* Some disks say only now that they're full. */
    if (fd >= 0 && close(fd) && errno != EINTR && !bad) bad = errno;
    int64_t id = p->id;
    free(p);
    if (!bad) return finish(id, 1, NULL, 0, NULL, 0);
    char *code = strdup(bad == ENOENT ? "ENOENT" : bad == ENOSPC || bad == EDQUOT ? "ENOSPC" : "EIO"), *why = strdup(strerror(bad));
    if (!code || !why) abort();
    finish(id, -1, code, strlen(code), why, strlen(why));
}

static void *file_thread(void *with) {
    pthread_mutex_lock(&pieces.lock);
    for (;;) {
        Piece *p = pieces.first;
        if (!p) {
            pieces.idle++;
            pthread_cond_wait(&pieces.more, &pieces.lock);
            pieces.idle--;
            continue;
        }
        if (!(pieces.first = p->next)) pieces.last = &pieces.first;
        pieces.waiting--;
        pthread_mutex_unlock(&pieces.lock);
        write_piece(p);
        pthread_mutex_lock(&pieces.lock);
    }
    return with;
}

static void on_file_thread(Piece *p) {
    pthread_mutex_lock(&pieces.lock);
    *pieces.last = p, pieces.last = &p->next;
    int start = ++pieces.waiting > pieces.idle && pieces.threads < FILE_THREADS;
    if (start) pieces.threads++;
    pthread_cond_signal(&pieces.more);
    pthread_mutex_unlock(&pieces.lock);
    if (!start || !spawn(file_thread, NULL)) return;
    pthread_mutex_lock(&pieces.lock);
    Piece *left = --pieces.threads ? NULL : pieces.first; /* there's nobody else to do it */
    if (left) pieces.first = NULL, pieces.last = &pieces.first, pieces.waiting = 0;
    pthread_mutex_unlock(&pieces.lock);
    while ((p = left)) left = p->next, write_piece(p);
}

void ob_file_append(int64_t id, const char *path, const void *data, size_t len, int first) {
    size_t name = strlen(path) + 1;
    Piece *p = malloc(sizeof *p + len + name);
    if (!p) abort();
    *p = (Piece){.id = id, .first = first, .len = len, .path = p->bytes + len};
    memcpy(p->bytes, data, len);
    memcpy(p->path, path, name);
    on_file_thread(p);
}
void ob_file_fetch(int64_t id, int fd, int64_t at, uint64_t len) {
    Piece *p = malloc(sizeof *p);
    if (!p) abort();
    *p = (Piece){.id = id, .len = len, .fd = fcntl(fd, F_DUPFD_CLOEXEC, 3), .at = at};
    on_file_thread(p);
}
/* How much from there on is in memory, about. Where the system can't tell, all of it. */
uint64_t ob_file_there(int fd, int64_t at, uint64_t len) {
    const uint64_t step = 64 << 10;
    char c;
    for (uint64_t n = 0; n < len; n += step - (at + n) % step)
        if (preadv2(fd, &(struct iovec){&c, 1}, 1, at + n, RWF_NOWAIT) < 0 && errno == EAGAIN) return n;
    return len;
}

/* What a server that was killed had of files still arriving. Another one may use the folder too, so only what nobody has added to
   for longer than a client may be silent (IDLE_NS in server.blood). What was too young the first time is gone after the second. */
#define ABANDONED 600

static void *tidy_thread(void *folder) {
    for (int again = 0; again < 2; again++) {
        if (again) sleep(ABANDONED + 60);
        DIR *d = opendir(folder);
        for (struct dirent *f; d && (f = readdir(d));) {
            struct stat st;
            size_t n = strlen(f->d_name);
            /* An id, and that. */
            if (n != 25 || strspn(f->d_name, "0123456789abcdefghijklmnopqrstuvwxyz") != 20 || strcmp(f->d_name + 20, ".part") || fstatat(dirfd(d), f->d_name, &st, AT_SYMLINK_NOFOLLOW)) continue;
            if (S_ISREG(st.st_mode) && time(NULL) - st.st_mtime > ABANDONED) unlinkat(dirfd(d), f->d_name, 0);
        }
        if (d) closedir(d);
    }
    free(folder);
    return NULL;
}
void ob_file_tidy(const char *folder) {
    char *own = strdup(folder);
    if (own && spawn(tidy_thread, own)) free(own);
}

/* ---------- SHA-256, which signs function handles and names long indexes: used without libcrypto ---------- */

static uint32_t turn(uint32_t x, int n) { return x >> n | x << (32 - n); }

static void sha256_block(uint32_t h[8], const uint8_t *p) {
    static const uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74,
        0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d,
        0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e,
        0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
        0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    };
    uint32_t w[64], s[8];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[i * 4] << 24 | p[i * 4 + 1] << 16 | p[i * 4 + 2] << 8 | p[i * 4 + 3];
    for (int i = 16; i < 64; i++)
        w[i] = w[i - 16] + w[i - 7] + (turn(w[i - 15], 7) ^ turn(w[i - 15], 18) ^ w[i - 15] >> 3) + (turn(w[i - 2], 17) ^ turn(w[i - 2], 19) ^ w[i - 2] >> 10);
    memcpy(s, h, sizeof s);
    for (int i = 0; i < 64; i++) {
        uint32_t a = s[7] + (turn(s[4], 6) ^ turn(s[4], 11) ^ turn(s[4], 25)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + k[i] + w[i];
        uint32_t b = (turn(s[0], 2) ^ turn(s[0], 13) ^ turn(s[0], 22)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
        memmove(s + 1, s, 28);
        s[4] += a, s[0] = a + b;
    }
    for (int i = 0; i < 8; i++) h[i] += s[i];
}

/* As it goes on: ob_sha256_add() may be called any number of times in between. With libcrypto, that does it with the instructions the
   processor has for this, which is several times as fast. `state` has room for either. */
typedef struct { uint32_t h[8]; uint64_t total; size_t used; uint8_t block[64]; } Sha256;
_Static_assert(sizeof(Sha256) <= OB_SHA256 && 112 <= OB_SHA256, "libcrypto's SHA256_CTX has 112 bytes");
static int (*crypto_start)(void *), (*crypto_add)(void *, const void *, size_t), (*crypto_end)(uint8_t *, void *);
static pthread_once_t looked = PTHREAD_ONCE_INIT;
static void look_for_sha256(void) {
    void *lib = dlopen("libcrypto.so.3", RTLD_NOW);
    if (!lib || !(crypto_add = dlsym(lib, "SHA256_Update")) || !(crypto_end = dlsym(lib, "SHA256_Final"))) return;
    crypto_start = dlsym(lib, "SHA256_Init");
}
static void sha256_start(Sha256 *s) { *s = (Sha256){.h = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19}}; }
static void sha256_add(Sha256 *s, const uint8_t *p, size_t n) {
    s->total += n;
    while (n) {
        if (!s->used && n >= 64) {
            sha256_block(s->h, p);
            p += 64, n -= 64;
            continue;
        }
        size_t take = 64 - s->used < n ? 64 - s->used : n;
        memcpy(s->block + s->used, p, take);
        s->used += take, p += take, n -= take;
        if (s->used == 64) sha256_block(s->h, s->block), s->used = 0;
    }
}
static void sha256_end(Sha256 *s, uint8_t out[32]) {
    s->block[s->used++] = 0x80;
    if (s->used > 56) {
        memset(s->block + s->used, 0, 64 - s->used);
        sha256_block(s->h, s->block), s->used = 0;
    }
    memset(s->block + s->used, 0, 56 - s->used);
    for (int i = 0; i < 8; i++) s->block[56 + i] = s->total * 8 >> (56 - i * 8);
    sha256_block(s->h, s->block);
    for (int i = 0; i < 32; i++) out[i] = s->h[i / 4] >> (24 - i % 4 * 8);
}
void ob_sha256_start(void *state) {
    pthread_once(&looked, look_for_sha256);
    if (crypto_start) crypto_start(state);
    else sha256_start(state);
}
void ob_sha256_add(void *state, const void *data, size_t len) {
    if (crypto_start) crypto_add(state, data, len);
    else sha256_add(state, data, len);
}
void ob_sha256_end(void *state, uint8_t out[32]) {
    if (crypto_start) crypto_end(out, state);
    else sha256_end(state, out);
}

/* Of two pieces, one after the other. */
static void sha256_two(const uint8_t *a, size_t an, const uint8_t *b, size_t bn, uint8_t out[32]) {
    Sha256 s;
    sha256_start(&s);
    sha256_add(&s, a, an);
    sha256_add(&s, b, bn);
    sha256_end(&s, out);
}
void ob_sha256(const void *data, size_t len, uint8_t out[32]) {
    if (len < 65536) return sha256_two(data, len, NULL, 0, out);
    _Alignas(16) uint8_t state[OB_SHA256];
    ob_sha256_start(state);
    ob_sha256_add(state, data, len);
    ob_sha256_end(state, out);
}

void ob_hmac_sha256(const void *key, size_t key_len, const void *data, size_t len, uint8_t out[32]) {
    uint8_t inner[64] = {0}, outer[64], hash[32];
    if (key_len > 64) ob_sha256(key, key_len, inner);
    else memcpy(inner, key, key_len);
    for (int i = 0; i < 64; i++) outer[i] = inner[i] ^ 0x5c, inner[i] ^= 0x36;
    sha256_two(inner, 64, data, len, hash);
    sha256_two(outer, 64, hash, 32, out);
}

/* ---------- libcrypto ---------- */

static struct {
    void *(*get_digestbyname)(const char *);
    int (*Digest)(const void *, size_t, uint8_t *, unsigned *, const void *, void *);
    void *(*MD_CTX_new)(void);
    void (*MD_CTX_free)(void *);
    int (*DigestVerifyInit)(void *, void **, const void *, void *, void *);
    int (*DigestVerify)(void *, const uint8_t *, size_t, const uint8_t *, size_t);
    int (*DigestSignInit)(void *, void **, const void *, void *, void *);
    int (*DigestSign)(void *, uint8_t *, size_t *, const uint8_t *, size_t);
    int (*PKEY_CTX_ctrl_str)(void *, const char *, const char *);
    void (*PKEY_free)(void *);
    void *(*CIPHER_CTX_new)(void);
    void (*CIPHER_CTX_free)(void *);
    int (*CIPHER_CTX_ctrl)(void *, int, int, void *);
    void *(*aes_256_gcm)(void);
    int (*CipherInit_ex)(void *, const void *, void *, const uint8_t *, const uint8_t *, int);
    int (*CipherUpdate)(void *, uint8_t *, int *, const uint8_t *, int);
    int (*CipherFinal_ex)(void *, uint8_t *, int *);
} evp;
static void *(*d2i_public)(void **, const uint8_t **, long);
static void *(*d2i_private)(void **, const uint8_t **, long);

static const char no_crypto[] = "this needs libcrypto on this server (libssl3 in Debian and Ubuntu)";

static void evp_look(void) {
    static const char *const names[] = {
        "get_digestbyname", "Digest", "MD_CTX_new", "MD_CTX_free", "DigestVerifyInit", "DigestVerify", "DigestSignInit", "DigestSign", "PKEY_CTX_ctrl_str",
        "PKEY_free", "CIPHER_CTX_new", "CIPHER_CTX_free", "CIPHER_CTX_ctrl", "aes_256_gcm", "CipherInit_ex", "CipherUpdate", "CipherFinal_ex",
    };
    void *lib = dlopen("libcrypto.so.3", RTLD_NOW);
    evp_there = lib && load(lib, "EVP_", names, (void **)&evp, sizeof names / sizeof *names) && (d2i_public = dlsym(lib, "d2i_PUBKEY")) &&
                (d2i_private = dlsym(lib, "d2i_AutoPrivateKey"));
}
static int crypto_ready(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, evp_look);
    return evp_there;
}

const char *ob_digest(const char *name, const void *data, size_t len, uint8_t out[64], unsigned *out_len) {
    if (!crypto_ready()) return no_crypto;
    void *md = evp.get_digestbyname(name);
    return md && evp.Digest(data, len, out, out_len, md, NULL) ? NULL : "the hash can't be worked out";
}

/* `key`: DER, as SubjectPublicKeyInfo. `digest`: none for Ed25519. */
const char *ob_verify(const char *digest, int pss, const void *key, size_t key_len, const void *sig, size_t sig_len, const void *data, size_t len, int *valid) {
    if (!crypto_ready()) return no_crypto;
    const uint8_t *der = key;
    void *pkey = d2i_public(NULL, &der, (long)key_len), *ctx = evp.MD_CTX_new(), *with = NULL;
    *valid = 0;
    int fine = pkey && ctx && evp.DigestVerifyInit(ctx, &with, digest ? evp.get_digestbyname(digest) : NULL, NULL, pkey) == 1;
    if (fine && pss) fine = evp.PKEY_CTX_ctrl_str(with, "rsa_padding_mode", "pss") > 0 && evp.PKEY_CTX_ctrl_str(with, "rsa_pss_saltlen", "digest") > 0;
    if (fine) *valid = evp.DigestVerify(ctx, sig, sig_len, data, len) == 1;
    evp.MD_CTX_free(ctx);
    evp.PKEY_free(pkey);
    return fine ? NULL : "the key can't be used";
}

/* `key`: DER, as PKCS #8. `out_len`: how much room there is, and then how much was used. */
const char *ob_sign(const char *digest, const void *key, size_t key_len, const void *data, size_t len, uint8_t *out, size_t *out_len) {
    if (!crypto_ready()) return no_crypto;
    const uint8_t *der = key;
    void *pkey = d2i_private(NULL, &der, (long)key_len), *ctx = evp.MD_CTX_new();
    int fine = pkey && ctx && evp.DigestSignInit(ctx, NULL, digest ? evp.get_digestbyname(digest) : NULL, NULL, pkey) == 1 && evp.DigestSign(ctx, out, out_len, data, len) == 1;
    evp.MD_CTX_free(ctx);
    evp.PKEY_free(pkey);
    return fine ? NULL : "the key can't be used";
}

const char *ob_aes_gcm(int seal, const uint8_t key[32], const uint8_t iv[12], const void *more, size_t more_len, const uint8_t *in, size_t len, uint8_t *out, int *valid) {
    if (!crypto_ready()) return no_crypto;
    if (!seal && len < 16) return *valid = 0, NULL;
    if (!seal) len -= 16;
    if (len > MAX_BODY || more_len > MAX_BODY) return "it's too long";
    void *c = evp.CIPHER_CTX_new();
    int n, fine = c && evp.CipherInit_ex(c, evp.aes_256_gcm(), NULL, key, iv, seal) == 1;
    if (fine && !seal) fine = evp.CIPHER_CTX_ctrl(c, 0x11, 16, (void *)(in + len)) == 1; /* the tag */
    if (fine && more_len) fine = evp.CipherUpdate(c, NULL, &n, more, (int)more_len) == 1;
    if (fine && len) fine = evp.CipherUpdate(c, out, &n, in, (int)len) == 1;
    uint8_t rest[16];
    *valid = fine && evp.CipherFinal_ex(c, rest, &n) == 1;
    if (*valid && seal) fine = evp.CIPHER_CTX_ctrl(c, 0x10, 16, out + len) == 1;
    evp.CIPHER_CTX_free(c);
    return fine ? NULL : "the key can't be used";
}

/* ---------- Files on their way to a client: see server.blood ---------- */

/* Opens one to send from. Returns its descriptor, or -1. */
int ob_file_open(const char *path) {
    struct stat st;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode)) return close(fd), -1;
    posix_fadvise(fd, 0, 0, POSIX_FADV_SEQUENTIAL);
    return fd;
}
void ob_file_close(int fd) { close(fd); }
/* What the system holds for a client, it holds in memory that's ours: up to 4 MB for each that's slow, if we let it. Connections
   get this from the socket they came in by. */
void ob_hold_little(int listener, int most) { setsockopt(listener, IPPROTO_TCP, TCP_NOTSENT_LOWAT, &most, sizeof(int)); }
/* Sends some of a text. Returns as ob_file_send does. */
int64_t ob_send_some(int to, const char *text, uint64_t most) {
    ssize_t n;
    do n = send(to, text, most, MSG_DONTWAIT | MSG_NOSIGNAL);
    while (n < 0 && errno == EINTR);
    if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -1;
    return n ? n : -1;
}
/* Sends some of it, from the system's own memory. Returns how much, 0 if the client has to take what it was sent first, and
   -1 if it can't be done: the client has left, or the file has become shorter. */
int64_t ob_file_send(int to, int fd, int64_t at, uint64_t most) {
    off_t from = at;
    ssize_t n;
    do n = sendfile(to, fd, &from, most);
    while (n < 0 && errno == EINTR);
    if (n < 0) return errno == EAGAIN ? 0 : -1;
    return n ? n : -1;
}

/* ---------- Backups ----------

   onebase takes them, as for its own server: "onebase backup" makes a copy of the database, checks it and sends it away. It's
   started every so often, as a program of its own that gives way to this one. SQLite's locks are between programs, so
   neither has to know of the other. */

#define FIRST_BACKUP_MS 5000 /* as in backup.ts */
#define BACKUP_ENDS_MS 1500

static pthread_mutex_t backing_up = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t backup_over = PTHREAD_COND_INITIALIZER;
/* The program that takes one now, or 0. Whether there won't be any more. */
static pid_t backup_runs;
static int no_backups;
static char *backup_command[8];
static int64_t backup_every;

static void after(struct timespec *t, int64_t ms) {
    clock_gettime(CLOCK_REALTIME, t);
    int64_t ns = t->tv_nsec + ms % 1000 * 1000000;
    t->tv_sec += ms / 1000 + ns / 1000000000;
    t->tv_nsec = ns % 1000000000;
}

/* Between fork() and exec() only what a signal handler may do. */
static pid_t start_backup(void) {
    pid_t parent = getpid(), child = fork();
    if (child) return child;
    sigset_t none;
    sigemptyset(&none);
    signal(SIGPIPE, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_IGN); /* from a terminal it goes to both, and this one is told by the other */
    sigprocmask(SIG_SETMASK, &none, NULL);
    /* If the server is killed, nobody else would end it. */
    prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != parent) _exit(1);
    setpriority(PRIO_PROCESS, 0, 10);
#ifdef SYS_close_range
    syscall(SYS_close_range, 3, ~0u, 0);
#endif
    execv(backup_command[0], backup_command);
    static const char why[] = "error backup failed: onebase, which takes it, isn't where it was.\n";
    (void)!write(2, why, sizeof why - 1);
    _exit(127);
}

static void *backups(void *with) {
    int64_t wait = FIRST_BACKUP_MS;
    pthread_mutex_lock(&backing_up);
    for (;;) {
        struct timespec next;
        after(&next, wait);
        while (!no_backups && pthread_cond_timedwait(&backup_over, &backing_up, &next) != ETIMEDOUT);
        if (no_backups) break;
        struct timespec from, to;
        clock_gettime(CLOCK_MONOTONIC, &from);
        atomic_store(&backing, 1);
        pid_t child = backup_runs = start_backup();
        pthread_mutex_unlock(&backing_up);
        int how = 0;
        if (child < 0) fprintf(stderr, "error backup failed: %s\n", strerror(errno));
        else while (waitpid(child, &how, 0) < 0 && errno == EINTR);
        pthread_mutex_lock(&backing_up);
        backup_runs = 0;
        atomic_store(&backing, 0);
        pthread_cond_broadcast(&backup_over);
        /* Otherwise it has said itself what went wrong. */
        if (WIFSIGNALED(how) && !no_backups) fprintf(stderr, "error backup failed: it was ended by signal %d%s.\n", WTERMSIG(how), WTERMSIG(how) == SIGKILL ? ", which may be for lack of memory" : "");
        clock_gettime(CLOCK_MONOTONIC, &to);
        int64_t took = (to.tv_sec - from.tv_sec) * 1000 + (to.tv_nsec - from.tv_nsec) / 1000000;
        /* Those that would have begun meanwhile are left out. */
        wait = (wait == FIRST_BACKUP_MS && backup_every > FIRST_BACKUP_MS ? backup_every - FIRST_BACKUP_MS : backup_every) - took;
        while (wait <= 0) wait += backup_every;
    }
    pthread_mutex_unlock(&backing_up);
    return NULL;
}

/* `command`: the program and its arguments, a line each. */
void ob_backups(const char *command, int64_t every_ms) {
    int n = 0;
    char *rest = strdup(command), *one;
    while (rest && n < 6 && (one = strsep(&rest, "\n"))) if (*one) backup_command[n++] = one;
    if (!n) return;
    backup_command[n] = "backup";
    backup_every = every_ms < 1000 ? 1000 : every_ms;
    spawn(backups, NULL);
}

/* The server stops. A backup that's under way is given up, and has a moment to delete its copy. */
void ob_backups_end(void) {
    struct timespec until;
    after(&until, BACKUP_ENDS_MS);
    pthread_mutex_lock(&backing_up);
    no_backups = 1;
    pthread_cond_broadcast(&backup_over);
    if (backup_runs > 0) {
        fputs("warn The server stopped in the middle of a backup. The next one starts a few seconds after it does.\n", stderr);
        kill(backup_runs, SIGTERM);
    }
    while (backup_runs > 0 && pthread_cond_timedwait(&backup_over, &backing_up, &until) != ETIMEDOUT);
    pthread_mutex_unlock(&backing_up);
}

/* ---------- A helper ----------

   Actions that compute for long run in a process with a JavaScript engine that has a compiler: see src/engine/action-host.ts. The two
   talk over a socket, which is 3 over there, with a line for each message. If one ends, the socket does too, and so the other knows. */

typedef struct Line { struct Line *next; size_t len; char text[]; } Line;
static struct Helper {
    pthread_mutex_t lock;
    pthread_cond_t more;
    int fd; /* 0: there's none */
    int64_t run, id;
    Line *first, **last;
} helper = {.lock = PTHREAD_MUTEX_INITIALIZER, .more = PTHREAD_COND_INITIALIZER};
typedef struct { int fd; int64_t run, id; pid_t pid; } HelperRun;

static void *helper_writes(void *with) {
    HelperRun run = *(HelperRun *)with;
    free(with);
    signal(SIGPIPE, SIG_IGN);
    pthread_mutex_lock(&helper.lock);
    while (helper.run == run.run) {
        Line *l = helper.first;
        if (!l) {
            pthread_cond_wait(&helper.more, &helper.lock);
            continue;
        }
        if (!(helper.first = l->next)) helper.last = &helper.first;
        pthread_mutex_unlock(&helper.lock);
        for (size_t at = 0; at < l->len;) {
            ssize_t n = send(run.fd, l->text + at, l->len - at, MSG_NOSIGNAL);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break; /* the other thread notices it */
            at += n;
        }
        free(l);
        pthread_mutex_lock(&helper.lock);
    }
    pthread_mutex_unlock(&helper.lock);
    close(run.fd);
    return NULL;
}
static void *helper_reads(void *with) {
    HelperRun run = *(HelperRun *)with;
    free(with);
    size_t room = 1 << 16, len = 0;
    char *buf = malloc(room);
    for (;;) {
        if (len == room && !(buf = realloc(buf, room *= 2))) abort();
        ssize_t n = recv(run.fd, buf + len, room - len, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        char *from = buf, *end, *stop = buf + len + n, *look = buf + len;
        for (; (end = memchr(look, '\n', stop - look)); look = from = end + 1) {
            char *line = malloc(end - from + 1);
            if (!line) abort();
            memcpy(line, from, end - from);
            line[end - from] = 0;
            ob_done_pass(run.id, 1, line, end - from, NULL, 0);
        }
        memmove(buf, from, len = stop - from);
    }
    free(buf);
    /* It may have closed the socket and go on. */
    kill(run.pid, SIGKILL);
    while (waitpid(run.pid, NULL, 0) < 0 && errno == EINTR);
    pthread_mutex_lock(&helper.lock);
    if (helper.run == run.run) helper.run++, helper.fd = 0;
    pthread_cond_broadcast(&helper.more);
    pthread_mutex_unlock(&helper.lock);
    close(run.fd); /* only now: its number may be another's right after */
    ob_done_say(run.id, 0, "", 0);
    return NULL;
}
/* Starts it, and passes its lines to `id`. Returns whether it could. `command`: the program and its arguments, a line each. */
int ob_helper_start(int64_t id, const char *command) {
    int ends[2], n = 0;
    char *args[9], *all = strdup(command), *rest = all, *one;
    while (rest && n < 8 && (one = strsep(&rest, "\n"))) if (*one) args[n++] = one;
    args[n] = NULL;
    if (!n || socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, ends)) return free(all), 0;
    pid_t pid = fork();
    if (!pid) {
        sigset_t none;
        sigemptyset(&none);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGTERM, SIG_IGN); /* it ends with the server, which lets actions finish first */
        signal(SIGINT, SIG_IGN);
        sigprocmask(SIG_SETMASK, &none, NULL);
        if (ends[1] == 3) fcntl(3, F_SETFD, 0);
        else dup2(ends[1], 3);
#ifdef SYS_close_range
        syscall(SYS_close_range, 4, ~0u, 0);
#endif
        execv(args[0], args);
        _exit(127);
    }
    free(all), close(ends[1]);
    if (pid < 0) return close(ends[0]), 0;
    HelperRun *reads = malloc(sizeof *reads), *writes = malloc(sizeof *writes);
    if (!reads || !writes) abort();
    pthread_mutex_lock(&helper.lock);
    for (Line *l; (l = helper.first); free(l)) helper.first = l->next;
    helper.last = &helper.first;
    helper.fd = ends[0], helper.id = id;
    *reads = (HelperRun){ends[0], ++helper.run, id, pid};
    *writes = *reads;
    writes->fd = fcntl(ends[0], F_DUPFD_CLOEXEC, 0);
    pthread_cond_broadcast(&helper.more); /* the one that wrote to the last process can go */
    pthread_mutex_unlock(&helper.lock);
    if (spawn(helper_reads, reads) || spawn(helper_writes, writes)) abort();
    return 1;
}
void ob_helper_say(const char *text, size_t len) {
    Line *l = malloc(sizeof *l + len + 1);
    if (!l) abort();
    *l = (Line){NULL, len + 1};
    memcpy(l->text, text, len);
    l->text[len] = '\n';
    pthread_mutex_lock(&helper.lock);
    if (helper.fd) *helper.last = l, helper.last = &l->next, pthread_cond_broadcast(&helper.more);
    else free(l);
    pthread_mutex_unlock(&helper.lock);
}
void ob_helper_stop(void) {
    pthread_mutex_lock(&helper.lock);
    if (helper.fd) shutdown(helper.fd, SHUT_RDWR);
    pthread_mutex_unlock(&helper.lock);
}

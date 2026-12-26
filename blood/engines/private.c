/* A connection to the database in which everything can be written and nothing is saved, for rehearsal.blood. It works on
   the pages of a snapshot, which an ordinary connection reads for it, and keeps what it changes to itself: it takes none of
   the database's locks and never opens its files. So it can't hold up whoever writes, nor harm what's stored. */
#include "services.h"
#include <pthread.h>
#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    sqlite3_file base;
    sqlite3 *source;     /* reads the snapshot */
    sqlite3_stmt *page;
    int size;            /* of a page */
    int64_t pages;       /* 0: there's no snapshot */
    uint32_t snapshots;  /* so many were taken */
} Private;

/* As much of what's changed may be in memory, in KB. More would have to be written to the file, and that fails. */
#define ROOM "65536"

static int number_of(sqlite3 *db, const char *sql, int64_t *out) {
    sqlite3_stmt *s;
    int rc = sqlite3_prepare_v2(db, sql, -1, &s, NULL);
    if (rc) return rc;
    if (sqlite3_step(s) == SQLITE_ROW) *out = sqlite3_column_int64(s, 0);
    return sqlite3_finalize(s);
}

static void put_u32(uint8_t *at, uint32_t n) { at[0] = n >> 24, at[1] = n >> 16, at[2] = n >> 8, at[3] = n; }

static int private_read(sqlite3_file *f, void *out, int n, sqlite3_int64 from) {
    Private *p = (Private *)f;
    uint8_t *to = out;
    while (n > 0) {
        int64_t number = from / p->size + 1;
        int at = from % p->size, part = p->size - at < n ? p->size - at : n;
        if (number > p->pages) return memset(to, 0, n), SQLITE_IOERR_SHORT_READ;
        sqlite3_bind_int64(p->page, 1, number);
        const uint8_t *data = sqlite3_step(p->page) == SQLITE_ROW ? sqlite3_column_blob(p->page, 0) : NULL;
        if (data && sqlite3_column_bytes(p->page, 0) == p->size) {
            uint8_t head[100];
            if (number == 1 && at < (int)sizeof head) {
                /* Its log isn't used here, and each snapshot is another version of the file. */
                memcpy(head, data, sizeof head);
                head[18] = head[19] = 1;
                put_u32(head + 24, p->snapshots);
                put_u32(head + 92, p->snapshots);
                int first = (int)sizeof head - at < part ? (int)sizeof head - at : part;
                memcpy(to, head + at, first);
                memcpy(to + first, data + at + first, part - first);
            } else {
                memcpy(to, data + at, part);
            }
        } else {
            data = NULL;
        }
        sqlite3_reset(p->page);
        if (!data) return SQLITE_IOERR_READ;
        to += part, from += part, n -= part;
    }
    return SQLITE_OK;
}
static int private_close(sqlite3_file *f) {
    Private *p = (Private *)f;
    sqlite3_finalize(p->page);
    return sqlite3_close_v2(p->source);
}
static int private_write(sqlite3_file *f, const void *from, int n, sqlite3_int64 at) { return SQLITE_FULL; }
static int private_truncate(sqlite3_file *f, sqlite3_int64 size) { return SQLITE_FULL; }
static int private_sync(sqlite3_file *f, int flags) { return SQLITE_OK; }
static int private_size(sqlite3_file *f, sqlite3_int64 *out) {
    *out = ((Private *)f)->pages * ((Private *)f)->size;
    return SQLITE_OK;
}
static int private_lock(sqlite3_file *f, int kind) { return SQLITE_OK; }
static int private_reserved(sqlite3_file *f, int *out) { return *out = 0, SQLITE_OK; }
static int private_control(sqlite3_file *f, int what, void *with) { return SQLITE_NOTFOUND; }
static int private_sector(sqlite3_file *f) { return 4096; }
static int private_traits(sqlite3_file *f) { return 0; }

static const sqlite3_io_methods methods = {
    1, private_close, private_read, private_write, private_truncate, private_sync, private_size, private_lock, private_lock,
    private_reserved, private_control, private_sector, private_traits,
};

/* The connection that the file about to be opened belongs to. */
static _Thread_local sqlite3 *opening;

static int private_open(sqlite3_vfs *vfs, const char *name, sqlite3_file *f, int flags, int *out) {
    Private *p = (Private *)f;
    int64_t size = 0;
    memset(p, 0, sizeof *p);
    if (!opening || !(flags & SQLITE_OPEN_MAIN_DB)) return SQLITE_CANTOPEN;
    int rc = number_of(opening, "PRAGMA page_size", &size);
    if (!rc) rc = sqlite3_prepare_v3(opening, "SELECT data FROM sqlite_dbpage('main') WHERE pgno = ?", -1, SQLITE_PREPARE_PERSISTENT, &p->page, NULL);
    if (rc) return rc;
    p->size = (int)size;
    p->source = opening;
    opening = NULL;
    p->base.pMethods = &methods;
    if (out) *out = flags;
    return SQLITE_OK;
}
static int private_delete(sqlite3_vfs *vfs, const char *name, int sync) { return SQLITE_OK; }
static int private_access(sqlite3_vfs *vfs, const char *name, int flags, int *out) { return *out = 0, SQLITE_OK; }
static int private_path(sqlite3_vfs *vfs, const char *name, int n, char *out) { return sqlite3_snprintf(n, out, "%s", name), SQLITE_OK; }

static Private *file_of(sqlite3 *db) {
    sqlite3_file *f = NULL;
    sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &f);
    return (Private *)f;
}

/* Takes another snapshot, or with 0 only lets go of the last one, with all that was written on it. */
int ob_private_snapshot(sqlite3 *db, int take) {
    Private *p = file_of(db);
    if (!p) return SQLITE_ERROR;
    if (!sqlite3_get_autocommit(db)) sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
    if (!sqlite3_get_autocommit(p->source)) sqlite3_exec(p->source, "ROLLBACK", NULL, NULL, NULL);
    p->pages = 0;
    if (!take) return SQLITE_OK;
    p->snapshots++;
    int rc = sqlite3_exec(p->source, "BEGIN", NULL, NULL, NULL);
    /* The first read is what takes it. */
    if (!rc) rc = number_of(p->source, "SELECT count(*) FROM sqlite_schema", &p->pages);
    p->pages = 0;
    return rc ? rc : number_of(p->source, "PRAGMA page_count", &p->pages);
}

static void add_vfs(void) {
    static sqlite3_vfs vfs;
    vfs = *sqlite3_vfs_find(NULL);
    vfs.pNext = NULL;
    vfs.szOsFile = sizeof(Private);
    vfs.zName = "private";
    vfs.xOpen = private_open, vfs.xDelete = private_delete, vfs.xAccess = private_access, vfs.xFullPathname = private_path;
    sqlite3_vfs_register(&vfs, 0);
}

/* `path` ends in a zero. NULL: it can't be opened. sqlite3_close_v2() closes all of it. */
sqlite3 *ob_private_open(const char *path) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    sqlite3 *source = NULL, *db = NULL;
    pthread_once(&once, add_vfs);
    if (sqlite3_open_v2(path, &source, SQLITE_OPEN_READWRITE, NULL)) return sqlite3_close_v2(source), NULL;
    sqlite3_busy_timeout(source, 5000);
    sqlite3_exec(source, "PRAGMA query_only = 1; PRAGMA mmap_size = 268435456;", NULL, NULL, NULL);
    opening = source;
    int rc = sqlite3_open_v2("private", &db, SQLITE_OPEN_READWRITE, "private");
    if (opening) opening = NULL, sqlite3_close_v2(source);
    if (!rc) rc = ob_private_snapshot(db, 1);
    if (!rc) rc = sqlite3_exec(db, "PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -" ROOM ";", NULL, NULL, NULL);
    if (rc) return sqlite3_close_v2(db), NULL;
    return db;
}

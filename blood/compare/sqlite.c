/* The UPDATE of engines/sqlite.patch that leaves the indexes on a document's fields alone, against an ordinary one: random changes
   to two databases, which must stay the same, with indexes that fit their table. compare/sqlite.ts builds and runs it.
   updates <seed> <steps> <1: with a trigger that changes an indexed field> */
#include "sqlite3.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SAME_KEYS 0x40 /* SQLITE_PREPARE_SAME_KEYS */
#define DOCS 400

static sqlite3 *db[2]; /* the ordinary one, and the one with the flag */
static unsigned long long seed;
static unsigned any(unsigned n) { return seed = seed * 6364136223846793005ULL + 1442695040888963407ULL, (seed >> 33) % n; }
static void failed(const char *what, const char *why) { printf("%.300s: %.600s\n", what, why), exit(1); }

static void both(const char *sql) {
    char *why = NULL;
    for (int i = 0; i < 2; i++) if (sqlite3_exec(db[i], sql, NULL, NULL, &why)) failed(sql, why);
}
static char *answer(sqlite3 *d, const char *sql) {
    sqlite3_stmt *s;
    sqlite3_str *all = sqlite3_str_new(NULL);
    if (sqlite3_prepare_v2(d, sql, -1, &s, NULL)) failed(sql, sqlite3_errmsg(d));
    while (sqlite3_step(s) == SQLITE_ROW)
        for (int i = 0; i < sqlite3_column_count(s); i++) sqlite3_str_appendf(all, "%s\n", sqlite3_column_text(s, i));
    if (sqlite3_finalize(s)) failed(sql, sqlite3_errmsg(d));
    char *text = sqlite3_str_finish(all);
    return text ? text : sqlite3_mprintf("");
}
static void compare(const char *sql, const char *expected) {
    char *a = answer(db[0], sql), *b = answer(db[1], sql);
    if (strcmp(a, b) || (expected && strcmp(b, expected))) failed(sql, "the two databases differ, or an index doesn't fit its table");
    sqlite3_free(a), sqlite3_free(b);
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    int steps = atoi(argv[2]), trigger = atoi(argv[3]), more = 0;
    long updates = 0, again = 0;
    struct { int live, a, b; } docs[DOCS] = {0};
    sqlite3_stmt *update[2] = {0};
    char doc[7000], sql[7400], id[16];
    seed = atoi(argv[1]);
    for (int i = 0; i < 2; i++) {
        sprintf(sql, "updates-%s-%d.db", argv[1], i);
        if (sqlite3_open(sql, &db[i])) failed(sql, sqlite3_errmsg(db[i]));
    }
    both("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA mmap_size = 268435456;"
         "CREATE TABLE documents (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, ct REAL NOT NULL, doc TEXT NOT NULL);"
         "CREATE INDEX by_time ON documents (tbl, ct);"
         "CREATE INDEX by_a ON documents (json_extract(doc, '$.a'), ct) WHERE tbl = 'x';"
         "CREATE UNIQUE INDEX by_b ON documents (json_extract(doc, '$.s.b'), id) WHERE tbl = 'x';");
    if (trigger) both("CREATE TRIGGER counts AFTER UPDATE ON documents WHEN new.ct < 500 BEGIN"
                      " UPDATE documents SET doc = json_set(new.doc, '$.a', json_extract(new.doc, '$.a') + 1) WHERE id = new.id; END;");
    for (int k = 1; k <= steps; k++) {
        int i = any(DOCS), what = any(100), changes = what >= 12 && what < 30;
        sprintf(id, "d%d", i);
        if (!docs[i].live || changes) docs[i].a = any(9), docs[i].b = any(99);
        sprintf(doc, "{\"a\":%d,\"s\":{\"b\":\"t%d\"},\"c\":%d,\"text\":\"%0*d\"}", docs[i].a, docs[i].b, k, any(8) ? 20 : 6000, k);
        if (what == 0) both((more = !more) ? "CREATE INDEX more ON documents (json_extract(doc, '$.a')) WHERE tbl = 'y'" : "DROP INDEX more");
        else if (what == 1) both(sqlite3_get_autocommit(db[0]) ? "BEGIN" : "COMMIT");
        else if (!docs[i].live) sprintf(sql, "INSERT INTO documents VALUES ('%s', '%c', %d, '%s')", id, any(3) ? 'x' : 'y', any(1000), doc), both(sql), docs[i].live = 1;
        else if (what < 12) sprintf(sql, "DELETE FROM documents WHERE id = '%s'", id), both(sql), docs[i].live = 0;
        else if (changes) sprintf(sql, "UPDATE documents SET doc = '%s' WHERE id = '%s'", doc, id), both(sql);
        else {
            /* Only `c` and `text` change. With a trigger, `a` may be another than was written. */
            sprintf(sql, "UPDATE documents SET doc = json_set(?1, '$.a', json_extract(doc, '$.a')) WHERE id = ?2");
            for (int j = 0; j < 2; j++)
                for (;;) {
                    if (!update[j] && sqlite3_prepare_v3(db[j], sql, -1, j ? SAME_KEYS : 0, &update[j], NULL)) failed(sql, sqlite3_errmsg(db[j]));
                    sqlite3_bind_text(update[j], 1, doc, -1, SQLITE_TRANSIENT), sqlite3_bind_text(update[j], 2, id, -1, SQLITE_TRANSIENT);
                    int got = sqlite3_step(update[j]);
                    if (j && got == SQLITE_SCHEMA) { /* as call.c: made again for the schema of now */
                        sqlite3_finalize(update[j]), update[j] = NULL, again++;
                        continue;
                    }
                    if (got != SQLITE_DONE || sqlite3_changes(db[j]) != 1) failed(sql, sqlite3_errmsg(db[j]));
                    sqlite3_reset(update[j]);
                    break;
                }
            updates++;
        }
        if (k % 500 && k != steps) continue;
        compare("SELECT * FROM documents ORDER BY id", NULL);
        compare("SELECT id FROM documents INDEXED BY by_a WHERE tbl = 'x' AND json_extract(doc, '$.a') >= 0 ORDER BY json_extract(doc, '$.a'), ct, id", NULL);
        compare("SELECT id FROM documents INDEXED BY by_b WHERE tbl = 'x' AND json_extract(doc, '$.s.b') > '' ORDER BY json_extract(doc, '$.s.b'), id", NULL);
        compare("PRAGMA integrity_check", "ok\n");
    }
    printf("%ld the same, %ld of them made again for another schema\n", updates, again);
    for (int i = 0; i < 2; i++) sqlite3_finalize(update[i]), sqlite3_close(db[i]);
    return 0;
}

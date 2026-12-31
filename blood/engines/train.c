/* Runs an app in the engine without a server around it, over and over: engines/build.sh uses it to show the compiler
   which paths matter, and it tells how long each kind of call takes.
     train <bundle of compare/onebase> <new database file> [times] [long]
   With `long`, every call is run by onebase's own code, as with Postgres, and none takes the way of js/fast.ts. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "services.h"
#include "sqlite3.h"

typedef struct ObEngine ObEngine;
ObEngine *ob_js_new(sqlite3 *, sqlite3 *, uint64_t);
int ob_js_load(ObEngine *, const char *, size_t), ob_js_ready(ObEngine *);
int ob_js_step(ObEngine *, const char *, size_t, const uint8_t *, size_t, uint64_t);
const char *ob_js_out(ObEngine *, size_t *), *ob_js_thrown(ObEngine *, size_t *);
int64_t ob_js_due(ObEngine *);

static ObEngine *e;
static int opened;
static char last[1000]; /* the last value */

static double now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e6 + t.tv_nsec / 1e3;
}

static void step(const char *message) {
    size_t n;
    int ended = ob_js_step(e, message, strlen(message), NULL, 0, 10000);
    if (ended) {
        const char *why = ob_js_thrown(e, &n);
        fprintf(stderr, "Failed (%d): %s\n", ended, why ? why : "?");
        exit(1);
    }
    /* Two lengths of ten digits, then what it's about, then the value. */
    const char *out = ob_js_out(e, &n), *end = out + n;
    while (out < end) {
        int about = atoi(out), value = atoi(out + 11);
        out += 22;
        if (about >= 9 && !memcmp(out, "{\"opened\"", 9)) opened = 1;
        else if (!memcmp(out, "{\"id\"", 5)) snprintf(last, sizeof last, "%.*s", value, out + about);
        out += about + value;
    }
}

static void settle(void) {
    while (opened || ob_js_due(e) == 0) {
        const char *message = opened ? "{\"commit\":1}" : "{\"wake\":1}";
        opened = 0;
        step(message);
        ob_wal_tend();
    }
}

static void many(const char *name, const char *message, int times) {
    double from = now();
    for (int i = 0; i < times; i += 16) {
        for (int j = 0; j < 16; j++) step(message);
        settle();
    }
    printf("%-5s %6.1f us\n", name, (now() - from) / times);
}

int main(int count, char **args) {
    if (count < 3) return 2;
    int times = count > 3 ? atoi(args[3]) : 4000;
    FILE *f = fopen(args[1], "r");
    if (!f) return perror(args[1]), 1;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    rewind(f);
    char *script = malloc(n + 1);
    script[fread(script, 1, n, f)] = 0;

    sqlite3 *db, *reader;
    sqlite3_open(args[2], &db);
    sqlite3_exec(db, "PRAGMA auto_vacuum=INCREMENTAL;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA mmap_size=268435456", 0, 0, 0);
    ob_wal_watch(db);
    sqlite3_open(args[2], &reader);
    sqlite3_exec(reader, "PRAGMA query_only=1;PRAGMA mmap_size=268435456", 0, 0, 0);
    e = ob_js_new(db, reader, 256 << 20);
    if (ob_js_load(e, script, n) || !ob_js_ready(e)) return fprintf(stderr, "The bundle doesn't load.\n"), 1;

    char message[2000], channel[100], sent[100];
    snprintf(message, sizeof message, "{\"boot\":{\"path\":\"%s\",\"site\":\"http://localhost:1\",\"public\":\"\",\"reader\":false,\"long\":%s,\"ms\":10000,\"mb\":256,\"limits\":{\"query\":null,\"mutation\":null,\"action\":null}}}", args[2], count > 4 ? "true" : "false");
    step(message);
    settle();
    step("{\"id\":1,\"call\":\"channels:getOrCreate\",\"kind\":\"mutation\",\"args\":{\"name\":\"g\"},\"who\":null,\"from\":\"client\"}");
    settle();
    snprintf(channel, sizeof channel, "%s", last); /* with its quotes */
    snprintf(message, sizeof message, "{\"id\":1,\"call\":\"messages:send\",\"kind\":\"mutation\",\"args\":{\"channel\":%s,\"author\":\"ada\",\"body\":\"hello there, a message of ordinary length\"},\"who\":null,\"from\":\"client\"}", channel);
    many("send", message, times);
    snprintf(sent, sizeof sent, "%s", last);
    snprintf(message, sizeof message, "{\"id\":2,\"query\":\"messages:list\",\"as\":\"query\",\"args\":{\"channel\":%s},\"who\":null}", channel);
    many("read", message, times);
    snprintf(message, sizeof message, "{\"id\":4,\"call\":\"messages:like\",\"kind\":\"mutation\",\"args\":{\"id\":%s},\"who\":null,\"from\":\"client\"}", sent);
    many("like", message, times);
    many("ping", "{\"id\":3,\"query\":\"bench:ping\",\"as\":\"query\",\"args\":{},\"who\":null}", times);
    return 0;
}

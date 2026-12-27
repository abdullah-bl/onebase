/* run SCRIPT WAY FROM STEP: runs the script again and again, each time in a process of its own in which another allocation
   fails, until none is left. WAY: `once`, only that one fails; `on`, all after it too until the script has given up.
   Afterwards there's memory again, and the engine has to run the script as if nothing had happened: it sets `done` to 1.
   PARSE=1 lets allocations fail while the script is compiled too. Prints a line for each that went wrong. */
#include <malloc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include "quickjs.h"

#define ENOUGH (1L << 60)
#define NONE_LEFT 7

static long count, fails = -1; /* the allocation that fails, or -1 while they aren't counted */
static int on, hit;

static int no(void) {
    if (fails < 0) return 0;
    long n = count++;
    if (n != fails && !(on && n > fails)) return 0;
    return hit = 1;
}
static void *mem_calloc(void *o, size_t n, size_t s) { return no() ? NULL : calloc(n, s); }
static void *mem_malloc(void *o, size_t s) { return no() ? NULL : malloc(s); }
static void mem_free(void *o, void *p) { free(p); }
static void *mem_realloc(void *o, void *p, size_t s) { return s && no() ? NULL : realloc(p, s); }
static size_t mem_size(const void *p) { return malloc_usable_size((void *)p); }
static const JSMallocFunctions memory = {mem_calloc, mem_malloc, mem_free, mem_realloc, mem_size};

static void drop(JSContext *ctx, int say) {
    JSValue e = JS_GetException(ctx);
    if (say) {
        const char *text = JS_ToCString(ctx, e);
        fprintf(stderr, "WRONG: %s\n", text ? text : "?");
        JS_FreeCString(ctx, text);
    }
    JS_FreeValue(ctx, e);
}

/* Runs what was compiled and all that waits after it. Returns whether something was thrown to the end. */
static int run(JSRuntime *rt, JSContext *ctx, JSValue code, int say) {
    JSContext *at;
    int r, bad = 0;
    JSValue v = JS_EvalFunction(ctx, code);
    if (JS_IsException(v)) bad = 1, drop(ctx, say);
    JS_FreeValue(ctx, v);
    for (int i = 0; i < 10000 && (r = JS_ExecutePendingJob(rt, &at)) != 0; i++)
        if (r < 0) bad = 1, drop(at, say);
    return bad;
}

static void attempt(const char *text, size_t len, long n) {
    JSRuntime *rt = JS_NewRuntime2(&memory, NULL);
    JSContext *ctx = JS_NewContext(rt);
    int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY;
    JS_SetMaxStackSize(rt, 0);
    JSValue again = JS_Eval(ctx, text, len, "again", flags);

    if (getenv("PARSE")) fails = n;
    JSValue code = JS_Eval(ctx, text, len, "first", flags);
    fails = n;
    if (JS_IsException(code)) drop(ctx, 0);
    else run(rt, ctx, code, 0);

    fails = ENOUGH, on = 0;
    JS_RunGC(rt);
    int bad = run(rt, ctx, again, 1);
    JSValue global = JS_GetGlobalObject(ctx), done = JS_GetPropertyStr(ctx, global, "done");
    int32_t x = 0;
    JS_ToInt32(ctx, &x, done);
    if (x != 1) bad = 1, fprintf(stderr, "WRONG: it didn't get to the end\n");
    JS_FreeValue(ctx, done), JS_FreeValue(ctx, global);
    JS_FreeContext(ctx), JS_FreeRuntime(rt);
    exit(bad ? 3 : hit ? 0 : NONE_LEFT); /* the leak check comes after this */
}

int main(int argc, char **argv) {
    static char text[1 << 20], out[1 << 16];
    FILE *f = argc == 5 ? fopen(argv[1], "r") : NULL;
    if (!f) return fprintf(stderr, "usage: run SCRIPT once|on FROM STEP\n"), 2;
    size_t len = fread(text, 1, sizeof text - 1, f);
    long bad = 0, tried = 0;
    on = !strcmp(argv[2], "on");
    for (long n = atol(argv[3]);; n += atol(argv[4]), tried++) {
        int p[2], status;
        if (pipe(p)) return 2;
        fflush(stdout);
        pid_t pid = fork();
        if (pid < 0) return 2;
        if (!pid) dup2(p[1], 2), close(p[0]), alarm(20), attempt(text, len, n);
        close(p[1]);
        size_t got = 0;
        for (ssize_t k; (k = read(p[0], out + got, sizeof out - 1 - got)) > 0;) got += k;
        close(p[0]);
        out[got] = 0;
        waitpid(pid, &status, 0);
        if (WIFEXITED(status) && WEXITSTATUS(status) == NONE_LEFT) break;
        if (!status) continue;
        bad++;
        printf("BAD %s, allocation %ld, %s:", argv[1], n, argv[2]);
        int shown = 0;
        for (char *l = strtok(out, "\n"); l && shown < 8; l = strtok(NULL, "\n")) {
            char *in = strstr(l, " in ");
            if (strstr(l, "ERROR") || strstr(l, "runtime error") || strstr(l, "ssert") || strstr(l, "WRONG") || in)
                printf(" | %.120s", in ? in + 4 : l), shown++;
        }
        puts(shown ? "" : " it didn't end, or said nothing");
    }
    printf("tried %ld bad %ld\n", tried, bad);
    return bad != 0;
}

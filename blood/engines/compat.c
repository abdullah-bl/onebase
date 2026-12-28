/* Lets a program that was built on a new Linux run on older ones, from glibc 2.34 on. Some functions got a new version since, and
   whatever is linked asks for the newest there is where it's built. Here are the few that this server and ICU use, on top of
   the versions that every glibc has. `objdump -T onebase_blood` shows which ones a program asks for. */
#define _GNU_SOURCE
#include <link.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>

#ifdef __GLIBC__
#define HIDDEN __attribute__((visibility("hidden")))

/* The first version of glibc for this processor. */
#if defined(__x86_64__)
#define FIRST "GLIBC_2.2.5"
#elif defined(__aarch64__)
#define FIRST "GLIBC_2.17"
#endif

#if defined(FIRST) && __GLIBC_PREREQ(2, 35)
__asm__(".symver first_hypot, hypot@" FIRST);
extern double first_hypot(double, double);
HIDDEN double hypot(double x, double y) { return first_hypot(x, y); }

/* How libgcc finds a function's place in the stack: in the program or library that's loaded there. */
struct search {
    uintptr_t pc;
    struct dl_find_object *found;
};
static int look(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    struct search *s = data;
    uintptr_t from = UINTPTR_MAX, to = 0, frames = 0;
    int inside = 0;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = &info->dlpi_phdr[i];
        uintptr_t start = info->dlpi_addr + p->p_vaddr, end = start + p->p_memsz;
        if (p->p_type == PT_GNU_EH_FRAME) frames = start;
        if (p->p_type != PT_LOAD) continue;
        if (start < from) from = start;
        if (end > to) to = end;
        if (s->pc >= start && s->pc < end) inside = 1;
    }
    if (!inside) return 0;
    if (!frames) return -1;
    s->found->dlfo_flags = 0;
    s->found->dlfo_map_start = (void *)from;
    s->found->dlfo_map_end = (void *)to;
    s->found->dlfo_link_map = NULL; /* libgcc doesn't look at it */
    s->found->dlfo_eh_frame = (void *)frames;
    return 1;
}
HIDDEN int _dl_find_object(void *pc, struct dl_find_object *found) {
    struct search s = {(uintptr_t)pc, found};
    return dl_iterate_phdr(look, &s) == 1 ? 0 : -1;
}
#endif

#if defined(FIRST) && __GLIBC_PREREQ(2, 38)
__asm__(".symver first_fmod, fmod@" FIRST);
extern double first_fmod(double, double);
HIDDEN double fmod(double x, double y) { return first_fmod(x, y); }

/* The new ones also read binary numbers like 0b11. */
extern long first_strtol(const char *, char **, int) __asm__("strtol");
extern long long first_strtoll(const char *, char **, int) __asm__("strtoll");
extern unsigned long first_strtoul(const char *, char **, int) __asm__("strtoul");
extern int first_vfscanf(FILE *, const char *, va_list) __asm__("vfscanf");
HIDDEN long __isoc23_strtol(const char *s, char **end, int base) { return first_strtol(s, end, base); }
HIDDEN long long __isoc23_strtoll(const char *s, char **end, int base) { return first_strtoll(s, end, base); }
HIDDEN unsigned long __isoc23_strtoul(const char *s, char **end, int base) { return first_strtoul(s, end, base); }
HIDDEN int __isoc23_fscanf(FILE *f, const char *format, ...) {
    va_list args;
    va_start(args, format);
    int n = first_vfscanf(f, format, args);
    va_end(args);
    return n;
}
#endif
#endif

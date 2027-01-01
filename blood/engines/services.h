/* What a script can't do for itself and shouldn't hold up the server: see services.c. */
#pragma once
#include <stddef.h>
#include <stdint.h>

/* Something that has finished. `status`: the HTTP status, or 1 for yes and 0 for no; -1, it failed, and `body` says why;
   2, `head` has rows from a Postgres database, as they're written down in postgres.c. */
typedef struct ObDone {
    struct ObDone *next;
    int64_t id;
    int status;
    char *head, *body;
    size_t head_len, body_len;
} ObDone;

void ob_give_back(void);
int ob_memory_used(int trim_above);
uint64_t ob_memory_limit(void);

uint64_t ob_cores(void);

/* The app that's inside this program: js/build.ts puts it after the program itself. NULL if there's none. */
const char *ob_own_app(uint64_t *len);

int ob_loop_fd(void);
void ob_loop_wake(void);
void ob_loop_woken(void);
void ob_loop_rests(int waits);
int ob_loop_idle(void);

/* Calls that wait for the first engine: `n` more. Returns how many there are then. */
int ob_calls(int n);

int ob_bell(void);
void ob_ring(int bell);
void ob_rest(int bell, int64_t ms);
void ob_heard(int bell);
int ob_first_bell(void);

struct sqlite3;
void ob_wal_watch(struct sqlite3 *db);
void ob_wal_tend(void);
void ob_wal_gather(int on);

/* The first engine's own ids are below 1 << OB_OWN. Another one adds a number it has from ob_own() above that, so that the
   answers go to whoever asked, and ring its bell. 0: there are too many. After ob_disown() nothing more comes for it. */
#define OB_OWN 40
#define OB_OWNERS 64
/* So many engines may answer queries for a Postgres database: see reader.blood. */
#define OB_READERS 8
/* So many threads run actions: see acting.blood. */
#define OB_ACTORS 16
int64_t ob_own(int bell);
void ob_disown(int64_t owner);
int ob_done_waiting(int64_t owner);
ObDone *ob_done(int64_t owner);
void ob_done_free(ObDone *d);
void ob_done_pass(int64_t id, int status, char *head, size_t head_len, char *body, size_t body_len);
int ob_helper_start(int64_t id, const char *command);
void ob_helper_say(const char *text, size_t len);
void ob_helper_stop(void);
void ob_done_say(int64_t id, int fine, const char *text, size_t len);

void ob_fetch(int64_t id, const char *method, const char *url, const char *headers, const void *body, size_t len, int redirects);
void ob_fetch_stop(int64_t id);
void ob_password_hash(int64_t id, const void *password, size_t len);
void ob_password_verify(int64_t id, const void *password, size_t len, const char *hash);

void ob_sha256(const void *data, size_t len, uint8_t out[32]);
#define OB_SHA256 128
/* Removes what's left there of files that arrived when a server was killed, on a thread of its own. */
void ob_file_tidy(const char *folder);
/* Adds to a file, or starts it again. When it's done, ob_done() has 1, or -1 with the system's name for what went wrong as `head`. */
void ob_file_append(int64_t id, const char *path, const void *data, size_t len, int first);
void ob_sha256_start(void *state);
void ob_sha256_add(void *state, const void *data, size_t len);
void ob_sha256_end(void *state, uint8_t out[32]);
void ob_hmac_sha256(const void *key, size_t key_len, const void *data, size_t len, uint8_t out[32]);
/* These return NULL when done, or what went wrong. */
const char *ob_digest(const char *name, const void *data, size_t len, uint8_t out[64], unsigned *out_len);
const char *ob_verify(const char *digest, int pss, const void *key, size_t key_len, const void *sig, size_t sig_len, const void *data, size_t len, int *valid);
const char *ob_sign(const char *digest, const void *key, size_t key_len, const void *data, size_t len, uint8_t *out, size_t *out_len);
/* AES-256-GCM. `seal`: out gets len + 16 bytes. Otherwise it gets len - 16, and `valid` tells whether the tag was right. */
const char *ob_aes_gcm(int seal, const uint8_t key[32], const uint8_t iv[12], const void *more, size_t more_len, const uint8_t *in, size_t len, uint8_t *out, int *valid);

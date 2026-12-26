/* Encryption for postgres.blood: see tls.c. */
#pragma once
#include <stddef.h>

typedef struct ObTls ObTls;
/* How a call ended. READS and WRITES: it goes on when the socket can be read, or written to. */
enum { OB_TLS_FINE = 0, OB_TLS_READS = 1, OB_TLS_WRITES = 2, OB_TLS_CLOSED = 3, OB_TLS_FAILED = 4 };
/* Whether the server's certificate has to be from somebody who's trusted, and for this host. ANY: only if there are root certificates. */
enum { OB_TLS_ANY = 0, OB_TLS_TRUSTED = 1, OB_TLS_FULL = 2 };

int ob_tls_there(void);
int ob_tls_files(void);
ObTls *ob_tls_start(int fd, const char *host, int mode, const char *root);
int ob_tls_shake(ObTls *t);
const char *ob_tls_binding(ObTls *t, size_t *len);
size_t ob_tls_read(ObTls *t, int *state);
const char *ob_tls_text(void);
size_t ob_tls_write(ObTls *t, const char *from, size_t len, int *state);
void ob_tls_end(ObTls *t);
const char *ob_tls_why(size_t *len);

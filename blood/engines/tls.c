/* Encryption for postgres.blood: OpenSSL 3 on a socket that never blocks. It's the system's, loaded when a server first
   wants it, so nothing here needs its headers. Whom to trust follows libpq, setting by setting (fe-secure-openssl.c).

   One thread uses this. Before each call OpenSSL's list of errors is emptied: what's left in it from another connection would
   be taken for this one's. */
#define _GNU_SOURCE
#include "tls.h"
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <pwd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* The names of OpenSSL's own types would say nothing here. */
static struct {
    void *(*TLS_client_method)(void);
    void *(*SSL_CTX_new)(const void *method);
    void (*SSL_CTX_free)(void *ctx);
    long (*SSL_CTX_ctrl)(void *ctx, int what, long n, void *p);
    int (*SSL_CTX_load_verify_locations)(void *ctx, const char *file, const char *folder);
    int (*SSL_CTX_set_default_verify_paths)(void *ctx);
    void *(*SSL_new)(void *ctx);
    void (*SSL_free)(void *ssl);
    long (*SSL_ctrl)(void *ssl, int what, long n, void *p);
    void (*SSL_set_verify)(void *ssl, int how, void *callback);
    void (*SSL_set_bio)(void *ssl, void *reads, void *writes);
    int (*SSL_connect)(void *ssl), (*SSL_shutdown)(void *ssl);
    int (*SSL_read)(void *ssl, void *to, int n), (*SSL_write)(void *ssl, const void *from, int n);
    int (*SSL_get_error)(const void *ssl, int returned);
    long (*SSL_get_verify_result)(const void *ssl);
    void *(*SSL_get1_peer_certificate)(const void *ssl);
    int (*X509_get_signature_info)(void *cert, int *hash, int *key, int *bits, uint32_t *flags);
    int (*X509_digest)(const void *cert, const void *hash, unsigned char *out, unsigned *len);
    const char *(*OBJ_nid2sn)(int nid);
    const void *(*EVP_get_digestbyname)(const char *name);
    void (*ERR_clear_error)(void);
    unsigned long (*ERR_get_error)(void);
    const char *(*ERR_reason_error_string)(unsigned long e);
    const char *(*X509_verify_cert_error_string)(long result);
    void (*X509_free)(void *cert);
    int (*X509_check_host)(void *cert, const char *name, size_t len, unsigned flags, char **which);
    int (*X509_check_ip_asc)(void *cert, const char *address, unsigned flags);
    void *(*X509_get_ext_d2i)(const void *cert, int nid, int *critical, int *at);
    void (*GENERAL_NAMES_free)(void *names);
    int (*OPENSSL_sk_num)(const void *list);
    void *(*OPENSSL_sk_value)(const void *list, int at);
    void *(*BIO_meth_new)(int type, const char *name);
    int (*BIO_meth_set_write)(void *method, int (*f)(void *, const char *, int));
    int (*BIO_meth_set_read)(void *method, int (*f)(void *, char *, int));
    int (*BIO_meth_set_ctrl)(void *method, long (*f)(void *, int, long, void *));
    void *(*BIO_new)(const void *method);
    void (*BIO_set_data)(void *bio, void *data), *(*BIO_get_data)(void *bio);
    void (*BIO_set_init)(void *bio, int init), (*BIO_set_flags)(void *bio, int flags), (*BIO_clear_flags)(void *bio, int flags);
} o;

/* From OpenSSL's headers. They're part of what programs are compiled with, so they stay as they are. */
enum { CTRL_MODE = 33, CTRL_READ_AHEAD = 41, CTRL_HOST_NAME = 55, CTRL_MIN_VERSION = 123, TLS_1_2 = 0x0303 };
enum { MODE_PARTIAL_WRITE = 1, MODE_MOVING_BUFFER = 2, VERIFY_PEER = 1 };
enum { E_SSL = 1, E_WANT_READ = 2, E_WANT_WRITE = 3, E_SYSCALL = 5, E_ZERO_RETURN = 6, UNEXPECTED_EOF = 294 };
enum { BIO_READS = 1, BIO_WRITES = 2, BIO_RETRY = 8, BIO_ANY = 15, BIO_FLUSH = 11, BIO_CUSTOM = 0x0400 | 127 };
enum { NO_WILDCARDS = 2, NO_PARTIAL_WILDCARDS = 4, ALWAYS_THE_SUBJECT = 1, SUBJECT_ALT_NAME = 85, NAME_IS_IP = 7, MD5 = 4, SHA1 = 64 };

struct ObTls {
    void *ssl;
    int fd, full, checks, open;
    int closed; /* the socket has ended: 0, or -1, or why, as in errno */
    char host[];
};

static char why[600];
const char *ob_tls_why(size_t *len) { return *len = strlen(why), why; }

/* ---------- The socket: OpenSSL's own way to use one could end the server with SIGPIPE ---------- */

static void *socket_method;

static int took(ObTls *t, void *bio, ssize_t n, int flag) {
    if (n > 0) return (int)n;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) o.BIO_set_flags(bio, flag | BIO_RETRY);
    else t->closed = n ? errno : -1;
    return -1;
}
static int socket_write(void *bio, const char *from, int n) {
    ObTls *t = o.BIO_get_data(bio);
    o.BIO_clear_flags(bio, BIO_ANY);
    return took(t, bio, send(t->fd, from, n, MSG_NOSIGNAL), BIO_WRITES);
}
static int socket_read(void *bio, char *to, int n) {
    ObTls *t = o.BIO_get_data(bio);
    o.BIO_clear_flags(bio, BIO_ANY);
    return took(t, bio, recv(t->fd, to, n, 0), BIO_READS);
}
static long socket_ctrl(void *bio, int what, long n, void *p) { return (void)bio, (void)n, (void)p, what == BIO_FLUSH; }

/* ---------- OpenSSL, and whom to trust ---------- */

int ob_tls_there(void) {
    static const char *const names[] = {
        "TLS_client_method", "SSL_CTX_new", "SSL_CTX_free", "SSL_CTX_ctrl", "SSL_CTX_load_verify_locations", "SSL_CTX_set_default_verify_paths",
        "SSL_new", "SSL_free", "SSL_ctrl", "SSL_set_verify", "SSL_set_bio", "SSL_connect", "SSL_shutdown", "SSL_read", "SSL_write", "SSL_get_error",
        "SSL_get_verify_result", "SSL_get1_peer_certificate", "X509_get_signature_info", "X509_digest", "OBJ_nid2sn", "EVP_get_digestbyname", "ERR_clear_error", "ERR_get_error", "ERR_reason_error_string",
        "X509_verify_cert_error_string", "X509_free", "X509_check_host", "X509_check_ip_asc", "X509_get_ext_d2i", "GENERAL_NAMES_free",
        "OPENSSL_sk_num", "OPENSSL_sk_value", "BIO_meth_new", "BIO_meth_set_write", "BIO_meth_set_read", "BIO_meth_set_ctrl", "BIO_new",
        "BIO_set_data", "BIO_get_data", "BIO_set_init", "BIO_set_flags", "BIO_clear_flags",
    };
    _Static_assert(sizeof o == sizeof names, "one name for each function");
    static int state; /* 1, it's there; -1, it isn't */
    if (!state) {
        /* Of libcrypto, which comes with it, dlsym finds the names here too. */
        void *lib = dlopen("libssl.so.3", RTLD_NOW);
        state = lib ? 1 : -1;
        for (size_t i = 0; lib && i < sizeof names / sizeof *names; i++)
            if (!(((void **)&o)[i] = dlsym(lib, names[i]))) state = -1;
        if (state > 0 && (socket_method = o.BIO_meth_new(BIO_CUSTOM, "onebase"))) {
            o.BIO_meth_set_write(socket_method, socket_write);
            o.BIO_meth_set_read(socket_method, socket_read);
            o.BIO_meth_set_ctrl(socket_method, socket_ctrl);
        } else state = -1;
    }
    if (state < 0) snprintf(why, sizeof why, "encryption needs the library libssl.so.3 on this server (libssl3 in Debian, Ubuntu and Alpine)");
    return state > 0;
}

/* Where libpq looks for files nobody named. Returns whether there's such a place. */
static int at_home(char *path, size_t room, const char *name) {
    const char *home = getenv("HOME");
    struct passwd p, *found = NULL;
    char text[4096];
    if ((!home || !*home) && !getpwuid_r(geteuid(), &p, text, sizeof text, &found) && found) home = found->pw_dir;
    return home && *home && snprintf(path, room, "%s/.postgresql/%s", home, name) < (int)room;
}

/* Whether there are files that libpq would use without being told, and this can't: a certificate of one's own, and a list of
   those that no longer count. */
int ob_tls_files(void) {
    static const char *const names[] = {"postgresql.crt", "root.crl"};
    char path[1024];
    struct stat s;
    for (int i = 0; i < 2; i++)
        if (at_home(path, sizeof path, names[i]) && (!stat(path, &s) || (errno != ENOENT && errno != ENOTDIR))) return 1;
    return 0;
}

static const char *reason(void) {
    unsigned long e = o.ERR_get_error();
    const char *text = e ? o.ERR_reason_error_string(e) : NULL;
    return text ? text : "unknown error";
}

/* What connections have in common. `checks`: whether servers have to show a certificate from somebody who is trusted. */
static void *make_context(int mode, const char *root, int *checks) {
    static int told;
    char path[1024];
    struct stat s;
    o.ERR_clear_error();
    void *ctx = o.SSL_CTX_new(o.TLS_client_method());
    if (!ctx || !o.SSL_CTX_ctrl(ctx, CTRL_MIN_VERSION, TLS_1_2, NULL)) {
        snprintf(why, sizeof why, "OpenSSL can't be used: %s", reason());
        if (ctx) o.SSL_CTX_free(ctx);
        return NULL;
    }
    o.SSL_CTX_ctrl(ctx, CTRL_MODE, MODE_PARTIAL_WRITE | MODE_MOVING_BUFFER, NULL);
    o.SSL_CTX_ctrl(ctx, CTRL_READ_AHEAD, 1, NULL); /* one read for a message, not two */
    *checks = 1;
    int named = *root != 0;
    if (!strcmp(root, "system")) {
        if (o.SSL_CTX_set_default_verify_paths(ctx) == 1) return ctx;
        snprintf(why, sizeof why, "the system's root certificates can't be used: %s", reason());
    } else {
        int found = named ? snprintf(path, sizeof path, "%s", root) < (int)sizeof path : at_home(path, sizeof path, "root.crt");
        if (found && !stat(path, &s)) {
            if (o.SSL_CTX_load_verify_locations(ctx, path, NULL) == 1) return ctx;
            snprintf(why, sizeof why, "the root certificates in %.300s can't be used: %s", path, reason());
        } else if (mode) {
            snprintf(why, sizeof why, "there are no root certificates in %.300s to check the server's with. Say where they are with sslrootcert, which can be \"system\"", found ? path : "~/.postgresql/root.crt");
        } else {
            /* Without them, libpq doesn't check. If somebody named them, that may surprise. */
            if (named && !told) fprintf(stderr, "Postgres: there is no %.300s, so nobody checks whether the server's certificate is right. sslmode=verify-full would insist on it.\n", path);
            told |= named;
            *checks = 0;
            return ctx;
        }
    }
    o.SSL_CTX_free(ctx);
    return NULL;
}

/* ---------- One connection ---------- */

/* Starts to encrypt what goes over a socket. NULL: that's not possible, and ob_tls_why says why. */
ObTls *ob_tls_start(int fd, const char *host, int mode, const char *root) {
    /* There's one database, so one of these will do. Reading the certificates can take longer than all the rest, but they may be
       replaced while the server runs. */
    static void *ctx;
    static time_t made;
    static int checks;
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (!ob_tls_there()) return NULL;
    if (ctx && now.tv_sec - made >= 60) o.SSL_CTX_free(ctx), ctx = NULL; /* connections that use it keep it */
    if (!ctx) {
        if (!(ctx = make_context(mode, root, &checks))) return NULL;
        made = now.tv_sec;
    }

    size_t n = strlen(host) + 1;
    ObTls *t = calloc(1, sizeof *t + n);
    if (!t) abort();
    t->fd = fd, t->full = mode == OB_TLS_FULL, t->checks = checks;
    memcpy(t->host, host, n);
    o.ERR_clear_error();
    void *bio = o.BIO_new(socket_method);
    if (!(t->ssl = o.SSL_new(ctx)) || !bio) abort();
    o.BIO_set_data(bio, t), o.BIO_set_init(bio, 1);
    o.SSL_set_bio(t->ssl, bio, bio);
    if (checks) o.SSL_set_verify(t->ssl, VERIFY_PEER, NULL);
    /* An address isn't a name, says RFC 6066. */
    int address = strspn(host, "0123456789.") == n - 1 || strchr(host, ':');
    if (!address && o.SSL_ctrl(t->ssl, CTRL_HOST_NAME, 0, (void *)host) != 1) {
        snprintf(why, sizeof why, "the host's name can't be sent: %s", reason());
        o.SSL_free(t->ssl), free(t);
        return NULL;
    }
    return t;
}

/* Whether a certificate is for this host. For an address libpq also takes its text as a name, unless the certificate has
   addresses. */
static int is_for(void *cert, const char *host) {
    unsigned char ip[16];
    if (inet_pton(AF_INET, host, ip) != 1 && inet_pton(AF_INET6, host, ip) != 1) return o.X509_check_host(cert, host, 0, NO_PARTIAL_WILDCARDS, NULL) == 1;
    if (o.X509_check_ip_asc(cert, host, 0) == 1) return 1;
    int addresses = 0;
    void *names = o.X509_get_ext_d2i(cert, SUBJECT_ALT_NAME, NULL, NULL);
    for (int i = 0; names && i < o.OPENSSL_sk_num(names); i++) addresses |= *(int *)o.OPENSSL_sk_value(names, i) == NAME_IS_IP;
    if (names) o.GENERAL_NAMES_free(names);
    return !addresses && o.X509_check_host(cert, host, 0, NO_WILDCARDS | ALWAYS_THE_SUBJECT, NULL) == 1;
}

/* What a call that didn't succeed means. */
static int state_of(ObTls *t, int returned) {
    int e = o.SSL_get_error(t->ssl, returned);
    if (e == E_WANT_READ) return OB_TLS_READS;
    if (e == E_WANT_WRITE) return OB_TLS_WRITES;
    if (e == E_ZERO_RETURN) return OB_TLS_CLOSED;
    unsigned long code = o.ERR_get_error();
    if (e == E_SYSCALL || (code & 0x7fffff) == UNEXPECTED_EOF) {
        if (t->closed <= 0) return OB_TLS_CLOSED;
        snprintf(why, sizeof why, "%s", strerror(t->closed));
        return OB_TLS_FAILED;
    }
    const char *text = code ? o.ERR_reason_error_string(code) : NULL;
    snprintf(why, sizeof why, "encryption failed: %s", text ? text : "unknown error");
    return OB_TLS_FAILED;
}

/* Goes on with the handshake. OB_TLS_FINE: it's done, and the server is who it should be. */
int ob_tls_shake(ObTls *t) {
    o.ERR_clear_error();
    int r = o.SSL_connect(t->ssl);
    long trust = t->checks ? o.SSL_get_verify_result(t->ssl) : 0;
    if (r != 1) {
        int state = state_of(t, r);
        if (state == OB_TLS_CLOSED) snprintf(why, sizeof why, "the server closed it while they agreed on how to encrypt");
        else if (state == OB_TLS_FAILED && trust) snprintf(why, sizeof why, "the server's certificate can't be trusted: %s", o.X509_verify_cert_error_string(trust));
        return state == OB_TLS_CLOSED ? OB_TLS_FAILED : state;
    }
    void *cert = o.SSL_get1_peer_certificate(t->ssl);
    int fine = cert && !trust && (!t->full || (t->checks && is_for(cert, t->host)));
    if (!cert) snprintf(why, sizeof why, "the server has no certificate");
    else if (trust) snprintf(why, sizeof why, "the server's certificate can't be trusted: %s", o.X509_verify_cert_error_string(trust));
    else if (!fine) snprintf(why, sizeof why, "the server's certificate isn't for \"%.300s\"", t->host);
    if (cert) o.X509_free(cert);
    return t->open = fine, fine ? OB_TLS_FINE : OB_TLS_FAILED;
}

/* What ties the password to this connection (tls-server-end-point, RFC 5929): the hash of the server's certificate, made as the
   one under its signature, but not with MD5 or SHA-1. NULL: there's no such hash, as with Ed25519. libpq gives up then too. */
const char *ob_tls_binding(ObTls *t, size_t *len) {
    static unsigned char hash[64];
    unsigned n = 0;
    int nid = 0;
    o.ERR_clear_error();
    void *cert = o.SSL_get1_peer_certificate(t->ssl);
    int known = cert && o.X509_get_signature_info(cert, &nid, NULL, NULL, NULL) == 1 && nid;
    const void *how = known ? o.EVP_get_digestbyname(nid == MD5 || nid == SHA1 ? "SHA256" : o.OBJ_nid2sn(nid)) : NULL;
    int fine = how && o.X509_digest(cert, how, hash, &n) == 1;
    if (cert) o.X509_free(cert);
    o.ERR_clear_error();
    *len = n;
    return fine ? (const char *)hash : NULL;
}

/* Takes what has arrived, and returns how much. It stays in ob_tls_text() until the next call. `state`: OB_TLS_FINE if there
   may be more. Otherwise the poller knows when to go on: OpenSSL holds nothing back that's complete. */
static char arrived[1 << 16];
const char *ob_tls_text(void) { return arrived; }
size_t ob_tls_read(ObTls *t, int *state) {
    size_t n = 0;
    *state = OB_TLS_FINE;
    o.ERR_clear_error();
    while (n < sizeof arrived) {
        int r = o.SSL_read(t->ssl, arrived + n, (int)(sizeof arrived - n));
        if (r <= 0) {
            *state = state_of(t, r);
            break;
        }
        n += r;
    }
    return n;
}

/* Returns how much was sent. The next call has to go on from there, with at least as much. */
size_t ob_tls_write(ObTls *t, const char *from, size_t len, int *state) {
    size_t n = 0;
    *state = OB_TLS_FINE;
    o.ERR_clear_error();
    while (n < len) {
        int r = o.SSL_write(t->ssl, from + n, len - n > 1 << 30 ? 1 << 30 : (int)(len - n));
        if (r <= 0) {
            *state = state_of(t, r);
            break;
        }
        n += r;
    }
    return n;
}

/* Says goodbye if it can, without waiting. The socket stays open. */
void ob_tls_end(ObTls *t) {
    o.ERR_clear_error();
    if (t->open && !t->closed) o.SSL_shutdown(t->ssl);
    o.ERR_clear_error();
    o.SSL_free(t->ssl);
    free(t);
}

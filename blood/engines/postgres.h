/* Connections to Postgres: see postgres.c. */
#pragma once
#include <stddef.h>
#include <stdint.h>

void ob_pg_use(void);
int ob_pg_open(int64_t id);
int ob_pg_borrow(int64_t id, int most);
void ob_pg_give(int64_t owner, int conn);
void ob_pg_renew(void);
void ob_pg_share(int64_t owner, int of);
void ob_pg_leave(int64_t owner);
int ob_pg_query(int64_t id, int conn, const char *sql, int kept, int seconds, int count, const char **values);
void ob_pg_forget(int conn, const char *sql);
void ob_pg_notified(int64_t id, int conn);
void ob_pg_close(int conn);
void ob_pg_ring(int64_t owner);
int ob_pg_now(const char *sql, char **answer);

/* For postgres.blood. */
int ob_pg_bell(void);
const char *ob_pg_take(size_t *len);
void ob_pg_say(int64_t id, int fine, const char *text, size_t len);
void ob_pg_tune(int fd, int alive, int idle, int interval, int count, int patience);
int ob_pg_local(const char *path);
const char *ob_pg_error(int number, size_t *len);
const char *ob_pg_self(int what, size_t *len);
const char *ob_pg_prepared(const char *password, size_t *len);
void ob_pg_stop(void);
int64_t ob_pg_alone(void);
int ob_pg_leave_to(int64_t owner);
int ob_pg_drives(int64_t owner, int asked_some);
void ob_pg_take_back(void);
void ob_pg_park(void);

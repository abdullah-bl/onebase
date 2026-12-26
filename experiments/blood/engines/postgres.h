/* Connections to Postgres: see postgres.c. */
#pragma once
#include <stdint.h>

void ob_pg_use(const char *url);
int ob_pg_open(int64_t id);
void ob_pg_query(int64_t id, int conn, const char *sql, int name, int fresh, int seconds, int count, const char **values);
void ob_pg_notified(int64_t id, int conn);
void ob_pg_close(int conn);
int ob_pg_now(const char *sql, char **answer);

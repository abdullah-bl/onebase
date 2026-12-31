---
title: Databases
description: SQLite, Postgres, MySQL or Turso — and running several instances against one database.
---

# Databases

Pick a database with `--db`. Your functions don't change.

| | `--db` | Instances | Notes |
|---|---|---|---|
| **SQLite** | a path (default `<data>/db.sqlite`) | one | Fastest: reads take microseconds. The default. |
| **Postgres** | `postgres://user:pass@host:5432/db` | many | Live queries are shared through `LISTEN/NOTIFY`. Works with Neon, Supabase, RDS, … |
| **MySQL** | `mysql://user:pass@host:3306/db` | many | MySQL 8.0.21 or later. Schema indexes aren't used (see below). Not MariaDB. |
| **Turso / libSQL** | `libsql://my-db.turso.io` | many | Token from `$TURSO_AUTH_TOKEN` or `?authToken=`. Also works with self-hosted `sqld`. |

Postgres and MySQL support are built into Bun, and the libSQL client is pure JavaScript, so all four work from the same single binary.

## SQLite

The default needs no setup. onebase uses WAL mode with a separate reader connection, so queries never wait for writes. What was written is moved from the write-ahead log (`db.sqlite-wal`) into the database file on a thread of its own, so requests don't wait for the disk either. Back it up to S3 with `--backup` (see [Backups](./backups.md)).

The server gives space left by deleted documents back to the filesystem by itself; a database made by an older version needs one [`onebase vacuum`](./cli.md#vacuum) first.

SQLite can only be used by one server process. When you need more than one, switch to Postgres, MySQL or Turso.

## Postgres

```bash
onebase serve --db postgres://onebase:secret@db.internal:5432/app
```

- **Tables:** onebase creates its tables on first start: `documents` (with `jsonb`) plus a few system tables.
- **Indexes:** each schema index becomes a `jsonb` expression index, and Postgres's planner uses it for both `withIndex` and `.filter()`.
- **Isolation:** queries run in `REPEATABLE READ` read-only transactions, mutations in `SERIALIZABLE`.
- **Schema changes:** a deploy or a start with a new schema checks the documents and builds new indexes first, while every instance goes on reading and writing. When the deploy reports success, they're complete. An index has to wait for transactions that were open before it. If one stays open for more than 30 seconds, such as a running `pg_dump`, the log says so and the index is created the short way: writes wait until it's built. Postgres before 14.4 always does that.

## MySQL

```bash
onebase serve --db mysql://onebase:secret@db.internal:3306/app
```

- **Tables:** `documents` (with a `JSON` column) plus the system tables, created on first start.
- **Indexes:** MySQL can't index a JSON value, so schema indexes are recorded but not built. `withIndex` and `.filter()` give the same results as on the other databases, but each query reads the table's documents and sorts them. Fine for small and medium tables; use Postgres when tables get large. That makes MySQL a fit for small tables only; for anything larger use Postgres. Reading in creation order (without `withIndex`) is the exception: each page starts at its cursor, however large the table.
- **Search:** each search index is a `FULLTEXT` side table. MySQL skips words shorter than 3 characters and [stopwords](https://dev.mysql.com/doc/refman/8.4/en/fulltext-stopwords.html) like "the".
- **Isolation:** queries run in `REPEATABLE READ` read-only snapshots, mutations in `SERIALIZABLE`. Deadlocks are retried automatically.
- **Live queries** across instances use a small commit log that each instance polls every 200 ms, as with Turso.
- **Connecting:** with MySQL 8's default `caching_sha2_password` and no TLS, add `?allowPublicKeyRetrieval=true` to the URL, or connect over TLS.

**MariaDB isn't supported.** Its `JSON` type is plain text, so it compares and sorts document fields as strings (`"10" < "9"`). onebase stops at startup with an explanation rather than return wrong results.

## Turso / libSQL

```bash
export TURSO_AUTH_TOKEN=...
onebase serve --db libsql://my-app-myorg.turso.io
```

The schema and indexes are the same as with local SQLite. Each `ctx.db` call is a round trip to Turso, so put your server in the same region as the database.

## Running several instances

With Postgres, MySQL or Turso you can run as many onebase processes as you like behind a load balancer:

```bash
onebase serve --db $DATABASE_URL --files s3://bucket/files --port 8090   # machine A
onebase serve --db $DATABASE_URL --files s3://bucket/files --port 8090   # machine B
```

What onebase guarantees:

- **Live queries everywhere.** A commit on any instance updates subscribers on all of them: through `NOTIFY` on Postgres, and through a small commit log on MySQL and Turso that each instance polls every 200 ms.
- **Scheduled jobs survive an instance.** The instance running a job renews its claim every 30 seconds. If it goes away, the claim runs out after two and a half minutes and another instance runs the job again.
- **Writes on Postgres.** Each instance runs one mutation at a time, in the order they came. The ones that are waiting are saved together, up to 64 in one transaction, so a database that is far away or slow to save holds up many writes about as long as one. One that fails is undone alone. They're answered once all of them are saved. One that takes longer than a quarter of a second is taken out and runs again on its own, so the quick ones before it don't wait for it. If the connection is lost while saving, onebase asks Postgres whether the transaction was saved, and only answers with an error when that can't be told.
- **Many instances changing the same documents.** On Postgres, mutations that conflict with another instance's are tried again at once, and the instances then take turns for a while, so busy documents make writes slower but rarely make them fail (after 20 tries). Writes on every instance may wait a quarter of a second for a long mutation on one of them. While an instance with an older onebase is writing to the same database, as during a rolling update, and for a minute after, every mutation gets a transaction of its own.
- **`ONEBASE_WRITE_CONCURRENCY`** (Postgres only) lets an instance run several mutations side by side, each in a transaction of its own. Each of those saves on its own, and Postgres saves transactions that notify other instances one after another. In our test with 64 clients and `8`, inserts were about seven times slower than with the default. From a database 5 ms away, mutations that get a document by an id in their arguments were more than five times slower too (they load it ahead, see below), and those that look one up with a query first almost three times as fast. On documents that many mutations change, they conflict and run again. Raise `ONEBASE_DB_POOL` (default 10) with it, since reads and live queries share the pool.
- **`ONEBASE_READ_AHEAD=off`** (Postgres only) turns off loading documents ahead. Normally, when a mutation has loaded documents by an id in its arguments, like `ctx.db.get(args.id)`, onebase asks for those of the next calls before they run, all of a transaction's in one trip. It also loads the next 64 together when a mutation goes through what a query found one by one, as in `for (const task of tasks) await ctx.db.patch(task._id, …)`, and doesn't load a document again that a query looking for a few of them has just found. And when a query asks for several things one after the other, like a membership and then a channel's messages, onebase remembers which, and sends what it asked the last times, with the arguments of this call, together with the first one. It remembers the questions, not the answers: each run reads everything from the database itself, and what a function doesn't ask for is thrown away. Lists over 200 documents and slow statements aren't sent early. Results are the same either way.
- **`ONEBASE_SHARED_WRITES=off`** (Postgres only) gives every mutation a transaction of its own, one after another. That's slower, and only there in case shared transactions cause you trouble. Set it on every instance: they all write that way while one of them does.
- **No lost updates.** Mutations are serializable. When two instances conflict, one of them is retried automatically. This is why side effects belong in actions, not mutations.
- **Each job runs once.** Each scheduled job and cron run is claimed by exactly one instance.

Use `--files s3://…` when you run several instances, so they all see the same files. Sticky sessions aren't required.

## How data is stored

Every document is one row: `documents(id, tbl, ct, doc)`. The document is JSON (SQLite, MySQL) or `jsonb` (Postgres), `ct` is the creation time, and `tbl` is the table name. Schema indexes are partial expression indexes per table (not on MySQL). Ids carry a 4-character tag for their table. See [How it works](./how-it-works.md).

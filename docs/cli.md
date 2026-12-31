---
title: CLI
description: Every onebase command and flag.
---

# CLI

```
onebase <command> [flags]
```

| Command | |
|---|---|
| `serve` | Run the server |
| `dev` | Run the server, regenerate `_generated/` and restart when files change; full error messages and index warnings. A restart lets running mutations finish, but gives actions only 250 ms: the client gets an error, and a scheduled one runs again |
| `codegen` | Write `onebase/_generated/` (`api.ts`, `server.ts`, `dataModel.ts`) |
| `doctor` | Check the schema, functions, crons and imports for common mistakes; exits 1 on errors |
| `deploy` | Push functions (and `public/`) to a running server with no restart; `--dry-run` checks only, `--rollback` goes back one (see [Deployment](./deployment.md#onebase-deploy)) |
| `env` | Set, list and remove a running server's environment variables without a redeploy, like `npx convex env` (see [env](#env)) |
| `upgrade` | Replace this binary with the latest release, or `upgrade 0.3.0`, after checking it (see [Upgrading onebase](./deployment.md#upgrading-onebase)); `--check` only looks |
| `build` | Compile functions and frontend into one executable |
| `backup` | Take one SQLite snapshot to `--backup` now |
| `backups` | List snapshots in `--backup` |
| `restore` | Restore the newest snapshot (or `--at`) into `--data` |
| `vacuum` | Shrink the SQLite file to the data it holds; stop the server first (see [vacuum](#vacuum)) |
| `version` | Print the version |

## Flags

Each flag can also be set with an environment variable, which can come from a [.env file](./deployment.md#env-files).

| Flag | Default | |
|---|---|---|
| `--dir <path>` | `./onebase` / `$ONEBASE_DIR` | Functions folder. A Convex project's `./convex` folder is used if there's no `./onebase`. |
| `--data <path>` | `./onebase_data` / `$ONEBASE_DATA` | Data folder (SQLite database and local files) |
| `--public <path>` | `./public` if present / `$ONEBASE_PUBLIC` | Static frontend; unknown paths fall back to `index.html`. `deploy` ships it. |
| `--port <n>` | `8090` / `$PORT` | |
| `--host <addr>` | `0.0.0.0` / `$ONEBASE_HOST` | |
| `--url <url>` | `http://localhost:<port>` / `$ONEBASE_URL` | Public URL, used in file URLs. For `deploy` and `env`: the server to call (`$ONEBASE_DEPLOY_URL`). |
| `--db <url>` | `<data>/db.sqlite` / `$ONEBASE_DB` / `$DATABASE_URL` | SQLite path, `postgres://…`, `mysql://…`, or `libsql://…` / `https://…` |
| `--files <s3url>` | local `<data>/files` / `$ONEBASE_FILES` | `s3://bucket/prefix` |
| `--backup <s3url>` | / `$ONEBASE_BACKUP` | `s3://bucket/prefix` |
| `--backup-every <d>` | `1h` / `$ONEBASE_BACKUP_EVERY` | `30m`, `6h`, `1d`, … |
| `--backup-keep <n>` | `24` / `$ONEBASE_BACKUP_KEEP` | Newest snapshots to keep |
| `--backup-keep-daily <n>` | `7` / `$ONEBASE_BACKUP_KEEP_DAILY` | Also keep the newest snapshot of each of the last n days |
| `--at <time>` | newest | `restore`: pick a snapshot |
| `--force` | | `restore`: overwrite an existing database |
| `--cors <origins>` | any, but sign-in only from your site and `localhost` / `$ONEBASE_CORS` | Browser origins allowed to call the API, comma-separated; `*` allows any origin for sign-in too |
| `--rate-limit <r>` | off / `$ONEBASE_RATE_LIMIT` | Per-IP limit on calls, subscriptions and uploads, e.g. `100/10s`, `600/m` |
| `--max-upload <size>` | `1gb` / `$ONEBASE_MAX_UPLOAD` | Largest upload (and any request body), e.g. `512mb`, `2gb`. Larger ones get HTTP 413 with a JSON error |
| `--trust-proxy` | off / `$ONEBASE_TRUST_PROXY=1` | Take the client IP from `X-Forwarded-For`: the entry the proxy appended (the rightmost), not the client-written leftmost one |
| `--proxy-hops <n>` | `1` / `$ONEBASE_TRUST_PROXY=<n>` | With `--trust-proxy`: how many proxies in front append to `X-Forwarded-For` (e.g. `2` for a CDN plus a load balancer). The client is the n-th entry from the right |
| `--admin-host <host>` | any host / `$ONEBASE_ADMIN_HOST` | Serve the dashboard and admin API only on this host name |
| `--no-dashboard` | dashboard on / `$ONEBASE_DASHBOARD=off` | Don't serve the dashboard or admin API at `/_admin` (this also turns off deploys) |
| `--blood` | off | `serve` and `dev`: run on the [Blood server](./blood.md), a preview for Linux. It needs the program `onebase_blood` next to `onebase`, in `$PATH` or at `$ONEBASE_BLOOD` |
| `--no-deploy` | deploys on / `$ONEBASE_DEPLOY=off` | Refuse `onebase deploy` and run the local code instead of what was pushed |
| `--no-update-check` | on in the binary / `$ONEBASE_UPDATE_CHECK=off` | Don't ask GitHub once a day whether a newer onebase is out, for the dashboard's [update notice](./deployment.md#upgrading-onebase). `onebase dev` and source checkouts never check |
| `--check` | | `upgrade`: only say whether a newer release exists |
| `--no-verify` | | `upgrade`: don't check the release's signed build attestation |
| `--dry-run` | | `deploy`: check the code against the server's data without changing anything |
| `--rollback` | | `deploy`: go back to the previous deployment |
| `--env-file <path>` | `.env` files for the command | Read only this file; repeat for several |
| `--from-file <path>` | | `env set`: set every `NAME=value` in this file |
| `--out <file>` | `./app` | `build`: output file |
| `--target <t>` | current platform | `build`: `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-arm64`, `bun-darwin-x64`, `bun-windows-x64` |

## Environment variables

| | |
|---|---|
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, `S3_REGION` | S3 credentials for `--files` and `--backup` (`AWS_*` equivalents also work) |
| `ONEBASE_FILE_LINK_HOURS` | With files in S3, for how many hours everyone gets the same link to a file, so that browsers find it in their cache (default `12`, at most `167`; `0` for a new link each time). A link works for up to an hour longer than that. See [Links to the bucket](./file-storage.md#links-to-the-bucket). |
| `TURSO_AUTH_TOKEN` / `LIBSQL_AUTH_TOKEN` | Token for `--db libsql://…` |
| `ONEBASE_ADMIN_KEY` | Dashboard and deploy key (default: generated into `<data>/admin.key`) |
| `ONEBASE_DEPLOY_URL`, `ONEBASE_DEPLOY_KEY` | `deploy` and `env`: the server, and its admin key. Keep them in `.env.local`. |
| `ONEBASE_QUERY_TIMEOUT`, `ONEBASE_MUTATION_TIMEOUT`, `ONEBASE_ACTION_TIMEOUT` | How long a call may run (default `10s`, `10s`, `10m`; `off` for no limit). See [Time limits](./functions.md#time-limits). |
| `ONEBASE_WATCHDOG` | How long the server's main thread may be stuck before the process stops itself for its supervisor to restart (default `30s`; `off` to disable). See [Time limits](./functions.md#time-limits) |
| `ONEBASE_MAX_READS`, `ONEBASE_MAX_WRITES`, `ONEBASE_MAX_WRITE_MB`, `ONEBASE_MAX_DOCUMENT_MB` | How much one query or mutation may read and write (default `256000`, `128000`, `128`, `16`; `off` for no limit). See [Read and write limits](./functions.md#read-and-write-limits). |
| `ONEBASE_QUERY_CACHE_MB` | Memory for repeated query results on SQLite (default `64`; `0` to run every read). See [Repeated reads](./functions.md#repeated-reads). |
| `ONEBASE_LIVE_DELTAS` | `off` to always send a live query's whole result after a change or a reconnect, never just what is different in a large one (default: on). See [Deltas](./client-protocol.md#deltas-optional). |
| `ONEBASE_SQLITE_MMAP_MB` | How much of the SQLite file each connection reads through memory-mapping (default `256`, or an eighth of the server's memory when that's 768 MB or less, such as `64` with 512 MB; `0` to turn it off). Mapped pages live in the OS file cache, so they survive commits that empty SQLite's own small page cache. A disk I/O error under a mapping stops the process instead of failing one call: set `0` for a database on a network filesystem. |
| `ONEBASE_DISK_RESERVE_MB` | On SQLite and local file storage, how much of the disk is kept free (default: `64`, or a tenth of a disk smaller than 640 MB; `0` to use all of it). See [Small servers](./deployment.md#small-servers). |
| `ONEBASE_MEMORY_GUARD` | `off` to accept connections, keep slow clients and send them every result however little memory is left (default: on wherever a container or service has a memory limit). See [Small servers](./deployment.md#small-servers). |
| `ONEBASE_VECTOR_MEMORY_MB` | Memory for SQLite's vector indexes (default `2048`, less on a server with under about 2 GB; `0` to search them in the file). See [Vector search](./vector-search.md#memory-and-threads-on-sqlite). |
| `ONEBASE_ACTION_WORKERS` | Worker threads for actions (default: one per CPU core, up to 8; `0` runs actions on the main thread). See [Worker threads](./functions.md#worker-threads). |
| `BUN_CONFIG_MAX_HTTP_REQUESTS` | How many HTTP requests the server sends at a time, from all actions together (Bun's default is `256`; the Docker image sets `1024`). It has to be in the process's own environment: in a `.env` file it does nothing for the binary. See [Calls to slow services](./deployment.md#calls-to-slow-services). |
| `ONEBASE_QUERY_WORKERS` | Worker threads for queries, on SQLite: they run [slow queries](./functions.md#slow-queries-on-worker-threads), and re-run live ones once a write affects enough of them to keep the main thread busy (default: up to `2`, by the machine's cores; `0` keeps every query on the main thread). See [Live queries on worker threads](./functions.md#live-queries-on-worker-threads). |
| `ONEBASE_SLOW_QUERY_MS` | A query whose runs take this many milliseconds runs on a query worker from then on (default `2`; `0` for never). See [Slow queries on worker threads](./functions.md#slow-queries-on-worker-threads). |
| `ONEBASE_INDEX_CHOICE_MS` | On SQLite, how many milliseconds a query with several indexes to choose from may take before onebase looks for a shorter way than the one SQLite's planner took (default `1`; `off` never looks). See [How it works](./how-it-works.md#storage). |
| `ONEBASE_VECTOR_WORKERS` | Threads for searching SQLite's vector indexes (default: up to 8, one less than the CPU cores; `0` for the main thread only) |

## env

Your app's environment variables on a running server, stored in its database and applied without a redeploy:

```bash
onebase env set OPENAI_API_KEY sk-…          # also OPENAI_API_KEY=sk-…
cat key.txt | onebase env set OPENAI_API_KEY # no value: read from stdin
onebase env set --from-file .env.production  # every NAME=value in the file
onebase env list                             # NAME=value, one per line
onebase env get OPENAI_API_KEY
onebase env remove OPENAI_API_KEY            # also rm, unset; several names at once
```

A variable in the server's own environment wins over a stored one, and the command warns when that happens. See [Environment variables on a running server](./deployment.md#environment-variables-on-a-running-server).

## doctor

```
✗ error posts.ts:2: Imports from the convex package instead of onebase.
         fix: Use "./_generated/server" for query/mutation/action and "onebase/values" for v.
✗ error schema.ts › posts.index("by_athor"): Field "athor" doesn't exist on "posts".
         fix: Known fields: title, author
⚠ warn  posts.ts › add: mutation has no args validator, so any input is accepted.
         fix: Add args: { ... } (use args: {} if it takes none).
```

`doctor` checks:
- files that fail to load
- index fields that don't exist, and duplicate or reserved index names
- `v.id()` pointing at missing tables
- functions without `args`
- crons that call missing functions
- imports from `convex/*`
- `"use node"`
- `.filter(doc => doc.x === …)` mistakes
- stale `_generated/` files
- a SQLite database (`--db`, or `<data>/db.sqlite`) where deleted documents left a lot of free space

## vacuum

SQLite doesn't shrink its file when documents are deleted: it keeps the free pages and reuses them for new writes. A database created by this version of onebase gives them back by itself. Every 5 minutes, once free pages are at least 64 MB and a quarter of the file, the server frees up to 256 MB, in small slices so writes keep going. The same pass cuts the WAL file back to nothing. Databases created by older versions can't do this until they've been vacuumed once:

```
onebase vacuum --data ./onebase_data
```

`vacuum` rewrites the whole file, so it needs about as much free disk as the data takes up. Writes wait while it runs, so stop the server first. `onebase doctor` tells you when it's worth running.

It also moves a database made by an older version to the current layout for documents, which makes scans and writes faster and the file smaller, especially with documents of about 1 KB or more. That first run copies every document, so it can need about three times the database's size in free disk. If it fails, the database stays as it was. Older databases keep working without it.

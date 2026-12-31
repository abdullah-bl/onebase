---
title: Deployment
description: Ship onebase as one binary, push updates with onebase deploy, and run it behind a reverse proxy, with systemd or Docker.
---

# Deployment

A onebase server is one executable. There are three ways to get your code onto it:

- **`onebase deploy`:** push from your machine to a running server, like `npx convex deploy`. There's no restart, the new schema is checked against the data first, and you can roll back.
- **Binary + functions folder:** copy your `onebase/` folder next to the binary and restart, like PocketBase with `pb_hooks`.
- **Everything in one file:** compile functions, frontend and runtime into a single executable.

## onebase deploy

Set up the server once. It needs only the binary and its settings, not your functions:

```bash
sudo install onebase-linux-x64 /usr/local/bin/onebase
```

```bash
# /srv/app/.env
ONEBASE_URL=https://api.example.com
ONEBASE_ADMIN_KEY=a-long-random-secret
RESEND_API_KEY=re_...
```

```bash
cd /srv/app && onebase serve
```

Run it with [systemd](#systemd) or [Docker](#docker) to keep it up. Then, on your machine, put the server's address and its admin key in `.env.local`, which git ignores:

```bash
# .env.local
ONEBASE_DEPLOY_URL=https://api.example.com
ONEBASE_DEPLOY_KEY=a-long-random-secret
```

Ship a new feature with one command:

```bash
onebase deploy
```

```
Deploying 5 source file(s) (6.0 KB) and 1 static file(s) from public/ (7.7 KB) to https://api.example.com…
✓ Deployed 8awwre3jhj9nc8w182j7 to https://api.example.com in 310ms: 10 function(s), indexes +1 -0, 1 static file(s).
```

What happens:

1. **On your machine:** `codegen` and `doctor` run, and doctor errors stop the deploy. Your functions and the npm packages they import are bundled into one module. The `public/` folder is included (pick another folder with `--public ./dist`).
2. **On the server:** the new code is loaded, and auth config and crons are checked. When `schema.ts` changed, stored documents are checked against the new schema ([only the tables it matters for](./schema.md#changing-a-schema)), in the same transaction that updates the indexes, like a Convex push. If any check fails, nothing changes and the old code keeps running. On SQLite that check doesn't hold up the server: documents are read 500 at a time before the transaction, with requests served in between, and the transaction only looks again at documents written meanwhile.
3. **The swap:** new calls use the new code, and calls already running finish with the old code. The replaced deployment's module is dropped from the module cache, so its memory is freed once those calls finish. Connected clients stay connected, and their live queries re-run on the new code, a few at a time so other requests don't wait for all of them. Until its turn, a live query on screen still shows the old code's result; anything new (a call, a page that opens) gets the new code's. `onebase deploy` reports success once all of them have run.

Two more forms:

```bash
onebase deploy --dry-run    # check the code against the server's data, change nothing
```

A dry run never runs the pushed code on the server: the CLI reads the schema from the project locally and ships it as data, and the server checks that against its documents like a deploy would (and answers with the function count). Bundles whose top level never settles (an awaited promise that never resolves) are refused after 30 seconds, on a dry run and on a real deploy alike.

```bash
onebase deploy --rollback   # go back to the deployment that was live before this one (the last 10 are kept)
```

Things to know:

- **Where it's kept:** in the database. A restart keeps running the deployment, backups include it, and with [several instances](./databases.md) on Postgres or Turso they all switch to it together. The other instances switch a moment after the deploy commits (under a second), and until then they check writes against the old schema. So with several instances, a write that lands on another instance in that moment isn't checked against a validator the deploy tightened. A minute later the server you deployed to [checks every document again](./schema.md#changing-a-schema) and names those that don't match in its log.
- **It replaces the local code:** a deployment runs instead of the server's `onebase/` folder or the code built into the binary. Start with `--no-deploy` (or `ONEBASE_DEPLOY=off`; `0`, `false` and `no` work too) to run the local code and refuse pushes. `onebase dev` servers always refuse them.
- **New search and vector indexes** on a table that has documents make a deploy take longer. On SQLite they're filled before the transaction, a few documents at a time, with requests served in between: a minute or so for 100,000 documents with embeddings. When the deploy reports success, they're complete. A proxy in front of the server may give up waiting for the answer. The deploy goes on regardless, so look at the server's log before you try again.
- **Secrets stay on the server:** a deploy ships code, not environment variables. Functions read `process.env` on the server: set API keys with [`onebase env set`](#environment-variables-on-a-running-server) or the dashboard, or put them in the server's `.env`.
- **The key:** `ONEBASE_DEPLOY_KEY` is the server's [admin key](./dashboard.md): `ONEBASE_ADMIN_KEY` there, or the contents of its `onebase_data/admin.key`. Anyone with it can run code on the server. Deploy over `https://`.
- **The admin API:** deploys go to `/_admin/api/deploy`, so `--no-dashboard` turns them off too. If you block `/_admin` at the proxy, deploy through an SSH tunnel (`--url http://localhost:8090`) or allow that path from your CI's addresses.
- **The frontend:** its files are stored in the database and served from memory. Keep large media in [file storage](./file-storage.md) or a CDN. A deployment without a `public/` folder leaves the server serving its own `--public`.

## Binary + functions folder

Like PocketBase with `pb_hooks`: one `onebase` binary loads your functions from the `onebase/` folder of the directory you run it in.

Put the binary on your PATH, from the [releases](https://github.com/abdullah-bl/onebase/releases) or from `bun run build:binary`. It can't sit next to the `onebase/` folder, because they'd have the same name.

```bash
sudo install onebase-linux-x64 /usr/local/bin/onebase
```

```
server/
  onebase/             your .ts functions (schema.ts, messages.ts, …)
  public/              optional frontend
  onebase_data/        created automatically: db.sqlite, files/, admin.key
```

```bash
cd server && onebase serve --port 8090 --url https://api.example.com
```

You update functions by copying files and restarting, with no rebuild. Functions can import npm packages from a `node_modules` folder next to them.

## Everything in one file

`onebase build` compiles your functions, your `public/` frontend and the onebase runtime into a single executable:

```bash
onebase build --out ./chat
```

```bash
onebase build --out ./chat-arm --target bun-linux-arm64
```

```bash
./chat --port 8090 --data ./onebase_data
```

The targets are `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-x64`, `bun-darwin-arm64` and `bun-windows-x64`. Run `build` from a project that has onebase installed (it needs the source).

## Configuration

Every flag also has an environment variable, and environment variables can come from `.env` files:

| Flag | Env | Default |
|---|---|---|
| `--port` | `PORT` | `8090` |
| `--host` | `ONEBASE_HOST` | `0.0.0.0` |
| `--url` | `ONEBASE_URL` | `http://localhost:<port>`; the public URL, used in file URLs |
| `--dir` | `ONEBASE_DIR` | `./onebase` |
| `--data` | `ONEBASE_DATA` | `./onebase_data` |
| `--public` | `ONEBASE_PUBLIC` | `./public` if it exists |
| `--db` | `ONEBASE_DB`, `DATABASE_URL` | `<data>/db.sqlite` (see [Databases](./databases.md)) |
| `--files` | `ONEBASE_FILES` | `<data>/files` (see [File storage](./file-storage.md)) |
| `--backup` | `ONEBASE_BACKUP` | none (see [Backups](./backups.md)) |
| `--backup-every` | `ONEBASE_BACKUP_EVERY` | `1h` |
| `--backup-keep` | `ONEBASE_BACKUP_KEEP` | `24` |
| `--backup-keep-daily` | `ONEBASE_BACKUP_KEEP_DAILY` | `7` |
| `--cors` | `ONEBASE_CORS` | any origin for function calls, and only your own site (`--url`) and `localhost` for sign-in; comma-separated list of allowed browser origins, or `*` for any origin everywhere |
| `--rate-limit` | `ONEBASE_RATE_LIMIT` | off; per-IP limit on calls, e.g. `100/10s` or `600/m` |
| `--max-upload` | `ONEBASE_MAX_UPLOAD` | 1gb; largest upload (and any request body), e.g. `512mb` or `2gb` |
| `--trust-proxy` | `ONEBASE_TRUST_PROXY=1` | off; read the client IP from `X-Forwarded-For` (set it behind a proxy) |
| `--proxy-hops <n>` | `ONEBASE_TRUST_PROXY=<n>` | 1; how many proxies append to `X-Forwarded-For` |
| `--no-dashboard` | `ONEBASE_DASHBOARD=off` | dashboard on at `/_admin` (see [Dashboard](./dashboard.md)) |
| `--admin-host` | `ONEBASE_ADMIN_HOST` | any host; a host name such as `admin.example.com` to serve the dashboard and admin API only there |
| | `ONEBASE_SECRET_KEY` | off; a secret of 32 or more characters that encrypts stored environment variables and backups |
| | `ONEBASE_DB_POOL` | `10`; Postgres connections each instance may hold |
| | `ONEBASE_READ_GROUP` | `32`; Postgres only: how many queries that wait for a connection may share one read-only transaction (`1`: none) |
| | `ONEBASE_WRITE_CONCURRENCY` | `1`; Postgres only: mutations one instance runs side by side, which then no longer share transactions (see [Databases](./databases.md#several-instances)) |
| | `ONEBASE_READ_AHEAD=off` | on; Postgres only: `off` reads what a mutation or query asks for when it asks, and no sooner (see [Databases](./databases.md#several-instances)) |
| | `ONEBASE_SHARED_WRITES=off` | on; Postgres only: `off` saves every mutation in a transaction of its own (see [Databases](./databases.md#several-instances)) |
| | `ONEBASE_INDEX_STATS=off` | on; Postgres only: `off` leaves it to Postgres alone which index a query reads. onebase otherwise looks at what `ANALYZE` found out about your indexes, once a minute at most, and rules out those that would be slow. A new index on a large table that rarely changes gets there sooner if you run `ANALYZE documents` once |
| | `ONEBASE_LOG_FORMAT=json` | coloured text; `json` writes one JSON object per line (`time`, `level`, `msg`) |
| `--no-deploy` | `ONEBASE_DEPLOY=off` | deploys on (see [onebase deploy](#onebase-deploy)) |
| `--no-update-check` | `ONEBASE_UPDATE_CHECK=off` | on in the binary; a daily look at GitHub's latest release for the dashboard's notice (see [Upgrading onebase](#upgrading-onebase)) |
| | `ONEBASE_ADMIN_KEY` | generated into `<data>/admin.key`; your own needs at least 16 characters |

### .env files

onebase reads `.env` files from the directory you run it in, so a server needs no long command line:

| Command | Files, lowest priority first |
|---|---|
| `onebase dev` | `.env`, `.env.local`, `.env.development`, `.env.development.local` |
| everything else (`serve`, `deploy`, binaries, …) | `.env`, `.env.local`, `.env.production`, `.env.production.local` |

- **Priority:** later files win, flags win over everything, and real environment variables win over the files. So `PORT=9000 onebase serve` overrides a `PORT` in `.env`.
- **Your own files:** `--env-file <path>` reads only the files you name (repeat it for several).
- **Syntax:** the same as bun's, so a project behaves the same whether it runs from source or as a binary. That means `KEY=value`, optional `export`, `#` comments, quotes that may span lines, and `$VAR`, `${VAR}` and `${VAR:-default}` references. `#` starts a comment in unquoted values, so quote values that contain one, like `"https://x/#y"`.
- **Your functions** see the same variables in `process.env`.
- **`onebase dev`** restarts when a `.env` file changes.
- **Keep secrets out of git:** the `.local` files are for secrets, and the usual `.gitignore` excludes them. On a server, a plain `.env` next to the data is fine.

### Environment variables on a running server

Set your app's variables (API keys and the like) from your machine or the dashboard's **Environment** page, without editing files on the server or redeploying. It works like `npx convex env`:

```bash
onebase env set STRIPE_KEY sk_live_…        # or STRIPE_KEY=sk_live_…
echo "$SECRET" | onebase env set WEBHOOK_SECRET   # no value: read from stdin, so it stays out of shell history
onebase env set --from-file .env.production # every NAME=value in a file
onebase env list                            # NAME=value lines
onebase env get STRIPE_KEY
onebase env remove STRIPE_KEY
```

It talks to `ONEBASE_DEPLOY_URL` with `ONEBASE_DEPLOY_KEY`, like [`onebase deploy`](#onebase-deploy).

- **Applied at once:** functions see the new value in `process.env` on their next call, on every instance. Action threads restart with it. A running [deployment](#onebase-deploy) loads again, so code that reads a variable when it loads (a client created at the top of a file, `github()` in `auth.config.ts`) gets the new value too, and live queries re-run. If the deployment fails to load with the new values, it keeps running as it was and the command says why.
- **Local code:** a server running its own `onebase/` folder (or a binary's built-in code) can't load it again. Values read inside a function apply at once; values read when the code loads apply after a restart. At startup, stored values are set before the code loads.
- **The server's own environment wins:** a variable set in the server's environment or `.env` files overrides a stored one with the same name. `onebase env list` and the dashboard mark those as overridden, so a change that can't take effect doesn't go unnoticed.
- **Not for server settings:** `ONEBASE_*` names are refused, since the server reads them when it starts. Set those in its environment.
- **Where they're kept:** in the database (the `_env` table), so [backups](./backups.md) include them. They are plain text unless the server has `ONEBASE_SECRET_KEY` (at least 32 characters), which encrypts each value in the database; values saved earlier are encrypted the next time the server starts. Every instance needs the same key, and a server without it refuses to start on encrypted values instead of running half-configured. Anyone with the admin key can read them. Names are letters, digits and `_`; values can be up to 64 KB.

## How the frontend is served

It's the same for a `public/` folder, a deployment's frontend and files built into a binary:

- **Compressed:** text files (HTML, CSS, JavaScript, JSON, SVG, WebAssembly) from 1 KB to 8 MB are sent gzipped to browsers that take it. Each is compressed once and kept in memory, 16 MB at most for all of them. Images, video and other files go as they are.
- **Always up to date:** a browser asks each time whether a file has changed (`Cache-Control: no-cache` with an `ETag`), and gets a short `304` if it hasn't. So a deploy, or a file you change in the folder, shows at once.
- **Kept for good:** scripts and styles named after their contents, as bundlers do it (`/assets/index-B71cUw87.js` from Vite, `main.3f9a1c2e.js` from webpack), are cached for a year without asking. Don't change such a file and keep its name.
- **Other rules:** serve the file from an [HTTP route](./http-actions.md) with the headers you want. Routes come before static files.

Function results aren't compressed.

## Behind a reverse proxy

onebase uses WebSockets at `/api/sync`, so make sure your proxy forwards upgrades. With Caddy, it works out of the box:

```
api.example.com {
  reverse_proxy localhost:8090
}
```

With nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:8090;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 3600s;
}
```

## systemd

```ini
# /etc/systemd/system/onebase.service
[Unit]
Description=onebase
After=network.target

[Service]
# onebase reads /srv/app/.env itself (PORT, ONEBASE_URL, secrets, …).
WorkingDirectory=/srv/app
ExecStart=/usr/local/bin/onebase serve
Restart=always
User=onebase
# How many requests to other services may be open at once (Bun's default is 256). Bun doesn't read it from .env.
Environment=BUN_CONFIG_MAX_HTTP_REQUESTS=1024

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now onebase
```

## Docker

Each release publishes an image for amd64 and arm64: `ghcr.io/abdullah-bl/onebase:<tag>` (and `:latest`). It runs a bare server as a non-root user, with a health check, and keeps everything in the `/app/onebase_data` volume. Push your code to it with `onebase deploy`:

```bash
docker run -d --restart unless-stopped -p 8090:8090 -v onebase_data:/app/onebase_data -e ONEBASE_ADMIN_KEY=… ghcr.io/abdullah-bl/onebase:latest
```

To check that an image or a release binary was built by this repository's release workflow:

```bash
gh attestation verify oci://ghcr.io/abdullah-bl/onebase:latest --repo abdullah-bl/onebase
gh attestation verify onebase-linux-x64 --repo abdullah-bl/onebase
```

To bake your code into an image instead, build on the published one:

```dockerfile
FROM ghcr.io/abdullah-bl/onebase:latest
COPY onebase/ ./onebase/
COPY public/ ./public/
```

Pass settings with `docker run --env-file .env`, or mount a `.env` into `/app`. A pushed deployment lives in the database on the volume, so it survives a new container.

The restart policy brings the server back when it runs out of memory, or when its [watchdog](./functions.md#time-limits) stops it because a function never came back.

## Calls to slow services

Bun sends at most 256 HTTP requests at a time for the whole server. When 256 actions are waiting for a slow service, such as an AI model, the next `fetch()` waits until one of them has its answer, even if it goes to another service that would answer at once. Uploads to S3 wait too. Queries and mutations don't, nor do actions that call nothing outside.

`BUN_CONFIG_MAX_HTTP_REQUESTS` sets the number, from 1 to 65535. The Docker image sets it to 1024, and so does the [systemd](#systemd) unit above. Anywhere else, set it where the server is started:

```bash
BUN_CONFIG_MAX_HTTP_REQUESTS=1024 onebase serve
```

Bun reads it only as the process starts, so it can't be in `.env` (for the binary) or set with `onebase env set`, and a change needs a restart. The server logs a warning once as many actions are running as it can send requests.

- **Open files:** each waiting request takes a file descriptor, and so does each client. Past the limit on open files, requests fail instead of waiting. systemd and Docker normally allow 524,288. If yours allows fewer than about 4,096 (`ulimit -Hn`), raise that first or stay at 256.
- **Memory:** in a container with 512 MB, 1,000 actions waiting on HTTPS requests took 82 MB in all, against 67 MB when 256 at a time were sent.
- **The other service:** it now gets up to 1,024 requests from you at once. If it allows fewer, set a lower number, or hold calls back with the [rate limiter](./components.md). Scheduled actions run at most 20 at a time anyway.

## Small servers

In a load test, one container with 2 CPU cores and 512 MB of memory took 43,000 clients watching the same query, or 32,000 each watching their own, and refused the rest (small results, no TLS). Memory runs out long before the CPU does, at about 5 to 9 KB per client. This is what the server does as it gets near its limits:

- **Memory:** with a memory limit on the container or service (`docker run --memory`, Compose's `mem_limit`, systemd's `MemoryMax`), it stops accepting new connections before the limit is reached, so that the ones it has aren't lost. The refused clients keep retrying. Above three quarters of the limit it also disconnects clients that aren't reading what they are sent, the ones furthest behind in time first. Without a limit it can't tell how much it may use, so set one. This needs cgroup v2, which current Linux distributions use.
- **Uploads into S3:** a file on its way to the bucket is collected in parts of 5 MB, and up to 25 MB of each may be in memory. Together they may take a quarter of the memory limit (or of the machine's memory, without one). The uploads beyond that go to the bucket as they come, in one request each. That needs their size beforehand, which browsers send with every file. A streamed upload isn't tried again if the bucket is busy: the client gets an error and has to upload it again. [Direct uploads](./file-storage.md#uploading-straight-to-the-bucket) don't pass through the server at all.
- **Slow clients:** a phone that goes to sleep or loses its network stays connected and stops reading, and Linux keeps up to 4 MB of unsent data for each one. Once connections hold a quarter of the memory limit that way, a client gets a new result of a live query only after it has read the last ones, and then only the newest. The server learns how far a client has read by sending it a WebSocket ping, which browsers and libraries answer by themselves. In a container with 512 MB, 2,000 clients on a 187 KB live query stopped reading at once and the server went on, with at most 261 MB in use. This doesn't hold back answers to calls, or a client that never answers a ping: 200 of those can still use up the memory. If anyone can open connections to a small server, also lower what Linux keeps with `docker run --sysctl net.ipv4.tcp_wmem="4096 16384 262144"` (`sysctls` in Compose). The price is slower downloads for clients far away, since each connection has less data under way.
- **Disk:** it keeps 64 MB of the disk free (a tenth of a disk smaller than 640 MB). When only that is left, new data and uploads are refused, while reads and deletes keep working, so you can make room. `GET /api/health` then has a `warning`, still with status 200: the server can answer reads, and restarting it wouldn't free any space. Watch for the warning, or for `onebase_storage_full` in the [metrics](#production-checklist).

`ONEBASE_MEMORY_GUARD` and `ONEBASE_DISK_RESERVE_MB` [change these](./cli.md#environment-variables).

## Upgrading onebase

A new onebase release is a new binary (or image). Your data, deployments and settings stay in the database and `onebase_data`, so upgrading is: back up, replace the binary, restart.

```bash
onebase upgrade --check   # is there a newer release?
onebase backup            # or stop the server and copy onebase_data (Postgres/MySQL: their own dump)
onebase upgrade           # or: onebase upgrade 0.3.0
systemctl restart onebase # or however you run it
```

`onebase upgrade` downloads the release for your platform from [GitHub](https://github.com/abdullah-bl/onebase/releases), checks it against the release's `SHA256SUMS`, checks its signed build attestation, makes sure it runs, and only then swaps it in. The attestation is what says who built the binary: it proves that GitHub Actions built this exact file from this repository's release workflow at the release's tag, which a checksum stored next to the binary can't. The check needs to reach GitHub's API and Sigstore; on a machine that can't, check the download elsewhere with `gh attestation verify` and pass `--no-verify`. Releases before 0.3.0 weren't signed, so only their checksum is checked. The old binary stays next to it as `onebase.old`. The running server keeps the old version until it restarts, and clients reconnect by themselves after a restart, replaying any mutations they queued meanwhile.

**Update notice:** a server running the onebase binary (or the Docker image) asks GitHub for the latest release about 30 seconds after it starts and then once a day, and when a newer one is out the dashboard's Overview says so, with a link to the release notes and the commands above. It never downloads or installs anything. The request is a plain `GET https://api.github.com/repos/abdullah-bl/onebase/releases/latest` with the header `User-Agent: onebase-cli`: no version, instance id or anything about your app. If it fails (offline, rate limited, a firewall), there's simply no notice, and the server logs one quiet line. `onebase dev` and onebase run from source never check. To turn it off, set `ONEBASE_UPDATE_CHECK=off` or pass `--no-update-check`.

- **Docker:** pull the newer image and recreate the container: `docker compose pull && docker compose up -d`. The deployment and data live on the volume.
- **Several instances** (Postgres, MySQL or Turso): restart them one at a time, so some instance always serves. Don't run two processes on one SQLite file: restarting is a few seconds of downtime there.
- **Going back:** `mv onebase.old onebase` and restart. onebase records in the database which version opened it and in which storage format. A release that changes the format migrates the database when it starts (it says so in its log and release notes); an older onebase then refuses to start on it, with a message saying which version it needs, instead of misreading the data. To go back past such a release, restore the backup.
- **Pushed code:** `onebase deploy` sends the onebase version your project uses, and the server warns when it doesn't match its own (another minor version before 1.0, another major after), on deploys, dry runs and at startup. Update the project's onebase and redeploy after upgrading a server: `bun add github:abdullah-bl/onebase#v<version>` (or a new binary), then `onebase deploy`.

## Production checklist

- **Public URL:** set `--url`, so file URLs point at your public domain.
- **Durable data:** keep `onebase_data` on persistent disk, and add `--backup` (or use Postgres or Turso).
- **Before upgrading:** take a backup, and read the release notes. See [Upgrading onebase](#upgrading-onebase).
- **Before deploying:** run `onebase doctor` (`onebase deploy` runs it for you), and try a risky schema change with `onebase deploy --dry-run`.
- **Behind a proxy:** pass `--trust-proxy` so `--rate-limit` and sign-in lockouts count real client IPs. The client is taken from the right end of `X-Forwarded-For` (what your proxy appended), so set `--proxy-hops` to the number of proxies that append to it, e.g. `2` for a CDN in front of a load balancer. Counting the wrong number lets clients choose their own address (too many) or counts everyone as the proxy (too few).
- **Dashboard:** keep the admin key secret, or block `/_admin` at the proxy (see [Dashboard](./dashboard.md)).
- **A frontend on another origin:** list it in `--cors`. Without it, browsers on other sites can call your functions but can't read a sign-in answer, which carries the session token. The server logs the origin it turned away.
- **Dashboard on its own host:** point a second name at the server (`admin.example.com`) and start it with `--admin-host admin.example.com`. The dashboard keeps the admin key in the browser, and on its own origin a script injected into your app can't reach it. Deploy to that host too: `ONEBASE_DEPLOY_URL=https://admin.example.com`.
- **Metrics:** `GET /_admin/api/metrics` with `Authorization: Bearer <admin key>` answers in the Prometheus text format: calls and errors, open connections, live queries (and how many are waiting for a background re-run), time writes spent queued, the longest the server's thread was held up since the last scrape, memory, connections refused or dropped for lack of it, whether the disk is full, and scheduled jobs by state.
- **Logs:** `ONEBASE_LOG_FORMAT=json` for a log collector.
- **Health checks:** `GET /api/health` answers 200 when the database answers, and 503 when it doesn't or the server is shutting down. A `warning` in the answer means the disk is nearly full (see [Small servers](#small-servers)). The Docker image checks it by itself.
- **Stopping:** on `SIGTERM` or `SIGINT` the server stops taking connections and gives running calls and jobs up to 10 seconds to finish; a job cut off after that runs again on the next start. Give it that long before a kill: `TimeoutStopSec=15` in systemd, `stop_grace_period: 15s` in Compose.
- **Errors:** in production (no `--dev`), unexpected errors reach clients as `Server Error`. Use `OneBaseError` for messages users should see.
- **Memory:** expect about 40 MB at startup with SQLite; Postgres adds a few MB for its connection pool.

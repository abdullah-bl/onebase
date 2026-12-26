# onebase in Blood: an experiment

How much could onebase gain from being rewritten in [Blood](https://github.com/anomalyco/blood)? This is a small server that answers the question without a full rewrite. It isn't a product, and nothing in `src/` uses it.

It speaks onebase's [client protocol](../../docs/client-protocol.md): queries and mutations over HTTP and WebSocket, live queries, and SQLite storage. onebase's own browser client works with it unchanged.

It runs an app's own TypeScript in [QuickJS](https://github.com/quickjs-ng/quickjs), a small JavaScript engine that's compiled in. onebase's own code from `src/engine` runs in there unchanged, apart from [a few functions with a faster version](js/build.ts): `ctx.db`, schemas and argument checks, the scheduler, components, accounts, HTTP routes, files and environment variables. Blood does the network, SQLite, transactions, live queries, vector search and limits.

It runs the real SQLite, compiled in and called through its C interface (`sqlite.blood`), with onebase's own table layout, indexes and ids. onebase and this server can carry on with each other's database files.

Given a `postgres://` URL instead of a file, it keeps the data [in Postgres](#postgres).

## How it's built

- **The event loop** (`server.blood`) has the connections and live queries, and never waits for a function that's slow.
- **The first engine** (`writer.blood`) has a thread of its own and does everything that writes or waits: mutations, actions, jobs, HTTP routes, sign-in. Mutations that arrive together are saved together.
- **Checkpoints** (`engines/services.c`), which copy what was written from SQLite's WAL to the database file, have a thread of their own too, so writes needn't wait for the disk. Under constant load the WAL grows to 64 MB, then the first engine waits about 10 ms for the rest and it starts from the front again.
- **More engines** answer queries, on as many cores as there are. Each is started when several queries arrive at once.
- **Slow queries** (`slow.blood`) run again in one of two engines kept for them, so an endless one doesn't hold up anyone else.
- **Vector search** (`background.blood`) has a thread of its own.

A call may run for 5 seconds without a pause and use 256 MB, less on a small server. After that it gets an error that names the function, and nothing it wrote is saved.

## What running TypeScript costs

Requests per second, December 26, 2026, the same machine and the median of three rounds:

| | onebase, 5 cores | **Blood, 5 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| Smallest call | 77,087 | **98,159** | 76,311 | **49,051** |
| Read 50 messages | 19,222 | **48,550** | 17,126 | **18,883** |
| The same read, repeated through `/api/query` | not tested | not tested | 77,711 | **146,347** |
| Send a message | 26,368 | **53,957** | 21,380 | **37,371** |
| Update 500 live clients, median | not tested | not tested | 4.2 ms | **2.5 ms** |

- **QuickJS has no compiler,** so whatever runs in JavaScript takes longer than in onebase. A function that only computes takes six to seven times as long.
- **Most calls run little of an app's code.** What cost the most was onebase's own code around it, so that's what was cut.
- **Reads use several cores,** where onebase answers simple queries on one: 2.5 times the reads for 2.7 times the processor time. Writes happen one after another, so they need the first engine to be quick.
- **Memory:** 16 MB idle, where onebase has 49 MB. Under load, counting database pages that the system can take back, both peaked at about 140 MB on one core.
- **Size:** one file of 3.9 MB. onebase's is 147 MB.

### How writes got faster

A message sent took 70 µs in the first engine: 43 µs of JavaScript, 22 µs of waiting for the disk and 4 µs in SQLite. Three changes brought it to about 20:

- **A short way for ordinary calls** (`js/fast.ts`). onebase takes a call through a dozen functions that wait for each other, and makes everything the function might use. This does the same in one go and makes things when they're asked for. Anything unusual still goes through onebase's code. Since it repeats 68 functions of onebase, the build stops if one of them changes.
- **No waiting for the disk.** SQLite moves what was written from its log into the database now and then, which takes several milliseconds. That's now done on a thread of its own (`engines/services.c`). The log takes up to 64 MB for it, and a start after a crash up to half a second.
- **A quicker QuickJS** (`engines/quickjs.patch`). Waiting for a promise, making objects and functions, and reading properties cost less. It takes 10 to 20% off every call. At about 800 changed lines in an engine that isn't memory-safe, it's also the riskiest of the three.

### How reads got faster

On one core, a read of 50 messages went from 5,408 a second to 18,883:

- Rows go from SQLite straight into JavaScript objects, and the answer from objects into text, both in C. That was half the time.
- The compiler is shown an app running first and arranges the engine and SQLite for it (`engines/build.sh`). That took 10 to 20% off every call.
- The short way and the quicker engine help here too.

### JavaScriptCore

An earlier version could also use JavaScriptCore, which Bun uses. It computed ten times faster than QuickJS, but needed 76 MB of libraries and several times the memory. It was dropped: these threads and limits need an engine that can be stopped and started cheaply.

## Vector search

`vectors.blood` does what onebase does: it keeps a copy of the vectors in memory and compares every one. Both return the same ten documents with the same scores.

It's [several times faster under load](../limits/README.md#vector-search), and mostly not because of the language. Searches that arrive together go through the vectors together, so each vector is read from memory once for all of them. onebase could do the same.

The index loads in the background, and a changed document changes only its own vector. With 200 clients searching, other clients' reads took under 5 ms in 99 of 100 cases. Writes do suffer: half took more than 62 ms, because searches start in the engine that writes.

## Postgres

onebase's own Postgres driver runs in QuickJS, over the system's `libpq` (`engines/postgres.c`). Every query goes to the first engine and its answer comes back in a later round, so the event loop never waits for the database. Vector search needs pgvector, as in onebase. Several servers can share a database, onebase and Blood together too.

A rough comparison, 40 clients on two shared cores:

| Per second | onebase | **Blood** |
|---|---|---|
| Read 50 messages, everyone the same | 2,984–3,199 | **10,699–11,005** |
| Read 50 messages, everyone others | 3,581–3,779 | **3,942–3,987** |
| Send a message, measured later | 292–335 | **215–270** |

Identical reads that arrive together run once, which is what the first row shows. The faster writes above are for SQLite only: here the time goes into waiting for the database, one write after another.

- **If the database stops answering,** health checks and live results that are already there go on. Everything else gets an error after 30 seconds at most. When it isn't known whether a write was saved, the error says so.
- **Only one engine works,** so a function that computes for long holds up every other call for up to 5 seconds.
- **Not tested:** TLS, connection poolers and long runs.

## What's missing

- **`onebase deploy`:** the app is a bundle given at the start. The dashboard's page isn't included, but its API is.
- **HTTP:** answers aren't streamed, a request needs a `Content-Length`, and the app sees every client's address as 127.0.0.1. There's no limit on how often a client may call functions.
- **Uploads** are held in memory whole: up to 64 MB, or 30 to 40 MB on a server with 512 MB.
- **An endless mutation** holds up all other writes for the 5 seconds it gets. Reads go on.
- **Overload:** with 512 MB, 80,000 connections that all send requests still end the server. See [what broke it](../limits/README.md#blood-running-typescript).
- **Live queries** run again a little more often than in onebase. Clients don't notice: an answer that didn't change isn't sent.
- MySQL and libSQL.

Also, Blood calls itself early pre-alpha, changes without compatibility, and has unaudited cryptography. The C functions of SQLite and the JavaScript engine, and those in `engines/`, are outside what its compiler can check.

[NEXT.md](NEXT.md) is the plan from here.

## Writes side by side

It follows the rules onebase has since [#89](https://github.com/abdullah-bl/onebase/pull/89). Nested mutations of one caller take turns, so a failing one undoes only its own writes. What a function starts after it has returned is refused. An error that nobody handled, as after a forgotten `await`, is logged with the function's name, and the server goes on. Waiting for turns made a message sent about 3% slower than in the table above, which was measured before.

## What was checked

Each of these makes the same calls to onebase and to this server and compares every answer and error message.

- [`compare/features.ts`](../compare/features.ts), 214 answers: indexes, ranges, filters, text search, pages, nested calls, wrong arguments.
- [`compare/writes.ts`](../compare/writes.ts), 1,299 answers: odd values, what an app can do with `ctx`, how many steps each call takes, and hundreds of made-up mutations that write side by side, also after they have returned or failed. 6,000 more of those didn't differ either. On Postgres the made-up ones are left out: what comes back first depends on the network, and there onebase differs from itself just as often.
- [`compare/platform.ts`](../compare/platform.ts), 91 answers: scheduler, crons, HTTP routes, variables, `fetch`, timers, components, accounts over HTTP and sockets, files, `kill -9`, and a new schema.
- [`compare/files.ts`](../compare/files.ts), 347 answers: files in S3-compatible storage, here SeaweedFS, also when it's down, silent or cut off halfway. 41 signed links are the same as those of Bun's own client. AWS and R2 themselves weren't tested.
- [`compare/check.ts`](../compare/check.ts), 61 checks: the protocol, concurrent writes, `kill -9` during writes, a database passed from onebase to this server and back, and vector search against a plain comparison of every vector. No answered write was lost, also not in 200 more kills while the log was being moved. A power cut wasn't tested.
- [`compare/postgres.ts`](../compare/postgres.ts): 40 clients writing one document, two servers on one database, and a database that restarts or freezes. The first two comparisons were also run on Postgres, with the same result.
- [`limits/stress.ts`](../limits/stress.ts): endless and greedy functions, large uploads, clients that never read, and searching while vectors change.
- The `chat`, `jobs` and `notes-auth` examples run on it as they are. `chat` was used in a browser, the other two over HTTP.

## Older results

The version ported by hand is compared with onebase and Rust in the [Rust experiment](../rust/README.md#results). [`limits/`](../limits/README.md) has what happens on a small server.

## Run it

You need Blood 0.0.23, Clang 16 or newer, and Bun. The C sources aren't kept here. This takes QuickJS 0.19.0 from its release page, and the copy of SQLite that the Rust experiment uses (3.53.2), and needs Cargo. The two files from SQLite's own amalgamation download do as well. From this folder:

```sh
(cd ../rust && cargo fetch)
mkdir -p vendor
cp ~/.cargo/registry/src/*/libsqlite3-sys-0.38.2/sqlite3/sqlite3.{c,h} vendor/
curl -fsSLO https://github.com/quickjs-ng/quickjs/releases/download/v0.19.0/quickjs-amalgam.zip
echo "755a7a2f1c432402e31d7b7e903be09ce30d73a3be6ed4c9f219e1c0621946c7  quickjs-amalgam.zip" | sha256sum -c
unzip quickjs-amalgam.zip -d vendor && rm quickjs-amalgam.zip
```

Then compile the JavaScript engine. This takes about 15 seconds and also needs `llvm-profdata`, which comes with Clang, and `patch`:

```sh
sh engines/build.sh
```

For `fetch`, passwords and signed tokens the server uses the system's `libcurl`, `libargon2` and `libcrypto`, once an app needs them.

```sh
blood test
blood build -o onebase_blood
bun js/build.ts ../compare/onebase app.js     # turns the app into one file; needs `bun install` at the top
./onebase_blood app.js 8090 app.sqlite
```

To compare it with onebase, run `bun install && bun run build:binary` at the top of the repository, then here:

```sh
export BLOOD_SERVER=$PWD/onebase_blood BLOOD_APP=$PWD/app.js ONEBASE_SERVER=$PWD/../../dist/onebase
bun ../compare/check.ts
bun js/build.ts ../compare/features features.js && BLOOD_APP=$PWD/features.js bun ../compare/features.ts
for a in platform platform-next platform-wrong; do bun js/build.ts ../compare/$a $a.js; done
BLOOD_APP=$PWD/platform.js BLOOD_APP_NEXT=$PWD/platform-next.js BLOOD_APP_WRONG=$PWD/platform-wrong.js bun ../compare/platform.ts
SECONDS=1.2 SERVER_CPUS=5-9 LOAD_CPUS=15-19 bun ../compare/bench.ts
```

Choose CPU numbers that suit your machine, or leave them out.

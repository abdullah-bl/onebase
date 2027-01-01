# How much each server takes on a small machine

[`run.ts`](run.ts) gives a server 2 CPU cores, 512 MB of memory and a 1 GB disk, and adds load until it breaks. Then it starts the server again on the same disk and looks for everything that was confirmed as saved.

The servers are onebase (commit `9381d54`, compiled with Bun 1.5.0), self-hosted Convex (`ghcr.io/convex/convex-backend:latest` on December 25, 2026), and the two experiments, in [Blood](../README.md) and [Rust](../../experiments/rust/README.md). They ran on an NVIDIA DGX Spark (arm64, Linux) on December 25, 2026.

## What broke them

Each cell is the highest level that worked and the next one tried, where the server ran out of memory. The real limit is somewhere between.

| | onebase | Blood | Rust | Convex |
|---|---|---|---|---|
| Connections, each sending requests (4 reads to 1 write) | 60,000 → 80,000 | 60,000 → 80,000 | 80,000 → 120,000 | 1,000 → 2,000 |
| Live subscribers | 40,000 → 60,000 (*) | 80,000 → 120,000 | 80,000 → 120,000 | 250 → 500 |
| Reads of 5 MB at once | 75 → 100 (**) | 100 → 150 | 100 → 150 | 200 → 500 |
| Writing until the disk is full | stays up | stays up | stays up | out of memory with the disk 26–34% full |

(*) At 60,000 it stayed up, served 38,100 and turned the rest away. It died at 80,000.

(**) At 100 it survived two runs of three. onebase turns WebSocket connections away when memory runs low, but not HTTP requests.

- **Saved data:** after every crash, every confirmed message that was looked for was there: up to about 1,200 per test, and all of them after the disk tests. After its disk test Convex ran out of memory again while being checked, so its check had 8 GB.
- **Full disk:** onebase, Blood and Rust refuse writes and keep answering reads. onebase keeps 66 MB free and says why.
- **Starting again** took 40–450 ms, and up to several seconds for Convex after large writes.
- **Convex isn't meant for 512 MB.** It held 351 MB with 25 connections. With settings that save memory (`UDF_CACHE_MAX_SIZE`, `WRITE_LOG_SOFT_MAX_SIZE_BYTES`, fewer threads and concurrent functions) it took 5,000 connections, the most tried, at a median of 7.7 s a request, and 500 subscribers. It then failed at 200 large reads.

With 1,000 connections, requests per second were 40,352 for onebase, 61,411 for Blood, 62,703 for Rust and 1,584 for Convex.

## Vector search

Only onebase and Blood were tested, with 10,000 made-up vectors of 1,536 numbers. Each search asks for the ten nearest. The table counts searches per second, with the median time for one in brackets.

| Clients searching at once | onebase | onebase, 2 search threads | Blood |
|---|---|---|---|
| 1 | 312 (3.2 ms) | 307 (3.2 ms) | 646 (1.5 ms) |
| 8 | 426 (19 ms) | 627 (12 ms) | 1,888 (4.3 ms) |
| 40 | 437 (92 ms) | 639 (62 ms) | 3,328 (12 ms) |
| 200 | 445 (457 ms) | 643 (314 ms) | 3,671 (55 ms) |
| Survived → ran out of memory | 8,000 → 16,000 clients | not tested | 64,000 → 80,000 clients |
| Memory with 200 clients | 144 MB | 156 MB | 69 MB |
| Another client's read meanwhile, with 200 | 0.3 ms | 0.8 ms | 14 ms |

- **It's mostly the method, not the language.** With one client the two get about the same out of each core: Blood uses both, onebase one. With more, Blood compares each vector with up to 32 searches while it's in the core's cache. onebase could do that too.
- **onebase keeps other requests quick.** It searches on other threads, and Blood doesn't.
- **onebase leaves a core unused here.** It starts one search thread fewer than there are cores. `ONEBASE_VECTOR_WORKERS=2` is the middle column.
- **Adding vectors** went at 1,089 a second on onebase and 1,657 on Blood.
- **The disk fills first.** onebase held 22,120 vectors and Blood 23,800, about 40 KB each because the document holds the numbers as text too. Both stayed up and lost none.
- **The first search is slow on both.** It loads the index: 6.0 s on onebase and 3.4 s on Blood with 10,000 vectors, and 17 s and 13 s with the disk full, after a restart. Straight after filling the disk it took more than 30 s on both. Outside the container, reading the vectors alone took 16 ms and reading them with the documents, which hold the field to filter by, took 334 ms.

## Blood running TypeScript

The Blood column above is the version with its functions ported by hand. These are the ones that [run the app's own TypeScript](../README.md#what-running-typescript-costs), in JavaScriptCore or QuickJS, tested later the same day.

| | onebase | Blood, by hand | JavaScriptCore | QuickJS |
|---|---|---|---|---|
| Connections, each sending requests | 60,000 → 80,000 | 60,000 → 80,000 | 60,000 (***) → 80,000 | 40,000 → 60,000 |
| Live subscribers | 40,000 → 60,000 (*) | 80,000 → 120,000 | 80,000 → 120,000 | 80,000 → 120,000 |
| Reads of 5 MB at once | 75 → 100 (**) | 100 → 150 | 75 → 100 | 75 → 100 |
| Writing until the disk is full | stays up | stays up | stays up | stays up |
| Requests per second with 1,000 connections | 40,352 | 61,411 | 46,152 | 34,839 |
| Memory then | 55 MB | 18 MB | 50 MB | 18 MB |
| Vector searches per second, 1 client | 312 | 646 | 599 | 473 |
| Vector searches per second, 200 clients | 445 | 3,671 | 1,997 | 950 |
| Another client's read meanwhile, with 200 | 0.3 ms | 14 ms | 19 ms | 55 ms |
| Clients searching at once, survived | 8,000 | 64,000 | 64,000, the most tried | 8,000 (****) |

(***) At 60,000 it was at the edge of its memory: every request was answered, but half took more than 4.2 s. At 40,000 the median was 0.5 s.

(****) At 64,000 it stayed up, but half the searches took longer than the 30 s allowed.

QuickJS needs less memory for itself, but that doesn't make it survive more. At these levels memory goes to connections and waiting requests, and slower functions leave more of them waiting.

Again every confirmed message that was looked for was there.

### The next version

The connections and large reads were run again after writes got faster, with the same result: 60,000 connections, now 184,681 requests per second, and 407 MB of memory at most.

On December 26, with the first engine on its own thread, answers sent in small rounds, and work turned away when memory runs low. QuickJS again:

| | The day before | Now |
|---|---|---|
| Connections, each sending requests | 40,000 → 60,000 | 60,000 → 80,000 |
| Requests per second at the highest level that worked | not compared | 84,354 and 115,588, two runs |
| Live subscribers | 80,000 → 120,000 | 80,000 (*****) |
| Reads of 5 MB at once | 75 → 100 | 500, the most tried, with 44 MB of memory |

(*****) At 120,000 it stayed up and turned about 19,500 away, but later disconnected all the others too. That's [fixed](#120000-live-subscribers).

- **At 80,000 busy connections it ran out of memory,** after answering 279,187 requests. That's [fixed](#more-busy-connections-than-fit).
- **60,000 connections worked on a fresh server.** Straight after a run with 40,000, 96% were turned away.
- **Vector searches,** 200 clients at once: 1,963 a second on two cores. Other clients' reads took up to 4 ms in 99 of 100 cases.
- **An endless query,** called by 8 clients at once on one core: other clients' reads took up to 5.7 ms in 99 of 100 cases. They used to wait 5 to 25 seconds.

Every confirmed message that was looked for was there. [`stress.ts`](stress.ts) has the misuse tests.

### 120,000 live subscribers

Watching the container's memory while it happened showed three faults. The first two were measured. The third follows from the code, and fits what the test saw then; when it was repeated, the server ran out of memory before it came to that.

- **It let in too many.** A connected socket takes about 4.5 KB, most of it in the kernel. New ones were taken until memory was 85% full, and that's also where the server refuses all other work. With 97,000 idle ones it was at 86% and stayed there: it answered nothing, though nothing was going on. Sockets are now turned away 10 points earlier.
- **Clients that leave together take memory first.** For a client that has gone, the kernel keeps a 4 KB page until the server reads its goodbye. When 60,000 left at once, that was 213 MB within 0.2 seconds, and the server took 3 seconds to work through them. It now reads all the goodbyes first and closes the connections after that: 54 MB.
- **The emergency brake made it worse.** Above 92% the server disconnects some clients every 0.1 seconds. That frees nothing right away, so it went on until none were left. Now it waits for those that are leaving, and a second between two rounds.

The same test now, on 512 MB: 83,846 were let in, the others were told that there's no room. None was disconnected, all of them got the newest message, and the server was fine after they had left together.

### More busy connections than fit

A connection that waits for an answer takes about 8 KB: 4 KB in the kernel and 0.4 KB in the server for being there, and 4 KB for its request until the server reads that. When 80,000 send at the same moment, that's more than 512 MB, and measuring memory comes too late: the connections are in already, and the requests arrive within a few tenths of a second.

So the server now counts. It takes in as many connections as there's room for if all of them send at once, about 51,000 on 512 MB. Up to 512 more may ask one thing. `/api/health` is answered, so that whoever watches the server doesn't take it for dead, and everything else gets a 503 with `Retry-After`. Whoever comes after those is told the same. If somebody was turned away, connections that nobody has used for 5 seconds are closed.

Two cores and 512 MB, 6 seconds of requests, one run each and two for the last:

| Connections | Answered | Told to try again | Cut off or not let in | Memory without files, at most |
|---|---|---|---|---|
| 60,000 | 739,413 | 30,951 | 9,602 | 436 MB |
| 80,000 | 402,110 | 381,045 | 8,596 | 449 MB |
| 120,000 | 1,011,079 and 937,502 | 89,585 and 8,313 | 38,989 and 27,403 | 447 and 412 MB |

About 1,200 confirmed messages were looked for after each run, and all were there. The numbers of answers say little about speed: they depend on how many of the clients happen to send at the same time. At 50,000 every request is usually answered, but it's close: in one run of three, 5% were told to try again.

### How little memory 10,000 active clients need

On January 1, 2027, with one core and SQLite. Each of 10,000 clients has a WebSocket and a live query on a list of up to 50 messages. First each calls something every 5 seconds: together 2,000 calls a second, a fifth of them writes, which are sent to 50 clients each. Then all call as fast as they can for 5 seconds. Memory without files, at most, one run each, with onebase 0.4.4:

| No limit | onebase | Blood |
|---|---|---|
| 10,000 connected | 125 MB | 87 MB |
| A call every 5 seconds | 152 MB | 76 MB |
| As fast as they can | 418 MB | **138 MB** |

With a limit on the server's memory and no swap:

| Limit | onebase | Blood |
|---|---|---|
| 256 MB | all let in, stays up | all let in, stays up |
| 192 MB | not tested | all let in, stays up |
| 160 MB | not tested | 9,900 let in, stays up |
| 128 MB | 7,900 let in, then out of memory | 6,143 let in, stays up |
| 96 MB | not tested | 2,000 let in, stays up |
| 64 MB | not tested | none let in, stays up |

Nobody who was let in by Blood was cut off. At full speed, with 192 MB and less, many calls were told to try again. The limit is for the server alone: a machine also needs room for its system, so 512 MB is a comfortable size for this, and 256 MB a tight one. Larger messages and results need more.

## Read these with care

- Most levels ran once. The steps between them are wide, so small differences mean nothing.
- **They flatter Blood and Rust**, which have no accounts, call log, metrics, dashboard, scheduler or files. Rust, and Blood in the first tables, also have no schema checks, and their functions are compiled in. onebase and Convex run a user's TypeScript.
- The load came from the same machine, over a private network without delay.
- A power cut wasn't tested.

## Run it

You need Linux with Docker, Bun, `udisksctl` and `mkfs.ext4`. Build the servers as their READMEs say, then from this folder:

```sh
export WORK=/tmp/limits ONEBASE_SERVER=$PWD/../../dist/onebase BLOOD_SERVER=$PWD/../onebase_blood RUST_SERVER=$PWD/../../experiments/rust/target/release/onebase-rust
export BLOOD_APP=$PWD/../app.js
mkdir -p $WORK
# Only with JavaScriptCore, which isn't in the container:
export BLOOD_LIBS=$WORK/libs && mkdir -p $BLOOD_LIBS
ldd $BLOOD_SERVER | awk '/=> / {print $3}' | grep -v 'libc.so\|libm.so' | xargs -I{} cp -L {} $BLOOD_LIBS

bun run.ts onebase mix live heavy fill
bun run.ts blood search grow
```

| Setting | What it does |
|---|---|
| `SERVER_CPUS`, `LOAD_CPUS` | CPU numbers for the server (two) and for the load |
| `LEVELS="mix=1000,2000 live=100"` | Tries other levels |
| `WIDE=1` | Needed above 64,000 connections |
| `LABEL` | What the results call this server |
| `SERVER_ENV="A=1 B=2"` | Environment variables for the server |
| `FILL_SECONDS`, `VECTORS` | How long `fill` writes, and how many vectors `search` starts with |
| `VERIFY_MEMORY=8g` | Memory for the check after the restart |

Results go to `results.jsonl` in `$WORK`. For Convex, also set `CONVEX_APP` to a folder with `convex/` from here and a `package.json`, and `CONVEX_MODULES` to a `node_modules` that has the `convex` package.

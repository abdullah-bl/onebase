---
title: Benchmarks
description: How onebase compared with self-hosted Convex on one machine, how we tested, and what we didn't test.
---

# Benchmarks

In our tests on one machine, onebase used far less memory than self-hosted Convex and was faster at writes and vector search. It lost no acknowledged writes when the process was killed.

In the first runs Convex won one test: it served a repeated scan about 5× faster, most likely from its query cache. onebase has since added its own [cache for repeated reads](#repeated-reads), and in a [rerun](#rerun-with-the-cache) the two were level on that test. onebase also doesn't isolate long-running functions, hasn't been tested through a power cut, and hasn't been compared with a tuned Convex. Read these numbers as one machine's results, not as a general ranking.

## Test setup

| | |
|---|---|
| Machine | NVIDIA DGX Spark: arm64, 20 cores (10 Cortex-X925, 10 Cortex-A725), 121 GiB RAM visible to Linux |
| Disk | Samsung NVMe, 4 TB (MZALC4T0HBL1), ext4 |
| OS | Linux with NVIDIA's kernel, Docker 29.6.2 |
| Containers | On the same disk, with no CPU or memory limits. Load went to one backend at a time |
| onebase | Docker image built from `main` after [PR #22](https://github.com/abdullah-bl/onebase/pull/22), Bun 1.4.4, SQLite in WAL mode. `synchronous=NORMAL` (the default) unless a row says `FULL` |
| Convex | `ghcr.io/convex/convex-backend:latest` (image `bb1c324d822c`) from the official self-hosted compose file, with default settings and its default SQLite storage |
| Load | Node 22 on the same machine, sending HTTP requests over loopback. Each worker waits for a reply before sending its next request |
| Dates | October 29–31, 2026. The [rerun](#rerun-with-the-cache) and the [CPU-bound comparison](#cpu-bound-functions) are from November 16, 2026 |

Both backends ran the same functions, apart from the imports (`convex/*` or `onebase/*`) and the filter syntax in the scan test. The crash and correctness functions exist only on onebase.

Each sustained test ran for 60 seconds. CPU and memory come from `docker stats`, sampled about every 2 seconds, where 100% is one core. `docker stats` reads lower than process RSS: a fresh onebase server on this machine showed about 46 MB RSS, against about 10 MiB in `docker stats`.

| Test | What each request does | Concurrent workers |
|---|---|---|
| ping | Query that returns a constant | 300 |
| scan | Query that filters a 2,000-document table, unindexed, matching nothing | 100 |
| write | Mutation that inserts a 1 KB document and deletes it | 100 |
| bigdoc | The same with a 512 KB document | 50 |
| mixed | Half ping, half write | 150 |
| vector | Action that searches 10,000 × 1536-dimension vectors for the top 10 | 50 |

## Results

### Sustained load

| Test | Requests/s: Convex | onebase | CPU: Convex | onebase | Memory: Convex | onebase |
|---|---|---|---|---|---|---|
| ping | 10,406 | 10,702 | 176% | 57% | 2,510 MiB | 32 MiB |
| scan | **12,936** | 2,467 | 222% | 102% | 2,514 MiB | 30 MiB |
| write | 971 | **10,665** | 268% | 61% | 3,035 MiB | 39 MiB |
| bigdoc | 805 | **1,383** | 375% | 105% | 3,199 MiB | 168 MiB |
| mixed | 2,048 | **11,388** | 298% | 54% | 3,181 MiB | 42 MiB |

No request failed on either side.

These results predate onebase's [cache for repeated reads](./functions.md#repeated-reads).

### Rerun with the cache

We ran the same five tests again on November 16, 2026, one 60-second round each, on the same machine and the same Convex image. onebase was built from commit `cc5035c`, after release 0.3.1, so it had the cache.

| Test | Requests/s: Convex | onebase | CPU: Convex | onebase | Memory: Convex | onebase |
|---|---|---|---|---|---|---|
| ping | 10,509 | 10,891 | 179% | 64% | 549 MiB | 43 MiB |
| scan | 12,337 | 12,578 | 217% | 65% | 553 MiB | 41 MiB |
| write | 1,085 | **10,540** | 304% | 62% | 1,056 MiB | 53 MiB |
| bigdoc | 856 | **1,156** | 404% | 108% | 1,215 MiB | 158 MiB |
| mixed | 2,233 | **10,870** | 329% | 54% | 1,184 MiB | 56 MiB |

No request failed on either side.

The scan is the only result that changed: onebase went from 2,467 to 12,578 requests/s and now matches Convex. Every scan in this test is the same query, so this measures a repeated read, which both backends can serve without running it again. The other four are within the variation between rounds.

Convex's memory is lower than in the first runs because its volume held less write history, not because anything was tuned. It wasn't a new volume either: Convex idled at 494 MiB before the first test.

### Writes and durability

| 1 KB writes | One at a time | 100 concurrent | Median latency at 100 |
|---|---|---|---|
| Convex (fsync policy unknown) | 59–60/s | 952–971/s | 101 ms |
| onebase `NORMAL` (no fsync per commit) | 372–463/s | 7,822–10,665/s | 9–13 ms |
| onebase `FULL` (fsync on commit) | 152/s | 4,389/s | 22 ms |

`FULL` is the fairer comparison if you assume Convex syncs every commit, but we don't know that it does. The ranges come from repeated rounds.

### Vector search

10,000 documents with 1536 dimensions.

| | Convex | onebase |
|---|---|---|
| One search at a time, median / p95 | 10 ms / 13 ms | 5 ms / 6 ms |
| With a filter, median | 9 ms | 5 ms |
| 200 searches at once | 1,130/s | 1,117/s |
| Sustained, 50 workers | 1,556–1,575/s | 2,099/s |
| CPU under sustained load | about 16.6 cores | about 7.9 cores |
| Memory under sustained load | 11.8 GiB | 363 MiB |
| Inserting the documents | 221–225/s (held back by Convex's write limit) | 1,415–1,528/s |

We only checked that each stored vector finds itself as the top hit (score 1.0 on both). We didn't compare recall.

### Repeated reads

These compare onebase with its cache and the commit before it, on SQLite. Convex wasn't part of this run. It also ran outside Docker on October 31, 2026, with four Bun processes generating the load instead of Node, so don't compare these numbers with the tables above. Each cell is the median of three 10-second rounds with 100 workers, except the last two rows, which are one 15-second round each.

| What the workers do | Before | With the cache |
|---|---|---|
| Repeat a scan of 2,000 documents, unindexed, matching nothing | 1,702/s | **114,323/s** |
| Repeat a read returning all 2,000 documents | 596/s | **8,841/s** |
| The scan, while a tenth of the workers write to the same table without changing its result | 1,674 scans/s, 158 writes/s | **71,843 scans/s, 5,969 writes/s** |
| The read returning everything, while a tenth of the workers write to that table, invalidating it each time | 590 reads/s, 57 writes/s | **6,859 reads/s, 518 writes/s** |
| Read 20,000 different small results, more than fit in the cache | 30,110/s, 132 MiB | **48,746/s**, 221 MiB |
| Read 20,000 different 4 KB results, far more than fit in the cache | **28,737/s**, 135 MiB | 27,540/s, 277 MiB |

The memory figures are process RSS at the end of the round. The limit (64 MB by default) counts cached results and an estimate of their bookkeeping, so the process grew by more than that: 89 MiB and 142 MiB in the last two rows. When most reads can't be reused, as in the last row, the cache costs memory and gains nothing. Set `ONEBASE_QUERY_CACHE_MB=0` for such an app.

1 KB writes didn't measurably slow down, with the cache empty or holding thousands of results: 13,581–14,515/s against 13,734–14,376/s before when empty, and 13,840–14,522/s against 14,044–14,576/s when full (three rounds each).

### CPU-bound functions

A mutation runs a fixed number of iterations of a small integer loop and returns a checksum. The caller measures the time. This ran once on each backend, on November 16, 2026, with the same builds as the rerun above.

| Iterations | Convex | onebase |
|---|---|---|
| 50 million | 44 ms | 43 ms |
| 500 million | 392 ms | 389 ms |
| 1 billion | 777 ms | 775 ms |
| 4 billion | failed after 1,006 ms | 3,093 ms |

The checksums matched wherever both finished, so both did the same work, at the same speed. Convex stopped the 4-billion run with a server error after about a second. We didn't look into why, but a limit of that size on a mutation is a protection onebase doesn't have.

We also sent pings while the 1-billion run was going, which took 794 ms on both:

| | Convex | onebase |
|---|---|---|
| Pings answered | 56 | 22 |
| Longest wait | 8 ms | **780 ms** |

Convex kept answering. On onebase one ping waited for the whole mutation, as in the [crash tests](#crash-and-correctness-tests) below.

### Default limits

| | Convex | onebase |
|---|---|---|
| One document | fails at 1 MiB | 32 MiB passed (largest tried) |
| Writes in one function | fails at 16,001 documents | 128,000 passed (largest tried) |
| Scan 100,000 documents in a query | fails, after about 15 s (it allows 32,000 scanned per query) | 91 ms |

Convex's limits are deliberate protections. Having fewer limits isn't simply better: at the time, nothing stopped a function on onebase from using up the server. onebase has since added [read and write limits](./functions.md#read-and-write-limits), set far above Convex's: 16 MB per document, 128,000 writes and 256,000 reads per call by default. The 32 MiB document above would now fail unless you raise the limit. Nothing yet limits CPU time inside a function, as the [crash tests](#crash-and-correctness-tests) show.

### Crash and correctness tests

These ran on onebase only, once each, with default settings.

| Test | Result |
|---|---|
| `kill -9` during writes, 20 clients | 32,606 writes acknowledged, 0 lost, 0 duplicated. Up again 311 ms after a manual restart |
| 200 concurrent increments of one document | All succeeded, returning exactly 1 to 200 |
| 30 updates on a live query | Final value correct, in order. 17 of the 30 were delivered because close updates merge |
| Vector search right after each write | 2,500 searches, each of a vector just written, 0 missed it (8 dimensions, outside Docker) |
| Pings during a 3-second CPU-bound mutation | **The ping waited 3,013 ms**, against 3 ms normally |

## Where onebase falls short

- **Long-running queries and mutations block the server.** They share the main thread, so CPU-bound code in one stalls every other request, as the last row above shows. [Time limits](./functions.md#time-limits) can't interrupt them while they never yield. On SQLite, a query that has proved slow now runs on [a worker thread](./functions.md#slow-queries-on-worker-threads) instead. Actions now run on [worker threads](./functions.md#worker-threads) and don't have this problem: in `bun run bench`, pings during a 0.8-second CPU-bound action waited at most 1 to 2.5 ms over three runs, against about 770 ms with actions on the main thread. A worker is stopped when its action runs out of time.
- **No memory limit per action.** Bun ignores the memory limits a worker asks for: one capped at 64 MB grew past 40 GB in our test. One action can still use up the server's memory.
- **Power loss is untested.** `kill -9` only tests a process crash. With the default `synchronous=NORMAL`, a power cut or OS crash can lose the most recent commits. Set `ONEBASE_SYNCHRONOUS=FULL` if you can't accept that, and expect the slower numbers above.
- **It writes more to disk.** An earlier version wrote 20.6 KB per 1 KB write, against Convex's 7.8 KB, and 545 KB per 512 KB write, against 8 KB. Convex seems to merge an insert and delete in one transaction, which flatters it here. We haven't repeated this since the write path changed.
- **Scans slow down as the database grows, even with other tables.** One scan of a 2,000-document table took 0.49 ms alone and 18.6 ms after adding 20,000 documents of 4 KB to a different table, in a single in-process run. We haven't found out why. The scan numbers here come from small databases, so they may flatter a large one. Use an index, or let the [cache](./functions.md#repeated-reads) absorb repeats.
- **The cache doesn't cover several instances.** Repeated reads are cached on SQLite only, so Postgres, MySQL and Turso run every read.
- **Vector search checks every vector.** Time grows with the size of the index. We tested up to 10,000 vectors, where it took 3, 4 and 5 ms at 1,000, 5,000 and 10,000. Convex may win on latency at larger sizes.
- **Vector search can drop off sharply.** An index over the memory budget (2,048 MB by default, or roughly 348,000 × 1536 vectors, and less on a small server) is read from the database file for every search, one search at a time. In our tests that took 0.55 seconds for 100,000 vectors and 3 seconds for 500,000, with the file cached in memory, and far longer from disk.
- **Vector search slows during writes.** In a run outside Docker, it managed 1,836 searches/s with 1 writer and 794 with 8. We don't have the same numbers for Convex.
- **SQLite means one server.** Postgres, MySQL and Turso are available for several instances, but none of them were benchmarked.

## What these tests don't show

- **Tuned Convex.** Convex ran with its defaults, including at most 16 queries and 16 mutations at once (64 actions, 8 scheduled jobs) and a 4 MiB/s write limit, and these may cap its write numbers. We didn't try raising them, or running on Postgres.
- **Convex Cloud.** Only the self-hosted backend was tested.
- **Fair memory numbers for Convex.** Its memory grows with stored write history. The volume had been through several rounds: idle memory was 2.4 GiB here, against 177 MiB on a younger volume.
- **Where the scan results come from.** The scan test repeats one query, so it measures each backend's cache, not how fast it scans. We didn't confirm that Convex's result came from its cache. Only the [rerun](#rerun-with-the-cache) had onebase's cache: the write, vector and limit numbers are from before it.
- **Repeatability.** Each sustained result is mostly a single run, and so is the rerun. Convex's write results varied by about 25% between rounds, so ignore smaller differences.
- **Other hardware.** Nothing was measured on x86-64. With 121 GiB of RAM, reads came from the page cache and never touched the disk. A smaller machine will behave differently.
- **A real network.** The load generator ran on the same machine and shared its CPU.
- **Live queries at scale.** We counted open WebSockets, but didn't measure delivering updates to many subscribers on either side.
- **Consistency.** We didn't compare the guarantees of Convex's optimistic concurrency with onebase's serial writes.
- **Long-running actions on Convex.** The [CPU-bound comparison](#cpu-bound-functions) covers a mutation, run once. We didn't compare actions, where onebase uses worker threads, or find out which Convex limit stopped the 4-billion run.

The scripts are in [`benchmarks/convex`](https://github.com/abdullah-bl/onebase/tree/main/benchmarks/convex), with the commands to rerun these tests. A few numbers have no script: disk writes per request, and the vector search runs outside Docker. The CPU test in the crash tests looped until `Date.now()` advanced, which can't work on Convex because its clock doesn't advance during a function. The [CPU-bound comparison](#cpu-bound-functions) uses the version that replaced it, with a fixed amount of computation. `bun run bench` in this repository is a different benchmark: it measures onebase's engine in-process, with no HTTP and no Convex.

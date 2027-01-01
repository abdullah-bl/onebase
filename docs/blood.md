---
title: The next server, in Blood
description: Why onebase's next server is written in Blood, what has changed so far, what's still missing, and how to try the preview.
theme: blood
---

# onebase in Blood

onebase's next server is a **native program**, written in [Blood](https://blood-lang.org). It runs **the same functions**, opens **the same database** and answers **the same clients**. With SQLite it does about **twice as much** on a small server, in less memory.

> **It's a preview.** What you install is still the server in TypeScript, on Bun, and nothing in it uses this one. Blood calls itself early pre-alpha. Don't put anything on it that you can't lose.

## Why rewrite it

The goal: a server with one or two cores should handle at least **twice as much**. On SQLite it nearly always does. On Postgres, with two cores and many clients, it handles 1.4 to 2.4 times as much.

In today's server, one JavaScript thread takes the connections, does the writes and answers most queries. A second core helps it little, and much of each call is onebase's own code rather than yours. In the new one, Blood and some C do that work, on several threads. Only your functions are still JavaScript.

| | Today's server | In Blood |
|---|---|---|
| Runs your functions in | JavaScriptCore, through Bun | [QuickJS](https://github.com/quickjs-ng/quickjs), compiled in |
| Connections, live queries, limits | TypeScript, one thread | Blood, a thread of their own |
| Simple queries | that same thread | an engine for each core |
| Writes | that same thread | an engine of its own; those that arrive together are saved together |
| A function that never ends | can hold up everyone, until a watchdog restarts the server | is stopped after 5 seconds, and others go on meanwhile |
| Download | 147 MB | 14 MB, 37 unpacked |

## What changed so far

It began as an experiment. Now it runs real onebase apps without changing them.

| 2026 | |
|---|---|
| Dec 26 | First server: queries, mutations and live queries on SQLite. The same day: a Postgres client written in Blood, reads on every core, limits for functions that never end, and staying up with more connections than fit in memory |
| Dec 27 | Everything that apps use: actions and HTTP routes on threads of their own, files in pieces, sign-in, the scheduler. Then speed, one kind of call after another |
| Dec 28 | Numbers, dates and sorting in every language. The changed QuickJS and SQLite passed those projects' own tests |
| Dec 29 | Every change is built and compared with today's server, on Intel and on ARM |
| Dec 30 | Programs to download, with each onebase release. The move to Blood 0.0.28 |
| Dec 31 | Live queries that read a range run again only if something in it changes |
| Jan 1, 2027 | `Temporal`, written in Blood. Sign-ins from outside providers are renewed before they run out. Live queries send only what changed in a large result. On Postgres, mutations that first look up who calls, or another document, are more than twice as fast as before, and those that compute what they search for 1.7 times. Going through a list and searching by a key made from each is twice as fast as before, and about 1.5 times if that key is a hash. "Find or add" for each of a list is three times as fast as before, and level with today's server. Actions and queries that compute a lot are about as fast as in today's server |

### What works

- **Your code as it is:** queries, mutations, actions, HTTP routes, crons, scheduled jobs, components, accounts and environment variables.
- **SQLite and Postgres,** with the tables onebase already uses. A SQLite file can move to the new server and back.
- **Live queries** with today's clients, and the dashboard.
- **Files** on disk or in S3-compatible storage, and **vector search**.
- **`onebase deploy`** pushes an app to it.

How we know: every change makes thousands of the same calls to both servers and compares each answer and error message.

## How fast it is

Calls a second, next to onebase 0.4.2 on the same machine. The red part of a bar is **the time Blood takes**, the whole length is onebase's.

### SQLite, one core

| | onebase | Blood | Times as many |
|---|---|---|---|
| Read one document | 54,918 | **113,668** | 2.1× |
| Read ten by an index | 25,572 | **88,041** | 3.4× |
| Change one field | 45,531 | **96,697** | 2.1× |
| Insert a document | 25,118 | **56,667** | 2.3× |
| Find one by an index and change it | 11,557 | **29,212** | 2.5× |
| Insert four documents | 8,811 | **15,043** | 1.7× |

### SQLite, two cores

| | onebase | Blood | Times as many |
|---|---|---|---|
| Read one document | 56,713 | **125,839** | 2.2× |
| Read ten by an index | 26,728 | **104,817** | 3.9× |
| Change one field | 47,375 | **134,762** | 2.8× |
| Insert a document | 31,601 | **72,052** | 2.3× |
| Find one by an index and change it | 12,926 | **33,888** | 2.6× |
| Insert four documents | 10,045 | **19,347** | 1.9× |

### Postgres, two cores

| | onebase | Blood | Times as many |
|---|---|---|---|
| Read one document | 53,571 | **76,654** | 1.4× |
| Read ten by an index | 34,892 | **82,609** | 2.4× |
| Change one field | 8,400 | **16,366** | 1.9× |
| Insert a document | 12,600 | **17,029** | 1.4× |
| Find one by an index and change it | 3,500 | **6,963** | 2.0× |
| Insert four documents | 6,447 | **9,534** | 1.5× |

Writes that arrive together are saved together, and that takes many of them. **With up to about ten clients at once the two are level,** and one client on its own waits about 0.25 ms longer for a write than with today's server.

### Memory and live updates

| One core, SQLite | onebase | Blood |
|---|---|---|
| Memory, idle | 52 MB | **31 MB** |
| Memory, at most in this test | 149 MB | **63 MB** |
| A new message reaches 500 live clients in | 4.3 ms | **2.6 ms** |
| Memory with 10,000 active clients, at most | 418 MB | **138 MB** |

Measured on December 31, 2026, on an ARM machine (NVIDIA DGX Spark): 120 clients on the same machine, every read a new one so that no cache helps, the median of three rounds that took turns. Postgres ran on other cores of that machine. Your app will gain less if its queries and mutations compute a lot: see below. The memory with 10,000 clients is from January 1, 2027, next to onebase 0.4.4, [measured another way](https://github.com/abdullah-bl/onebase/blob/main/blood/limits/README.md#how-little-memory-10000-active-clients-need).

## What it's worse at

Your functions run in an engine **without a compiler**, except for actions and queries that compute a lot.

- **Mutations that compute a lot** are slower: 2 to 6 times if they work with objects and text, 10 to 40 times if they only calculate. An app with many of them is better off with today's server.
- **Actions and queries that compute a lot** are only fast with `onebase serve --blood`. They run in a second process then, in Bun, at about the speed of today's server. It starts when it's needed, takes about 120 MB, and stops after 30 seconds without work. Set `ONEBASE_HEAVY=off` if your server doesn't have that much memory. The same goes for HTTP routes.
- **A single client writing to Postgres** waits a little longer than with today's server: about 2.0 ms instead of 1.8 for an insert.
- **MySQL, libSQL and Turso** stay with today's server.
- **Up to onebase 0.4.2, don't run it beside another server on one Postgres database.** When both change the same document, a mutation that catches an error of another one can be saved twice, and live queries can show an old result. That's fixed in 0.4.3.
- **It only runs on Linux,** with glibc 2.34 or newer (Debian 12, Ubuntu 22.04 or later). Alpine won't do.
- **Cryptography in Blood is unaudited.** So passwords, signatures and encryption are left to libraries people trust, and HTTPS to a proxy in front.

## Try it

Take it from a [release](https://github.com/abdullah-bl/onebase/releases). It starts **empty** and gets your app from `onebase deploy`.

```bash
sudo apt install ca-certificates libcurl4 libargon2-1 libssl3
curl -LO https://github.com/abdullah-bl/onebase/releases/latest/download/onebase_blood-linux-x64.tar.gz   # or linux-arm64
tar xzf onebase_blood-linux-x64.tar.gz
cd onebase_blood-linux-x64
./onebase_blood
```

Then, in your app's folder, with the key that the server wrote to `admin.key`:

```bash
ONEBASE_DEPLOY_KEY=<key> onebase deploy --url http://127.0.0.1:8090
```

From 0.4.3 on, you can also run your functions folder with one flag. Put `onebase_blood` next to `onebase`, or anywhere in your `$PATH`:

```bash
onebase serve --blood
```

`onebase dev --blood` works the same way while you develop. All options of `serve` work with it, also [backups](./backups.md), `--cors` and [time limits](./functions.md#time-limits).

It uses the same data, so you can **switch back** by leaving the flag out.

Something behaves differently from today's server? That's a bug we want to know about: [open an issue](https://github.com/abdullah-bl/onebase/issues).

## What's left

No date yet. Before it can take over, Blood itself has to settle down. It still changes from version to version.

The details are in the repository: [how it's built, and every measurement](https://github.com/abdullah-bl/onebase/blob/main/blood/README.md), and [the migration list](https://github.com/abdullah-bl/onebase/blob/main/blood/MIGRATION.md).

---
title: Functions
description: Queries, mutations, actions, internal functions, validation and errors.
---

# Functions

Each file in `onebase/` is a module, and each exported function becomes an endpoint named `module:export`. For example, `onebase/messages.ts` exporting `list` becomes `messages:list`, which clients reference as `api.messages.list`. Subfolders nest: `onebase/admin/users.ts` → `api.admin.users.fn`.

Import the builders from `./_generated/server`. They're typed for your schema.

## Queries

Queries read data. They're read-only, see a consistent snapshot, and clients can subscribe to them.

```ts
import { v } from "onebase/values";
import { query } from "./_generated/server";

export const byAuthor = query({
  args: { author: v.id("users") },
  handler: async (ctx, { author }) => {
    return await ctx.db
      .query("posts")
      .withIndex("by_author", (q) => q.eq("author", author))
      .order("desc")
      .take(20);
  },
});
```

A subscribed query re-runs only when a write could change its result. Identical subscriptions (same function, arguments and user) share a single execution. A query that never calls `ctx.auth.getUserIdentity()` is the same for everyone, so all its subscribers share one, whoever they are.

### Repeated reads

One-off reads (`client.query()` and `POST /api/query`) reuse an earlier result when the function, arguments and user are the same and no write since could have changed it. They never return data older than a write that has already been acknowledged, and identical reads arriving together share one run. Results are dropped when a write could affect them or when new code is deployed, and the least recently used go first once they reach `ONEBASE_QUERY_CACHE_MB` (default 64). Set it to `0` to run every read. That limit counts results and an estimate of their bookkeeping, not all the memory they cost: in [our tests](./benchmarks.md#repeated-reads) the process grew by 89–142 MiB at the default.

This applies on SQLite only. With Postgres, MySQL or Turso, other instances learn about commits a moment later, so every read runs. `POST /api/run` and `ctx.runQuery` always run the query too.

A query that reads the clock or a random source (`Date.now()`, `new Date()`, `Temporal.Now`, `Math.random()`, `performance.now()`, `crypto.randomUUID()` or `crypto.getRandomValues()`) runs for every read, so its one-off results stay as fresh as before. onebase can't see other things a query might depend on, such as a file, an environment variable or a module-level variable. A result based on those stays until a write or deploy drops it, which is also how a subscribed query behaves.

There is one difference for a subscribed query that read no documents, such as one that only looks at who is signed in. No write can change its result, except through something onebase can't see (or the clock), so it re-runs for other clients' writes at most once a second. A module-level variable that changed can reach its subscribers up to a second after the write. The client that made the write still gets its own queries' results together with the write's, and signing in or out takes effect at once.

### Live queries on worker threads

After a write, every live query it affects runs again (after a deploy, every live query there is). The write only waits for its own client's queries. The rest re-run in the background, but on the main thread. With many per-user subscriptions to one query, say 2,000 users each watching their own feed, that can be tens of milliseconds of main-thread work per write.

On SQLite, a large fan-out moves to worker threads. A round of background re-runs starts on the main thread; if it is still going after 4 milliseconds, the rest of it is sent to query workers. So a write that a handful of queries depend on is handled exactly as before, with no thread in between and no worker started, while one that thousands depend on stops taking the main thread's time. The first worker starts the first time a round runs that long, and the main thread carries on until it has loaded your code.

Each worker loads its own copy of your code and opens its own read-only connection to the database file. A re-run is sent to a worker only after the write that caused it has committed, so it always sees that write. Everything else still runs on the main thread, unless the query is [a slow one](#slow-queries-on-worker-threads):

- a subscription's first result
- the queries a write waits for
- one-off reads

`ONEBASE_QUERY_WORKERS` sets how many workers there may be. The default is 2, or 1 on a machine with two cores and none with one. `0` keeps every query on the main thread. More than 2 gets a very large fan-out to its subscribers sooner, but takes little more off the main thread.

A query on a worker can do everything a query can, with the same results and errors. Like action workers, each has its own copy of your modules, so a module-level variable a query reads isn't shared with the main thread. It also gets the same read limit and the same time limit. One that runs past its time limit is stopped with its worker, even in the middle of `while (true) {}`. A new worker takes its place.

The dashboard uses a query worker too, to [sort or filter a large table](./dashboard.md#finding-data), one page at a time.

### Slow queries on worker threads

While a query runs on the main thread, everyone else waits. So on SQLite, a query that has proved slow runs on a query worker from then on, whoever asks for it: one-off reads (`client.query()` and `POST /api/query`), a subscription's first result, and every re-run. A query has proved slow when two runs in a row took 2 milliseconds or more, or when its very first run took 20. One or two quick runs bring it back to the main thread. An app whose queries are all quick never starts a worker for this.

- **A client sees no difference.** A read still includes every write that was answered before it was sent, each run reads one snapshot, and calls on one connection are answered in the order they were made. So what a client calls right after its own slow query waits for that query, as before. Its live queries, and everyone else, don't. Only HTTP requests sent at the same time may now be answered in another order.
- **When the workers are busy,** a slow query waits for about three times as long as it usually takes. Then the main thread runs it after all.
- **Module-level variables:** each worker has its own copy, so a slow query may see another value than a mutation or a quick query does. Keep what functions share in the database. If a query relies on such a variable, turn this off.
- **Not covered:** queries called with `ctx.runQuery` from actions, HTTP routes and MCP tools, and `POST /api/run`, run on the main thread, and so do all queries on Postgres, MySQL and Turso.

`ONEBASE_SLOW_QUERY_MS` sets from how many milliseconds on a run counts as slow (default `2`). `0` turns this off, and leaves the workers to live queries.

### When queries stay on the main thread

Two cases run on the main thread from then on: a query that uses a function handle, and every query if the workers can't load your code (with a warning). After a deploy, or a change to environment variables, no result from the old code is delivered: queries running on the old code's workers run again on the new code.

Each worker costs about 15–30 MB of memory once it has started; workers beyond the first stop again after 30 idle seconds. Measured with `bun scripts/bench-query-workers.ts`: 2,000 per-user subscribers to one query, on a 20-core machine.

| Query | Workers | Main thread busy per write | Longest stall | Until all are updated |
| --- | --- | --- | --- | --- |
| Reads ~50 documents, filters in JS | 0 | 100 ms | 8 ms | 86 ms |
| | 1 | 20 ms | 4 ms | 84 ms |
| | 2 (default) | 26 ms | 4 ms | 48 ms |
| | 4 | 25 ms | 4 ms | 36 ms |
| Two indexed reads | 0 | 36 ms | 7 ms | 37 ms |
| | 2 (default) | 27 ms | 4 ms | 33 ms |

With 10 subscribers (`SUBSCRIBERS=10`) the numbers are the same with and without workers, because none is started: every subscriber is updated in under a millisecond.

The write itself returns in 1–3 ms either way. Finding the affected queries and sending each subscriber its result stay on the main thread, so the cheaper the query, the less workers save.

Workers are off in dev mode, for in-memory databases, and for code passed to the runtime in memory. Postgres, MySQL and libSQL always run queries on the main thread.

## Mutations

Mutations write data in a transaction: either all of their writes happen, or none do.

```ts
import { OneBaseError, v } from "onebase/values";
import { mutation } from "./_generated/server";

export const publish = mutation({
  args: { id: v.id("posts") },
  handler: async (ctx, { id }) => {
    const post = await ctx.db.get(id);
    if (!post) throw new OneBaseError("Post not found");
    await ctx.db.patch(id, { published: true });
  },
});
```

Inside a mutation you can use:
- `ctx.runQuery` and `ctx.runMutation`, which run in the same transaction.
- `ctx.scheduler`, whose jobs only happen if the mutation commits.
- `ctx.storage`.

**A mutation called with `ctx.runMutation` is all or nothing by itself.** If it throws and you catch the error, its writes are undone and yours stay. Nested mutations of one caller run one after another, in the order they were called, even under `Promise.all`; the caller's own reads and writes wait while one runs, so they're never undone with it.

**Await every `ctx` call.** A write or nested mutation that began before the function returned still finishes with it. Anything a function tries after it has returned or thrown is refused with an error, since its transaction has ended. An error nobody handled, such as a rejected promise that wasn't awaited, is logged with the function's name and doesn't stop the server.

**Write many documents at the same time**, with `await Promise.all(docs.map((doc) => ctx.db.patch(doc._id, { done: true })))`. A loop that awaits each one takes at least one round trip per document with a database on another machine, and other writes wait for the mutation meanwhile.

## Actions

Actions are for side effects: calling APIs, sending email, running AI models. They don't have `ctx.db`. Read with `ctx.runQuery` and write with `ctx.runMutation`.

```ts
import { v } from "onebase/values";
import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import OpenAI from "openai"; // any npm package works

export const summarize = action({
  args: { id: v.id("posts") },
  handler: async (ctx, { id }) => {
    const post = await ctx.runQuery(internal.posts.get, { id });
    const summary = await new OpenAI().responses.create({ model: "gpt-5", input: post!.title });
    await ctx.runMutation(internal.posts.setSummary, { id, summary: summary.output_text });
  },
});
```

Every function runs in Bun, so `node:*` modules and npm packages work in queries and mutations too. **`fetch()` is the exception: only actions can call it.** A query re-runs whenever its data changes, and a mutation holds the write lock and may be retried when it conflicts with another instance (see [Databases](./databases.md)), so outside calls belong in actions. Calling `fetch()` from a query or mutation fails with an error that says so.

### Worker threads

Actions, including [HTTP actions](./http-actions.md), run on worker threads, so a CPU-heavy action doesn't hold up other requests. Queries and mutations run on the main thread. There is one worker per CPU core, up to 8. They start with the first action, and extra workers stop after 30 seconds without work. `ONEBASE_ACTION_WORKERS` sets how many there are, and `0` runs actions on the main thread.

A worker runs several actions at once, since most of them spend their time waiting on `fetch()`. A new action goes to an idle worker while there are fewer than the maximum. All workers together send a limited number of requests at a time: see [Calls to slow services](./deployment.md#calls-to-slow-services).

Each worker loads its own copy of your code: the functions folder, or the bundle from `onebase deploy`. So:

- **Top-level code runs once per worker**, and once on the main thread. A variable at the top of a file isn't shared between workers, or with queries and mutations.
- **Values are copied between threads.** Arguments, return values and everything passed to `ctx` must be plain values, `Blob`s, `Date`s or typed arrays. Class instances arrive as plain objects, and functions can't be passed at all. Errors keep their message, and a `OneBaseError` keeps its `data`.
- **Await every `ctx` call.** One still running when its action returns fails with an error, as on Convex.
- **An HTTP action gets its request body in full** before it starts. Its response body streams back.

Each worker costs about 6 to 9 MB of memory. The first action on a new worker waits about 20 ms for it to load the code, and each action call or `ctx` call costs about 0.05 ms more than on the main thread. There's no memory limit per action: Bun doesn't enforce the limits a worker asks for.

Code given to the runtime as objects rather than loaded from a folder or bundle (when embedding the runtime in your own program) runs its actions on the main thread. So does code whose workers find different functions from the main thread, for example because a file checks `Bun.isMainThread`. The server then logs a warning.

## Internal functions

`internalQuery`, `internalMutation` and `internalAction` can't be called by clients, only from other functions, the scheduler and crons. Reference them through `internal` instead of `api`:

```ts
import { internal } from "./_generated/api";
await ctx.scheduler.runAfter(0, internal.emails.send, { to });
```

## Arguments and return values

`args` is validated before the handler runs. A bad call fails with a clear message, and the handler's `args` parameter is fully typed.

```
Invalid arguments for "messages:send":
  - args.body is required (expected v.string())
```

Use `args: {}` for functions that take no arguments. `onebase doctor` warns about functions without `args`, since they accept any input. You can also declare `returns: v.array(...)` to check what a function returns.

## Errors

`throw new OneBaseError("message")`, or `new OneBaseError({ code: "LIMIT", max: 5 })`, for errors the caller should see. The client receives the message and the `data`.

Any other error appears as `Server Error` to clients in production; the full message is logged on the server. In `onebase dev` every message is shown.

## Time limits

A query or mutation may run for 10 seconds, and an action (including an HTTP action) for 10 minutes. A call that runs longer fails with `notes:list didn't finish within the query time limit (10s).` A mutation's writes are rolled back.

An action's worker is stopped when its time is up, even in the middle of `while (true) {}`. Other actions running on the same worker finish first if the worker still responds. If it doesn't, they fail too, since they were stuck behind it.

Queries and mutations run on the main thread, and JavaScript can't stop a function in the middle of an `await`. So a query or mutation keeps running until it next yields. Anything it then tries fails with the same error, so it can't read or write any more, call other functions, or schedule them. Code that never yields, such as `while (true) {}`, can't be stopped this way and blocks the whole server. (On a [query worker](#slow-queries-on-worker-threads) it can: the worker is stopped.) The same goes for actions with `ONEBASE_ACTION_WORKERS=0`.

**The watchdog.** For that last case, `onebase serve` runs a second thread that only watches whether the main one is still turning. When it has been stuck for 30 seconds, the process prints which function started last and stops itself, so whatever runs it (systemd, Docker, Fly) starts a fresh one: a server that would have hung until someone noticed is back in seconds. It stops with `SIGKILL` (as a container's main process, which can't be killed that way, it exits with the same code, 137), since a stuck server can't shut down politely; nothing committed is lost. Docker only starts it again if the container has a [restart policy](./deployment.md#docker). `ONEBASE_WATCHDOG` sets the wait (`2m`) or turns it off (`off`). Under `onebase dev` the server stops and comes back the next time you save a file.

The limit counts from when the call gets its database snapshot (a query), the write lock (a mutation) or a worker (an action), not from when it was queued. A mutation called from a mutation shares its caller's limit; one called from an action gets its own.

Change the limits with `ONEBASE_QUERY_TIMEOUT`, `ONEBASE_MUTATION_TIMEOUT` and `ONEBASE_ACTION_TIMEOUT`, e.g. `30s`, `2m`, or `off`. Keep mutations short: while one runs, every other write waits for it.

**Expected duration.** The [dashboard](./dashboard.md) lists a function as slow when its p95 passes 1 second for a query or mutation, or 10 seconds for an action. Some work is long by nature, such as an action that streams a language model's answer. For that work, say how long a call normally takes, in milliseconds. The dashboard then flags the function only when it is slower than that:

```ts
export const answer = internalAction({
  args: { turnId: v.id("turns") },
  expectedMs: 3 * 60_000, // a full answer from the local model
  handler: async (ctx, { turnId }) => { /* ... */ },
});
```

`expectedMs` changes only the dashboard's warning, not the time limit. Keep it below the limit: a call that reaches the limit is stopped, so a larger value could never be passed, and the server warns about it at startup. An [HTTP action](./http-actions.md) takes it as a second argument, `httpAction(handler, { expectedMs })`, and an [MCP tool](./mcp.md) takes it next to `args`.

`expectedMs: Infinity` turns the warning off. It is for a wrapper that lasts as long as the function it runs. The work queue's and workflows' runners set it; the function they run has its own metrics, which show whether it is slow.

## Read and write limits

One query or mutation may read and write only so much. The defaults are far above Convex's, and are there to stop a runaway call from filling memory or holding the write lock, not to shape normal code.

| | Default | Convex | Set with |
|---|---|---|---|
| Documents read by one query or mutation | 256,000 | 32,000 | `ONEBASE_MAX_READS` |
| Documents written by one mutation | 128,000 | 16,000 | `ONEBASE_MAX_WRITES` |
| Data written by one mutation | 128 MB | 16 MiB | `ONEBASE_MAX_WRITE_MB` |
| One document | 16 MB | 1 MiB | `ONEBASE_MAX_DOCUMENT_MB` |

Set any of them to `off` to remove it. Sizes are of the document as stored JSON.

- **Reads** are the documents `db.get()` and `db.query()` hand your function. Unlike Convex, documents that `.filter()` leaves out don't count, because the database drops them before your code sees them. `.count()` counts as reading every document it counts, though it loads none. The [time limit](#time-limits) covers a slow scan. A query never loads more rows than it has left, so `.collect()` on a huge table fails without loading the whole table into memory.
- **Writes** are every insert, patch, replace and delete, including those made by mutations called with `ctx.runMutation()`, components and table hooks in the same transaction.
- **Going over a total fails the call.** The error is thrown again on every later read or write and when the function returns, so catching it doesn't help. A mutation's writes are rolled back.
- **A document over the size limit** is refused like an invalid one. Nothing is written, and the function may catch the error and carry on.
- Actions have no limits of their own: each `ctx.runQuery()` and `ctx.runMutation()` they make gets its own. Dashboard edits aren't limited.

To work through more data than this, read with `.paginate()` and write in batches, each a mutation scheduled by the last with `ctx.scheduler.runAfter(0, ...)`, or use the [work queue](./work-queue.md).

## The context object

| | query | mutation | action |
|---|:-:|:-:|:-:|
| `ctx.db` | read | read + write | – |
| `ctx.auth.getUserIdentity()` | ✓ | ✓ | ✓ |
| `ctx.storage` | read | + upload, delete | + store, get |
| `ctx.scheduler` | – | ✓ (transactional) | ✓ |
| `ctx.runQuery` | – | ✓ | ✓ |
| `ctx.runMutation` | – | ✓ | ✓ |
| `ctx.runAction` | – | – | ✓ |

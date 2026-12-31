---
title: How it works
description: The architecture — storage, transactions, reactivity and the sync protocol.
---

# How it works

onebase is about 4,000 lines of TypeScript running in a single Bun process.

```
 browser ──WebSocket /api/sync──┐
 scripts ──HTTP /api/*──────────┤
                                ▼
                      ┌──────────────────┐     ┌─────────────────────┐
                      │   HTTP / WS      │     │ subscriptions        │
                      │   server         │────▶│ (shared, re-run on   │
                      └────────┬─────────┘     │  matching commits)   │
                               ▼               └──────────▲──────────┘
                      ┌──────────────────┐                │ commit events
                      │     runtime      │────────────────┘
                      │ validate · run · │◀──── scheduler · crons
                      │ ctx.db · storage │
                      └────────┬─────────┘
                               ▼
              ┌────────────── driver ──────────────┐
              │ SQLite │ Postgres │ MySQL │ libSQL │
              └────────────────────────────────────┘
```

## Storage

All documents live in one table: `documents(id, tbl, ct, doc)`. Each schema index becomes a **partial expression index**:

```sql
CREATE INDEX cl_messages__by_channel ON documents(json_extract(doc, '$.channel'), ct, id)
  WHERE tbl = 'messages';
```

Queries compile to SQL against those same expressions, so the database's own planner chooses an index for `withIndex` and for `.filter()` alike. The exception is SQLite and libSQL, where the SQL names the index if it's clear which one is best: the one `withIndex` asks for, or one whose fields are all pinned by equality, also in `.filter()`. Left alone, their planner may read the whole table instead, by statistics that make it look small. When several indexes could each look up a different field, the planner chooses. On SQLite, once a query has taken over a millisecond that way twice, onebase checks how far each index goes for the values asked for (is there a 100th entry, a 200th?) and reads one that ends much sooner, if there is one. `ONEBASE_INDEX_CHOICE_MS` sets another limit, and `off` leaves it all to the planner. Later pages are read as a few exact stretches of the index, so a page deep in a large table costs about as much as an early one. Ordering is always `(index fields…, ct, id)`, which also makes pagination cursors stable.

## Search indexes

On SQLite and Turso, each search index is an FTS5 table, kept in step with the documents table inside the same transaction as each write. On Postgres it's a GIN expression index on the documents table, and on MySQL a `FULLTEXT` side table. See [Search](./search.md).

Vector indexes work the same way: a side table of float32 vectors on SQLite and Turso, and a pgvector HNSW expression index on Postgres. See [Vector search](./vector-search.md).

## Transactions

- **Mutations** run one at a time per process, each all or nothing. The ones waiting for their turn share a transaction on SQLite and Postgres, each in a savepoint, and are answered once it has committed. On Postgres transactions are `SERIALIZABLE` and retried on serialization failures, so several instances can write concurrently without lost updates.
- **Nested `ctx.runMutation`** calls use savepoints. Savepoints are a stack, so calls that start together run one after another, and the caller's own reads and writes wait for them.
- **Queries** read a consistent snapshot: a separate WAL reader connection on SQLite, `REPEATABLE READ` on Postgres. There, runs of the same query function that wait for a connection at the same moment share one read-only transaction: when a write concerns the live queries of a thousand signed-in users, that saves most of the trips to the database. Only the snapshot is shared. Each run makes all its own reads, and if one's statement fails, the others it hits run again by themselves.

## Reactivity

Each query run records what it read:
- **Ids** from `db.get(id)`.
- **Ranges:** table plus equality conditions from `withIndex(...eq...)` and `.filter(eq...)`, such as `messages where channel = X`.
- **Bounds:** `gt` / `gte` / `lt` / `lte` conditions from `withIndex`.
- **The scanned slice:** for `take(n)`, `first()`, `paginate()` and a `for await` loop that stops early, the part of the index order that was actually read, from the cursor to the last row returned.

Each commit produces a list of writes, with each document's before and after state. A subscription re-runs only if one of the writes touched an id it read, or a document (old or new version) falls inside one of its ranges. A new message in channel A never re-runs the query for channel B. Editing an old message doesn't re-run a "latest 50" query it isn't part of, and a new message doesn't re-run an older pinned page of `usePaginatedQuery`.

The [aggregate component](./aggregate.md) keeps many items in one tree of documents, so by documents alone every write would affect every query over it. There the write also says which item came and went, and each query which items its answer depends on.

Deciding whether a document falls inside a slice means comparing values the way the database orders its index. When that can't be decided in JS (Postgres compares strings by collation, for example), the subscription re-runs to be safe.

Identical subscriptions (same function, arguments and user) share one execution. A query that never asks who is calling (`ctx.auth.getUserIdentity()`, directly or in a query it calls) is the same for everyone, so all its subscribers share one execution, signed in or not: a public feed watched by 10,000 people re-runs once per change. onebase learns this from the query's first run, and if a later run does read the identity, the query goes back to one execution per user before anyone is sent that result.

Results are compared as JSON and pushed only when they change. The server keeps a live result only as that JSON, and once when a query gives many users the same. What is sent is the whole result or, when a little changed in a large one, the [difference](./client-protocol.md#deltas-optional) to the client's last result, worked out once for everyone who has the same one. The client checks what it makes of a difference before it shows it. A client that reconnects names the large results it still has, and gets only those that are different now. A mutation's response is sent after the queries its own connection subscribes to have been updated, so a client that awaits a mutation sees its own queries up to date. Other clients' queries re-run in the background, a few at a time, right after: the writer doesn't wait for them, and requests are served in between. On SQLite, the same goes for the first results of many clients that connect at once, as after a restart: they come in the order they were asked for. A read made after a write never gets a result from before it. Over the WebSocket, the updates that follow a client's own mutation are held back and sent together with its result as one `transition` message, which is what lets [optimistic updates](./client.md#optimistic-updates) switch to real data without flicker.

**With several instances,** each commit is also broadcast inside the transaction, so it's delivered only if the transaction commits. Postgres uses `pg_notify`; libSQL uses a commit-log table. Large commits are sent as "these tables changed".

## Sync protocol

JSON messages over one WebSocket:

```js
// client → server
{ type: "auth", token }
{ type: "sub", id: 1, path: "messages:list", args: { channel } }
{ type: "unsub", id: 1 }
{ type: "call", requestId: 7, kind: "mutation", path: "messages:send", args: { … } }

// server → client
{ type: "update", id: 1, ok: true, value: [ … ] }
{ type: "result", requestId: 7, ok: true, value: "k3m8…" }
{ type: "transition", updates: [ … ], results: [ … ] } // a mutation's result with the updates that include it
```

## Single-file binaries

`bun build --compile` bundles the runtime. Function files on disk import `onebase/server` and `onebase/values`. A Bun runtime plugin serves those imports from inside the binary, so no `node_modules` is needed on the server. `onebase build` goes a step further and imports your functions and `public/` files statically, embedding them in the binary.

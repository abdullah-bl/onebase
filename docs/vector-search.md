---
title: Vector search
description: Vector indexes — defining them, ctx.vectorSearch in actions, filters, limits and how each database runs them.
---

# Vector search

A vector index finds the documents whose vector (an embedding, say) is closest to a query vector, by cosine similarity. The API is the same as Convex's.

## Define a vector index

```ts
// onebase/schema.ts
foods: defineTable({
  description: v.string(),
  cuisine: v.string(),
  embedding: v.optional(v.array(v.float64())),
}).vectorIndex("by_embedding", {
  vectorField: "embedding", // an array of numbers
  dimensions: 1536,         // every vector's length, from 2 to 4096
  filterFields: ["cuisine"], // optional: fields you can narrow results by
}),
```

The index is created at startup, or by [`onebase deploy`](./deployment.md#onebase-deploy), and filled from the documents already in the table. After that, every insert, patch, replace and delete keeps it up to date in the same transaction. Removing it from `schema.ts` drops it, and changing `dimensions` rebuilds it.

A document without the field isn't indexed. Writing any other value than an array of `dimensions` numbers fails the mutation with an error that names the field and index.

## Search

Like Convex, vector search runs in actions, where you'll usually call an embedding API first:

```ts
export const similarFoods = action({
  args: { text: v.string(), cuisine: v.optional(v.string()) },
  handler: async (ctx, { text, cuisine }) => {
    const vector = await embed(text); // your embedding API
    const results = await ctx.vectorSearch("foods", "by_embedding", {
      vector,
      limit: 16,
      filter: cuisine ? (q) => q.eq("cuisine", cuisine) : undefined,
    });
    // [{ _id, _score }, ...], most similar first
    return await ctx.runQuery(internal.foods.fetchResults, { ids: results.map((r) => r._id) });
  },
});
```

- **Results:** `{ _id, _score }` for each match, most similar first. `_score` is the cosine similarity, from -1 (opposite) to 1 (same direction). Load the documents with `ctx.runQuery()`.
- **`limit`:** from 1 to 256, default 10.
- **`filter`:** `q.eq(field, value)` on a `filterFields` field, and `q.or(...)` to match any of several: `(q) => q.or(q.eq("cuisine", "French"), q.eq("cuisine", "Thai"))`.
- **The query vector** must have `dimensions` numbers and can't be all zeros.

## How each database runs it

| Database | How | Scale |
|---|---|---|
| **SQLite** | A side table of float32 vectors per index, with a copy in memory that worker threads compare with WebAssembly SIMD. Every matching vector is compared, so results are exact, up to float32 rounding when scores nearly tie. | Linear: about 2 ms of work per search over 10k vectors of 1536 dimensions, and searches run side by side. See [Memory and threads](#memory-and-threads-on-sqlite). |
| **Turso / libSQL** | The same side table, compared with libSQL's built-in `vector_distance_cos`. Exact, and the comparison runs in the database. | Linear, like SQLite. |
| **Postgres** | An HNSW index from [pgvector](https://github.com/pgvector/pgvector) on the documents table, so writes need no extra work. onebase runs `CREATE EXTENSION IF NOT EXISTS vector`; the database user needs the right to do that, or create the extension yourself. With a `filter`, see [Filters on Postgres](#filters-on-postgres). | Large tables. HNSW is approximate: results are very close but not guaranteed to be the exact nearest. Indexes over 2000 dimensions are searched without an index. |
| **MySQL** | MySQL Community has no vector distance function, so onebase reads the matching documents' vectors and ranks them in the server. Exact. | Small tables only: every search reads every matching vector. |

The SQLite side tables are stored in the same file as the documents, so [backups](./backups.md) include them, and vectors are stored the way libSQL stores `F32_BLOB` values.

## Filters on Postgres

A search with a `filter` returns as many documents as match, up to `limit`. How it finds them depends on how many match:

- **Few:** it compares them one by one, so the results are exact. That's up to 1,000 documents, or 650 with vectors of 1536 dimensions, and up to 5,000 where that's less work than using the vector index.
- **Many:** it uses the vector index, which is approximate, like a search without a filter. On our test data, 25,000 made-up vectors of 1536 dimensions around 200 topics, it found 96 to 100% of the exact nearest. With vectors of random numbers, which have no such groups, it found 76 to 91%. If the index finds fewer than `limit`, the documents are compared one by one after all, which takes about 0.1 ms each.

For this, each field in `filterFields` gets a small index, unless one of the table's own indexes starts with that field. onebase makes and removes them with the schema, and builds them the first time a version that has them starts: about 3 seconds for 100,000 documents, while other servers go on reading and writing.

## Memory and threads on SQLite

An index is loaded into memory by the first search that uses it, so indexes nobody searches cost nothing, and it's dropped again after 30 minutes without a search. Writes reach it in the same order they commit: a search sees every committed write and nothing that was rolled back.

Loading a big index takes a while: about 4 seconds for 100,000 vectors of 1536 dimensions with a filter field, on our test machine. Searches of that index wait for it, sharing one load, while other reads and writes carry on. The same goes for catching up after a bulk import.

Vectors take `dimensions × 4` bytes each, about 60 MB for 10k vectors of 1536 dimensions, and room is added by doubling. All indexes together may use `ONEBASE_VECTOR_MEMORY_MB`. The default is `2048`, about 348,000 vectors of 1536 dimensions, or less on a server with little memory: what its limit leaves after 192 MB for everything else. With 512 MB that's 320 MB, about 54,000 such vectors.

An index that doesn't fit is searched in the database file instead, by a worker thread that reads every vector. The results are the same and other requests carry on, but searches take longer and run one at a time. On our test machine, a search of 100,000 vectors of 1536 dimensions took 0.55 seconds that way, and 3 seconds for 500,000. That's with the file in the operating system's cache. A server whose memory is much smaller than the index reads it from disk each time, which took a minute for 100,000 vectors with a 512 MB limit on a busy disk, so give it more memory if you can. Once an index has shrunk enough to fit, it's loaded into memory again. Set the variable to `0` to never keep vectors in memory.

Searches of larger indexes (over about a million numbers: 700 vectors of 1536 dimensions) run on worker threads, so they don't hold up other requests or each other. The workers start with the first such search and stop when no index is left in memory. There are up to 8, one less than the CPU cores; `ONEBASE_VECTOR_WORKERS` sets how many, and `0` keeps all searches on the main thread, where one of an index that isn't in memory holds up everything else.

Writes and searches don't wait for each other: a search compares the vectors as they were when it started, and sees every write committed before that.

`onebase doctor` checks that `vectorField` and `filterFields` exist and that the vector field holds arrays of numbers.

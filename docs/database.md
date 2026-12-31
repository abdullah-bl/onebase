---
title: Database
description: Reading and writing documents with ctx.db — indexes, filters, ordering and pagination.
---

# Database

## Reading

```ts
const post = await ctx.db.get(id);                 // document or null
const all = await ctx.db.query("posts").collect(); // every document, oldest first
```

A query is built from these steps, in order:

```ts
ctx.db
  .query("posts")                                        // 1. table
  .withIndex("by_author", (q) => q.eq("author", userId)) // 2. optional: index range
  .order("desc")                                         // 3. optional: "asc" (default) or "desc"
  .filter((q) => q.gt(q.field("views"), 100))           // 4. optional: more conditions
  .take(10);                                             // 5. collect() | take(n) | first() | unique() | count() | paginate(opts)
```

| Ending | Returns |
|---|---|
| `.collect()` | every match |
| `.take(n)` | up to `n` matches |
| `.first()` | the first match or `null` |
| `.unique()` | the only match or `null`; throws if more than one matches |
| `.count()` | how many matches there are |
| `.paginate({ numItems, cursor })` | `{ page, isDone, continueCursor }` |

You can also loop with `for await (const post of ctx.db.query("posts")) { ... }`. Use it to stop as soon as you have what you need:

```ts
const found = [];
for await (const post of ctx.db.query("posts").order("desc")) {
  if (matches(post)) found.push(post);
  if (found.length === 10) break;
}
```

In a query on SQLite, such a loop reads documents as it needs them: 256 first, then more at a time. Those it hasn't read when you stop cost nothing and don't count towards the [read limit](./functions.md#read-and-write-limits). Everywhere else it reads every match before it starts, like `.collect()`: in mutations, on Postgres, MySQL and libSQL, in text search, and with a `.filter()` that another index can answer or that isn't read in creation order. Use `.take(n)` or `.paginate()` there if you don't need them all.

### Counting

```ts
const unread = await ctx.db.query("messages").withIndex("by_to_read", (q) => q.eq("to", userId).eq("read", false)).count();
```

`.count()` gives the same number as `(await query.collect()).length`, but the database counts, so no document is loaded. With an index for all conditions, SQLite counts 5,000 documents in about 0.4 ms instead of 10. Postgres gains less, because it still visits each document. So does a `.filter()` on a field that the index doesn't have.

It isn't free, though:

- **It takes longer the more it counts,** and a live query counts again after every write to what it counts.
- **Each document counted is one read** towards the [read limit](./functions.md#read-and-write-limits), so by default a call can count up to 256,000.

For a large table, or a count that many people watch while it changes, use the [aggregate component](./aggregate.md). It keeps the number up to date with each write, and only reads a few documents to answer.

## Indexes

`withIndex` reads a slice of an index. Call `.eq()` on the index's fields in order. After that, you may add one lower bound (`gt` / `gte`) and one upper bound (`lt` / `lte`) on the next field:

```ts
// index "by_author_published": ["author", "published"]
.withIndex("by_author_published", (q) => q.eq("author", userId).eq("published", true))

// every table has "by_creation_time"
.withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - 86_400_000))
```

Results come back in index order: by the index fields, then by `_creationTime`. Because every index ends with `_creationTime`, you can also put a range on it after the equality conditions:

```ts
// messages in a channel from the last hour
.withIndex("by_channel", (q) => q.eq("channel", channel).gt("_creationTime", Date.now() - 3_600_000))
```

If you get the order wrong or use a field the index doesn't have, the error says which fields the index has and in what order.

## Filters

`.filter()` accepts either form:

```ts
.filter({ published: true, author: userId })               // shorthand: field equals value
.filter((q) => q.and(q.eq(q.field("published"), true), q.gte(q.field("views"), 10)))
```

Builder operators:
- **Comparison:** `eq`, `neq`, `lt`, `lte`, `gt`, `gte`
- **Logic:** `and`, `or`, `not`
- **Arithmetic:** `add`, `sub`, `mul`, `div`, `mod`, `neg`
- **Fields:** `q.field("a.b")` reads a (nested) field.

**Filters use indexes automatically.** When an index matches the fields you filter on, the database uses it. You don't have to use `withIndex`. In dev mode, a filter that has to read the whole table logs a warning with the index to add:

```
warn Query on "posts" reads every document to apply .filter().
     Add .index("by_author", ["author"]) to "posts" in schema.ts and it will be used automatically.
```

The callback receives a filter builder, not a document. For logic the builder can't express, filter in JavaScript:

```ts
const posts = (await ctx.db.query("posts").collect()).filter((p) => p.title.includes("onebase"));
```

For full-text search, use `.withSearchIndex(...)` instead of `.withIndex(...)`. See [Search](./search.md).

## Pagination

```ts
import { paginationOptsValidator } from "onebase/server";

export const feed = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: (ctx, { paginationOpts }) => ctx.db.query("posts").order("desc").paginate(paginationOpts),
});
```

Pass `{ numItems: 20, cursor: null }` for the first page, then `cursor: continueCursor` for the next one. `numItems` must be a non-negative integer, and a page holds at most 8192 documents: ask for more and you get 8192 with `isDone: false`. Cursors are stable when documents are inserted. In React, `usePaginatedQuery` handles this for you and keeps every loaded page live (see [Client](./client.md)).

## Writing (mutations only)

```ts
const id = await ctx.db.insert("posts", { author, title, tags: [], published: false });
await ctx.db.patch(id, { title: "New title", views: undefined }); // shallow merge; undefined removes a field
await ctx.db.replace(id, { author, title, tags: [], published: true }); // replace the whole document
await ctx.db.delete(id);
```

Every write is validated against the schema. Writes in one mutation are atomic, and if the mutation throws, none of them happen.

// Type-level tests, checked by `bun run typecheck`. Each @ts-expect-error must stay an error.

import { OnebaseClient } from "../src/client/index";
import { useQuery } from "../src/client/react";
import { api } from "../examples/chat/onebase/_generated/api";
import type { Doc, Id } from "../examples/chat/onebase/_generated/dataModel";
import { query } from "../examples/chat/onebase/_generated/server";
import { v } from "../src/values";

declare const client: OnebaseClient;
declare const channel: Id<"channels">;

export async function clientTypes() {
  const messages = await client.query(api.messages.list, { channel });
  const first: Doc<"messages"> | undefined = messages[0];
  const body: string | undefined = first?.body;
  const likes: number | undefined = first?.likes;
  const image: Id<"_storage"> | undefined = first?.image;

  // @ts-expect-error wrong arg type
  await client.query(api.messages.list, { channel: 123 });
  // @ts-expect-error missing required arg
  await client.mutation(api.messages.send, { channel, author: "a" });
  // @ts-expect-error internal functions aren't in `api`
  api.messages.remove;
  // @ts-expect-error a query is not a mutation
  await client.mutation(api.messages.list, { channel });

  const id: Id<"channels"> = await client.mutation(api.channels.getOrCreate, { name: "x" });
  // @ts-expect-error ids are table-specific
  const wrong: Id<"messages"> = id;
  return [body, likes, image, wrong];
}

export const typedDb = query({
  args: { channel: v.id("channels") },
  handler: async (ctx, args) => {
    const msgs = await ctx.db
      .query("messages")
      .withIndex("by_channel", (q) => q.eq("channel", args.channel))
      .collect();
    const many: number = await ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", args.channel)).order("desc").count();
    // @ts-expect-error unknown table
    ctx.db.query("users");
    // @ts-expect-error unknown index
    ctx.db.query("messages").withIndex("by_author");
    // @ts-expect-error field not in the index
    ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("author", "x"));
    // Every index ends with _creationTime.
    ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", args.channel).gt("_creationTime", 0));
    // @ts-expect-error queries can't write
    ctx.db.insert("messages", {});
    const chan = await ctx.db.get(args.channel);
    return { count: msgs.length, many, name: chan?.name };
  },
});

export const typedSearch = query({
  args: { channel: v.id("channels") },
  handler: async (ctx, args) => {
    const hits = await ctx.db
      .query("messages")
      .withSearchIndex("search_body", (q) => q.search("body", "hello").eq("channel", args.channel))
      .take(5);
    const body: string | undefined = hits[0]?.body;
    // @ts-expect-error unknown search index
    ctx.db.query("messages").withSearchIndex("by_body", (q) => q.search("body", "x"));
    // @ts-expect-error not the index's search field
    ctx.db.query("messages").withSearchIndex("search_body", (q) => q.search("author", "x"));
    // @ts-expect-error not one of the index's filter fields
    ctx.db.query("messages").withSearchIndex("search_body", (q) => q.search("body", "x").eq("author", "a"));
    // @ts-expect-error search results are ordered by relevance
    ctx.db.query("messages").withSearchIndex("search_body", (q) => q.search("body", "x")).order("desc");
    return body;
  },
});

export function ReactTypes() {
  const msgs = useQuery(api.messages.list, { channel });
  const skipped = useQuery(api.messages.list, "skip");
  // @ts-expect-error wrong args
  useQuery(api.messages.list, { nope: 1 });
  return [msgs?.length, skipped];
}

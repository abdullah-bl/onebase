import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  channels: defineTable({ name: v.string() }).index("by_name", ["name"]),
  messages: defineTable({
    channel: v.id("channels"),
    author: v.string(),
    body: v.string(),
    likes: v.optional(v.number()),
  }).index("by_channel", ["channel"]),
  embeddings: defineTable({
    idx: v.number(),
    kind: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1536, filterFields: ["kind"] }),
});

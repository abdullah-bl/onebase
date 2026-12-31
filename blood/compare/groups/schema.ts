import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  tasks: defineTable({ list: v.string(), rank: v.optional(v.union(v.number(), v.null())), word: v.string(), done: v.boolean(), name: v.number(), text: v.optional(v.string()) })
    .index("by_rank", ["list", "rank"])
    .index("by_word", ["list", "word"])
    .index("by_done", ["list", "done", "rank"])
    .index("by_name", ["name"]),
  counters: defineTable({ key: v.string(), n: v.number() }).index("by_key", ["key"]),
  notes: defineTable({ text: v.string(), of: v.number() }).index("by_of", ["of"]),
});

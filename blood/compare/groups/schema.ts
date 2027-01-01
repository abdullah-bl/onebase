import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  tasks: defineTable({ list: v.string(), rank: v.optional(v.union(v.number(), v.null())), word: v.string(), done: v.boolean(), name: v.number(), text: v.optional(v.string()), at: v.optional(v.number()) })
    .index("by_rank", ["list", "rank"])
    .index("by_word", ["list", "word"])
    .index("by_done", ["list", "done", "rank"])
    .index("by_name", ["name"])
    .index("by_at", ["list", "at"]),
  pins: defineTable({ list: v.string(), rank: v.number(), word: v.string(), next: v.optional(v.id("pins")) }).index("by_word", ["word"]),
  beats: defineTable({ list: v.string(), at: v.number() }).index("by_at", ["list", "at"]),
  counters: defineTable({ key: v.string(), n: v.number() }).index("by_key", ["key"]),
  notes: defineTable({ text: v.string(), of: v.number() }).index("by_of", ["of"]),
});

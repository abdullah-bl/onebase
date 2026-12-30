import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  ...authTables,
  docs: defineTable({ name: v.string(), n: v.optional(v.number()), a: v.optional(v.any()), b: v.optional(v.any()) }).index("by_name", ["name"]).index("by_n", ["n", "a.x"]),
  loose: defineTable(v.any()),
  mixed: defineTable(v.any()).index("by_a", ["a"]).index("by_ab", ["a", "b"]).index("by_x", ["a.x", "c"]).index("by_c", ["c"]),
  found: defineTable({ name: v.string(), text: v.string() }).searchIndex("by_text", { searchField: "text" }),
  // @ts-expect-error: an index onebase takes, though its types say otherwise
  timed: defineTable({ name: v.string() }).index("by_time", ["_creationTime", "name"]),
  typed: defineTable({
    text: v.string(), count: v.number(), yes: v.boolean(), nothing: v.null(), any: v.any(), doc: v.id("docs"), file: v.id("_storage"), one: v.literal(1),
    list: v.array(v.number()), object: v.object({ a: v.string(), b: v.optional(v.number()) }), record: v.record(v.string(), v.number()), either: v.union(v.string(), v.object({ x: v.number() })), maybe: v.optional(v.string()),
  }),
});

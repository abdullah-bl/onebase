import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

const some = v.optional(v.any());
const fields = { a: some, b: some, c: some, n: v.optional(v.object({ x: some })), text: v.optional(v.string()) };

export default defineSchema({
  // The engine runs what it can of these by itself (engines/hot.c)...
  plain: defineTable(fields).index("by_a", ["a"]).index("by_a_b", ["a", "b"]).index("by_b", ["b"]).index("by_all", ["a", "b", "c"]).index("by_x", ["n.x"]),
  // ...and onebase's own code those with a search index.
  searched: defineTable(fields).index("by_a", ["a"]).index("by_a_b", ["a", "b"]).index("by_b", ["b"]).index("by_all", ["a", "b", "c"]).index("by_x", ["n.x"]).searchIndex("find", { searchField: "text" }),
});

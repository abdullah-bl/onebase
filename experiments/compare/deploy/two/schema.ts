import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  ...authTables,
  notes: defineTable({ text: v.string(), n: v.number() }).index("by_n", ["n"]).index("by_text", ["text"]).searchIndex("search_text", { searchField: "text" }),
  ticks: defineTable({ by: v.string() }).index("by_by", ["by"]),
  places: defineTable({ text: v.string(), vector: v.array(v.number()) }).vectorIndex("by_vector", { vectorField: "vector", dimensions: 3 }),
});

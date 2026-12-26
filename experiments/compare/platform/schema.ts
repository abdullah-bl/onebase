import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  ...authTables,
  notes: defineTable({ owner: v.string(), text: v.string() }).index("by_owner", ["owner"]),
  log: defineTable({ what: v.string(), n: v.optional(v.number()) }),
  counted: defineTable({ group: v.string(), points: v.number() }),
});

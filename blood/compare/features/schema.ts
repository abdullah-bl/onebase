import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

const tables = {
  tasks: defineTable({
    project: v.string(),
    status: v.union(v.literal("open"), v.literal("done")),
    priority: v.optional(v.number()),
    title: v.string(),
    meta: v.optional(v.object({ owner: v.string(), tags: v.array(v.string()) })),
  })
    .index("by_project", ["project", "status", "priority"])
    .index("by_owner", ["meta.owner"])
    .index("by_a_name_much_too_long_for_a_database_identifier_so_it_is_cut", ["title"])
    .searchIndex("search_title", { searchField: "title", filterFields: ["project"] }),
  loose: defineTable(v.any()),
  points: defineTable({ name: v.string(), group: v.string(), big: v.boolean(), at: v.array(v.number()) }).vectorIndex("by_at", {
    vectorField: "at",
    dimensions: 3,
    filterFields: ["group", "big"],
  }),
};

export default defineSchema(tables);

import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  ...authTables,
  projects: defineTable({ name: v.string(), open: v.number() }),
  tasks: defineTable({
    project: v.id("projects"),
    title: v.string(),
    done: v.boolean(),
    position: v.number(),
    note: v.optional(v.string()),
  }).index("by_project", ["project", "position"]).index("by_done", ["done"]),
  items: defineTable({ owner: v.id("users"), title: v.string(), at: v.number(), image: v.optional(v.id("_storage")) }).index("by_owner", ["owner"]),
  reminders: defineTable({ title: v.string() }),
  counters: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]),
  entries: defineTable({ call: v.number(), part: v.number(), text: v.string() }).index("by_call", ["call", "part"]),
  events: defineTable({ task: v.id("tasks"), kind: v.string() }).index("by_task", ["task"]),
});

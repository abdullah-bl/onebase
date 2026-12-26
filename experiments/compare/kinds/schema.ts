import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  projects: defineTable({ name: v.string(), open: v.number() }),
  tasks: defineTable({
    project: v.id("projects"),
    title: v.string(),
    done: v.boolean(),
    position: v.number(),
    note: v.optional(v.string()),
  }).index("by_project", ["project", "position"]).index("by_done", ["done"]),
  counters: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]),
  entries: defineTable({ call: v.number(), part: v.number(), text: v.string() }).index("by_call", ["call", "part"]),
  events: defineTable({ task: v.id("tasks"), kind: v.string() }).index("by_task", ["task"]),
});

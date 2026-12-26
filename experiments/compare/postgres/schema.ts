import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";
export default defineSchema({ counts: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]), any: defineTable({ x: v.any() }) });

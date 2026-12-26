import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ ...authTables, docs: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]) });

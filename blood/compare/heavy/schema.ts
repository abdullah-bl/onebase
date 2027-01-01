import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ docs: defineTable({ key: v.string(), n: v.number() }).index("by_key", ["key"]) });

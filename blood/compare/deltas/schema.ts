import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ texts: defineTable({ name: v.string(), json: v.string() }).index("by_name", ["name"]) });

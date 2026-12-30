import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ notes: defineTable({ kind: v.string(), n: v.number() }).index("by_kind", ["kind"]) });

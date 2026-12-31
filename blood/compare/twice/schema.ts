import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";
export default defineSchema({ counts: defineTable({ n: v.number(), by: v.optional(v.string()) }) });

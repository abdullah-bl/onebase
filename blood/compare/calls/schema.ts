import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ notes: defineTable({ text: v.string() }) });

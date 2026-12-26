import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ log: defineTable({ what: v.string() }) });

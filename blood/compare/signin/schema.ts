import { authTables, defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({ ...authTables, down: defineTable({ since: v.number() }) });

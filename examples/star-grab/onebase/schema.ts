import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

export default defineSchema({
  players: defineTable({
    key: v.string(), // random id made by the browser
    color: v.string(),
    x: v.number(),
    y: v.number(),
    score: v.number(),
    seenAt: v.number(),
  }).index("by_key", ["key"]),

  // A single row: the star everyone is chasing.
  stars: defineTable({ x: v.number(), y: v.number() }),
});

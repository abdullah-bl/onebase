import { v } from "onebase/values";
import { internalMutation, mutation, query } from "./_generated/server";

const WIDTH = 800;
const HEIGHT = 500;
const REACH = 22; // how close a dot must be to take the star

const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n));
const randomSpot = () => ({
  x: Math.round(20 + Math.random() * (WIDTH - 40)),
  y: Math.round(20 + Math.random() * (HEIGHT - 40)),
});

/** Everything the screen draws. Every change is pushed to every player. */
export const world = query({
  args: {},
  handler: async (ctx) => ({
    players: await ctx.db.query("players").collect(),
    star: await ctx.db.query("stars").first(),
  }),
});

/**
 * Joins on the first call, then moves. Mutations run one at a time, so when two
 * players reach the star together, only one of them gets the point.
 */
export const move = mutation({
  args: { key: v.string(), color: v.string(), x: v.number(), y: v.number() },
  handler: async (ctx, { key, color, x, y }) => {
    const spot = { x: clamp(x, WIDTH), y: clamp(y, HEIGHT) };
    const player = await ctx.db
      .query("players")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    const star = await ctx.db.query("stars").first();
    if (!star) await ctx.db.insert("stars", randomSpot());

    const took = star !== null && Math.hypot(star.x - spot.x, star.y - spot.y) <= REACH;
    if (took) await ctx.db.patch(star._id, randomSpot());

    const score = (player?.score ?? 0) + (took ? 1 : 0);
    const next = { key, color, ...spot, score, seenAt: Date.now() };
    if (player) await ctx.db.patch(player._id, next);
    else await ctx.db.insert("players", next);
  },
});

/** Removes players whose tab has been closed or lost the connection. */
export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const player of await ctx.db.query("players").collect()) {
      if (Date.now() - player.seenAt > 6000) await ctx.db.delete(player._id);
    }
  },
});

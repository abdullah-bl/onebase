import { action } from "onebase/server";
import { v } from "onebase/values";
import { ask } from "./questions";

export const some = action({ args: { kind: v.string(), seed: v.number(), count: v.number() }, handler: async (_ctx, { kind, seed, count }) => ask(kind, seed, count) });

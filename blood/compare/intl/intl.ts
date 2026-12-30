import { action } from "onebase/server";
import { v } from "onebase/values";
import { ask, askAll } from "./questions";

export const one = action({ args: { kind: v.string(), language: v.string() }, handler: async (_ctx, { kind, language }) => ask(kind, language) });
export const all = action({ args: {}, handler: async () => askAll() });

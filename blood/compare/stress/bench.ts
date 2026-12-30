import { query } from "onebase/server";

export const ping = query({ args: {}, handler: async () => "pong" });

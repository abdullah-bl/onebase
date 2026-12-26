import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import crypto, { createHash } from "node:crypto";
import * as path from "path";
import { query } from "onebase/server";
import * as values from "onebase/values";
import { shown, validator } from "../shared/old.cjs";

const store = new AsyncLocalStorage<number>();
/** What a module does while it loads. */
const loaded = {
  hash: createHash("sha256").update("a").digest("hex"),
  hmac: crypto.createHmac("sha256", "k").update("a").digest("base64"),
  base64: Buffer.from("héllo").toString("base64"),
  joined: path.join("/a", "../b"),
  store: store.run(5, () => store.getStore()),
  // Only pushed code can wait here: the first app is bundled in another form.
  waited: await new Promise((resolve) => setTimeout(() => resolve("yes"), 20)),
  imported: Object.keys(await import("node:util")).includes("format"),
  url: typeof import.meta.url,
  variable: process.env.DEPLOY_TEST ?? "not set",
  shown,
};
export const all = query({ args: {}, handler: async () => loaded });
/** The error of onebase's own class, which only this server's onebase knows as such. */
export const refuses = query({ args: { text: validator }, handler: async () => { throw new values.OneBaseError({ code: 7 }); } });
export const variableNow = query({ args: {}, handler: async () => process.env.DEPLOY_TEST ?? "not set" });

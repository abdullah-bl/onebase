// A function may change the arguments and the identity it gets: that's its own copy, and no other run or user sees it.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient } from "../src/client/index";
import { action, defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const subject = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject;
/** Changes everything it can reach of the caller's identity, and says who it was. */
const spoil = async (ctx: any) => {
  const me = await ctx.auth.getUserIdentity();
  const was = me.subject;
  me.subject = "changed";
  me.teams?.push("changed");
  return was;
};

const modules = {
  app: {
    write: mutation({ args: {}, handler: (ctx) => ctx.db.insert("notes", { n: 1 }) }),
    // It asks who is calling only once there are notes: until then all users share one live query.
    names: query({ args: { names: v.array(v.string()) }, handler: async (ctx, { names }) => {
      if ((await ctx.db.query("notes").collect()).length) names.push(await subject(ctx));
      return [...names];
    } }),
    spoilQuery: query({ args: {}, handler: async (ctx) => {
      await ctx.db.query("notes").collect();
      return spoil(ctx);
    } }),
    spoilMutation: mutation({ args: {}, handler: spoil }),
    spoilAction: action({ args: {}, handler: async (ctx) => [await spoil(ctx), await ctx.runQuery("app:who" as any, {})] }),
    who: query({ args: {}, handler: async (ctx) => {
      const me = (await ctx.auth.getUserIdentity()) as any;
      return `${me.subject}: ${me.teams.join()}`;
    } }),
  },
};

let dir: string;
let app: Awaited<ReturnType<typeof startApp>>;
let clients: OnebaseClient[];
const signedIn = (user: string) => {
  const client = new OnebaseClient(`http://127.0.0.1:${app.server.port}`);
  client.setAuth(async () => user);
  clients.push(client);
  return client;
};
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(10);
  expect(ready()).toBe(true);
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "onebase-own-args-"));
  clients = [];
  app = await startApp({
    schema: defineSchema({ notes: defineTable({ n: v.number() }) }),
    modules: modules as any,
    authenticate: async (token: string) => ({ subject: token, tokenIdentifier: `test|${token}`, teams: ["red"] }),
    dataDir: dir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true,
  } as any);
});
afterEach(async () => {
  for (const client of clients) client.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a live query that changes its arguments starts from the caller's own each time", async () => {
  const seen: Record<string, string[]> = {};
  for (const user of ["ann", "bob"]) signedIn(user).onUpdate("app:names" as any, { names: [] } as any, (names: any) => (seen[user] = names));
  await until(() => !!seen.ann && !!seen.bob);
  const writer = signedIn("writer");
  for (let i = 0; i < 3; i++) await writer.mutation("app:write" as any, {} as any);
  await until(() => seen.ann!.length > 0 && seen.bob!.length > 0);
  await Bun.sleep(50);
  expect(seen).toEqual({ ann: ["ann"], bob: ["bob"] });
});

test("changing the identity changes nobody's later calls", async () => {
  const ann = signedIn("ann");
  const seen: unknown[] = [];
  ann.onUpdate("app:spoilQuery" as any, {} as any, (was: any) => seen.push(was));
  await until(() => seen.length > 0);
  expect(await ann.mutation("app:spoilMutation" as any, {} as any)).toBe("ann");
  expect(await ann.action("app:spoilAction" as any, {} as any)).toEqual(["ann", "ann: red"]);
  await ann.mutation("app:write" as any, {} as any);
  expect(await ann.query("app:who" as any, {} as any)).toBe("ann: red");
  expect(await ann.mutation("app:spoilMutation" as any, {} as any)).toBe("ann");
  expect(new Set(seen)).toEqual(new Set(["ann"]));
});

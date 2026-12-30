// Live queries that run once per user and give many of them the same: the result is kept once.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver, type Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { SharedText, SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, OneBaseError, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const schema = defineSchema({
  posts: defineTable({ team: v.string(), body: v.string() }).index("by_team", ["team"]),
  members: defineTable({ user: v.string(), team: v.string() }).index("by_user", ["user"]),
});

/** Runs wait here before they return, while a test does something in between. */
let gate: Promise<void> | null = null;

const teamOf = async (ctx: any) => {
  const user = (await ctx.auth.getUserIdentity())?.subject;
  return (await ctx.db.query("members").withIndex("by_user", (q: any) => q.eq("user", user)).unique())?.team;
};

const modules = {
  app: {
    join: mutation({ args: { user: v.string(), team: v.string() }, handler: async (ctx, a) => {
      const old = await ctx.db.query("members").withIndex("by_user", (q) => q.eq("user", a.user)).unique();
      if (old) await ctx.db.patch(old._id, { team: a.team });
      else await ctx.db.insert("members", a);
    } }),
    post: mutation({ args: { team: v.string(), body: v.string() }, handler: (ctx, a) => ctx.db.insert("posts", a) }),
    clear: mutation({ args: { team: v.string() }, handler: async (ctx, a) => {
      for (const post of await ctx.db.query("posts").withIndex("by_team", (q) => q.eq("team", a.team)).collect()) await ctx.db.delete(post._id);
    } }),
    /** Its team's posts; refuses who has no team, with something long to say. */
    feed: query({ args: {}, handler: async (ctx) => {
      const team = await teamOf(ctx);
      if (!team) throw new OneBaseError({ why: "x".repeat(2000) });
      const posts = await ctx.db.query("posts").withIndex("by_team", (q) => q.eq("team", team)).collect();
      if (gate) await gate;
      return posts;
    } }),
  },
};

const LONG = "a long post ".repeat(200);
const who = (i: number) => ({ subject: `u${i}`, issuer: "test", tokenIdentifier: `test|u${i}` }) as any;

let dir: string;
let driver: Driver;
let runtime: Runtime;
let subs: SubscriptionManager;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "onebase-shared-"));
  ({ driver, runtime } = await openRuntime(() => new SqliteDriver(`${dir}/db.sqlite`), { schema, modules, dataDir: dir } as any));
  subs = new SubscriptionManager(runtime);
});

afterEach(async () => {
  runtime.stop();
  await driver.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (name: string, args: Record<string, unknown>) => runtime.runMutation(`app:${name}`, args, { settle: "all" });
const entries = () => [...(subs as any).entries.values()] as { lastJson: string | null; listeners: Map<unknown, unknown> }[];
const texts = () => (subs as any).texts.texts as Map<string, { text: string; holders: number }>;

/** Subscribes a user and keeps the newest update, as a client would. */
const watch = async (i: number) => {
  const seen: { update: QueryUpdate | null; json?: string; count: number; stop: () => void } = { update: null, count: 0, stop: () => {} };
  seen.stop = subs.subscribe("app:feed", {}, who(i), (update, result) => {
    seen.update = update;
    seen.json = result?.json;
    seen.count++;
  });
  while (!seen.update) await Bun.sleep(1);
  return seen;
};
const bodies = (seen: { update: QueryUpdate | null }) => (seen.update as any).value.map((p: any) => p.body);

/** What is kept matches what the entries hold: nothing leaked, nothing dropped too early. */
const checkHolders = () => {
  const held = new Map<string, number>();
  for (const { lastJson } of entries()) if (lastJson !== null && lastJson.length >= 1024) held.set(lastJson, (held.get(lastJson) ?? 0) + 1);
  expect(new Map([...texts()].map(([text, { holders }]) => [text, holders]))).toEqual(held);
};

describe("results that are the same for many users", () => {
  test("are kept once, and no longer than someone needs them", async () => {
    subs = new SubscriptionManager(runtime, { cacheBytes: 0 });
    for (let i = 0; i < 40; i++) await run("join", { user: `u${i}`, team: "red" });
    await run("post", { team: "red", body: LONG });
    const users = await Promise.all(Array.from({ length: 40 }, (_, i) => watch(i)));
    expect(entries().length).toBe(40);
    expect([...texts().values()].map((t) => t.holders)).toEqual([40]);
    await run("post", { team: "red", body: "second" });
    expect([...texts().values()].map((t) => t.holders)).toEqual([40]);
    for (const user of users) expect(bodies(user)).toEqual([LONG, "second"]);
    for (const user of users.slice(1)) user.stop();
    expect([...texts().values()].map((t) => t.holders)).toEqual([1]);
    users[0]!.stop();
    expect(texts().size).toBe(0);
    expect(entries().length).toBe(0);
  });

  test("an entry holds its result only as text", async () => {
    await run("join", { user: "u1", team: "red" });
    await run("post", { team: "red", body: LONG });
    const user = await watch(1);
    const [entry] = entries();
    const holds = (value: unknown): boolean => value !== null && typeof value === "object" && !(value instanceof Map) && !(value instanceof Set) &&
      (Array.isArray(value) && value.some((p) => p?.body) || Object.values(value).some(holds));
    expect(holds({ ...entry, listeners: null, owners: null })).toBe(false);
    user.stop();
  });

  test("changing one never changes another's, or a later subscriber's", async () => {
    await run("join", { user: "u1", team: "red" });
    await run("join", { user: "u2", team: "red" });
    await run("post", { team: "red", body: LONG });
    const [one, two] = [await watch(1), await watch(2)];
    (one.update as any).value[0].body = "changed";
    (one.update as any).value.push("extra");
    expect(bodies(two)).toEqual([LONG]);
    const late = await watch(1);
    expect(bodies(late)).toEqual([LONG]);
    (late.update as any).value.length = 0;
    expect(bodies(await watch(1))).toEqual([LONG]);
    expect(JSON.parse(await subs.query("app:feed", {}, who(1), "http"))).toHaveLength(1);
  });

  test("only equal ones: each team gets its own", async () => {
    for (let i = 0; i < 9; i++) await run("join", { user: `u${i}`, team: `t${i % 3}` });
    for (let t = 0; t < 3; t++) await run("post", { team: `t${t}`, body: `${t} ${LONG}` });
    const users = await Promise.all(Array.from({ length: 9 }, (_, i) => watch(i)));
    expect([...texts().values()].map((t) => t.holders)).toEqual([3, 3, 3]);
    users.forEach((user, i) => expect(bodies(user)).toEqual([`${i % 3} ${LONG}`]));
    await run("join", { user: "u0", team: "t1" });
    expect(bodies(users[0]!)).toEqual([`1 ${LONG}`]);
    expect(bodies(users[3]!)).toEqual([`0 ${LONG}`]);
    checkHolders();
  });

  test("errors reach late subscribers with their data, and end once the cause is gone", async () => {
    const [one, two] = [await watch(1), await watch(2)];
    const late = await watch(1);
    for (const seen of [one, two, late]) {
      expect(seen.update).toMatchObject({ ok: false, data: { why: "x".repeat(2000) } });
      expect(seen.json).toBeUndefined();
    }
    expect([...texts().values()].map((t) => t.holders)).toEqual([2]);
    await run("post", { team: "red", body: LONG });
    await run("join", { user: "u1", team: "red" });
    expect(bodies(one)).toEqual([LONG]);
    expect(bodies(late)).toEqual([LONG]);
    expect(two.update!.ok).toBe(false);
    checkHolders();
  });

  test("a run that ends after its entry was dropped keeps nothing", async () => {
    await run("join", { user: "u1", team: "red" });
    await run("post", { team: "red", body: LONG });
    for (const drop of [() => subs.rerunAll(), () => (runtime as any).codeGeneration++ && subs.rerunAll()]) {
      let open!: () => void;
      gate = new Promise((resolve) => (open = resolve));
      const read = subs.query("app:feed", {}, who(1), "http");
      const stop = subs.subscribe("app:feed", {}, who(1), () => {});
      await Bun.sleep(10);
      stop();
      await drop();
      expect(entries().length).toBe(0);
      gate = null;
      open();
      expect(JSON.parse(await read)).toHaveLength(1);
      await Bun.sleep(10);
      checkHolders();
      await subs.rerunAll();
      expect(texts().size).toBe(0);
    }
  });

  test("a run that changes nothing sends nothing", async () => {
    await run("join", { user: "u1", team: "red" });
    await run("post", { team: "red", body: LONG });
    const user = await watch(1);
    const { count } = user;
    await runtime.runMutation("app:join", { user: "u1", team: "red" }, { settle: "all" });
    await subs.rerunAll();
    expect(user.count).toBe(count);
    checkHolders();
  });
});

test("nothing leaks or goes missing over many random subscriptions, writes, deploys and evictions", async () => {
  // Room for a few cached results only, so some are evicted while others with the same text stay.
  subs = new SubscriptionManager(runtime, { cacheBytes: 60_000 });
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const live: { i: number; seen: Awaited<ReturnType<typeof watch>> }[] = [];
  for (let step = 0; step < 600; step++) {
    const what = rand(10);
    if (what < 4) {
      const i = rand(12);
      live.push({ i, seen: await watch(i) });
    } else if (what < 7 && live.length) live.splice(rand(live.length), 1)[0]!.seen.stop();
    else if (what === 7) await run("post", { team: `t${rand(3)}`, body: rand(2) ? LONG : "short" });
    else if (what === 8) await run(rand(4) ? "join" : "clear", rand(4) ? { user: `u${rand(12)}`, team: `t${rand(3)}` } : { team: `t${rand(3)}` }).catch(() => {});
    else if (rand(5) === 0) await subs.rerunAll();
    else await subs.query("app:feed", {}, who(rand(12)), "http").catch(() => {});
    checkHolders();
    if (step % 20) continue;
    for (const { i, seen } of live) {
      const now = await runtime.runQuery("app:feed", {}, { identity: who(i) }).then((r) => ({ ok: true, value: r.value }), () => null);
      if (now) expect(seen.update).toEqual(now as any);
      else expect(seen.update!.ok).toBe(false);
    }
  }
  for (const { seen } of live) seen.stop();
  await Bun.sleep(20);
  checkHolders();
  await subs.rerunAll(); // drops what is only cached
  expect(entries().length).toBe(0);
  expect(texts().size).toBe(0);
}, 30_000);

test("short results aren't filed, and a text is dropped with its last holder", () => {
  const shared = new SharedText();
  const size = () => (shared as any).texts.size;
  shared.take("short");
  expect(size()).toBe(0);
  const text = () => JSON.stringify("é".repeat(5000));
  shared.take(text());
  shared.take(text());
  shared.drop(text());
  expect(size()).toBe(1);
  shared.drop(text());
  expect(size()).toBe(0);
  shared.drop(text());
  shared.drop(null);
  expect(size()).toBe(0);
});

// Live queries that read no documents: no write changes their answer, so the re-runs they get for
// what onebase can't see (a module-level variable, here `flag`) are shared by a second's writes.
// Everything else about live queries is as immediate as ever.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import type { Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime, quiet } from "./helpers";

const schema = defineSchema({
  members: defineTable({ user: v.string() }).index("by_user", ["user"]),
  other: defineTable({ n: v.number() }),
});

let flag = 0;
const isMember = (ctx: any, user: string) => ctx.db.query("members").withIndex("by_user", (q: any) => q.eq("user", user)).first();

const modules = {
  t: {
    viewer: query({ args: {}, handler: async (ctx) => ({ me: (await ctx.auth.getUserIdentity())?.subject ?? null, flag }) }),
    flag: query({ args: {}, handler: () => flag }),
    room: query({
      args: {},
      handler: async (ctx) => {
        if (!(await isMember(ctx, (await ctx.auth.getUserIdentity())!.subject))) throw new Error("Not a member");
        return "welcome";
      },
    }),
    // Reads documents only while the variable says so.
    maybe: query({ args: {}, handler: async (ctx) => (flag ? (await ctx.db.query("members").collect()).length : null) }),
    count: query({ args: {}, handler: async (ctx) => ({ n: (await ctx.db.query("members").collect()).length, flag }) }),
    write: mutation({ args: {}, handler: (ctx) => ctx.db.insert("other", { n: 1 }) }),
    set: mutation({ args: { to: v.number() }, handler: async (ctx, { to }) => { flag = to; await ctx.db.insert("other", { n: to }); } }),
    join: mutation({ args: { user: v.string() }, handler: (ctx, a) => ctx.db.insert("members", a) }),
  },
};

const user = (name: string) => ({ subject: name, issuer: "test", tokenIdentifier: `test|${name}` });
const until = async (done: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end && !done(); ) await Bun.sleep(5);
  return done();
};
/** Well before the second is over, with room for a slow machine. */
const SOON = 800;

for (const D of DRIVERS) {
  describe(`${D.name} > live queries that read no documents`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    let subs: SubscriptionManager;
    let runs: Record<string, number>;

    beforeEach(async () => {
      flag = 0;
      dir = mkdtempSync(join(tmpdir(), "onebase-idle-"));
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
      subs = new SubscriptionManager(runtime);
      runs = countRuns(runtime);
    });
    afterEach(async () => {
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const watch = (name: string, who: string | null, owner?: object) => {
      const got: any[] = [];
      const stop = subs.subscribe(name, {}, who ? user(who) : null, (u: QueryUpdate) => got.push(u.ok ? u.value : { error: u.error }), owner);
      return Object.assign(got, { stop });
    };
    /** A write by someone who waits for no live query, as over HTTP. */
    const write = (name = "t:write", args = {}) => runtime.runMutation(name, args, { settle: "none" });

    test("many writes cost each of them a run or two, and the last value always arrives", async () => {
      const users = Array.from({ length: 20 }, (_, i) => watch("t:viewer", `u${i}`));
      expect(await until(() => users.every((u) => u.length === 1))).toBe(true);
      runs["t:viewer"] = 0;
      const from = Date.now();
      for (let i = 1; i <= 30; i++) await write("t:set", { to: i });
      const seconds = Math.ceil((Date.now() - from) / 1000);
      expect(await until(() => users.every((u) => u.at(-1).flag === 30))).toBe(true);
      expect(users.map((u) => u.at(-1).me)).toEqual(users.map((_, i) => `u${i}`)); // each their own
      expect(runs["t:viewer"]).toBeLessThanOrEqual(20 * (seconds + 1)); // it was 20 for every write
    });

    test("one write alone is enough", async () => {
      const got = watch("t:viewer", "ann");
      await until(() => got.length === 1);
      await write("t:set", { to: 1 });
      expect(await until(() => got.at(-1).flag === 1)).toBe(true);
    });

    test("a write after a quiet second is seen at once", async () => {
      const got = watch("t:viewer", "ann");
      await until(() => got.length === 1);
      await Bun.sleep(1050);
      await write("t:set", { to: 1 });
      expect(await until(() => got.at(-1).flag === 1, SOON)).toBe(true);
    });

    test("the client that wrote has its own when its write returns", async () => {
      const me = {};
      const mine = watch("t:viewer", "ann", me);
      const theirs = watch("t:viewer", "bob", {});
      await until(() => mine.length === 1 && theirs.length === 1);
      for (let i = 1; i <= 3; i++) {
        await runtime.runMutation("t:set", { to: i }, { settle: me });
        expect(mine.at(-1).flag).toBe(i);
      }
      expect(await until(() => theirs.at(-1).flag === 3)).toBe(true);
    });

    test("one-off reads and new subscribers don't wait", async () => {
      const got = watch("t:flag", null);
      await until(() => got.length === 1);
      await write("t:set", { to: 1 });
      expect(await subs.query("t:flag" as any, {}, null, "http")).toBe("1");
      const late = watch("t:flag", null);
      expect(await until(() => late.at(-1) === 1, SOON)).toBe(true);
      expect(got.at(-1)).toBe(1); // the same entry
    });

    test("a refused query recovers at once when the write that lets it in lands", async () => {
      const ann = watch("t:room", "ann");
      const bob = watch("t:room", "bob");
      await until(() => ann.length === 1 && bob.length === 1);
      for (let i = 0; i < 3; i++) await write();
      await write("t:join", { user: "ann" });
      expect(await until(() => ann.at(-1) === "welcome", SOON)).toBe(true);
      expect([...bob]).toEqual([{ error: expect.anything() }]);
    });

    test("queries that read documents re-run for each write that affects them, and no other", async () => {
      const got = watch("t:count", null);
      await until(() => got.length === 1);
      for (let i = 1; i <= 5; i++) {
        await write("t:join", { user: `u${i}` });
        expect(await until(() => got.at(-1).n === i, SOON)).toBe(true);
      }
      await write();
      await Bun.sleep(50);
      expect(runs["t:count"]).toBe(6);
    });

    test("one that starts reading documents is live from then on", async () => {
      const got = watch("t:maybe", null);
      await until(() => got.length === 1);
      await write("t:set", { to: 1 });
      expect(await until(() => got.at(-1) === 0)).toBe(true);
      await write("t:join", { user: "ann" });
      expect(await until(() => got.at(-1) === 1, SOON)).toBe(true);
    });

    test("a deploy doesn't wait, and nobody runs for someone who has left", async () => {
      const stays = watch("t:viewer", "ann");
      const leaves = watch("t:viewer", "bob");
      await until(() => stays.length === 1 && leaves.length === 1);
      runs["t:viewer"] = 0;
      await write("t:set", { to: 1 });
      leaves.stop();
      await subs.rerunAll();
      expect(stays.at(-1).flag).toBe(1);
      await Bun.sleep(1100);
      expect(runs["t:viewer"]).toBe(1); // the deploy's: it covered the write
      expect(leaves).toHaveLength(1);
    });

    test("whatever comes and goes, everyone ends up with the newest value", async () => {
      const watching = new Set<ReturnType<typeof watch>>();
      const pick = <T,>(all: Iterable<T>) => { const list = [...all]; return list[Math.floor(Math.random() * list.length)]!; };
      for (let i = 1; i <= 150; i++) {
        const dice = Math.random();
        if (dice < 0.35) watching.add(watch(pick(["t:viewer", "t:flag", "t:maybe"]), pick(["ann", "bob", "cat"]), pick([undefined, {}])));
        else if (dice < 0.5 && watching.size) { const gone = pick(watching); gone.stop(); watching.delete(gone); }
        else if (dice < 0.9) await write("t:set", { to: i });
        else await Bun.sleep(Math.random() * 60);
      }
      await write("t:set", { to: 1000 });
      const newest = (u: any) => (typeof u === "object" ? u?.flag === 1000 : u === 1000 || u === 0); // t:maybe counts the members: none
      expect(await until(() => [...watching].every((got) => newest(got.at(-1))))).toBe(true);
    });

    if (D.name === "postgres" || D.name === "libsql") {
      test("a write on another instance is enough too", async () => {
        const elsewhere = new Runtime({ driver: D.make(dir), schema, modules, log: quiet });
        await elsewhere.init();
        const got = watch("t:viewer", "ann");
        await until(() => got.length === 1);
        await elsewhere.runMutation("t:set", { to: 1 });
        expect(await until(() => got.at(-1).flag === 1)).toBe(true);
        elsewhere.stop();
        await elsewhere.driver.close();
      });
    }
  });
}

describe("a change of identity, with a re-run waiting", () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let expired = false;

  beforeAll(async () => {
    flag = 0;
    dataDir = mkdtempSync(join(tmpdir(), "onebase-idle-app-"));
    app = await startApp({
      schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, sessionRecheckMs: 50,
      auth: { authenticate: async (token) => (expired ? null : { subject: token, tokenIdentifier: token }) },
    });
  });
  afterAll(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("takes effect at once: signing in, switching, signing out, a session that ends", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/sync`);
    let me: unknown;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type === "update") me = m.value.me;
    };
    await new Promise((r) => (ws.onopen = r));
    const auth = (token: string | null) => ws.send(JSON.stringify({ type: "auth", token }));
    ws.send(JSON.stringify({ type: "sub", id: 1, path: "t:viewer", args: {} }));
    expect(await until(() => me === null)).toBe(true);
    for (const who of ["ann", "bob", null, "cat"]) {
      await app.runtime.runMutation("t:write", {}, { settle: "none" });
      auth(who);
      expect(await until(() => me === who, SOON)).toBe(true);
    }
    await app.runtime.runMutation("t:write", {}, { settle: "none" });
    expired = true;
    expect(await until(() => me === null, SOON)).toBe(true);
    ws.close();
  });
});

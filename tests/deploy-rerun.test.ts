// Live queries after a deploy: re-run a few at a time, so other requests don't wait for all of them.
// Meanwhile nobody new is given the old code's result, and no write is missed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleProject } from "../src/deploy";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { type QueryUpdate, SubscriptionManager } from "../src/engine/sync";
import { importBundle } from "../src/project";
import { DRIVERS, openRuntime } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-deploy-rerun-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Two tables, and `list`: the notes of a topic, with the code's version. */
async function bundle(version: string, list: string): Promise<string> {
  const dir = join(root, version, "onebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "schema.ts"),
    `import { defineSchema, defineTable } from "onebase/server";
     import { v } from "onebase/values";
     const row = () => defineTable({ topic: v.number(), text: v.string() }).index("by_topic", ["topic"]);
     export default defineSchema({ notes: row(), others: row() });`,
  );
  writeFileSync(
    join(dir, "notes.ts"),
    `import { mutation, query } from "onebase/server";
     import { v } from "onebase/values";
     const texts = async (ctx: any, table: string, topic: number) =>
       (await ctx.db.query(table).withIndex("by_topic", (q: any) => q.eq("topic", topic)).collect()).map((n: any) => n.text);
     export const add = mutation({ args: { topic: v.number(), text: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) });
     export const addOther = mutation({ args: { topic: v.number(), text: v.string() }, handler: (ctx, a) => ctx.db.insert("others", a) });
     export const steady = query({ args: { topic: v.number() }, handler: (ctx, { topic }) => texts(ctx, "notes", topic) });
     const me = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
     export const mine = query({ args: { topic: v.number() }, handler: async (ctx) => ({ v: "${version}", me: await me(ctx) }) });
     export const steadyMine = query({ args: { topic: v.number() }, handler: (ctx) => me(ctx) });
     ${list}`,
  );
  return (await bundleProject(dir)).code;
}

const listing = (version: string, table = "notes") =>
  `export const list = query({ args: { topic: v.number() }, handler: async (ctx, { topic }) => ({ v: "${version}", texts: await texts(ctx, "${table}", topic) }) });`;

const code: Record<string, string> = {};
beforeAll(async () => {
  code.v1 = await bundle("v1", listing("v1"));
  code.v2 = await bundle("v2", listing("v2"));
  code.v3 = await bundle("v3", listing("v3"));
  code.otherTable = await bundle("otherTable", listing("other", "others"));
  code.removed = await bundle("removed", "");
  code.renamed = await bundle("renamed", `export const list = query({ args: { subject: v.number() }, handler: async () => "renamed" });`);
  code.personal = await bundle("personal", `export const list = query({ args: { topic: v.number() }, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null });`);
});

const TOPICS = 100;
const user = (subject: string) => ({ subject, issuer: "t", tokenIdentifier: `t|${subject}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const D of DRIVERS) {
  describe(`${D.name} > live queries after a deploy`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    let subs: SubscriptionManager;
    /** Query runs in progress, and the most there have been at once. */
    let runs = { now: 0, peak: 0 };
    /** While set, runs for the first half of the topics wait for it: more than re-run at once, so the rest stay queued. */
    let held: Promise<void> | null = null;

    beforeEach(async () => {
      dir = mkdtempSync(join(root, "db-"));
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema: null, modules: {}, loadCode: importBundle, actionWorkers: 0, queryWorkers: 0 }));
      subs = new SubscriptionManager(runtime);
      runtime.onDeploy(() => subs.rerunAll());
      const runQuery = runtime.runQuery.bind(runtime);
      const mine = (runs = { now: 0, peak: 0 }); // its own: a run may outlast its test
      held = null;
      runtime.runQuery = async (...args) => {
        mine.peak = Math.max(mine.peak, ++mine.now);
        try {
          if (held && (args[1] as { topic: number }).topic < TOPICS / 2) await held;
          return await runQuery(...args);
        } finally {
          mine.now--;
        }
      };
      await runtime.deploy({ code: code.v1! });
    });
    afterEach(async () => {
      runtime.stop();
      await driver.close();
    });

    /** Subscribes and collects every update received. */
    const watch = (topic: number, opts: { name?: string; owner?: object; identity?: ReturnType<typeof user> } = {}) => {
      const got: any[] = [];
      const stop = subs.subscribe(`notes:${opts.name ?? "list"}`, { topic }, opts.identity ?? null, (u: QueryUpdate) => got.push(u.ok ? u.value : { error: u.error }), opts.owner);
      return Object.assign(got, { stop });
    };
    const watchAll = async (name = "list") => {
      const all: ReturnType<typeof watch>[] = Array.from({ length: TOPICS }, (_, topic) => watch(topic, { name }));
      await until(() => all.every((got) => got.length > 0));
      return all;
    };
    const until = async (ready: () => boolean) => {
      for (const end = Date.now() + 10_000; !ready(); await sleep(1)) if (Date.now() > end) throw new Error("timed out");
    };
    /** Starts a deploy, and returns once the new code runs, with its re-runs held up until `finish()`. */
    const deploying = async (version: string) => {
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));
      const generation = runtime.codeGeneration;
      const done = runtime.deploy({ code: code[version]! });
      await until(() => runtime.codeGeneration !== generation && subs.waiting > 0);
      const finish = () => {
        held = null;
        release();
        return done;
      };
      return { finish };
    };

    test("they re-run a few at a time, and the deploy answers once everyone has the new result", async () => {
      const all = await watchAll();
      runs.peak = 0;
      const { finish } = await deploying("v2");
      await finish();
      expect(runs.peak).toBeLessThanOrEqual(runtime.readGroups ? 64 : driver.shared ? 32 : 8);
      for (const got of all) expect([...got]).toEqual([{ v: "v1", texts: [] }, { v: "v2", texts: [] }]);
      expect(subs.waiting).toBe(0);
    });

    test("a result the new code doesn't change is not sent again", async () => {
      const all = await watchAll("steady");
      await runtime.deploy({ code: code.v2! });
      for (const got of all) expect([...got]).toEqual([[]]);
    });

    test("someone who subscribes meanwhile never gets the old code's result", async () => {
      await watchAll();
      // Per user, so that they join the very entries that wait for their turn. One result doesn't change: it must still arrive.
      const ann = { identity: user("ann") };
      const before = ["mine", "steadyMine"].map((name) => watch(TOPICS - 1, { name, ...ann }));
      await until(() => before.every((got) => got.length > 0));
      const { finish } = await deploying("v2");
      const late = ["mine", "steadyMine"].map((name) => watch(TOPICS - 1, { name, ...ann }));
      expect(late.map((got) => got.length)).toEqual([0, 0]);
      await until(() => late.every((got) => got.length > 0));
      expect(subs.waiting).toBeGreaterThan(0); // before their turn
      await finish();
      expect(late.map((got) => [...got])).toEqual([[{ v: "v2", me: "ann" }], ["ann"]]);
      expect(before.map((got) => got.at(-1))).toEqual([{ v: "v2", me: "ann" }, "ann"]);
    });

    test("a one-off read meanwhile runs the new code", async () => {
      await watchAll();
      const { finish } = await deploying("v2");
      expect(JSON.parse(await subs.query("notes:list", { topic: TOPICS - 1 }, null, "http"))).toEqual({ v: "v2", texts: [] });
      await finish();
    });

    test("a write waits for its caller's queries on the new code, whatever the old code read", async () => {
      await watchAll();
      const me = {};
      const mine = watch(TOPICS + 1, { owner: me });
      await until(() => mine.length > 0);
      const { finish } = await deploying("otherTable");
      await runtime.runMutation("notes:addOther", { topic: TOPICS + 1, text: "x" }, { settle: me });
      expect(subs.waiting).toBeGreaterThan(0);
      expect(mine.at(-1)).toEqual({ v: "other", texts: ["x"] });
      await finish();
      expect(mine.at(-1)).toEqual({ v: "other", texts: ["x"] });
    });

    test("a query that is gone, or takes other arguments, fails for its subscribers until it is back", async () => {
      const all = await watchAll();
      await runtime.deploy({ code: code.removed! });
      for (const got of all) expect(got.at(-1).error).toContain("not found");
      await runtime.deploy({ code: code.renamed! });
      for (const got of all) expect(got.at(-1).error).toContain("subject");
      await runtime.deploy({ code: code.v2! });
      for (const got of all) expect(got.at(-1)).toEqual({ v: "v2", texts: [] });
    });

    test("a query that starts asking who is calling is never shared between users", async () => {
      await watchAll();
      const users = ["ann", "bob", "cid"].map((name) => ({ name, got: watch(TOPICS, { identity: user(name) }) }));
      await until(() => users.every((u) => u.got.length > 0));
      const { finish } = await deploying("personal");
      const late = watch(TOPICS, { identity: user("dan") });
      await finish();
      await until(() => late.length > 0 && users.every((u) => u.got.length > 1));
      for (const { name, got } of users) expect(got.slice(1).every((v) => v === name)).toBe(true);
      expect([...late]).toEqual(["dan"]);
    });

    test("the deploy answers when its subscribers leave, and while writes keep coming", async () => {
      const all = await watchAll();
      const { finish } = await deploying("v2");
      for (const got of all) got.stop();
      await finish();
      expect(subs.size).toBe(0);

      const again = await watchAll();
      const next = await deploying("v3");
      let open = true;
      const writes = (async () => {
        for (let i = 0; open; i++) await runtime.runMutation("notes:add", { topic: i % 3, text: `w${i}` }, { settle: "none" });
      })();
      await next.finish();
      open = false;
      await writes;
      for (const got of again) expect(got.at(-1).v).toBe("v3");
    });

    test("whatever is written, joined or left during deploys, everyone ends with what a fresh read gives", async () => {
      let seed = 7;
      const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const live = (await watchAll()).map((got, topic) => ({ got, topic }));
      for (const versions of [["v2", "v3"], ["v1", "otherTable"], ["v2", "v1"]]) {
        const { finish } = await deploying(versions[0]!);
        const second = runtime.deploy({ code: code[versions[1]!]! }); // right behind the first
        let first: Promise<unknown> | undefined;
        for (let i = 0; i < 40; i++) {
          if (i === 20) first = finish(); // half of the writes before the re-runs, half among them
          const topic = pick(TOPICS);
          const settle = pick(2) ? ("none" as const) : live[topic]!.got; // an object nobody subscribed with
          await runtime.runMutation(pick(2) ? "notes:add" : "notes:addOther", { topic, text: `t${i}` }, { settle });
          if (pick(4) === 0) {
            const at = pick(live.length);
            live[at]!.got.stop();
            live[at] = { topic, got: watch(topic) };
          }
        }
        await Promise.all([first, second]);
        await until(() => subs.waiting === 0 && runs.now === 0);
        await sleep(20);
        for (const { got, topic } of live) {
          expect(got.at(-1)).toEqual((await runtime.runQuery("notes:list", { topic }, {})).value);
          // Never back to older code.
          const order = got.map((u) => [...versions, "other"].indexOf(u.v));
          expect(order.slice(1).every((v, i) => v >= order[i]!)).toBe(true);
          got.length = 0;
          got.push({ v: "before" });
        }
      }
      expect((subs as any).outdated.size).toBe(0);
    }, 60_000);
  });
}

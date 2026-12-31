// Thousands of clients come back at once after a restart, each with its live queries. Those take
// turns with everyone else's calls, and still give each client what it would have got at once.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { type QueryUpdate, SubscriptionManager } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime, until } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-first-runs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const schema = defineSchema({ notes: defineTable({ topic: v.number(), owner: v.string(), text: v.string() }).index("by_topic", ["topic"]) });
const subject = async (ctx: any): Promise<string | null> => (await ctx.auth.getUserIdentity())?.subject ?? null;
const texts = async (ctx: any, topic: number): Promise<string[]> => (await ctx.db.query("notes").withIndex("by_topic", (q: any) => q.eq("topic", topic)).collect()).map((n: any) => n.text);
const modules = {
  notes: {
    add: mutation({ args: { topic: v.number(), text: v.string() }, handler: async (ctx, a) => void (await ctx.db.insert("notes", { ...a, owner: (await subject(ctx)) ?? "nobody" })) }),
    list: query({ args: { topic: v.number() }, handler: (ctx, { topic }) => texts(ctx, topic) }),
    mine: query({
      args: { topic: v.number() },
      handler: async (ctx, { topic }) => {
        const me = await subject(ctx);
        return { me, texts: (await ctx.db.query("notes").withIndex("by_topic", (q) => q.eq("topic", topic)).collect()).filter((n) => n.owner === me).map((n) => n.text) };
      },
    }),
    /** Holds up the thread, longer than new live queries may in one turn. */
    long: query({ args: { n: v.number() }, handler: async (_ctx, { n }) => (Bun.sleepSync(12), n) }),
    refuses: query({ args: { topic: v.number() }, handler: async (ctx) => { if ((await subject(ctx)) !== "u1") throw new Error("not you"); return "you"; } }),
  },
};
const user = (name: string) => ({ subject: name, issuer: "t", tokenIdentifier: `t|${name}` });
/** Lets everything run that doesn't wait for the event loop's next turn. */
const settle = async () => {
  for (let i = 0; i < 500; i++) await null;
};

for (const D of DRIVERS) {
  describe(`${D.name} > many new live queries at once`, () => {
    let driver: Driver;
    let runtime: Runtime;
    let subs: SubscriptionManager;
    let runs: Record<string, number>;
    let n = 0;
    /** The order in which results arrived, over all clients. */
    let arrived: string[] = [];
    const waiting = () => (subs as any).arrivals.size as number;

    beforeEach(async () => {
      ({ driver, runtime } = await openRuntime(() => D.make(mkdtempSync(join(root, "db-"))), { schema, modules, actionWorkers: 0, queryWorkers: 0 }));
      subs = new SubscriptionManager(runtime);
      runs = countRuns(runtime);
      arrived = [];
    });
    afterEach(async () => {
      // Nothing of anyone who was served or left stays behind.
      expect([(subs as any).arrivals.size, (subs as any).inLine.size]).toEqual([0, 0]);
      runtime.stop();
      await driver.close();
    });

    /** A connection: who it is, and its live queries. */
    const connect = (name: string) => {
      const owner = {};
      const watch = (path: string, topic: number, identity: ReturnType<typeof user> | null = user(name)) => {
        const got: any[] = [];
        const stop = subs.subscribe(`notes:${path}`, { topic }, identity, (u: QueryUpdate) => {
          got.push(u.ok ? u.value : { error: u.error });
          arrived.push(`${name} ${path} ${topic}`);
        }, owner);
        return Object.assign(got, { stop });
      };
      const add = (topic: number, text: string) => runtime.runMutation("notes:add", { topic, text }, { identity: user(name), settle: owner });
      return { owner, watch, add };
    };
    /** Makes `mine` so slow that a line of hundreds takes many turns, however fast the machine. */
    const takeManyTurns = () => {
      const runQuery = runtime.runQuery;
      runtime.runQuery = ((...args: Parameters<typeof runQuery>) => {
        if ((args[0] as string) === "notes:mine") Bun.sleepSync(1);
        return runQuery(...args);
      }) as typeof runQuery;
    };
    /** From here to the end of this turn, whoever comes waits in line (on SQLite). */
    const busy = async () => {
      subs.subscribe("notes:long", { n: n++ }, null, () => {}, {});
      await settle();
    };

    test.if(D.name === "sqlite")("other calls are answered in between, and results come in the order they were asked for", async () => {
      await busy();
      const all = Array.from({ length: 300 }, (_, i) => connect(`u${i}`).watch("mine", i));
      expect(waiting()).toBe(300);
      await settle();
      expect(waiting()).toBe(300); // not in this turn
      takeManyTurns();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const answers: number[] = [];
      while (waiting()) {
        await subs.query("notes:list", { topic: answers.length }, null, "client");
        answers.push(waiting());
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      // 300 ms of work in turns of 8.
      expect(answers.length).toBeGreaterThan(10);
      await until(() => all.every((got) => got.length === 1));
      expect(arrived).toEqual(all.map((_, i) => `u${i} mine ${i}`));
    });

    test("whoever comes while there is time is served at once", async () => {
      const page = connect("u1");
      const got = Array.from({ length: 10 }, (_, topic) => page.watch("mine", topic));
      expect(waiting()).toBe(0);
      await until(() => got.every((g) => g.length === 1));
    });

    test.if(D.name === "sqlite")("who was here before doesn't wait for those who just came, nor for a query they wait for", async () => {
      const before = connect("u0");
      const first = before.watch("list", 0);
      await until(() => first.length === 1);
      await busy();
      const all = Array.from({ length: 50 }, (_, i) => connect(`u${i + 1}`).watch("list", 1 + (i % 10)));
      const own = before.watch("mine", 5);
      const shared = before.watch("list", 10); // the last in the line
      await settle();
      expect([...own]).toEqual([{ me: "u0", texts: [] }]);
      expect([...shared]).toEqual([[]]);
      expect(all.filter((got) => got.length).length).toBe(5); // the five others who asked for that one
      await until(() => all.every((got) => got.length === 1));
    });

    test.if(D.name === "sqlite")("who opens another page while the first one waits has that at once", async () => {
      await busy();
      const all = Array.from({ length: 300 }, (_, i) => ({ c: connect(`u${i}`), i })).map(({ c, i }) => ({ c, got: c.watch("mine", i) }));
      const { c, got } = all.at(-1)!;
      takeManyTurns();
      await new Promise((resolve) => setImmediate(resolve));
      const next = c.watch("mine", 1000);
      expect(waiting()).toBeGreaterThan(0);
      await until(() => next.length === 1 && all.every((a) => a.got.length === 1));
      expect(got.length).toBe(1);
      expect(arrived.indexOf("u299 mine 1000")).toBeLessThan(arrived.indexOf("u299 mine 299"));
    });

    test("a client's own write is in what it sees when the write is answered", async () => {
      await busy();
      const all = Array.from({ length: 50 }, (_, i) => ({ c: connect(`u${i}`), i })).map(({ c, i }) => ({ c, mine: c.watch("mine", i), list: c.watch("list", i % 5) }));
      const { c, mine, list } = all[42]!;
      await c.add(42, "own");
      expect(mine.at(-1)).toEqual({ me: "u42", texts: ["own"] });
      expect(list.length).toBeGreaterThan(0);
      await c.add(2, "shared"); // somebody else asked for that list first
      expect(list.at(-1)).toEqual(["shared"]);
      await until(() => all.every((a) => a.mine.length > 0 && a.list.length > 0));
      await until(() => all.every((a, i) => i % 5 !== 2 || a.list.at(-1).length === 1));
    });

    test("its write is answered after its live query's first run, when that has begun before the write", async () => {
      // Holds back what that run found, as a query worker does that takes its time.
      const gate = Promise.withResolvers<void>();
      let begun = false;
      const runQuery = runtime.runQuery;
      runtime.runQuery = (async (...args: Parameters<typeof runQuery>) => {
        const result = await runQuery(...args);
        if (args[0] !== "notes:mine" || (args[1] as any).topic !== 3 || begun) return result;
        begun = true;
        await gate.promise;
        return result;
      }) as typeof runQuery;
      await busy();
      const all = Array.from({ length: 5 }, (_, i) => connect(`u${i}`)).map((c, i) => ({ c, mine: c.watch("mine", i) }));
      const { c, mine } = all[3]!;
      await until(() => begun);
      const seen = c.add(3, "own").then(() => mine.at(-1));
      await until(async () => (JSON.parse(await subs.query("notes:list", { topic: 3 }, null, "client")) as string[]).length === 1);
      await settle();
      gate.resolve();
      expect(await seen).toEqual({ me: "u3", texts: ["own"] });
      await until(() => all.every((a) => a.mine.length > 0));
    });

    test("its write waits for its live query also when that moves to the one that everyone shares", async () => {
      // Nobody knows yet that `list` is the same for everyone, so these are two queries. Each of their runs is held back.
      const runQuery = runtime.runQuery;
      const held: { name: string; go: () => void }[] = [];
      runtime.runQuery = (async (...args: Parameters<typeof runQuery>) => {
        const result = await runQuery(...args);
        await new Promise<void>((go) => held.push({ name: args[2]!.identity!.subject, go }));
        return result;
      }) as typeof runQuery;
      const release = async (name: string) => {
        await until(() => held.some((h) => h.name === name));
        held.splice(held.findIndex((h) => h.name === name), 1)[0]!.go();
        await settle();
      };
      const [a, b] = [connect("a"), connect("b")];
      const lists = [a.watch("list", 7), b.watch("list", 7)];
      await until(() => held.length === 2);
      let seen: string[] | null | undefined = null;
      const added = b.add(7, "own").then(() => void (seen = lists[1]!.at(-1) ?? []));
      await until(() => [...(subs as any).entries.values()].every((e: any) => e.dirty || e.pending.length === 1));
      await release("a"); // now it's known, and the other one moves there with the next commit
      await runtime.runMutation("notes:add", { topic: 7, text: "other" }, { identity: user("c"), settle: "none" });
      await until(() => (subs as any).entries.size === 1);
      await release("b"); // what ran for it alone is over
      expect(seen).toBeNull();
      runtime.runQuery = runQuery;
      await release("a");
      await added;
      expect(seen!).toContain("own");
      await until(() => lists.every((list) => list.at(-1)?.length === 2));
    });

    test("a commit isn't lost whenever it comes, also right at the end of a run", async () => {
      const page = connect("u1");
      for (let ticks = 0; ticks < 30; ticks++) {
        let now = 0;
        const runQuery = runtime.runQuery;
        runtime.runQuery = (async (...args: Parameters<typeof runQuery>) => ({ ...(await runQuery(...args)), value: now })) as typeof runQuery;
        const got = page.watch("list", ticks);
        await until(() => got.length === 1);
        const entry = [...(subs as any).entries.values()].find((e: any) => e.args.topic === ticks);
        const done = Promise.withResolvers<void>();
        // The next run's result, and so many microtasks later the next commit.
        got.push = (value: any) => {
          const length = Array.prototype.push.call(got, value);
          if (value === 1) void (async () => {
            for (let i = 0; i < ticks; i++) await null;
            now = 2;
            await (subs as any).refresh(entry);
            done.resolve();
          })();
          return length;
        };
        now = 1;
        await (subs as any).refresh(entry);
        await done.promise;
        expect([ticks, got.at(-1)]).toEqual([ticks, 2]);
        runtime.runQuery = runQuery;
        got.stop();
      }
    });

    test("a write from elsewhere while they wait isn't missed", async () => {
      await busy();
      const all = Array.from({ length: 50 }, (_, i) => connect(`u${i}`).watch("mine", i));
      for (let i = 0; i < 50; i += 7) await runtime.runMutation("notes:add", { topic: i, text: "x" }, { identity: user(`u${i}`), settle: "none" });
      await until(() => all.every((got, i) => got.at(-1)?.texts.length === (i % 7 ? 0 : 1)));
    });

    test.if(D.name === "sqlite")("one who leaves while waiting costs no run, and the others still get theirs", async () => {
      await busy();
      const all = Array.from({ length: 60 }, (_, i) => connect(`u${i}`).watch("mine", i));
      const shared = [connect("a").watch("list", 1), connect("b").watch("list", 1)];
      all.forEach((got, i) => i % 3 === 0 && got.stop());
      shared[0]!.stop();
      await until(() => shared[1]!.length === 1 && all.every((got, i) => got.length === (i % 3 ? 1 : 0)));
      expect(Object.keys(runs).filter((k) => k.startsWith("notes:mine")).length).toBe(40);
      expect(shared[0]!.length).toBe(0);
    });

    test("signing in as someone else while waiting: no result of the one before", async () => {
      await runtime.runMutation("notes:add", { topic: 1, text: "of u1" }, { identity: user("u1"), settle: "none" });
      await busy();
      const all = Array.from({ length: 30 }, () => connect("u1"));
      const old = all.map((c) => c.watch("mine", 1));
      // As the HTTP layer does it: every query of the connection again, as the new user.
      const fresh = all.map((c, i) => (old[i]!.stop(), c.watch("mine", 1, user("u2"))));
      await until(() => fresh.every((got) => got.length === 1));
      expect(fresh.every((got) => got[0].me === "u2" && got[0].texts.length === 0)).toBe(true);
      expect(old.every((got) => got.length === 0)).toBe(true);
    });

    test.if(D.name === "sqlite")("a query that proves the same for everyone runs once for all who wait", async () => {
      await busy();
      const all = Array.from({ length: 200 }, (_, i) => connect(`u${i}`).watch("list", 3));
      await until(() => all.every((got) => got.length === 1));
      expect(runs['notes:list{"topic":3}']).toBe(1);
    });

    test("a refused query waits like any other and tells only its own client", async () => {
      await busy();
      const all = Array.from({ length: 20 }, (_, i) => connect(`u${i}`).watch("refuses", 1));
      await until(() => all.every((got) => got.length === 1));
      expect(all.filter((got) => got[0] === "you").length).toBe(1);
      expect(all[1]![0]).toBe("you");
      expect(all[2]![0].error).toContain("notes:refuses");
    });

    test("after a deploy while they wait, everyone has run once on the new code", async () => {
      await busy();
      const all = Array.from({ length: 50 }, (_, i) => connect(`u${i}`).watch("mine", i));
      await subs.rerunAll();
      expect(all.every((got) => got.length >= 1)).toBe(true);
      expect(waiting()).toBe(0);
      if (D.name === "sqlite") expect(Object.entries(runs).filter(([k, times]) => k.startsWith("notes:mine") && times > 1)).toEqual([]);
    });

    test("random clients, writes, sign-ins and departures: at the end everyone has what a new query gives", async () => {
      let seed = 7;
      const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
      type Client = ReturnType<typeof connect> & { name: string; live: { path: string; topic: number; got: any[] & { stop: () => void } }[] };
      const here: Client[] = [];
      const wrong: string[] = [];
      const writes: Promise<unknown>[] = [];
      for (let round = 0; round < 40; round++) {
        if (random(3)) await busy();
        for (let k = random(12); k >= 0; k--) {
          const name = `u${random(8)}`;
          const c: Client = { ...connect(name), name, live: [] };
          for (let q = random(6); q >= 0; q--) {
            const path = random(2) ? "mine" : "list", topic = random(6);
            c.live.push({ path, topic, got: c.watch(path, topic) });
          }
          here.push(c);
        }
        for (let k = random(6); k > 0 && here.length; k--) {
          const c = here[random(here.length)]!;
          const what = random(4);
          if (what === 0) for (const l of here.splice(here.indexOf(c), 1)[0]!.live) l.got.stop();
          else if (what === 1) {
            c.name = `u${random(8)}`;
            for (const l of c.live) (l.got.stop(), (l.got = c.watch(l.path, l.topic, user(c.name))));
          } else {
            const topic = random(6), text = `t${round}.${k}`, { live, name } = c;
            const seen = live.map((l) => l.got);
            writes.push(runtime.runMutation("notes:add", { topic, text }, { identity: user(name), settle: c.owner }).then(() => {
              // Its own write, unless it signed in as someone else or left meanwhile.
              live.forEach((l, i) => {
                if (l.topic !== topic || l.got !== seen[i] || !here.includes(c)) return;
                const last = l.got.at(-1);
                if (!(l.path === "mine" ? last?.texts : last)?.includes(text)) wrong.push(`${name} doesn't see its own ${text}`);
              });
            }));
          }
        }
        if (random(2)) await new Promise((resolve) => setImmediate(resolve));
      }
      await Promise.all(writes);
      await until(() => !waiting() && !subs.waiting && !(subs as any).executing.size);
      for (const c of here) {
        for (const l of c.live) {
          const now = (await runtime.runQuery(`notes:${l.path}`, { topic: l.topic }, { identity: user(c.name) })).value;
          if (JSON.stringify(l.got.at(-1)) !== JSON.stringify(now)) wrong.push(`${c.name} ${l.path} ${l.topic}`);
          if (l.path === "mine" && l.got.some((r) => r.me !== c.name)) wrong.push(`${c.name} got another user's result`);
        }
        for (const l of c.live) l.got.stop();
      }
      expect(wrong).toEqual([]);
      expect(here.length).toBeGreaterThan(50);
    });
  });
}

test("over /api/sync: who comes back with a crowd sees its own writes with their answers, and nobody else's results", async () => {
  const app = await startApp({
    schema, modules, dataDir: mkdtempSync(join(root, "http-")), port: 0, hostname: "127.0.0.1", dev: false, quiet: true,
    auth: { authenticate: async (token) => ({ subject: token, tokenIdentifier: token }) },
  });
  try {
    const TOPICS = 6;
    const clients = await Promise.all(
      Array.from({ length: 400 }, async (_, i) => {
        const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/sync`);
        const c = { me: `u${i}`, ws, now: new Map<number, any>(), wrong: [] as string[], answered: false, left: false };
        const update = (u: any) => {
          if (!u.ok) c.wrong.push(u.error);
          if (u.id < TOPICS && u.value?.me !== c.me) c.wrong.push(`${c.me} got a result of ${u.value?.me}`);
          c.now.set(u.id, u.value);
        };
        ws.onmessage = (e) => {
          const msg = JSON.parse(String(e.data));
          if (msg.type === "update") update(msg);
          for (const u of msg.type === "transition" ? msg.updates : []) update(u);
          const result = msg.type === "transition" ? msg.results[0] : msg.type === "result" ? msg : null;
          if (!result) return;
          c.answered = true;
          if (!result.ok) c.wrong.push(result.error);
          if (!c.now.get(i % TOPICS)?.texts.includes(`by ${i}`)) c.wrong.push(`${c.me} doesn't see its own write`);
        };
        await new Promise((resolve) => (ws.onopen = resolve));
        return c;
      }),
    );
    clients.forEach(({ ws, me }, i) => {
      const say = (msg: object) => ws.send(JSON.stringify(msg));
      say({ type: "auth", token: me });
      for (let t = 0; t < TOPICS; t++) say({ type: "sub", id: t, path: "notes:mine", args: { topic: t } });
      say({ type: "sub", id: TOPICS, path: "notes:list", args: { topic: i % TOPICS } });
      if (i % 4 === 0) say({ type: "call", kind: "mutation", requestId: 1, path: "notes:add", args: { topic: i % TOPICS, text: `by ${i}` } });
      if (i % 10 === 1) say({ type: "unsub", id: 0 });
      if (i % 50 === 3) ((clients[i]!.left = true), ws.close());
    });
    const http = async (topic: number) => (await (await fetch(`http://127.0.0.1:${app.server.port}/api/query`, { method: "POST", body: JSON.stringify({ path: "notes:list", args: { topic } }) })).json()) as { value: string[] };
    const staying = clients.filter((c) => !c.left);
    await until(() => staying.every((c) => c.now.has(TOPICS) && c.now.has(1) && (Number(c.me.slice(1)) % 4 !== 0 || c.answered)), 20_000);
    const lists = await Promise.all(Array.from({ length: TOPICS }, (_, t) => http(t)));
    await until(() => staying.every((c) => c.now.get(TOPICS).length === lists[Number(c.me.slice(1)) % TOPICS]!.value.length));
    expect(clients.flatMap((c) => c.wrong)).toEqual([]);
    for (const c of staying) expect(c.now.get(TOPICS)).toEqual(lists[Number(c.me.slice(1)) % TOPICS]!.value);
    for (const c of clients) c.ws.close();
  } finally {
    await app.close();
  }
}, 30_000);

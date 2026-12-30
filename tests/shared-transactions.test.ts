// How writes to MySQL and libSQL share transactions (write-groups.ts). Runs when TEST_MYSQL_URL / TEST_LIBSQL_URL are set.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDriver, SqliteDriver, type Driver, type Exec } from "../src/engine/driver";
import type { Runtime, RuntimeOptions } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const URLS = [
  ["mysql", process.env.TEST_MYSQL_URL],
  ["libsql", process.env.TEST_LIBSQL_URL],
].filter(([, url]) => url) as ["mysql" | "libsql", string][];

const schema = defineSchema({
  notes: defineTable({ text: v.string(), n: v.number() }).index("by_text", ["text"]),
  counters: defineTable({ value: v.number() }),
});

type Step = { op: "add" | "bump" | "drop" | "fail" | "nested" | "swallow" | "read"; at: number; steps?: Step[] };

/** A made-up mutation: what it does, and what it saw. */
async function perform(ctx: any, steps: Step[], seen: unknown[]) {
  for (const s of steps) {
    const all = async () => (await ctx.db.query("notes").order("asc").collect()) as { _id: string; text: string; n: number }[];
    if (s.op === "add") await ctx.db.insert("notes", { text: `t${s.at % 5}`, n: s.at });
    if (s.op === "fail") throw new Error(`failed at ${s.at}, having seen ${(await all()).length}`);
    if (s.op === "read") seen.push((await ctx.db.query("notes").withIndex("by_text", (q: any) => q.eq("text", `t${s.at % 5}`)).collect()).map((d: any) => d.n));
    if (s.op === "nested") seen.push(await ctx.runMutation("made:up", { steps: s.steps ?? [] }));
    if (s.op === "swallow") seen.push(await ctx.runMutation("made:up", { steps: s.steps ?? [] }).catch((err: Error) => `caught: ${err.message}`));
    if (s.op === "bump" || s.op === "drop") {
      const docs = await all();
      const doc = docs[s.at % (docs.length || 1)];
      if (doc && s.op === "bump") await ctx.db.patch(doc._id, { n: doc.n + 1000 });
      if (doc && s.op === "drop") await ctx.db.delete(doc._id);
    }
  }
  return seen;
}

const modules = {
  notes: {
    add: mutation({ args: { text: v.string(), n: v.number() }, handler: (ctx, args) => ctx.db.insert("notes", args) }),
    addMany: mutation({ args: { count: v.number() }, handler: async (ctx, { count }) => { for (let n = 0; n < count; n++) await ctx.db.insert("notes", { text: "many", n }); } }),
    addAndHang: mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("notes", { text: "hung", n: 0 }); await new Promise(() => {}); } }),
    list: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").order("asc").collect()).map((d) => [d.text, d.n]) }),
  },
  counters: {
    increment: mutation({
      args: {},
      handler: async (ctx) => {
        const doc = await ctx.db.query("counters").first();
        if (doc) await ctx.db.patch(doc._id, { value: doc.value + 1 });
        else await ctx.db.insert("counters", { value: 1 });
      },
    }),
    get: query({ args: {}, handler: async (ctx) => (await ctx.db.query("counters").first())?.value ?? 0 }),
  },
  made: { up: mutation({ args: { steps: v.array(v.any()) }, handler: (ctx, { steps }) => perform(ctx, steps as Step[], []) }) },
};

/** Between a driver and the database: counts the times the driver had to wait for an answer before it sent more, and can cut connections. */
async function between(url: string) {
  const target = new URL(url);
  /** Cuts the connection on which this is sent: before the database gets it, or once it has answered. */
  const state = { trips: 0, cutAt: null as string | null, when: "answered" as "sent" | "answered", cuts: 0 };
  const server = net.createServer((client) => {
    const db = net.connect({ host: target.hostname, port: Number(target.port) });
    let answered = true;
    let cut = false;
    const end = () => (client.destroy(), db.destroy());
    const cutNow = () => ((state.cutAt = null), state.cuts++, end());
    for (const socket of [client, db]) socket.on("error", end).on("close", end);
    client.on("data", (bytes) => {
      if (answered) state.trips++;
      answered = false;
      if (state.cutAt && bytes.includes(state.cutAt)) {
        if (state.when === "sent") return cutNow();
        cut = true;
      }
      db.write(bytes);
    });
    db.on("data", (bytes) => {
      if (cut) return cutNow();
      answered = true;
      client.write(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String((server.address() as net.AddressInfo).port);
  return { url: through.toString(), state, close: () => server.close() };
}

for (const [name, url] of URLS) {
  describe(`${name}: writes share transactions`, () => {
    const cleanup: (() => unknown)[] = [];
    afterEach(async () => {
      for (const fn of cleanup.splice(0).reverse()) await fn();
    });

    const start = async (make: () => Driver, opts: Partial<RuntimeOptions> = {}) => {
      const opened = await openRuntime(make, { schema, modules, actionWorkers: 0, queryWorkers: 0, ...opts });
      cleanup.push(() => opened.driver.close(), () => opened.runtime.stop());
      return opened;
    };
    /** One more server's driver on the same database. */
    const another = async (at = url) => {
      const driver = createDriver(at);
      cleanup.push(() => driver.close());
      await driver.init();
      return driver;
    };
    const list = async (runtime: Runtime) => (await runtime.runQuery("notes:list", {})).value as [string, number][];
    const put = (tx: Exec, id: string, tbl = "t") => tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?)", [id, tbl, 1, JSON.stringify({ n: 0 })]);
    const ids = async (driver: Driver, tbl = "t") => (await driver.read((tx) => tx.all("SELECT id FROM documents WHERE tbl = ? ORDER BY id", [tbl]))).map((r) => r.id as string);
    const bump = async (tx: Exec, id: string) => {
      const { doc } = (await tx.get("SELECT doc FROM documents WHERE id = ?", [id]))!;
      const { n } = typeof doc === "string" ? JSON.parse(doc) : doc;
      await tx.run("UPDATE documents SET doc = ? WHERE id = ?", [JSON.stringify({ n: n + 1 }), id]);
    };
    const total = async (driver: Driver, tbl: string) =>
      (await driver.read((tx) => tx.all("SELECT doc FROM documents WHERE tbl = ?", [tbl]))).reduce((sum, r) => sum + (typeof r.doc === "string" ? JSON.parse(r.doc) : r.doc).n, 0);

    test("a write takes one or two trips to the database, and many at once hardly more", async () => {
      const proxy = await between(url);
      cleanup.push(proxy.close);
      const { runtime } = await start(() => createDriver(proxy.url));
      const add = (n: number) => runtime.runMutation("notes:add", { text: "trip", n });
      const trips = async (fn: () => Promise<unknown>) => {
        const before = proxy.state.trips;
        await fn();
        return proxy.state.trips - before;
      };
      for (let i = 0; i < 5; i++) await add(-1);
      const one = [];
      for (let i = 0; i < 5; i++) one.push(await trips(() => add(i)));
      // MySQL saves with a second trip. libSQL is told that the transaction is over, but nothing waits for that.
      expect(Math.min(...one)).toBeLessThanOrEqual(2);
      // In two or three transactions; answers that come while more is being sent count too. One after another they took 500 and 300.
      expect(await trips(() => Promise.all(Array.from({ length: 100 }, (_, i) => add(i))))).toBeLessThanOrEqual(25);
      expect(await trips(() => runtime.runMutation("notes:addMany", { count: 100 }))).toBeLessThanOrEqual(8);
    });

    test("they run in the order they were asked for", async () => {
      const { runtime } = await start(() => createDriver(url));
      await Promise.all(Array.from({ length: 150 }, (_, n) => runtime.runMutation("notes:add", { text: "in order", n })));
      expect((await list(runtime)).map(([, n]) => n)).toEqual(Array.from({ length: 150 }, (_, n) => n));
    });

    test("made-up mutations at once give what they give on SQLite", async () => {
      const dir = mkdtempSync(join(tmpdir(), "onebase-shared-"));
      cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
      const { runtime: remote } = await start(() => createDriver(url));
      const { runtime: lite } = await start(() => new SqliteDriver(join(dir, "db.sqlite")));
      let seed = 20261230;
      const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const steps = (depth: number): Step[] =>
        Array.from({ length: 1 + random(4) }, () => {
          const ops = ["add", "add", "add", "bump", "drop", "read", "fail", ...(depth ? ["nested", "swallow", "swallow"] : [])] as Step["op"][];
          const op = ops[random(ops.length)]!;
          return { op, at: random(1000), ...(op === "nested" || op === "swallow" ? { steps: steps(depth - 1) } : {}) };
        });
      for (let round = 0; round < 12; round++) {
        const calls = Array.from({ length: 1 + random(40) }, () => steps(2));
        const run = (runtime: Runtime) =>
          Promise.all(calls.map((steps) => runtime.runMutation("made:up", { steps }).then((value) => ({ value }), (err: Error) => ({ error: err.message }))));
        const [there, here] = await Promise.all([run(remote), run(lite)]);
        expect(there).toEqual(here);
        expect(await list(remote)).toEqual(await list(lite));
      }
    }, 60_000);

    test("whoever is told that a write was saved finds all of it, whatever the others in its transaction did", async () => {
      const { driver } = await start(() => createDriver(url));
      await driver.write((tx) => put(tx, "taken"));
      let seed = 7;
      const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      for (let round = 0; round < 60; round++) {
        const writes = Array.from({ length: 2 + random(12) }, (_, i) => ({ tbl: `r${round}w${i}`, rows: random(4), refused: !random(5), reads: !random(3), throws: !random(3), leaves: !random(3) }));
        const results = await Promise.allSettled(
          writes.map((w) =>
            driver.write(async (tx) => {
              if (w.reads) await tx.get("SELECT 1 AS x");
              for (let n = 0; n < w.rows; n++) await put(tx, crypto.randomUUID(), w.tbl);
              // The id is taken, and nobody waits to hear that.
              if (w.refused) await put(tx, "taken", w.tbl);
              // Goes on after the write is over, when the next one has the connection.
              if (w.leaves) void (async () => { for (let n = 0; n < 20; n++) { await tx.get("SELECT 1 AS x"); await put(tx, crypto.randomUUID(), `${w.tbl}left`); } })().catch(() => {});
              if (w.throws) throw new Error("changed its mind");
            }),
          ),
        );
        for (const [i, w] of writes.entries()) {
          const saved = results[i]!.status === "fulfilled";
          expect(saved).toBe(!w.refused && !w.throws);
          expect(await ids(driver, w.tbl)).toHaveLength(saved ? w.rows : 0);
          if (!saved) expect(await ids(driver, `${w.tbl}left`)).toEqual([]);
        }
      }
    }, 60_000);

    test("a change that the database refuses fails its own write, where it was made", async () => {
      const { driver } = await start(() => createDriver(url));
      await driver.write((tx) => put(tx, "a"));
      const caught: string[] = [];
      const results = await Promise.allSettled([
        driver.write((tx) => put(tx, "b")),
        driver.write((tx) => put(tx, "a")),
        driver.write((tx) => put(tx, "a").catch((err) => (caught.push(err.message), put(tx, "c")))),
        driver.write((tx) => put(tx, "d")),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
      expect(caught).toEqual([(results[1] as PromiseRejectedResult).reason.message]);
      expect(await ids(driver)).toEqual(["a", "b", "c", "d"]);
    });

    test("each write runs as the call it belongs to", async () => {
      const { AsyncLocalStorage } = await import("node:async_hooks");
      const whose = new AsyncLocalStorage<number>();
      const { driver } = await start(() => createDriver(url));
      const seen = await Promise.all(Array.from({ length: 20 }, (_, i) => whose.run(i, () => driver.write(async (tx) => (await tx.get("SELECT 1 AS x"), whose.getStore())))));
      expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i));
    });

    test("one that runs out of time is undone alone", async () => {
      const { runtime } = await start(() => createDriver(url), { timeLimits: { mutationMs: 400 } } as Partial<RuntimeOptions>);
      const add = (n: number) => runtime.runMutation("notes:add", { text: "kept", n });
      const results = await Promise.allSettled([add(0), add(1), runtime.runMutation("notes:addAndHang", {}), add(2), add(3)]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled", "fulfilled"]);
      expect((results[2] as PromiseRejectedResult).reason.message).toContain("time limit");
      expect((await list(runtime)).map(([text, n]) => `${text} ${n}`)).toEqual(["kept 0", "kept 1", "kept 2", "kept 3"]);
    });

    for (const when of ["sent", "answered"] as const) {
      test(`saved once if the connection is lost while saving, ${when === "sent" ? "before" : "after"} the database hears of it`, async () => {
        const proxy = await between(url);
        cleanup.push(proxy.close);
        const { driver } = await start(() => createDriver(proxy.url));
        await driver.write((tx) => put(tx, "warm"));
        Object.assign(proxy.state, { cutAt: "COMMIT", when });
        const tries = [0, 0, 0];
        await Promise.all(
          tries.map((_, i) =>
            driver.write(async (tx) => {
              tries[i]!++;
              await put(tx, `kept${i}`);
              await driver.publish!(tx, "{}");
            }),
          ),
        );
        expect(proxy.state.cuts).toBe(1);
        expect(tries).toEqual(when === "sent" ? [2, 2, 2] : [1, 1, 1]);
        expect(await ids(await another())).toEqual(["kept0", "kept1", "kept2", "warm"]);
      });
    }

    test("a write goes through when the connection was lost before it", async () => {
      const proxy = await between(url);
      cleanup.push(proxy.close);
      const { driver } = await start(() => createDriver(proxy.url));
      await driver.write((tx) => put(tx, "first"));
      Object.assign(proxy.state, { cutAt: "second", when: "sent" });
      await driver.write(async (tx) => (await put(tx, "second"), await driver.publish!(tx, "{}")));
      expect(proxy.state.cuts).toBe(1);
      expect(await ids(driver)).toEqual(["first", "second"]);
    });

    test("servers that change the same few documents lose nothing, and no write fails", async () => {
      const { driver: first } = await start(() => createDriver(url));
      const servers = [first, await another(), await another()];
      const hot = Array.from({ length: 5 }, (_, i) => `hot${i}`);
      await first.write(async (tx) => { for (const id of hot) await put(tx, id, "hot"); });
      let changes = 0;
      await Promise.all(
        Array.from({ length: 60 }, async (_, who) => {
          for (let i = 0; i < 8; i++) {
            await servers[who % 3]!.write(async (tx) => {
              await put(tx, crypto.randomUUID(), "cold");
              // Two of them, in no particular order: each may hold what the other wants.
              await bump(tx, hot[(who * 7 + i) % hot.length]!);
              await bump(tx, hot[(who * 3 + i * 2) % hot.length]!);
            });
            changes += 2;
          }
        }),
      );
      expect(await total(first, "hot")).toBe(changes);
      expect(await ids(first, "cold")).toHaveLength(60 * 8);
    }, 60_000);

    test("other servers hear of what was saved, and only of that", async () => {
      const { driver } = await start(() => createDriver(url));
      const other = await another();
      const heard: string[] = [];
      await other.subscribe!((m) => heard.push(m));
      await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          driver.write(async (tx) => {
            await driver.publish!(tx, `test-${i}`);
            if (i % 3 === 0) throw new Error("undone");
          }),
        ),
      );
      const expected = Array.from({ length: 30 }, (_, i) => i).filter((i) => i % 3).map((i) => `test-${i}`);
      for (let i = 0; i < 80 && heard.filter((m) => m.startsWith("test-")).length < expected.length; i++) await Bun.sleep(25);
      expect(heard.filter((m) => m.startsWith("test-")).sort()).toEqual(expected.sort());
    });

    test.if(name === "mysql")("a statement that MySQL can't undo doesn't save half of the others' transaction", async () => {
      const { driver } = await start(() => createDriver(url));
      cleanup.push(() => driver.write((tx) => tx.run("DROP TABLE IF EXISTS _test_ddl")));
      const tries = [0, 0, 0];
      const write = (i: number, then: (tx: Exec) => Promise<unknown> = async () => {}) =>
        driver.write(async (tx) => {
          tries[i]!++;
          await put(tx, `w${i}`);
          await then(tx);
        });
      await driver.write((tx) => put(tx, "before"));
      const results = await Promise.allSettled([
        write(0),
        write(1, async (tx) => {
          await tx.run("CREATE TABLE _test_ddl (x INT)");
        }),
        write(2, async (tx) => put(tx, "before")),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
      expect(tries[1]).toBe(2); // undone in the others' transaction, then alone
      expect(await ids(driver)).toEqual(["before", "w0", "w1"]);
    });

    test.if(name === "mysql")("the time spent waiting for another write's row isn't a mutation's own", async () => {
      const { driver, runtime } = await start(() => createDriver(url), { timeLimits: { mutationMs: 600 } } as Partial<RuntimeOptions>);
      const other = await another();
      await driver.write((tx) => put(tx, "row", "x"));
      const held = Promise.withResolvers<void>();
      const long = other.write(async (tx) => {
        await bump(tx, "row");
        await tx.get("SELECT 1 AS x");
        held.resolve();
        await Bun.sleep(1200);
      });
      await held.promise;
      const system = runtime.withWriter((tx) => tx.run("UPDATE documents SET ct = 2 WHERE id = ?", ["row"]));
      const mine = runtime.runMutation("counters:increment", {});
      await Promise.all([long, system, mine]);
      expect((await runtime.runQuery("counters:get", {})).value).toBe(1);
    });
  });
}

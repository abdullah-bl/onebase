// The components' clean-ups: how much one transaction deletes, how many round trips that takes,
// and that a backlog goes away however large it is.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmin } from "../src/engine/admin";
import { defineComponents } from "../src/components";
import { actionCache } from "../src/components/action-cache";
import { presence } from "../src/components/presence";
import { workQueue } from "../src/components/work-queue";
import { workflow } from "../src/components/workflow";
import type { Driver, Exec } from "../src/engine/driver";
import type { CommitEvent, Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, until } from "./helpers";

const components = defineComponents({ jobs: workflow(), queue: workQueue(), cache: actionCache(), here: presence() });
const schema = defineSchema({ notes: defineTable({ n: v.number() }) });
const modules = {
  t: {
    flow: query({ args: { id: v.string() }, handler: (ctx: any, { id }) => ctx.components.jobs.status({ id }) }),
    forgetKeys: mutation({ args: { prefix: v.string() }, handler: (ctx: any, { prefix }) => ctx.components.cache.invalidate({ prefix }) }),
    beat: mutation({ args: { sessionId: v.string() }, handler: (ctx: any, { sessionId }) => ctx.components.here.heartbeat({ room: "r", user: "u", sessionId }) }),
    add: mutation({ args: {}, handler: (ctx) => ctx.db.insert("notes", { n: 1 }) }),
    deleteAll: mutation({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => void (await Promise.all(ids.map((id) => ctx.db.delete(id as any)))) }),
  },
};

const OLD = Date.now() - 8 * 86_400_000;
const NOBODY = { allowInternal: true, source: "dashboard" } as const;
/** What one transaction may delete: a portion, and the rows that belong to its last ones. */
const MOST = 300;

for (const D of DRIVERS) describe(`${D.name}: clean-ups of components`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  /** Documents deleted by each transaction. */
  let deletes: number[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-sweeps-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, components: components as any }));
    deletes = [];
    runtime.onCommit(async (event: CommitEvent) => {
      const n = event.writes?.filter((w) => w.after === null).length;
      if (n) deletes.push(n);
    });
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const put = (table: string, docs: object[]) => runtime.adminWrite((db) => Promise.all(docs.map((d) => db.insert(table, d)))) as Promise<string[]>;
  const left = async (table: string) => Number((await driver.read((tx) => tx.get("SELECT COUNT(*) AS n FROM documents WHERE tbl = ?", [table])))!.n);
  const run = (fn: string, args = {}) => runtime.runMutation(`components/${fn}`, args, NOBODY);
  const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

  const flow = (status: string, updatedAt = OLD) => ({ fn: "function://x", args: {}, status, startedAt: 1, updatedAt });
  const step = (workflowId: string, number: number, state = "completed") => ({ workflowId, number, kind: "action", state, attempts: 1, maxAttempts: 1, initialBackoffMs: 1, base: 2 });
  const item = (i: number, state = "succeeded", finishedAt = OLD + i) => ({ kind: "mutation", fn: "function://x", args: {}, state, runAt: 1, attempts: 1, maxAttempts: 1, initialBackoffMs: 1, base: 2, finishedAt });
  const session = (i: number) => ({ room: "r", user: "u", sessionId: `s${i}`, online: false, lastActive: 1, interval: 10_000, disconnectedAt: OLD + i });
  const entry = (i: number, result: unknown = i) => ({ key: `k${i}`, state: "completed", result, createdAt: OLD, expiresAt: OLD + i });

  /** Counts statements of writes that began while no other was on its way: each takes a round trip to a remote database. */
  function countTrips() {
    const trips = { n: 0 };
    let going = 0;
    const counted = (tx: Exec): Exec => {
      const call = (name: "all" | "get" | "run") => async (...args: any[]) => {
        if (!going++) trips.n++;
        try {
          await Bun.sleep(1);
          return await (tx[name] as any)(...args);
        } finally {
          going--;
        }
      };
      return { all: call("all"), get: call("get"), run: call("run") } as Exec;
    };
    const write = driver.write.bind(driver) as any;
    driver.write = ((fn: (tx: Exec) => Promise<unknown>, ...rest: unknown[]) => write((tx: Exec) => fn(counted(tx)), ...rest)) as typeof driver.write;
    return trips;
  }

  test("a clean-up deletes in a few round trips, however many rows there are", async () => {
    const ids = await put("jobs.workflows", times(100, (i) => flow("completed", OLD + i)));
    for (const id of ids) await put("jobs.steps", times(5, (n) => step(id, n)));
    await put("queue.items", times(300, (i) => item(i)));
    await put("cache.entries", times(300, (i) => entry(i)));
    await put("here.presence", times(300, session));
    const trips = countTrips();
    for (const fn of ["jobs:sweep", "queue:sweep", "cache:cleanup", "here:prune"]) {
      trips.n = 0;
      deletes = [];
      await run(fn);
      expect({ fn, deleted: deletes[0]! > 100, few: trips.n < 40 }).toEqual({ fn, deleted: true, few: true });
    }
  });

  test("the sweep looks at running workflows in a few round trips", async () => {
    const ids = await put("jobs.workflows", times(100, () => flow("running", Date.now())));
    await put("jobs.steps", ids.map((id) => step(id, 0, "inProgress")));
    const trips = countTrips();
    await run("jobs:sweep");
    expect(trips.n).toBeLessThan(15);
    // Those that have been quiet for too long get going again, a few at a time.
    await runtime.adminWrite((db) => Promise.all(ids.map((id) => db.patch(id, { updatedAt: OLD }))));
    await put("jobs.workflows", times(100, () => flow("running")));
    const failed = async () => (await runtime.adminRead((db) => db.query("jobs.workflows").collect())).filter((w: any) => w.status === "failed").length;
    await run("jobs:sweep");
    expect(await failed()).toBe(100); // their actions timed out; the others were only started again
  });

  test("a backlog of workflows goes away, a portion to a transaction; others stay", async () => {
    const ids = [
      ...(await put("jobs.workflows", times(120, (i) => flow("completed", OLD + i)))),
      ...(await put("jobs.workflows", times(60, (i) => flow("failed", OLD + i)))),
      ...(await put("jobs.workflows", times(3, (i) => flow("canceled", OLD + i)))),
    ];
    await put("jobs.steps", ids.flatMap((id, i) => times(i % 12, (n) => step(id, n))));
    const [long] = await put("jobs.workflows", [flow("completed", OLD - 1)]);
    for (let n = 0; n < 1500; n += 500) await put("jobs.steps", times(500, (i) => step(long!, n + i)));
    const [recent, running] = await put("jobs.workflows", [flow("completed", Date.now()), flow("running", Date.now())]);
    await put("jobs.steps", [step(recent!, 0), step(running!, 0, "inProgress")]);

    await runtime.startScheduler();
    await run("jobs:sweep");
    await until(async () => (await left("jobs.workflows")) === 2 && (await left("jobs.steps")) === 2, 30_000);
    expect(Math.max(...deletes)).toBeLessThanOrEqual(MOST);
    expect((await runtime.runQuery("t:flow", { id: long! })).value).toBeNull();
    expect((await runtime.runQuery("t:flow", { id: recent! })).value).toMatchObject({ status: "completed", steps: [{ number: 0 }] });
  }, 60_000);

  test("workflows of up to nine steps are never seen without some of them", async () => {
    const ids = await put("jobs.workflows", times(150, (i) => flow("completed", OLD + i)));
    await put("jobs.steps", ids.flatMap((id, i) => times(i % 10, (n) => step(id, n))));
    const seen: string[] = [];
    runtime.onCommit(async () => {
      const [flows, steps] = await runtime.adminRead((db) => Promise.all([db.query("jobs.workflows").collect(), db.query("jobs.steps").collect()]));
      for (const f of flows) if (steps.filter((s: any) => s.workflowId === f._id).length !== ids.indexOf(f._id) % 10) seen.push(f._id);
    });
    await runtime.startScheduler();
    await run("jobs:sweep");
    await until(async () => (await left("jobs.workflows")) === 0, 20_000);
    expect(seen).toEqual([]);
    expect(await left("jobs.steps")).toBe(0);
  }, 30_000);

  test("a backlog of items, entries and sessions goes away, a portion to a transaction; others stay", async () => {
    await put("queue.items", [...times(400, (i) => item(i)), ...times(200, (i) => item(i, "failed")), ...times(5, (i) => item(i, "canceled")), item(0, "succeeded", Date.now())]);
    await put("cache.entries", [...times(600, (i) => entry(i)), { ...entry(700), expiresAt: Date.now() + 60_000 }]);
    await put("here.presence", [...times(600, session), { ...session(700), disconnectedAt: Date.now() }]);
    await runtime.startScheduler();
    await Promise.all([run("queue:sweep"), run("cache:cleanup"), run("here:prune")]);
    for (const table of ["queue.items", "cache.entries", "here.presence"]) await until(async () => (await left(table)) === 1, 20_000);
    expect(Math.max(...deletes)).toBeLessThanOrEqual(MOST);
  }, 60_000);

  // MySQL can't sort rows this large with its default sort_buffer_size: reading them in order fails there, whoever does it.
  test.skipIf(D.name === "mysql")("large rows are deleted a few at a time", async () => {
    for (let i = 0; i < 60; i += 10) await put("cache.entries", times(10, (n) => entry(i + n, "x".repeat(500_000))));
    await run("cache:cleanup");
    expect(deletes).toEqual([10]);
  });

  test("what follows ends in time for the next clean-up, and nothing follows the last portion", async () => {
    (runtime as any).scheduler.stop(); // a write wakes it, and it would run what waits here if the database takes its time
    await put("queue.items", times(400, (i) => item(i)));
    const waiting = async () => (await driver.read((tx) => tx.all("SELECT fn FROM _scheduled WHERE fn LIKE '%:forget' AND state = 'pending'"))).length;
    await run("queue:forget", { until: Date.now() - 1 });
    expect([await left("queue.items"), await waiting()]).toEqual([400, 0]);
    await run("queue:sweep");
    expect(await waiting()).toBe(1);
    while (await left("queue.items")) await run("queue:forget", { until: Date.now() + 60_000 });
    const before = await waiting();
    await run("queue:sweep");
    expect(await waiting()).toBe(before);
  });

  test("invalidate forgets the keys with a prefix in a few round trips", async () => {
    await put("cache.entries", [...times(100, (i) => ({ ...entry(i), key: `a:${i}` })), { ...entry(0), key: "b:1" }]);
    const trips = countTrips();
    expect(await runtime.runMutation("t:forgetKeys", { prefix: "a:" })).toBe(100);
    expect(trips.n).toBeLessThan(15);
    expect(await left("cache.entries")).toBe(1);
  });

  test("if one of many deletes fails, none is saved, and the next write isn't affected", async () => {
    const admin = createAdmin({ runtime, key: "k", assets: { js: "", css: "" } as any, version: "0" });
    const del = async (ids: string[]) => {
      const res = (await admin(new Request("http://x/_admin/api/delete", { method: "POST", headers: { Authorization: "Bearer k", "Content-Type": "application/json" }, body: JSON.stringify({ ids }) }), new URL("http://x/_admin/api/delete")))!;
      return res.ok ? null : (((await res.json()) as any).error as string);
    };
    for (let round = 0; round < 5; round++) {
      const ids = await put("notes", times(60, (n) => ({ n })));
      const gone = ids[30]!;
      await runtime.runMutation("t:deleteAll", { ids: [gone] });
      deletes = [];
      const missing = `document "${gone}" doesn't exist`;
      const [a, b] = await Promise.allSettled([runtime.runMutation("t:deleteAll", { ids }), runtime.runMutation("t:add", {})]);
      expect(String((a as PromiseRejectedResult).reason)).toContain(missing);
      expect(b.status).toBe("fulfilled");
      expect(await del(ids)).toContain(missing);
      const some = ids.slice(0, 20);
      expect(await del([...some, some[7]!])).toContain(`document "${some[7]}" doesn't exist`);
      expect(deletes).toEqual([]);
      expect(await left("notes")).toBe(60);
      expect(await del(some)).toBeNull();
      await runtime.runMutation("t:deleteAll", { ids: (await runtime.adminRead((db) => db.query("notes").collect())).map((d: any) => d._id) });
      expect(await left("notes")).toBe(0);
    }
  });

  if (D.name === "postgres")
    test("two servers clean up at once, while sessions come back", async () => {
      const second = D.make(dir);
      await second.init();
      const { Runtime: Again } = await import("../src/engine/runtime");
      const other = new Again({ driver: second, log: { info() {}, warn() {}, error() {} }, schema, modules, components: components as any });
      await other.init();
      try {
        await put("here.presence", times(600, session));
        const back = times(20, (i) => `s${i * 13}`);
        const cleaned = Promise.all([runtime, other].map(async (r) => {
          for (let i = 0; i < 12; i++) await r.runMutation("components/here:prune", { until: Date.now() + 60_000 }, NOBODY);
        }));
        for (const [i, sessionId] of back.entries()) await (i % 2 ? runtime : other).runMutation("t:beat", { sessionId });
        await cleaned;
        const rows = await runtime.adminRead((db) => db.query("here.presence").collect());
        expect(rows.map((r: any) => r.sessionId).sort()).toEqual([...back].sort());
        expect(rows.every((r: any) => r.online)).toBe(true);
      } finally {
        other.stop();
        await second.close();
      }
    }, 60_000);
});

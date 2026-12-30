// Slots for scheduled jobs: slow actions never hold up a mutation, however many of them wait, and no
// more actions run at once than there are slots. (Leases on a shared database: fanout.test.ts.)

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver, Exec } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, internalAction, internalMutation, internalQuery, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const SLOTS = 20;
const schema = defineSchema({ notes: defineTable({ text: v.string() }) });

let ran: string[] = [];
let open = 0;
let peak = 0;
let release: (() => void)[] = [];
const releaseAll = () => release.splice(0).forEach((done) => done());

const text = { text: v.string() };
const note = internalMutation({ args: text, handler: (ctx, a) => ctx.db.insert("notes", a) });
const modules = {
  jobs: {
    note,
    another: note,
    wait: internalAction({
      args: text,
      handler: async (_ctx, a) => {
        ran.push(a.text);
        peak = Math.max(peak, ++open);
        await new Promise<void>((done) => release.push(done));
        open--;
      },
    }),
    quick: internalAction({ args: text, handler: async (_ctx, a) => void ran.push(a.text) }),
    look: internalQuery({ args: text, handler: async (_ctx, a) => void ran.push(a.text) }),
    schedule: mutation({
      args: { fn: v.string(), text: v.string(), delayMs: v.optional(v.number()) },
      handler: (ctx, a) => ctx.scheduler.runAfter(a.delayMs ?? 0, a.fn, { text: a.text }),
    }),
    cancel: mutation({ args: { id: v.string() }, handler: (ctx, a) => ctx.scheduler.cancel(a.id) }),
    notes: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n) => n.text) }),
  },
};

type Row = { id: string; fn: string; run_at: number };
const insertJobs = async (tx: Exec, jobs: Row[]) => {
  for (let i = 0; i < jobs.length; i += 200) {
    const some = jobs.slice(i, i + 200);
    await tx.run(
      `INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES ${some.map(() => "(?, ?, ?, ?, 'pending')").join(", ")}`,
      some.flatMap((j) => [j.id, j.fn, JSON.stringify({ text: j.id }), j.run_at]),
    );
  }
};
const jobs = (fn: string, n: number, runAt: (i: number) => number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `${fn.slice(5)}${i}`, fn, run_at: runAt(i) }));

async function until(done: () => boolean | Promise<boolean>, what: string) {
  const end = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Still waiting for ${what}`);
    await Bun.sleep(5);
  }
}

for (const D of DRIVERS) {
  describe(`${D.name} > scheduler`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;

    beforeEach(async () => {
      [ran, open, peak, release] = [[], 0, 0, []];
      dir = mkdtempSync(join(tmpdir(), "onebase-scheduler-"));
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
    });
    afterEach(async () => {
      runtime.stop();
      releaseAll();
      await Bun.sleep(20);
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const notes = async () => ((await runtime.runQuery("jobs:notes", {})).value as string[]).sort();
    const schedule = async (args: object) => (await runtime.runMutation("jobs:schedule", args)) as string;
    const count = async (state: string) => Number((await runtime.withReader((tx) => tx.get("SELECT COUNT(*) AS n FROM _scheduled WHERE state = ?", [state])))!.n);

    test("due mutations start while every action slot is taken and more actions wait", async () => {
      await runtime.withWriter((tx) => insertJobs(tx, jobs("jobs:wait", 300, (i) => i + 1)));
      await runtime.startScheduler();
      await until(() => open === SLOTS, "the actions");

      // No action finishes meanwhile: these can only start past the 280 that are due before them.
      await schedule({ fn: "jobs:note", text: "now" });
      await schedule({ fn: "jobs:another", text: "in a moment", delayMs: 60 });
      const canceled = await schedule({ fn: "jobs:note", text: "canceled", delayMs: 80 });
      await runtime.runMutation("jobs:cancel", { id: canceled });
      await until(async () => (await notes()).length === 2, "the mutations");
      await Bun.sleep(100);
      expect(await notes()).toEqual(["in a moment", "now"]);
      expect(open).toBe(SLOTS);

      // The actions then go on in the order they were due, never more at once than before.
      while (ran.length < 300) {
        releaseAll();
        await Bun.sleep(5);
      }
      releaseAll();
      await until(async () => (await count("done")) === 302, "every job");
      expect(peak).toBe(SLOTS);
      expect(new Set(ran).size).toBe(300);
      expect([...ran.slice(0, SLOTS)].sort()).toEqual(jobs("jobs:wait", SLOTS, () => 0).map((j) => j.id).sort());
      expect(await notes()).toEqual(["in a moment", "now"]);
    }, 60_000);

    test("a mix of jobs all run, each once", async () => {
      const mix = [...jobs("jobs:note", 60, (i) => i * 3), ...jobs("jobs:another", 60, (i) => 180 - i), ...jobs("jobs:quick", 60, (i) => i * 2), ...jobs("jobs:look", 60, (i) => 90 + i), ...jobs("jobs:gone", 3, (i) => i)];
      await runtime.withWriter((tx) => insertJobs(tx, mix));
      await runtime.startScheduler();
      await until(async () => (await count("pending")) + (await count("running")) === 0, "every job");
      const ids = (...fns: string[]) => mix.filter((j) => fns.includes(j.fn)).map((j) => j.id).sort();
      expect(await notes()).toEqual(ids("jobs:note", "jobs:another"));
      expect([...ran].sort()).toEqual(ids("jobs:quick", "jobs:look"));
      expect(await count("failed")).toBe(3); // a function that no longer exists
    }, 60_000);

    test("finds the earliest jobs of one kind, as sorting them all would", async () => {
      const scheduler = (runtime as any).scheduler;
      const fns = ["jobs:note", "jobs:another", "jobs:schedule", "jobs:cancel", "jobs:wait", "jobs:quick", "jobs:look", "jobs:gone"];
      for (let round = 0; round < 15; round++) {
        const now = Date.now();
        const all = Array.from({ length: Math.floor(Math.random() * 150) }, (_, i) => {
          const offset = Math.floor(Math.random() * 1000) * 1000 + i / 1000; // distinct times, a fifth of them still to come
          return { id: `r${round}-${i}`, fn: fns[Math.floor(Math.random() * (1 + (round % fns.length)))]!, run_at: now + 200_000_000 / 1000 - offset };
        });
        await runtime.withWriter(async (tx) => {
          await tx.run("DELETE FROM _scheduled");
          await insertJobs(tx, all);
        });
        for (const kind of ["mutation", "other"]) {
          const limit = 1 + Math.floor(Math.random() * SLOTS);
          // Only this kind has a free slot.
          const other = kind === "mutation" ? "other" : "mutation";
          for (let i = 0; i < SLOTS; i++) scheduler.runningJobs.set(`x${i}`, other);
          const [next, due] = await runtime.withReader(async (tx) => {
            const next = await scheduler.next(tx);
            return [next, next ? await scheduler.due(tx, limit, next.only) : []];
          });
          scheduler.runningJobs.clear();
          const want = all.filter((j) => (runtime.functions.get(j.fn)?.type === "mutation") === (kind === "mutation")).sort((a, b) => a.run_at - b.run_at);
          expect(next?.at ?? null).toBe(want[0]?.run_at ?? null);
          expect(due.map((j: Row) => j.id)).toEqual(want.filter((j) => j.run_at <= now).slice(0, limit).map((j) => j.id));
        }
      }
    }, 60_000);

    test("looks for the next jobs in an index, whatever waits and however old the statistics are", async () => {
      const mysql = D.name === "mysql";
      const run = (sql: string) => driver.write((tx) => tx.run(sql));
      // The planner knows an empty table; then the jobs come.
      if (mysql) await run("ALTER TABLE _scheduled STATS_AUTO_RECALC = 0");
      if (D.name !== "libsql") await run(mysql ? "ANALYZE TABLE _scheduled" : "ANALYZE _scheduled");
      try {
        await runtime.withWriter((tx) => insertJobs(tx, [...jobs("jobs:look", 3000, (i) => i), ...jobs("jobs:note", 2, (i) => 5000 + i)]));
        if (mysql) await run("FLUSH TABLES _scheduled"); // forget what it noticed since
        const scheduler = (runtime as any).scheduler;
        await runtime.withReader(async (tx) => {
          const asked: [string, unknown[]][] = [];
          const spy: Exec = {
            ...tx,
            get: (sql, params = []) => (asked.push([sql, params]), tx.get(sql, params)),
            all: (sql, params = []) => (asked.push([sql, params]), tx.all(sql, params)),
          };
          const rowsRead = async () => (await tx.all("SHOW SESSION STATUS LIKE 'Handler_read%'")).reduce((n, r) => n + Number(Object.values(r)[1]), 0);
          /** What `work` asked the database, after checking that it read few of the 3,002 jobs. */
          const cheap = async (index: string, work: () => Promise<any>) => {
            asked.length = 0;
            const before = mysql ? await rowsRead() : 0;
            const result = await work();
            if (mysql) expect((await rowsRead()) - before).toBeLessThan(200);
            else
              for (const [sql, params] of asked) {
                const plan = JSON.stringify(await tx.all((D.name === "postgres" ? "EXPLAIN " : "EXPLAIN QUERY PLAN ") + sql, params));
                expect(plan).toContain(index);
                expect(plan).not.toMatch(/SCAN _scheduled(?! USING COVERING INDEX _scheduled_by_fn)|SCAN s\b|Seq Scan/);
                expect(plan).not.toContain(index === "_scheduled_pending" ? "_scheduled_by_fn" : "_scheduled_pending");
              }
            return result;
          };

          // (Postgres may sort all the jobs here when it thinks there are none, with or without the other index.)
          if (D.name !== "postgres") expect((await cheap("_scheduled_pending", () => scheduler.due(spy, SLOTS))).map((j: Row) => j.id)).toEqual(jobs("jobs:look", SLOTS, () => 0).map((j) => j.id));

          for (let i = 0; i < SLOTS; i++) scheduler.runningJobs.set(`x${i}`, "other");
          const next = await cheap("_scheduled_by_fn", () => scheduler.next(spy));
          scheduler.runningJobs.clear();
          expect(next).toEqual({ at: 5000, only: { kind: "mutation", fns: [{ fn: "jobs:note", at: 5000 }] } });
          expect(asked).toHaveLength(mysql ? 3 : 1); // for two functions, not for each waiting job
          if (!mysql && D.name !== "postgres") expect(JSON.stringify(await tx.all("EXPLAIN QUERY PLAN " + asked[0]![0]))).toContain("(fn>?)");
          expect((await cheap("_scheduled_by_fn", () => scheduler.due(spy, SLOTS, next.only))).map((j: Row) => j.id)).toEqual(["note0", "note1"]);
          // Also when the function that waits longest is one of those looked for.
          const both = { kind: "other", fns: [{ fn: "jobs:look", at: 0 }, { fn: "jobs:note", at: 5000 }] };
          expect(await cheap("_scheduled_by_fn", () => scheduler.due(spy, SLOTS, both))).toHaveLength(SLOTS);
        });
      } finally {
        if (mysql) await run("ALTER TABLE _scheduled STATS_AUTO_RECALC = DEFAULT");
      }
    });

    test("a database of an older onebase gets the index, and one that doesn't know it can use it", async () => {
      const drop = D.name === "mysql" ? "DROP INDEX _scheduled_by_fn ON _scheduled" : "DROP INDEX _scheduled_by_fn";
      await runtime.withWriter(async (tx) => {
        await insertJobs(tx, jobs("jobs:note", 3, (i) => i));
        await tx.run(drop);
      });
      runtime.stop();
      await driver.close();
      // Twice: the second start finds the index there.
      for (let i = 0; i < 2; i++) {
        driver = D.make(dir);
        runtime = new Runtime({ driver, schema, modules, log: quiet });
        await runtime.init();
        await runtime.withWriter((tx) => tx.run(i ? "UPDATE _scheduled SET state = 'pending' WHERE state = 'x'" : drop)); // fails if it isn't there
        if (i === 0) {
          runtime.stop();
          await driver.close();
        }
      }
      await runtime.withWriter((tx) => tx.run(drop));
      runtime.stop();
      await driver.close();
      driver = D.make(dir);
      runtime = new Runtime({ driver, schema, modules, log: quiet });
      await runtime.init();
      await runtime.startScheduler();
      await until(async () => (await notes()).length === 3, "the jobs");
    }, 30_000);

    if (D.name !== "sqlite") {
      test("two instances share the jobs: each runs once, and each instance keeps to its slots", async () => {
        await runtime.withWriter((tx) => insertJobs(tx, [...jobs("jobs:wait", 100, (i) => i), ...jobs("jobs:note", 50, (i) => 1000 + i)]));
        const second = D.make(dir);
        const other = new Runtime({ driver: second, schema, modules, log: quiet });
        await other.init();
        try {
          await Promise.all([runtime.startScheduler(), other.startScheduler()]);
          await until(() => open === 2 * SLOTS, "both instances' actions");
          await until(async () => (await notes()).length === 50, "the mutations");
          for (const r of [runtime, other]) expect((r as any).scheduler.room("other")).toBe(0);
          while (ran.length < 100) {
            releaseAll();
            await Bun.sleep(5);
          }
          releaseAll();
          await until(async () => (await count("done")) === 150, "every job");
          expect(new Set(ran).size).toBe(100);
          expect(peak).toBeLessThanOrEqual(2 * SLOTS);
          expect(new Set(await notes()).size).toBe(50);
        } finally {
          other.stop();
          await second.close();
        }
      }, 60_000);
    }
  });
}

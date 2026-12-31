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

/** Scheduled mutations at once. */
const MUTATIONS = 20;
/** Actions (and queries) at once. */
const ACTIONS = 20;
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
    fail: internalAction({
      args: text,
      handler: async (_ctx, a) => {
        await new Promise<void>((done) => release.push(done));
        if (!a.text.endsWith("0")) throw new Error(a.text.endsWith("1") ? "the same" : `about ${a.text}`);
      },
    }),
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
      await until(() => open === ACTIONS, "the actions");

      // No action finishes meanwhile: these can only start past the ones still waiting, which are all due before them.
      await schedule({ fn: "jobs:note", text: "now" });
      await schedule({ fn: "jobs:another", text: "in a moment", delayMs: 60 });
      const canceled = await schedule({ fn: "jobs:note", text: "canceled", delayMs: 80 });
      await runtime.runMutation("jobs:cancel", { id: canceled });
      await until(async () => (await notes()).length === 2, "the mutations");
      await Bun.sleep(100);
      expect(await notes()).toEqual(["in a moment", "now"]);
      expect(open).toBe(ACTIONS);

      // The actions then go on in the order they were due, never more at once than before.
      while (ran.length < 300) {
        releaseAll();
        await Bun.sleep(5);
      }
      releaseAll();
      await until(async () => (await count("done")) === 302, "every job");
      expect(peak).toBe(ACTIONS);
      expect(new Set(ran).size).toBe(300);
      expect([...ran.slice(0, ACTIONS)].sort()).toEqual(jobs("jobs:wait", ACTIONS, () => 0).map((j) => j.id).sort());
      expect(await notes()).toEqual(["in a moment", "now"]);
    }, 60_000);

    test("actions that end together are marked, and the next ones claimed, in a few transactions of a few statements", async () => {
      const n = 3 * ACTIONS;
      await runtime.withWriter((tx) => insertJobs(tx, jobs("jobs:wait", n, (i) => i)));
      const write = driver.write.bind(driver);
      let [transactions, statements] = [0, 0];
      driver.write = (fn, committed) => {
        transactions++;
        const counted = (tx: Exec): Exec => ({
          all: (sql, params) => (statements++, tx.all(sql, params)),
          get: (sql, params) => (statements++, tx.get(sql, params)),
          run: (sql, params) => (statements++, tx.run(sql, params)),
        });
        return write((tx) => fn(counted(tx)), committed);
      };
      await runtime.startScheduler();
      await until(() => open === ACTIONS, "the first actions");
      await Bun.sleep(50);
      [transactions, statements] = [0, 0];
      releaseAll();
      await until(() => open === ACTIONS && ran.length === 2 * ACTIONS, "the next ones");
      // One to mark them and one to claim the next, or a few more: not one for each action.
      expect(transactions).toBeLessThanOrEqual(5);
      expect(statements).toBeLessThanOrEqual(12);
      while (ran.length < n) {
        releaseAll();
        await Bun.sleep(5);
      }
      releaseAll();
      await until(async () => (await count("done")) === n, "every job");
      expect(new Set(ran).size).toBe(n);
      expect((runtime as any).scheduler.ending.size).toBe(0);
    }, 60_000);

    test("due mutations don't wait for older actions either when slots of both kinds are free", async () => {
      await runtime.withWriter((tx) => insertJobs(tx, [...jobs("jobs:look", 500, (i) => i), ...jobs("jobs:note", 30, (i) => 1000 + i)]));
      const scheduler = (runtime as any).scheduler;
      const started: string[] = [];
      scheduler.runJob = async (job: Row) => (started.push(job.id), new Promise(() => {}));
      await scheduler.runDue();
      scheduler.drain();
      expect(started).toEqual([...jobs("jobs:look", ACTIONS, () => 0), ...jobs("jobs:note", MUTATIONS, () => 0)].map((j) => j.id));
    });

    test("jobs that end together each get their own result", async () => {
      await runtime.withWriter((tx) => insertJobs(tx, jobs("jobs:fail", 20, (i) => i)));
      await runtime.startScheduler();
      await until(() => release.length === 20, "the actions");
      releaseAll();
      await until(async () => (await count("done")) + (await count("failed")) === 20, "every job");
      const rows = await runtime.withReader((tx) => tx.all("SELECT id, state, error FROM _scheduled"));
      for (const { id, state, error } of rows) {
        const want = id.endsWith("0") ? null : id.endsWith("1") ? "the same" : `about ${id}`;
        expect([id, state, error]).toEqual([id, want === null ? "done" : "failed", want]);
      }
    }, 60_000);

    test("when jobs can't be marked, the next ones that end still are", async () => {
      const scheduler = (runtime as any).scheduler;
      await runtime.withWriter((tx) => insertJobs(tx, jobs("jobs:quick", 3, () => Date.now() + 1e9)));
      const write = driver.write;
      driver.write = () => Promise.reject(new Error("no connection"));
      const lost = [scheduler.end("quick0", null), scheduler.end("quick1", null)];
      for (const end of lost) await expect(end).rejects.toThrow("no connection");
      driver.write = write;
      await scheduler.end("quick2", null);
      expect([await count("done"), await count("pending")]).toEqual([1, 2]);
    });

    test("one claim fills the free slots of both kinds, and leaves what there's no slot for", async () => {
      const mix = [...jobs("jobs:note", 30, (i) => i), ...jobs("jobs:look", 200, (i) => 100 + i)];
      await runtime.withWriter((tx) => insertJobs(tx, mix));
      const scheduler = (runtime as any).scheduler;
      for (let i = 0; i < MUTATIONS - 5; i++) scheduler.runningJobs.set(`x${i}`, "mutation");
      const started: string[] = [];
      scheduler.runJob = async (job: Row) => (started.push(job.id), new Promise(() => {}));
      await scheduler.runDue();
      scheduler.drain();
      // The first jobs by time, as many as the larger number of free slots: 30 mutations, of which 5 have a slot, then the others.
      const others = Math.max(0, ACTIONS - 30);
      expect(started).toEqual([...jobs("jobs:note", 5, () => 0), ...jobs("jobs:look", others, () => 0)].map((j) => j.id));
      expect([await count("running"), await count("pending")]).toEqual([5 + others, 225 - others]);
    });

    test("a claim takes what's due first, and looks a second time only when there may be more", async () => {
      const scheduler = (runtime as any).scheduler;
      let started: string[] = [];
      scheduler.runJob = async (job: Row) => (started.push(job.id), new Promise(() => {}));
      const pendingOf = scheduler.pendingOf.bind(scheduler);
      let looks = 0;
      scheduler.pendingOf = (...args: unknown[]) => (looks++, pendingOf(...args));
      const claim = async (all: Row[], busy: { mutation: number; other: number }) => {
        await runtime.withWriter(async (tx) => {
          await tx.run("DELETE FROM _scheduled");
          await insertJobs(tx, all);
        });
        scheduler.runningJobs.clear();
        for (const kind of ["mutation", "other"] as const) for (let i = 0; i < busy[kind]; i++) scheduler.runningJobs.set(`${kind}${i}`, kind);
        [started, looks] = [[], 0];
        await scheduler.runDue();
      };
      scheduler.lookForNext = () => {}; // only what's claimed here
      for (let round = 0; round < 25; round++) {
        const times = Array.from({ length: Math.floor(Math.random() * 90) }, (_, i) => i).sort(() => Math.random() - 0.5);
        const share = Math.random();
        const all = times.map((at) => ({ id: `r${round}-${at}`, fn: Math.random() < share ? "jobs:note" : "jobs:look", run_at: at }));
        const busy = { mutation: Math.floor(Math.random() * (MUTATIONS + 1)), other: Math.floor(Math.random() * ACTIONS) };
        await claim(all, busy);
        const [mutations, others] = [MUTATIONS - busy.mutation, ACTIONS - busy.other];
        const byTime = [...all].sort((a, b) => a.run_at - b.run_at);
        const want = [
          ...byTime.filter((j) => j.fn === "jobs:note").slice(0, mutations),
          ...byTime.slice(0, Math.max(mutations, others)).filter((j) => j.fn === "jobs:look").slice(0, others),
        ];
        expect([...started].sort()).toEqual(want.map((j) => j.id).sort());
        const order = (fn: string) => started.filter((id) => all.find((j) => j.id === id)!.fn === fn);
        for (const fn of ["jobs:note", "jobs:look"]) expect(order(fn)).toEqual(want.filter((j) => j.fn === fn).map((j) => j.id));
      }
      await claim(jobs("jobs:note", 100, (i) => i), { mutation: 0, other: 0 });
      expect([started.length, looks]).toEqual([MUTATIONS, 0]);
      await claim([...jobs("jobs:look", 50, (i) => i), ...jobs("jobs:note", 100, (i) => 100 + i)], { mutation: 0, other: 0 });
      expect([started.length, looks]).toEqual([MUTATIONS + ACTIONS, 1]);
      scheduler.runningJobs.clear();
    }, 60_000);

    test("a mutation whose job another server took meanwhile saves nothing, and leaves the job as it is", async () => {
      const scheduler = (runtime as any).scheduler;
      scheduler.lookForNext = () => {};
      const all = jobs("jobs:note", 4, (i) => i);
      await runtime.withWriter((tx) => insertJobs(tx, all));
      const states = ["running", "pending", "done", "failed"];
      for (const [i, state] of states.entries()) await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = ? WHERE id = ?", [state, all[i]!.id]));
      for (const job of all) await scheduler.runJob({ ...job, args: JSON.stringify({ text: job.id }) });
      expect(await notes()).toEqual(["note0"]);
      const rows = await runtime.withReader((tx) => tx.all("SELECT state FROM _scheduled ORDER BY id"));
      expect(rows.map((r) => r.state)).toEqual(["done", ...states.slice(1)]);
    });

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
          const limit = 1 + Math.floor(Math.random() * (kind === "mutation" ? MUTATIONS : ACTIONS));
          // Only this kind has a free slot.
          const other = kind === "mutation" ? "other" : "mutation";
          for (let i = 0; i < (other === "mutation" ? MUTATIONS : ACTIONS); i++) scheduler.runningJobs.set(`x${i}`, other);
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
          if (D.name !== "postgres") expect((await cheap("_scheduled_pending", () => scheduler.due(spy, MUTATIONS))).map((j: Row) => j.id)).toEqual(jobs("jobs:look", MUTATIONS, () => 0).map((j) => j.id));

          for (let i = 0; i < ACTIONS; i++) scheduler.runningJobs.set(`x${i}`, "other");
          const next = await cheap("_scheduled_by_fn", () => scheduler.next(spy));
          scheduler.runningJobs.clear();
          expect(next).toEqual({ at: 5000, only: { kind: "mutation", fns: [{ fn: "jobs:note", at: 5000 }] } });
          expect(asked).toHaveLength(mysql ? 3 : 1); // for two functions, not for each waiting job
          if (!mysql && D.name !== "postgres") expect(JSON.stringify(await tx.all("EXPLAIN QUERY PLAN " + asked[0]![0]))).toContain("(fn>?)");
          expect((await cheap("_scheduled_by_fn", () => scheduler.due(spy, MUTATIONS, next.only))).map((j: Row) => j.id)).toEqual(["note0", "note1"]);
          // Also when the function that waits longest is one of those looked for.
          const both = { kind: "other", fns: [{ fn: "jobs:look", at: 0 }, { fn: "jobs:note", at: 5000 }] };
          expect(await cheap("_scheduled_by_fn", () => scheduler.due(spy, MUTATIONS, both))).toHaveLength(MUTATIONS);
        });

        // Renewing, marking and claiming many jobs goes by their ids. (Counted on the writer: explaining the
        // query above leaves SQLite's reader on the state it saw.)
        const done = async () => Number((await driver.write((tx) => tx.get("SELECT COUNT(*) AS n FROM _scheduled WHERE state = 'done'")))!.n);
        const updates: [string, unknown[]][] = [];
        const write = driver.write.bind(driver);
        driver.write = (fn, committed) =>
          write((tx) => {
            const rowsRead = async () => (await tx.all("SHOW SESSION STATUS LIKE 'Handler_read%'")).reduce((n, r) => n + Number(Object.values(r)[1]), 0);
            const run: Exec["run"] = async (sql, params = []) => {
              if (!sql.includes("id IN (")) return tx.run(sql, params);
              updates.push([sql, params]);
              const before = mysql ? await rowsRead() : 0;
              const result = await tx.run(sql, params);
              if (mysql) expect((await rowsRead()) - before).toBeLessThan(400); // of 3,002
              return result;
            };
            return fn({ ...tx, run });
          }, committed);
        for (let i = 0; i < ACTIONS; i++) scheduler.runningJobs.set(`look${2000 + i}`, "other");
        await scheduler.renewLeases();
        await Promise.all([...scheduler.runningJobs.keys()].map((id) => scheduler.end(id, null)));
        expect(await done()).toBe(ACTIONS);
        scheduler.runningJobs.clear();
        await scheduler.runDue();
        scheduler.drain();
        await until(() => scheduler.running === 0, "the claimed jobs");
        expect(await done()).toBe(2 * ACTIONS + 2); // and the two mutations, though 3,000 jobs were due before them
        driver.write = write;
        expect(updates.map(([sql]) => /SET (.*?) WHERE/.exec(sql)![1]).slice(0, 3)).toEqual(["error = ?", "state = ?, error = ?", "state = 'running', run_at = ?, error = ?"]);
        if (!mysql)
          await runtime.withReader(async (tx) => {
            for (const [sql, params] of updates) {
              const [, where] = sql.split(" WHERE ");
              const ids = params.slice(-where!.split("?").length + 1);
              const plan = JSON.stringify(await tx.all(`${D.name === "postgres" ? "EXPLAIN" : "EXPLAIN QUERY PLAN"} SELECT args FROM _scheduled WHERE ${where}`, ids));
              // (Postgres may rightly read all of a table this small.)
              expect(plan).toMatch(D.name === "postgres" ? /_scheduled_pkey|Seq Scan/ : /SEARCH _scheduled USING (COVERING )?INDEX sqlite_autoindex__scheduled_1 \(id=\?\)/);
              expect(plan).not.toMatch(/_scheduled_pending|_scheduled_by_fn/);
            }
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
        await runtime.withWriter((tx) => insertJobs(tx, [...jobs("jobs:wait", 300, (i) => i), ...jobs("jobs:note", 50, (i) => 1000 + i)]));
        const second = D.make(dir);
        const other = new Runtime({ driver: second, schema, modules, log: quiet });
        await other.init();
        try {
          await Promise.all([runtime.startScheduler(), other.startScheduler()]);
          await until(() => open === 2 * ACTIONS, "both instances' actions");
          await until(async () => (await notes()).length === 50, "the mutations");
          for (const r of [runtime, other]) expect((r as any).scheduler.room("other")).toBe(0);
          while (ran.length < 300) {
            releaseAll();
            await Bun.sleep(5);
          }
          releaseAll();
          await until(async () => (await count("done")) === 350, "every job");
          expect(new Set(ran).size).toBe(300);
          expect(peak).toBeLessThanOrEqual(2 * ACTIONS);
          expect(new Set(await notes()).size).toBe(50);
        } finally {
          other.stop();
          await second.close();
        }
      }, 60_000);
    }
  });
}

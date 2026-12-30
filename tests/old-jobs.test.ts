// Finished scheduled jobs are deleted after a week: a few at a time and in the background, so that
// neither a start nor anyone's write waits for all of them.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver, type Driver, type Exec } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { FORGET_SQL } from "../src/engine/scheduler";
import { defineSchema, defineTable, internalMutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const DAY = 86400_000;
/** The most one write may delete. */
const MOST = 100;

const schema = defineSchema({ notes: defineTable({ text: v.string() }) });
const modules = { jobs: { note: internalMutation({ args: { text: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) }) } };

type Row = { id: string; state: string; run_at: number };
const jobs = (state: string, n: number, age: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `${state}-${age}-${i}`, state, run_at: Date.now() - age * DAY - i }));
const insert = (runtime: Runtime, rows: Row[]) =>
  runtime.withWriter(async (tx) => {
    for (let i = 0; i < rows.length; i += 200) {
      const some = rows.slice(i, i + 200);
      await tx.run(
        `INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES ${some.map(() => "(?, 'jobs:note', ?, ?, ?)").join(", ")}`,
        some.flatMap((j) => [j.id, JSON.stringify({ text: j.id }), j.run_at, j.state]),
      );
    }
  });
const ids = async (runtime: Runtime) => (await runtime.withReader((tx) => tx.all("SELECT id FROM _scheduled"))).map((r) => r.id as string).sort();
const forget = (runtime: Runtime): Promise<number> => (runtime as any).scheduler.forgetOld();

async function until(done: () => boolean | Promise<boolean>, what: string) {
  const end = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Still waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** Every DELETE of jobs this driver runs from now on: how many each took away. `each` runs after one, inside its write. */
function watchDeletes(driver: Driver, each: (count: number) => void = () => {}): number[] {
  const deleted: number[] = [];
  const write = driver.write.bind(driver);
  driver.write = ((fn: (tx: Exec) => Promise<unknown>, committed?: () => void) =>
    write(
      (tx) =>
        fn({
          ...tx,
          run: async (sql, params) => {
            const result = await tx.run(sql, params);
            if (/^DELETE FROM _scheduled/.test(sql)) {
              deleted.push(result.changes);
              each(deleted.length);
            }
            return result;
          },
        }),
      committed as any,
    )) as typeof driver.write;
  return deleted;
}

for (const D of DRIVERS) {
  describe(`${D.name} > old jobs`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "onebase-old-jobs-"));
      ({ driver, runtime } = await openRuntime(() => D.make(dir), { log: { ...quiet }, schema, modules }));
    });
    afterEach(async () => {
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    test("go a few at a time, and no others with them", async () => {
      const old = [...jobs("done", 5 * MOST, 8), ...jobs("failed", MOST + 1, 9), ...jobs("canceled", 3, 30)];
      const kept = [
        ...["pending", "running"].flatMap((state) => jobs(state, 3, 400)),
        ...["done", "failed", "canceled"].flatMap((state) => jobs(state, 3, 6.9)),
        ...jobs("pending", 3, -30),
      ];
      await insert(runtime, [...kept, ...old]);
      const deleted = watchDeletes(driver);
      expect(await forget(runtime)).toBe(old.length);
      expect(Math.max(...deleted)).toBe(MOST);
      expect(await ids(runtime)).toEqual(kept.map((j) => j.id).sort());
    });

    test("don't hold up a start, or a write", async () => {
      await insert(runtime, jobs("done", 10 * MOST, 8));
      const deleted = watchDeletes(driver);
      await runtime.startScheduler();
      expect(deleted.length).toBeLessThan(3);
      await until(() => deleted.length > 0, "the first of them");
      await runtime.withWriter((tx) => tx.run("INSERT INTO _env (name, value, updated) VALUES ('A', 'b', 1)"));
      expect(deleted.length).toBeLessThan(10);
      await until(async () => (await ids(runtime)).length === 0, "all of them");
      expect(Math.max(...deleted)).toBe(MOST);
    });

    test("go while the server runs, not only when it starts", async () => {
      const intervals = spyOn(globalThis, "setInterval");
      try {
        await runtime.startScheduler();
        const sweep = intervals.mock.calls.find(([, ms]) => ms === 10 * 60_000)![0] as () => void;
        await insert(runtime, jobs("done", 2 * MOST, 8));
        // More than once: the start's own may still be at it.
        await until(async () => (sweep(), (await ids(runtime)).length === 0), "the jobs that grew old meanwhile");
      } finally {
        intervals.mockRestore();
      }
    });

    for (const how of ["drain", "stop"] as const) {
      test(`${how}() ends it at once, and the next start goes on`, async () => {
        await insert(runtime, jobs("done", 6 * MOST, 8));
        const deleted = watchDeletes(driver, (count) => {
          if (count === 2) void (how === "drain" ? runtime.drain(0) : runtime.stop());
        });
        expect(await forget(runtime)).toBe(2 * MOST);
        expect(deleted).toEqual([MOST, MOST]);
        const next = await reopen();
        expect(await ids(next)).toHaveLength(4 * MOST);
        await next.startScheduler();
        await until(async () => (await ids(next)).length === 0, "the rest");
      });
    }

    test("a failed write leaves them for the next time", async () => {
      await insert(runtime, jobs("done", 2 * MOST, 8));
      const write = driver.write;
      let logged = 0;
      runtime.log.warn = () => void logged++;
      driver.write = () => Promise.reject(new Error("the disk is full"));
      expect(await forget(runtime)).toBe(0);
      expect(logged).toBe(1);
      driver.write = write;
      expect(await forget(runtime)).toBe(2 * MOST);
    });

    test("a job a stopped server left running runs again, however long ago", async () => {
      await insert(runtime, jobs("running", 1, 30));
      await runtime.startScheduler();
      const texts = () => runtime.withReader((tx) => tx.all("SELECT id FROM documents WHERE tbl = 'notes'"));
      await until(async () => (await texts()).length === 1, "the job");
    });

    test.if(D.name !== "sqlite")("several instances at once delete each job once", async () => {
      const kept = jobs("done", 5, 6);
      await insert(runtime, [...jobs("done", 8 * MOST, 8), ...kept]);
      const others = [D.make(dir), D.make(dir)];
      try {
        const errors: string[] = [];
        const runtimes = [runtime];
        for (const d of others) {
          const r = new Runtime({ driver: d, log: { ...quiet, error: (m) => void errors.push(m) }, schema, modules });
          await r.init();
          runtimes.push(r);
        }
        const counts = await Promise.all(runtimes.map(forget));
        expect(errors).toEqual([]);
        expect(counts.reduce((a, b) => a + b)).toBe(8 * MOST);
        expect(await ids(runtime)).toEqual(kept.map((j) => j.id).sort());
        for (const r of runtimes.slice(1)) r.stop();
      } finally {
        for (const d of others) await d.close();
      }
    });

    /** This database again, as after a restart. */
    async function reopen(): Promise<Runtime> {
      await driver.close();
      driver = D.make(dir);
      runtime = new Runtime({ driver, log: { ...quiet }, schema, modules });
      await runtime.init();
      return runtime;
    }
  });
}

test("SQLite finds them in the index, with statistics and without", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-old-jobs-"));
  let { driver, runtime } = await openRuntime(() => new SqliteDriver(`${dir}/db.sqlite`), { schema, modules });
  try {
    for (const state of ["done", "failed"]) await insert(runtime, jobs(state, 2000, 8));
    for (const reopened of [false, true]) {
      if (reopened) {
        await driver.close();
        driver = new SqliteDriver(`${dir}/db.sqlite`); // it reads the table's statistics as it opens
      }
      const plan = await driver.read((tx) => driver.explain!(tx, FORGET_SQL, ["done", Date.now(), MOST]));
      expect(plan.join("\n")).toContain("USING INDEX _scheduled_pending (state=? AND run_at<?)");
      expect(plan.join("\n")).not.toContain("SCAN _scheduled");
      expect(plan.join("\n")).not.toContain("TEMP B-TREE");
    }
  } finally {
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

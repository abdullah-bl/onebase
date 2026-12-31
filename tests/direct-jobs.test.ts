// A due mutation that a mutation schedules runs right after it, without being found and claimed first (Scheduler.reserve).
// That's how it is on Postgres, so this runs when TEST_POSTGRES_URL is set.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDriver, type Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { Scheduler } from "../src/engine/scheduler";
import { defineSchema, defineTable, internalAction, internalMutation, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;
const SLOTS = 20;
const schema = defineSchema({ notes: defineTable({ text: v.string() }).index("by_text", ["text"]), ids: defineTable({ text: v.string(), job: v.string() }).index("by_text", ["text"]) });
const text = { text: v.string() };

/** What a job does while it runs. */
let during: (text: string) => Promise<unknown> | void = () => {};
let ran: string[] = [];

const modules = {
  jobs: {
    note: internalMutation({
      args: text,
      handler: async (ctx, a) => {
        ran.push(a.text);
        await ctx.db.insert("notes", a);
        await during(a.text);
      },
    }),
    slow: internalMutation({ args: text, expectedMs: 5000, handler: (ctx, a) => ctx.db.insert("notes", a) }),
    fail: internalMutation({
      args: text,
      handler: async (ctx, a) => {
        ran.push(a.text);
        await ctx.db.insert("notes", a);
        throw new Error("on purpose");
      },
    }),
    act: internalAction({ args: text, handler: async (_ctx, a) => void ran.push(a.text) }),
    /** Cancels itself, as a job does that cancels the last one it knows of. */
    itself: internalMutation({
      args: text,
      handler: async (ctx, a) => {
        const mine = await ctx.db.query("ids").withIndex("by_text", (q) => q.eq("text", a.text)).first();
        await ctx.scheduler.cancel(mine!.job);
        await ctx.db.insert("notes", a);
      },
    }),
    chain: internalMutation({
      args: { left: v.number() },
      handler: async (ctx, { left }) => {
        await ctx.db.insert("notes", { text: `${left}` });
        if (left) await ctx.scheduler.runAfter(0, "jobs:chain" as any, { left: left - 1 });
      },
    }),
    schedule: mutation({
      args: { jobs: v.array(v.object({ fn: v.string(), text: v.string(), delay: v.optional(v.number()) })), fail: v.optional(v.boolean()) },
      handler: async (ctx, { jobs, fail }) => {
        const ids: string[] = [];
        for (const job of jobs) {
          ids.push(await ctx.scheduler.runAfter(job.delay ?? 0, job.fn as any, { text: job.text }));
          if (job.fn === "jobs:itself") await ctx.db.insert("ids", { text: job.text, job: ids.at(-1)! });
        }
        if (fail) throw new Error("undone");
        return ids;
      },
    }),
    /** Doesn't wait for the job to be added. */
    careless: mutation({
      args: {},
      handler: async (ctx) => {
        void ctx.scheduler.runAfter(0, "jobs:note" as any, { text: "never" }).catch(() => {});
        throw new Error("too early");
      },
    }),
    /** The first is undone, the second isn't. */
    nested: mutation({
      args: {},
      handler: async (ctx) => {
        await ctx.runMutation("jobs:schedule" as any, { jobs: [{ fn: "jobs:note", text: "undone" }], fail: true }).catch(() => {});
        await ctx.runMutation("jobs:schedule" as any, { jobs: [{ fn: "jobs:note", text: "kept" }] });
      },
    }),
    startChain: mutation({ args: { left: v.number() }, handler: (ctx, { left }) => ctx.scheduler.runAfter(0, "jobs:chain" as any, { left }) }),
    cancel: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.scheduler.cancel(id) }),
    notes: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").order("asc").collect()).map((n) => n.text) }),
  },
};

async function until(done: () => boolean | Promise<boolean>, what: string) {
  const end = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Still waiting for ${what}`);
    await Bun.sleep(3);
  }
}

describe.skipIf(!URL_)("postgres: due jobs run without being claimed", () => {
  let driver: Driver;
  let runtime: Runtime;
  const others: { runtime: Runtime; driver: Driver }[] = [];
  const { headStartMs, lightMs } = Scheduler;

  beforeEach(async () => {
    Scheduler.lightMs = Infinity; // however slow the machine is
    [ran, during] = [[], () => {}];
    ({ driver, runtime } = await openRuntime(() => createDriver(URL_!), { schema, modules, actionWorkers: 0, queryWorkers: 0 }));
    scheduler().forgetOld = async () => 0;
    await runtime.startScheduler();
    await clear(runtime);
  });
  afterEach(async () => {
    Object.assign(Scheduler, { headStartMs, lightMs });
    for (const s of [...others.splice(0), { runtime, driver }]) {
      s.runtime.stop();
      await s.driver.close();
    }
  });

  const scheduler = (r = runtime) => (r as any).scheduler;
  /** Until this server knows that nothing waits in the queue. */
  const clear = (r = runtime) => until(() => scheduler(r).runningJobs.size === 0 && scheduler(r).clearUntil > Date.now() + 100, "an empty queue");
  const another = async () => {
    const driver = createDriver(URL_!);
    const other = new Runtime({ driver, schema, modules, log: quiet, actionWorkers: 0, queryWorkers: 0 });
    await other.init();
    await other.startScheduler();
    others.push({ runtime: other, driver });
    return other;
  };
  const schedule = async (...jobs: { fn?: string; text: string; delay?: number }[]) =>
    (await runtime.runMutation("jobs:schedule", { jobs: jobs.map((j) => ({ fn: "jobs:note", ...j })) })) as string[];
  /** Alone in its millisecond: jobs that are due in the same one have no order, claimed or not. */
  const scheduleNext = async (...jobs: Parameters<typeof schedule>) => {
    for (const now = Date.now(); Date.now() === now; ) await Bun.sleep(0);
    await schedule(...jobs);
  };
  const notes = async () => (await runtime.runQuery("jobs:notes", {})).value as string[];
  const rows = () => runtime.withReader((tx) => tx.all("SELECT id, fn, state, error, run_at FROM _scheduled ORDER BY run_at"));
  const ended = async (n: number) => until(async () => (await rows()).filter((r) => !["pending", "running"].includes(r.state)).length === n, `${n} jobs`);
  /** The texts of the jobs that this server ran without claiming them. */
  const spy = (r = runtime) => {
    const direct: string[] = [];
    const runJob = scheduler(r).runJob.bind(scheduler(r));
    scheduler(r).runJob = (job: any, from: string) => (from === "pending" && direct.push(JSON.parse(job.args).text), runJob(job, from));
    return direct;
  };

  test("one runs in the next transaction, with nothing in between", async () => {
    const [write, read] = [driver.write.bind(driver), driver.read.bind(driver)];
    const did: string[] = [];
    driver.write = (...a) => (did.push("write"), write(...a));
    driver.read = (...a) => (did.push("read"), read(...a));
    during = () => void did.push("runs");
    const began = Date.now();
    await schedule({ text: "one" });
    await until(() => did.includes("runs"), "the job");
    expect(did.slice(0, 3)).toEqual(["write", "write", "runs"]);
    await ended(1);
    expect(await notes()).toEqual(["one"]);
    const [job] = await rows();
    expect(job).toMatchObject({ state: "done", error: null });
    expect(Number(job!.run_at)).toBeWithin(began, Date.now() + 1); // when it ran, as for any job, and not its head start
  });

  test("each link of a chain runs so too", async () => {
    let claims = 0;
    const runDue = scheduler().runDue.bind(scheduler());
    scheduler().runDue = (...a: unknown[]) => (claims++, runDue(...a));
    await runtime.runMutation("jobs:startChain", { left: 30 });
    await ended(31);
    expect(await notes()).toEqual(Array.from({ length: 31 }, (_, i) => `${30 - i}`));
    expect(claims).toBeLessThanOrEqual(6); // it was one for each, and lookups before them
  });

  test("another server runs it a moment later if the one that scheduled it is gone, and only then", async () => {
    const other = await another();
    const direct = spy(other);
    await clear();
    scheduler().runDirect = () => scheduler().stop(); // gone right after the commit
    const began = Date.now();
    await schedule({ text: "left" });
    await ended(1);
    const took = Date.now() - began;
    expect(took).toBeGreaterThan(800);
    expect(took).toBeLessThan(3000);
    expect([ran, await notes(), direct]).toEqual([["left"], ["left"], []]);
  });

  test("one that another server takes meanwhile is undone here", async () => {
    Scheduler.headStartMs = 300;
    await another();
    await clear();
    let first = true;
    during = async () => {
      if (first) ((first = false), await Bun.sleep(900));
    };
    await schedule({ text: "late" });
    await ended(1);
    await until(() => scheduler().runningJobs.size === 0, "this server's run");
    expect(ran.length).toBeGreaterThanOrEqual(2);
    expect(await notes()).toEqual(["late"]);
    // It was slow, so next time it's claimed.
    const direct = spy();
    await clear();
    await schedule({ text: "next" });
    await ended(2);
    expect(direct).toEqual([]);
  });

  test("its own server may claim it first, and each run has its own slot", async () => {
    Scheduler.headStartMs = 200;
    const runJob = scheduler().runJob.bind(scheduler());
    let direct: Promise<unknown> | undefined;
    let slots: string[] = [];
    scheduler().runJob = (job: any, from: string) => {
      if (from !== "pending") return Bun.sleep(300).then(() => ((slots = [...scheduler().runningJobs.keys()]), runJob(job, from)));
      return (direct = Bun.sleep(350).then(() => runJob(job, from))); // its turn to write comes late
    };
    const [id] = await schedule({ text: "late" });
    scheduler().poke(); // as after anything else that's scheduled or ends
    await ended(1);
    await direct;
    await until(() => scheduler().runningJobs.size === 0, "both runs");
    expect(slots).toEqual([id!]); // the direct run is over, and this one still renews its lease
    expect(await notes()).toEqual(["late"]);
    expect((await rows())[0]!.state).toBe("done");
  });

  test("a function that kept the thread busy is claimed the next time, until it no longer does", async () => {
    Scheduler.lightMs = lightMs;
    const direct = spy();
    const busy = () => {
      for (const from = process.threadCpuUsage(); process.threadCpuUsage(from).user < 2000 * lightMs; );
    };
    during = busy;
    await schedule({ text: "busy" });
    await ended(1);
    await clear();
    await schedule({ text: "busy again" });
    await ended(2);
    expect(direct).toEqual(["busy"]);
    during = () => {};
    Scheduler.lightMs = Infinity;
    await clear();
    await schedule({ text: "from the queue" });
    await ended(3);
    await clear();
    await schedule({ text: "quick" });
    await ended(4);
    expect(direct).toEqual(["busy", "quick"]);
  });

  test("only what's due, quick, alone and a mutation runs so", async () => {
    const direct = spy();
    const kinds = [
      [{ fn: "jobs:act", text: "action" }],
      [{ text: "later", delay: 40 }],
      [{ fn: "jobs:slow", text: "slow" }],
      [{ text: "first" }, { text: "second" }, { text: "third" }],
      [{ text: "timer", delay: 60 }, { text: "with a timer" }],
    ];
    let n = 0;
    for (const jobs of kinds) {
      await clear();
      await schedule(...jobs);
      await ended((n += jobs.length));
    }
    expect(direct).toEqual(["first", "with a timer"]);
    expect((await notes()).sort()).toEqual(["first", "later", "second", "slow", "third", "timer", "with a timer"]);
    scheduler().drain();
    await schedule({ text: "draining" });
    expect(direct).toHaveLength(2);
    expect((await rows()).filter((r) => r.state === "pending")).toHaveLength(1);
  });

  test("it doesn't overtake those that wait, and no more run at once than there are slots", async () => {
    const direct = spy();
    let peak = 0;
    during = () => void (peak = Math.max(peak, scheduler().runningJobs.size));
    const runDirect = scheduler().runDirect.bind(scheduler());
    scheduler().runDirect = (jobs: any) => (runDirect(jobs), (peak = Math.max(peak, scheduler().runningJobs.size)));
    await Promise.all(Array.from({ length: 200 }, (_, i) => schedule({ text: `${i}` })));
    await ended(200);
    expect(peak).toBeLessThanOrEqual(SLOTS);
    expect((await notes()).map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, i) => i));
    expect(direct.length).toBeGreaterThan(0);

    // Older ones are due, and all but one slot is taken.
    await clear();
    direct.length = 0;
    for (let i = 0; i < SLOTS - 1; i++) scheduler().runningJobs.set(`x${i}`, "mutation");
    ran = [];
    await schedule(...Array.from({ length: 30 }, (_, i) => ({ text: `old ${i}` })));
    for (let i = 0; i < 20; i++) await scheduleNext({ text: `new ${i}` });
    await ended(250);
    scheduler().runningJobs.clear();
    expect(ran.slice(0, 30).sort()).toEqual(Array.from({ length: 30 }, (_, i) => `old ${i}`).sort());
    expect(ran.slice(30)).toEqual(Array.from({ length: 20 }, (_, i) => `new ${i}`));
  }, 30_000);

  test("one after the other, they run in that order", async () => {
    for (let i = 0; i < 120; i++) await scheduleNext(...(i % 7 === 3 ? [{ text: `${i}` }, { text: `${i}b` }] : [{ text: `${i}` }]));
    await ended(120 + 17);
    expect(ran.filter((t) => !t.endsWith("b"))).toEqual(Array.from({ length: 120 }, (_, i) => `${i}`));
  }, 30_000);

  test("one scheduled after another server's doesn't overtake it", async () => {
    const direct = spy();
    const look = Promise.withResolvers<void>();
    const withReader = runtime.withReader.bind(runtime);
    (runtime as any).withReader = async (fn: any) => (await look.promise, withReader(fn));
    // What another server says once it has saved a job. Until this one has looked, it can't know which one that is.
    await (runtime as any).onRemoteCommit(JSON.stringify({ o: "another", s: true }));
    await schedule({ text: "queued" });
    expect(direct).toEqual([]);
    look.resolve();
    await ended(1);
    await clear();
    await schedule({ text: "alone" });
    expect(direct).toEqual(["alone"]);
    // Nor when it may have missed what others said.
    await clear();
    void (runtime as any).afterMissed();
    await schedule({ text: "after a gap" });
    await ended(3);
    expect(direct).toEqual(["alone"]);
  });

  test("a slot is free again when the mutation that took it fails while the job is being added", async () => {
    for (let i = 0; i < SLOTS + 5; i++) {
      await clear();
      await expect(runtime.runMutation("jobs:careless", {})).rejects.toThrow("too early");
    }
    await until(() => scheduler().runningJobs.size === 0, "the slots");
    const direct = spy();
    await clear();
    await schedule({ text: "after" });
    await ended(1);
    expect(direct).toEqual(["after"]);
  });

  test("a slot is free again when the mutation that took it is undone", async () => {
    for (let i = 0; i < SLOTS + 5; i++) await expect(runtime.runMutation("jobs:schedule", { jobs: [{ fn: "jobs:note", text: "never" }], fail: true })).rejects.toThrow("undone");
    expect(scheduler().runningJobs.size).toBe(0);
    await clear();
    const direct = spy();
    await runtime.runMutation("jobs:nested", {});
    await ended(1);
    expect([await notes(), direct]).toEqual([["kept"], ["kept"]]);
    await until(() => scheduler().runningJobs.size === 0, "its slot");
  });

  test("one that had its slot before a shutdown began still runs", async () => {
    const runDirect = scheduler().runDirect.bind(scheduler());
    scheduler().runDirect = (jobs: any) => (scheduler().drain(), runDirect(jobs));
    await schedule({ text: "last" });
    await runtime.drain(2000);
    expect(await notes()).toEqual(["last"]);
  });

  test("a server that is stopped just when one is saved runs it first", async () => {
    // Saved, but the server doesn't know yet (see stop-while-claiming.test.ts for one from the queue).
    const write = driver.write.bind(driver);
    let held = false;
    driver.write = (async (...a: Parameters<typeof write>) => {
      const result = await write(...a);
      if (!held) {
        held = true;
        await Bun.sleep(150);
      }
      return result;
    }) as typeof driver.write;
    during = () => Bun.sleep(100); // longer than drain() takes to look again
    const direct = spy();
    const scheduled = schedule({ text: "last" });
    await until(() => held, "the commit");
    expect((await rows()).map((r) => r.state)).toEqual(["pending"]);
    expect(await runtime.drain(5000)).toBe(true);
    expect([direct, await notes(), (await rows()).map((r) => r.state)]).toEqual([["last"], ["last"], ["done"]]);
    await scheduled;
  });

  test("one that throws has failed, and nobody runs it again", async () => {
    Scheduler.headStartMs = 200;
    await another();
    await clear();
    await schedule({ fn: "jobs:fail", text: "fails" });
    await ended(1);
    await Bun.sleep(500);
    expect([ran, await notes()]).toEqual([["fails"], []]);
    expect((await rows())[0]).toMatchObject({ state: "failed", error: "on purpose" });
  });

  test("one whose connection is lost has not failed: it runs again, and its effects are there once", async () => {
    const direct = spy();
    let cuts = 0;
    during = async () => {
      if (cuts++ > 1) return; // the driver tries once more by itself
      const pg = new Bun.SQL(URL_!, { max: 1 });
      await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
      await pg.close();
    };
    await schedule({ text: "cut off" });
    await until(async () => (await rows().catch(() => [])).some((r) => r.state !== "pending" && r.state !== "running"), "its end");
    expect([direct, await notes()]).toEqual([["cut off"], ["cut off"]]);
    expect(ran.length).toBeGreaterThan(2);
    expect((await rows())[0]).toMatchObject({ state: "done", error: null });
  });

  test("canceled while it runs, nothing of it is saved", async () => {
    const other = await another();
    await clear();
    let id = "";
    during = async (text) => {
      if (text !== "canceled") return;
      during = () => {}; // it may run again, to find out
      await other.runMutation("jobs:cancel", { id });
    };
    const runDirect = scheduler().runDirect.bind(scheduler());
    scheduler().runDirect = (jobs: any[]) => ((id = jobs[0]?.id ?? id), runDirect(jobs));
    await schedule({ text: "canceled" });
    await ended(1);
    await until(() => scheduler().runningJobs.size === 0, "its end");
    expect(await notes()).toEqual([]);
    expect((await rows())[0]!.state).toBe("canceled");
    await clear();
    const direct = spy();
    await schedule({ text: "the next one" });
    await ended(2);
    expect(direct).toEqual(["the next one"]);
  });

  test("one that cancels itself runs all the same, as one that was claimed does", async () => {
    const direct = spy();
    for (const text of ["a", "b", "c"]) {
      await clear();
      const began = Date.now();
      await schedule({ fn: "jobs:itself", text });
      await until(async () => (await notes()).includes(text), text);
      expect(Date.now() - began).toBeLessThan(700); // it doesn't wait for its head start to end
    }
    expect((await rows()).map((r) => r.state)).toEqual(["done", "done", "done"]);
    expect(direct).toEqual(["a"]); // then it's known
  });
});

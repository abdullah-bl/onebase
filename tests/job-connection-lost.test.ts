// Scheduled jobs whose server loses its connection to Postgres while they run. The first part runs when TEST_POSTGRES_URL is set.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDriver, type Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { Scheduler } from "../src/engine/scheduler";
import { defineSchema, defineTable, internalAction, internalMutation, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet, until } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;
const root = mkdtempSync(join(tmpdir(), "onebase-cut-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What a job does each time it runs, once a mutation has written something. */
let during: (ctx: any) => unknown = () => {};
let runs = 0;
const run = async (ctx: any) => {
  runs++;
  await during(ctx);
};
const write = async (ctx: any) => {
  await ctx.db.insert("ran", { n: runs });
  await run(ctx);
};
const app = {
  schema: defineSchema({ ran: defineTable({ n: v.number() }) }),
  modules: {
    m: {
      later: mutation({ args: { fn: v.string(), ms: v.optional(v.number()) }, handler: (ctx, { fn, ms }) => ctx.scheduler.runAfter(ms ?? 0, fn as any, {}) }),
      cancel: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.scheduler.cancel(id) }),
      write: internalMutation({ args: {}, handler: write }),
      /** One that's expected to take long is claimed first. */
      claimed: internalMutation({ args: {}, expectedMs: 5000, handler: write }),
      act: internalAction({ args: {}, handler: run }),
      callsWrite: internalAction({ args: {}, handler: (ctx) => ctx.runMutation("m:write" as any, {}) }),
    },
  },
};

/** The one job, how often it ran, and how much of that was saved. */
async function outcome(driver: Driver) {
  const [job] = await driver.read((tx) => tx.all("SELECT state, error FROM _scheduled"));
  const { n } = (await driver.read((tx) => tx.get("SELECT COUNT(*) AS n FROM documents")))!;
  return { state: job!.state as string, runs, saved: Number(n) };
}
const ended = async (driver: Driver, runtime: Runtime) => {
  await until(async () => !(runtime as any).scheduler.busy && ["done", "failed", "canceled"].includes((await outcome(driver)).state), 15_000);
  return outcome(driver);
};

/** Between a server and the database. */
async function between(url: string) {
  const target = new URL(url);
  const state = {
    /** Nobody gets through. */
    away: false,
    /** Cuts the connection at the COMMIT that follows the next statement with this id in it: before the database gets it, or once it has saved. */
    id: "",
    commit: "before" as "before" | "after",
    /** Cuts every connection that asks whether a transaction was saved. */
    blind: false,
    cuts: 0,
  };
  const open = new Set<() => void>();
  const server = net.createServer((client) => {
    const db = net.connect({ host: target.hostname, port: Number(target.port || 5432) });
    let marked: "sent" | "answered" | null = null;
    const end = () => (open.delete(end), client.destroy(), db.destroy());
    open.add(end);
    for (const socket of [client, db]) socket.on("error", end).on("close", end);
    if (state.away) return void end();
    client.on("data", (bytes: Buffer) => {
      if (state.blind && bytes.includes("txid_status")) return end();
      if (marked === "answered" && state.commit === "before") return void (marked = null, state.cuts++, end());
      if (state.id && bytes.includes(state.id)) [marked, state.id] = ["sent", ""];
      db.write(bytes);
    });
    db.on("data", (bytes: Buffer) => {
      if (marked && bytes.includes("COMMIT\0")) return void (marked = null, state.cuts++, end());
      if (marked) marked = "answered";
      client.write(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String((server.address() as net.AddressInfo).port);
  const away = (yes: boolean) => {
    state.away = yes;
    if (yes) for (const end of [...open]) end();
  };
  return { url: through.toString(), state, away, close: () => (away(true), server.close()) };
}

describe.skipIf(!URL_)("postgres", () => {
  const cleanup: (() => unknown)[] = [];
  const { heartbeatMs, jobLeaseMs } = Scheduler;
  let direct: Driver;
  let proxy: Awaited<ReturnType<typeof between>>;
  let runtime: Runtime;

  const server = async (url: string) => {
    const driver = createDriver(url);
    const other = new Runtime({ driver, ...app, log: quiet, actionWorkers: 0, queryWorkers: 0 } as any);
    await other.init();
    cleanup.push(() => driver.close(), () => other.stop());
    return other;
  };
  beforeEach(async () => {
    [runs, during] = [0, () => {}];
    const first = await openRuntime(() => createDriver(URL_!), app); // empties the database
    first.runtime.stop();
    direct = first.driver;
    proxy = await between(URL_!);
    cleanup.push(() => direct.close(), proxy.close);
    runtime = await server(proxy.url);
    await runtime.startScheduler();
  });
  afterEach(async () => {
    during = () => {};
    Object.assign(Scheduler, { heartbeatMs, jobLeaseMs });
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** Postgres ends every transaction that is open, until the one that runs this finds out. */
  const cut = async (ctx: any) => {
    const sql = "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'";
    for (;;) {
      await direct.read((tx) => tx.all(sql));
      await ctx.db.query("ran").first();
    }
  };
  const later = (fn: string) => runtime.runMutation("m:later", { fn }) as Promise<string>;
  const claims = () => {
    const { scheduler } = runtime as any;
    const runJob = scheduler.runJob.bind(scheduler);
    const count = { n: 0 };
    scheduler.runJob = (...job: any[]) => (count.n++, runJob(...job));
    return count;
  };

  for (const fn of ["m:claimed", "m:write"]) {
    test(`${fn}: one that wasn't saved runs again, soon`, async () => {
      const jobs = claims();
      // The driver tries once more by itself, with a new connection.
      during = (ctx) => (runs <= 4 ? cut(ctx) : undefined);
      await later(fn);
      expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 5, saved: 1 });
      expect(jobs.n).toBeGreaterThan(1);
    }, 30_000);
  }

  test("also when the function makes an error of its own of it", async () => {
    during = async (ctx) => {
      if (runs <= 4) await cut(ctx).catch(() => Promise.reject(new Error("Couldn't look")));
    };
    await later("m:claimed");
    expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 5, saved: 1 });
  }, 30_000);

  test("with $ONEBASE_SHARED_WRITES=off too", async () => {
    process.env.ONEBASE_SHARED_WRITES = "off";
    runtime.stop();
    runtime = await server(proxy.url).finally(() => delete process.env.ONEBASE_SHARED_WRITES);
    await runtime.startScheduler();
    during = async (ctx) => {
      if (runs === 1) await cut(ctx);
      if (runs === 2) await cut(ctx).catch(() => Promise.reject(new Error("Couldn't look")));
    };
    await later("m:claimed");
    expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 3, saved: 1 });
  }, 30_000);

  for (const [commit, last] of [["before", false], ["after", false], ["after", true]] as const) {
    test(`cut while saving, and nobody can say whether it was: ${commit === "after" ? "it was, and stays done" : "it wasn't, and runs again"}${last ? ", also at its last try" : ""}`, async () => {
      Object.assign(proxy.state, { commit, blind: true });
      const id = Promise.withResolvers<string>();
      during = async () => {
        if (runs > 1) return;
        proxy.state.id = await id.promise; // next is the statement that marks the job done
        if (last) (runtime as any).scheduler.cuts.set(proxy.state.id, 4);
      };
      id.resolve(await later("m:claimed"));
      expect(await ended(direct, runtime)).toEqual({ state: "done", runs: commit === "after" ? 1 : 2, saved: 1 });
      expect(proxy.state.cuts).toBe(1);
    }, 30_000);
  }

  for (const fn of ["m:claimed", "m:act"])
    for (const commit of ["before", "after"] as const) {
      test(`${fn}: cut while it's claimed, and nobody can say whether that was saved: it runs once, soon (${commit})`, async () => {
        Object.assign(proxy.state, { commit, blind: true });
        proxy.state.id = (await runtime.runMutation("m:later", { fn, ms: 400 })) as string; // next is the statement that claims it
        expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 1, saved: fn === "m:act" ? 0 : 1 });
        expect(proxy.state.cuts).toBe(1);
      }, 30_000);
    }

  test("a claim that turns out to be saved has its whole lease ahead of it: the action isn't another server's soon after", async () => {
    Object.assign(proxy.state, { commit: "after", blind: true });
    let lease = 0;
    const id = (proxy.state.id = (await runtime.runMutation("m:later", { fn: "m:act", ms: 400 })) as string);
    during = async () => {
      const row = await direct.read((tx) => tx.get("SELECT error FROM _scheduled WHERE id = ?", [id]));
      lease = Number(String(row!.error).split(":")[1]);
    };
    await until(() => proxy.state.cuts === 1);
    proxy.away(true);
    await Bun.sleep(500);
    const back = Date.now();
    proxy.away(false);
    expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 1, saved: 0 });
    expect(lease).toBeGreaterThanOrEqual(back);
  }, 30_000);

  test("a claim that wasn't saved isn't mistaken for another server's", async () => {
    Object.assign(proxy.state, { commit: "before", blind: true });
    during = () => Bun.sleep(4000);
    proxy.state.id = (await runtime.runMutation("m:later", { fn: "m:act", ms: 400 })) as string;
    await until(() => proxy.state.cuts === 1);
    const other = await server(URL_!);
    await other.startScheduler();
    await until(() => (other as any).scheduler.busy);
    expect(await ended(direct, other)).toEqual({ state: "done", runs: 1, saved: 0 });
  }, 30_000);

  test("the database is away for longer than a job has tries: it's one try, and the job runs once it's back", async () => {
    const jobs = claims();
    during = async (ctx) => {
      if (runs > 1) return;
      proxy.away(true);
      await ctx.db.query("ran").first();
    };
    await later("m:claimed");
    await Bun.sleep(4000);
    expect((await outcome(direct)).state).toBe("running"); // still this server's
    proxy.away(false);
    expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 2, saved: 1 });
    expect(jobs.n).toBe(2);
  }, 30_000);

  test("a server that never gets to say so: the lease brings the job back", async () => {
    Object.assign(Scheduler, { heartbeatMs: 100, jobLeaseMs: 1000 });
    during = async (ctx) => {
      if (runs > 1) return;
      proxy.away(true);
      await ctx.db.query("ran").first();
    };
    await later("m:claimed");
    await until(() => runs === 1);
    await Bun.sleep(300);
    runtime.stop();
    const other = await server(URL_!);
    await other.startScheduler();
    expect(await ended(direct, other)).toEqual({ state: "done", runs: 2, saved: 1 });
  }, 30_000);

  test("one that loses the connection each time fails in the end", async () => {
    const jobs = claims();
    during = cut;
    await later("m:claimed");
    expect(await ended(direct, runtime)).toMatchObject({ state: "failed", saved: 0 });
    expect(jobs.n).toBe(5);
    expect((runtime as any).scheduler.cuts.size).toBe(0);
  }, 30_000);

  test("one that waits to run again can be canceled", async () => {
    const { scheduler } = runtime as any;
    const id = await (async () => {
      during = cut;
      const id = await later("m:claimed");
      // The third time it waits a little.
      await until(() => scheduler.cuts.get(id) === 2 && !scheduler.busy);
      return id;
    })();
    expect((await outcome(direct)).state).toBe("pending");
    await runtime.runMutation("m:cancel", { id });
    const before = runs;
    await Bun.sleep(1500);
    expect(await outcome(direct)).toEqual({ state: "canceled", runs: before, saved: 0 });
  }, 30_000);

  test("an action doesn't run again: not when a mutation of its own was cut", async () => {
    during = (ctx) => (ctx.db ? cut(ctx) : undefined);
    await later("m:callsWrite");
    expect(await ended(direct, runtime)).toEqual({ state: "failed", runs: 2, saved: 0 }); // both are the driver's tries
  }, 30_000);

  test("nor when it has run while the database was away", async () => {
    during = () => proxy.away(true);
    await later("m:act");
    await until(() => runs === 1);
    await Bun.sleep(1500);
    proxy.away(false);
    expect(await ended(direct, runtime)).toEqual({ state: "done", runs: 1, saved: 0 });
  }, 30_000);
});

for (const [D, off] of [...DRIVERS.map((D) => [D, false] as const), ...DRIVERS.filter((D) => D.name === "postgres").map((D) => [D, true] as const)]) {
  describe(off ? "postgres with $ONEBASE_SHARED_WRITES=off" : D.name, () => {
    const errors: [string, () => unknown][] = [
      ["a service that can't be reached", () => fetch("http://127.0.0.1:1")],
      ["a message like Postgres's", () => Promise.reject(new Error("terminating connection due to administrator command"))],
      ["the error of another database", () => Promise.reject(Object.assign(new Error("Connection closed"), { errno: "57P01", code: "ERR_POSTGRES_CONNECTION_CLOSED" }))],
    ];
    for (const [what, fail] of errors)
      for (const fn of ["m:claimed", "m:write"]) {
        test(`${fn}: a function's own error fails it at once: ${what}`, async () => {
          [runs, during] = [0, fail];
          if (off) process.env.ONEBASE_SHARED_WRITES = "off";
          const { runtime, driver } = await openRuntime(() => D.make(mkdtempSync(join(root, "d-"))), app).finally(() => delete process.env.ONEBASE_SHARED_WRITES);
          try {
            await runtime.startScheduler();
            await runtime.runMutation("m:later", { fn });
            expect(await ended(driver, runtime)).toEqual({ state: "failed", runs: 1, saved: 0 });
          } finally {
            runtime.stop();
            await driver.close();
          }
        }, 30_000);
      }
  });
}

// Several servers on one Postgres: what one of them does while another's LISTEN connection is down.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { PostgresDriver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { SubscriptionManager } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime, quiet, until } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;

if (URL_) {
  const app = {
    schema: defineSchema({ notes: defineTable({ text: v.string() }) }),
    modules: {
      notes: {
        list: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n) => n.text) }),
        add: mutation({ args: { text: v.string() }, handler: (ctx, args) => ctx.db.insert("notes", args) }),
      },
    },
  };
  let here: Runtime;
  let there: Runtime;

  beforeAll(async () => {
    here = (await openRuntime(() => new PostgresDriver(URL_), app)).runtime;
    there = new Runtime({ driver: new PostgresDriver(URL_), log: quiet, ...app });
    await there.init();
  });
  afterAll(async () => {
    for (const r of [here, there]) {
      r.stop();
      await r.driver.close();
    }
  });

  /** Ends the connections that hear of others, as a restart of the database or a network fault does. */
  const cut = async () => {
    const sql = new Bun.SQL(URL_, { max: 1 });
    const ended = await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'LISTEN%'`;
    await sql.close();
    expect(ended.length).toBeGreaterThan(0);
  };

  test("live queries show what was written meanwhile", async () => {
    let shown: any = null;
    new SubscriptionManager(there).subscribe("notes:list", {}, null, (u) => (shown = u.ok ? u.value : u));
    await until(() => shown?.length === 0);
    for (const n of [1, 2, 3]) {
      await cut();
      await here.runMutation("notes:add", { text: `${n}` });
      await until(() => shown.length === n);
    }
  }, 30_000);

  test("environment variables set meanwhile are applied", async () => {
    // Both servers share this process's environment, so what counts is that the other one looks again.
    let looked = 0;
    const refresh = (there as any).refreshEnv.bind(there);
    (there as any).refreshEnv = (...args: unknown[]) => (looked++, refresh(...args));
    await cut();
    await until(() => looked > 0);
  }, 30_000);
}

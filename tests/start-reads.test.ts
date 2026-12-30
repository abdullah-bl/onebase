// What a start reads: how long it takes mustn't depend on how much is stored. A million documents
// on a cold disk took seconds when the newest creation time was looked for in all of them.

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestCreationTime } from "../src/engine/database";
import { SqliteDriver, type Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { FORGET_OLD_JOBS } from "../src/engine/scheduler";
import { newId } from "../src/ids";
import { defineSchema, defineTable, mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const modules = { notes: { add: mutation({ handler: async (ctx) => (await ctx.db.get(await ctx.db.insert("notes", { n: 1 })))!._creationTime }) } };
const schema = defineSchema({ notes: defineTable({ n: v.number() }) });
const both = defineSchema({ notes: defineTable({ n: v.number() }), old: defineTable({ n: v.number() }) });

const put = (driver: Driver, docs: { tbl: string; ct: number }[]) =>
  driver.write(async (tx) => {
    for (let i = 0; i < docs.length; i += 100) {
      const some = docs.slice(i, i + 100);
      const row = `(?, ?, ?, ${driver.dialect.docPlaceholder})`;
      await tx.run(`INSERT INTO documents (id, tbl, ct, doc) VALUES ${some.map(() => row).join(", ")}`, some.flatMap((d) => [newId(), d.tbl, d.ct, driver.dialect.name === "postgres" ? { n: 1 } : '{"n":1}']));
    }
  });

for (const { name, make } of DRIVERS) {
  describe(`${name}: a start`, () => {
    const closing: (() => unknown)[] = [];
    afterEach(async () => {
      setSystemTime();
      for (const close of closing.splice(0).reverse()) await close();
    });

    async function open(use: typeof schema = schema) {
      const dir = mkdtempSync(join(tmpdir(), "onebase-start-"));
      const opened = await openRuntime(() => make(dir), { schema: use, modules });
      closing.push(() => rmSync(dir, { recursive: true, force: true }), () => opened.driver.close(), () => opened.runtime.stop());
      return opened;
    }

    const newest = (driver: Driver) => driver.read((tx) => newestCreationTime(tx, driver.dialect));

    test("finds the newest creation time of every table there is", async () => {
      const { driver } = await open();
      expect(await newest(driver)).toBe(0);
      const names = ["notes", "Notes", "_x", "a", "a.a", "a_a", "chat.messages", "chat", "messages", "z", "zz.zz", "Zebra"];
      let max = 0;
      // Any table may hold the newest document, whichever way the database sorts the names.
      for (let round = 0; round < 40; round++) {
        const some = Array.from({ length: 1 + (round % 5) }, () => ({ tbl: names[Math.floor(Math.random() * names.length)]!, ct: Math.floor(Math.random() * 2e12) + Math.random() }));
        await put(driver, some);
        max = Math.max(max, ...some.map((d) => d.ct));
        const row = await driver.read((tx) => tx.get("SELECT MAX(ct) AS ct FROM documents"));
        expect(await newest(driver)).toBe(Number(row!.ct));
        expect(await newest(driver)).toBeCloseTo(max, 2);
      }
      for (const tbl of names) {
        await put(driver, [{ tbl, ct: (max += 1000) }]);
        expect(await newest(driver)).toBeCloseTo(max, 2);
      }
    });

    test("goes on after a table that's no longer in the schema, also when the clock went back", async () => {
      const { driver, runtime } = await open(both);
      const ahead = Date.now() + 3600_000;
      await put(driver, [{ tbl: "notes", ct: ahead - 5000 }, { tbl: "old", ct: ahead }]);
      runtime.stop();
      const again = new Runtime({ driver, log: quiet, schema, modules });
      closing.push(() => again.stop());
      await again.init();
      const value = (await again.runMutation("notes:add", {})) as number;
      expect(value).toBeGreaterThan(ahead);
      expect(value).toBeLessThan(ahead + 1);
    });

    test("forgets old jobs in every state but pending", async () => {
      const { driver, runtime } = await open();
      const now = Date.now();
      const states = ["pending", "running", "done", "failed", "canceled"];
      await driver.write(async (tx) => {
        for (const state of states) for (const days of [1, 8]) await tx.run("INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES (?, ?, ?, ?, ?)", [`${state}${days}`, "x:y", "{}", now - days * 86400_000, state]);
      });
      await driver.write((tx) => tx.run(FORGET_OLD_JOBS, [now - 7 * 86400_000]));
      const left = await driver.read((tx) => tx.all("SELECT id FROM _scheduled"));
      expect(left.map((r) => r.id as string).sort()).toEqual([...states.map((s) => `${s}1`), "pending8"].sort());
      runtime.stop();
    });
  });
}

// The same for the servers that plan by cost, which takes some data and its statistics.
for (const { name, make } of DRIVERS.filter((d) => d.name === "postgres" || d.name === "mysql")) {
  test(`${name}: the newest creation time is looked up in the index`, async () => {
    const { driver, runtime } = await openRuntime(() => make(""), { schema, modules });
    try {
      for (let i = 0; i < 20; i++) {
        await put(driver, Array.from({ length: 500 }, (_, n) => ({ tbl: ["a", "b", "c.d"][n % 3]!, ct: 1e12 + i * 1000 + n })));
      }
      await driver.write((tx) => tx.all(name === "mysql" ? "ANALYZE TABLE documents" : "ANALYZE documents"));
      let sql = "";
      const found = await driver.read((tx) => newestCreationTime({ ...tx, get: (q, params) => tx.get((sql = q), params) }, driver.dialect));
      expect(found).toBe(1e12 + 19_499);
      const plan = JSON.stringify(await driver.read((tx) => tx.all(`EXPLAIN ${sql}`)));
      if (name === "mysql") expect(plan).toContain("Using index for group-by");
      else expect(plan).not.toContain("Seq Scan");
    } finally {
      await driver.write((tx) => tx.run("DELETE FROM documents"));
      runtime.stop();
      await driver.close();
    }
  });
}

// Read from SQLite's plans, since those say it without much data. Not what a changed schema costs: that reads documents to check them.
test("sqlite: a start with an unchanged schema reads no growing table from end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-start-"));
  const start = async (driver: SqliteDriver) => {
    const runtime = new Runtime({ driver, log: quiet, schema: both, modules });
    await runtime.init();
    await runtime.startScheduler();
    runtime.stop();
  };
  try {
    const first = new SqliteDriver(join(dir, "db.sqlite"));
    await start(first);
    await first.close();

    const driver = new SqliteDriver(join(dir, "db.sqlite"));
    const sent: { sql: string; params: unknown[] }[] = [];
    for (const kind of ["read", "write"] as const) {
      const original = driver[kind].bind(driver) as any;
      (driver as any)[kind] = (fn: any, ...rest: unknown[]) =>
        original((tx: any) => {
          const seen = (run: string) => (sql: string, params: unknown[] = []) => (sent.push({ sql, params }), tx[run](sql, params));
          return fn({ all: seen("all"), get: seen("get"), run: seen("run") });
        }, ...rest);
    }
    await start(driver);
    const steps = sent.flatMap(({ sql, params }) =>
      (driver.writer.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as any[])) as { detail: string }[]).map((row) => ({ sql, detail: row.detail })),
    );
    await driver.close();
    const details = steps.map((s) => s.detail);
    expect(details).toContain("SEARCH d USING COVERING INDEX documents_by_creation_time (tbl>?)");
    expect(details).toContain("SEARCH d USING COVERING INDEX documents_by_creation_time (tbl=?)");
    expect(details).toContain("SEARCH _scheduled USING INDEX _scheduled_pending (state=? AND run_at<?)");
    // Without a condition in brackets it's the whole table or index, even when SQLite calls it a search, as it does for
    // MAX(ct). MIN of an index's first column is the exception: that stops at the first entry.
    const whole = steps.filter((s) => /^(SCAN|SEARCH) (documents|d|_scheduled|_storage|_auth_\w+|_mcp_\w+)\b[^(]*$/.test(s.detail));
    expect(whole.map((s) => s.sql.slice(0, 67))).toEqual(["WITH RECURSIVE t(tbl) AS (SELECT MIN(tbl) FROM documents UNION ALL "]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

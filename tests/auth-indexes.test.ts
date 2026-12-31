// The auth tables are asked by the columns they're indexed on: emailed codes by kind, and expired
// rows by time. Databases from before those indexes get them the next time they're opened.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emailCode, password } from "../src/auth";
import { AuthService } from "../src/engine/auth";
import { SqliteDriver, type Driver } from "../src/engine/driver";
import { authTables, defineSchema, mutation } from "../src/server";
import { DRIVERS, openRuntime } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "onebase-auth-indexes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const INDEXES: [table: string, name: string][] = [
  ["_auth_attempts", "_auth_attempts_window"],
  ["_auth_codes", "_auth_codes_expires"],
  ["_auth_codes", "_auth_codes_kind"],
  ["_auth_sessions", "_auth_sessions_expires"],
];

const indexesOf = async (driver: Driver) => {
  const sql = {
    sqlite: "SELECT name FROM sqlite_master WHERE type = 'index'",
    postgres: "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()",
    mysql: "SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE()",
  }[driver.dialect.name];
  const names = (await driver.read((tx) => tx.all(sql))).map((r) => r.name as string);
  return INDEXES.map(([, name]) => name).filter((name) => names.includes(name));
};

for (const D of DRIVERS) {
  test(`${D.name}: a database without the indexes gets them when it's opened, and keeps its rows`, async () => {
    const make = () => D.make(dir);
    let driver = make();
    await driver.init();
    const all = INDEXES.map(([, name]) => name);
    expect(await indexesOf(driver)).toEqual(all);
    await driver.write(async (tx) => {
      await tx.run("DELETE FROM _auth_codes");
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES ('h', 'signin:a@b.co', '{}', 5)");
    });
    // As an older onebase left it.
    for (const [table, name] of INDEXES) await driver.write((tx) => tx.run(`DROP INDEX ${name}${driver.dialect.name === "mysql" ? ` ON ${table}` : ""}`));
    expect(await indexesOf(driver)).toEqual([]);
    await driver.close();

    for (let i = 0; i < 2; i++) {
      driver = make();
      await driver.init();
      expect(await indexesOf(driver)).toEqual(all);
      expect(await driver.read((tx) => tx.all("SELECT kind FROM _auth_codes"))).toHaveLength(1);
      await driver.close();
    }
  }, 60_000);
}

describe("sqlite", () => {
  test("no statement of sign-in, clean-up or deleting a user reads a whole codes or sessions table", async () => {
    const sent: string[] = [];
    const sendCode = ({ code }: { code: string }) => void sent.push(code);
    const { driver, runtime } = await openRuntime(() => new SqliteDriver(join(dir, "plans.sqlite")), {
      schema: defineSchema({ ...authTables }),
      modules: { users: { remove: mutation({ handler: async (ctx: any) => ctx.db.delete((await ctx.db.query("users").first())._id) }) } },
      auth: { methods: [password({ sendCode, verifyEmail: true }), emailCode({ sendCode })] },
    });
    const asked = new Set<string>();
    for (const method of ["read", "write"] as const) {
      const original = (driver[method] as any).bind(driver);
      (driver as any)[method] = (fn: any) =>
        original((tx: any) => {
          const noted = (run: any) => (sql: string, params?: unknown[]) => (asked.add(sql), run(sql, params));
          return fn({ ...tx, all: noted(tx.all), get: noted(tx.get), run: noted(tx.run) });
        });
    }
    const chance = AuthService.cleanupChance;
    AuthService.cleanupChance = 1;
    try {
      const post = async (provider: string, params: object) => {
        const url = new URL("http://localhost/api/auth/signin");
        const res = (await runtime.auth!.handle(new Request(url, { method: "POST", body: JSON.stringify({ provider, params }) }), url, null, "10.0.0.1"))!;
        expect(res.status).toBe(200);
        return (await res.json()) as any;
      };
      const email = "ada@example.com";
      await post("password", { flow: "signUp", email, password: "correct horse" });
      await post("password", { flow: "email-verification", email, password: "correct horse", code: sent.at(-1) });
      const { challenge } = await post("email", { flow: "start", email });
      await post("email", { flow: "verify", email, code: sent.at(-1), challenge });
      await runtime.runMutation("users:remove", {});
    } finally {
      AuthService.cleanupChance = chance;
    }
    const statements = [...asked].filter((sql) => /_auth_(codes|sessions)/.test(sql));
    for (const part of ["_auth_codes WHERE kind = ?", "MAX(expires)", "_auth_codes WHERE expires < ?", "_auth_sessions WHERE expires < ?"]) {
      expect(statements.some((sql) => sql.includes(part))).toBe(true);
    }
    for (const sql of statements) {
      const plan = (driver as SqliteDriver).writer.query(`EXPLAIN QUERY PLAN ${sql}`).all().map((r: any) => r.detail).join("; ");
      expect({ sql, scans: /SCAN _auth/.test(plan), plan }).toEqual({ sql, scans: false, plan });
    }
    runtime.stop();
    await driver.close();
  });
});

// Expired sessions, sign-in codes and attempts are deleted a few at a time and in the background, so
// that neither a sign-in nor anyone's write waits for all of them. Until then they are still there,
// and count as expired all the same.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emailCode, password } from "../src/auth";
import { AuthService, expired } from "../src/engine/auth";
import { SqliteDriver, type Driver, type Exec } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { authTables, defineSchema, mutation } from "../src/server";
import { DRIVERS, openRuntime, quiet, until } from "./helpers";

const HOUR = 3_600_000;
/** The most one statement may delete. */
const MOST = 100;
const TABLES = ["_auth_sessions", "_auth_codes", "_auth_attempts"] as const;

/** The code last sent to each address. */
const sent = new Map<string, string>();
const sendCode = ({ email, code }: { email: string; code: string }) => void sent.set(email, code);
const app = {
  schema: defineSchema({ ...authTables }),
  modules: { users: { add: mutation({ handler: (ctx: any) => ctx.db.insert("users", { email: "x@example.com" }) }) } },
  auth: { methods: [password({ sendCode }), emailCode({ sendCode })], deviceUrl: "/device" },
};

/** `n` rows in each table that expired (or whose hour was over) `ago` ms ago; a negative `ago` is still to come. */
const insert = (runtime: Runtime, name: string, n: number, ago: number) =>
  runtime.withWriter(async (tx) => {
    const at = Date.now() - ago;
    for (let i = 0; i < n; i += 100) {
      const ids = Array.from({ length: Math.min(100, n - i) }, (_, j) => `${name}-${i + j}`);
      const rows = (row: string) => ids.map(() => row).join(", ");
      await tx.run(`INSERT INTO _auth_sessions (id, token_hash, user_id, created, expires, last_used) VALUES ${rows("(?, ?, 'someone', 0, ?, 0)")}`, ids.flatMap((id) => [id, id, at]));
      await tx.run(`INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES ${rows("(?, 'some', '{}', ?)")}`, ids.flatMap((id) => [id, at]));
      await tx.run(`INSERT INTO _auth_attempts ("key", count, window_start) VALUES ${rows("(?, 5, ?)")}`, ids.flatMap((id) => [id, at - HOUR]));
    }
  });
/** How many rows of insert()'s are left in each table. */
const left = (runtime: Runtime, name: string) =>
  runtime.withReader(async (tx) => {
    const counts: number[] = [];
    for (const [table, key] of [["_auth_sessions", "id"], ["_auth_codes", "code_hash"], ["_auth_attempts", '"key"']]) {
      counts.push(Number((await tx.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key} LIKE ?`, [`${name}-%`]))!.n));
    }
    return counts;
  });
const none = async (runtime: Runtime, name: string) => (await left(runtime, name)).every((n) => n === 0);
const forget = (runtime: Runtime): Promise<number> => (runtime as any).scheduler.forget("expired sessions and codes", [expired()]);
const forgetting = (runtime: Runtime) => (runtime as any).scheduler.forgetting.size > 0;

type Statement = { write: number; sql: string; changes: number };
/** What this driver's writes run from now on. `each` runs after a statement of the clean-up, inside its write. */
function watch(driver: Driver, each: (seen: Statement[]) => void = () => {}): { all: Statement[]; deleted: Statement[]; writes: () => number; mostAtOnce: () => number } {
  const all: Statement[] = [];
  const deleted: Statement[] = [];
  let writes = 0;
  let running = 0;
  let mostAtOnce = 0;
  const write = driver.write.bind(driver);
  driver.write = ((fn: (tx: Exec) => Promise<unknown>, ...rest: any[]) => {
    const id = ++writes;
    return (write as any)(
      (tx: Exec) =>
        fn({
          ...tx,
          run: async (sql, params) => {
            mostAtOnce = Math.max(mostAtOnce, ++running);
            const result = await tx.run(sql, params).finally(() => running--);
            const statement = { write: id, sql, changes: result.changes };
            all.push(statement);
            if (/^DELETE FROM _auth_\w+ WHERE \S+ IN/.test(sql)) {
              deleted.push(statement);
              each(deleted);
            }
            return result;
          },
        }),
      ...rest,
    );
  }) as typeof driver.write;
  return { all, deleted, writes: () => writes, mostAtOnce: () => mostAtOnce };
}

for (const D of DRIVERS) {
  describe(`${D.name} > expired sessions, codes and attempts`, () => {
    let dir: string;
    let driver: Driver;
    let runtime: Runtime;
    const chance = AuthService.cleanupChance;
    beforeEach(async () => {
      AuthService.cleanupChance = 0;
      sent.clear();
      dir = mkdtempSync(join(tmpdir(), "onebase-expired-"));
      ({ driver, runtime } = await openRuntime(() => D.make(dir), app));
    });
    afterEach(async () => {
      AuthService.cleanupChance = chance;
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const auth = async (path: string, body: object, token?: string, r = runtime) => {
      const url = new URL(`http://localhost/api/auth/${path}`);
      const req = new Request(url, { method: "POST", body: JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const res = (await (path.startsWith("device/") ? r.device.handle(req, url) : r.auth!.handle(req, url, null, "10.0.0.1")))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    const byPassword = (flow: string, email: string, more: object = {}, r = runtime) => auth("signin", { provider: "password", params: { flow, email, password: "correct horse", ...more } }, undefined, r);
    const byCode = (flow: string, email: string, more: object = {}) => auth("signin", { provider: "email", params: { flow, email, ...more } });
    const set = (sql: string, params: unknown[]) => runtime.withWriter((tx) => tx.run(sql, params));

    test("go a few at a time, and no others with them", async () => {
      await insert(runtime, "old", 5 * MOST + 7, 1000);
      await insert(runtime, "live", 30, -HOUR / 2);
      const { deleted, writes, mostAtOnce } = watch(driver);
      expect(await forget(runtime)).toBe(3 * (5 * MOST + 7));
      expect(mostAtOnce()).toBe(1); // after a deadlock MySQL would run the others outside of the transaction
      expect(Math.max(...deleted.map((d) => d.changes))).toBe(MOST);
      expect(writes()).toBe(6);
      expect(await left(runtime, "old")).toEqual([0, 0, 0]);
      expect(await left(runtime, "live")).toEqual([30, 30, 30]);
    });

    test("a table with none left isn't asked again", async () => {
      await insert(runtime, "old", MOST - 1, 1000);
      await set("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES ('old-a', 'some', '{}', 1), ('old-b', 'some', '{}', 1)", []);
      const { deleted } = watch(driver);
      await forget(runtime);
      expect(TABLES.map((table) => deleted.filter((d) => d.sql.startsWith(`DELETE FROM ${table} `)).length)).toEqual([1, 2, 1]);
    });

    test("nothing to delete is one look, however many there are that haven't expired", async () => {
      await insert(runtime, "live", 3 * MOST, -HOUR / 2);
      const { deleted, writes } = watch(driver);
      expect(await forget(runtime)).toBe(0);
      expect({ writes: writes(), statements: deleted.length }).toEqual({ writes: 1, statements: 3 });
      await Bun.sleep(50);
      expect(writes()).toBe(1);
    });

    test("don't hold up the sign-in that finds them, or a write", async () => {
      await byPassword("signUp", "ada@example.com");
      await insert(runtime, "old", 15 * MOST, 1000);
      const { all, deleted } = watch(driver);
      AuthService.cleanupChance = 1;
      expect((await byPassword("signIn", "ada@example.com")).status).toBe(200);
      AuthService.cleanupChance = 0;
      await until(() => !forgetting(runtime), 20_000);
      expect(await none(runtime, "old")).toBe(true);
      expect(Math.max(...deleted.map((d) => d.changes))).toBe(MOST);
      // Deleting has transactions of its own: nothing the sign-in writes is in one of them.
      const own = new Set(deleted.map((d) => d.write));
      expect(all.filter((s) => own.has(s.write) && !deleted.includes(s))).toEqual([]);

      await insert(runtime, "old", 15 * MOST, 1000);
      deleted.length = 0;
      runtime.forgetExpired();
      await runtime.runMutation("users:add", {});
      expect(deleted.length).toBeLessThan(3 * 10);
      await until(() => !forgetting(runtime), 20_000);
      expect(await none(runtime, "old")).toBe(true);
    });

    test("one clean-up at a time, however many sign-ins ask for it", async () => {
      await insert(runtime, "old", 3 * MOST, 1000);
      const { deleted } = watch(driver);
      for (let i = 0; i < 10; i++) runtime.forgetExpired();
      await until(() => !forgetting(runtime), 20_000);
      expect(deleted.filter((d) => d.sql.startsWith("DELETE FROM _auth_sessions"))).toHaveLength(4);
      expect(await left(runtime, "old")).toEqual([0, 0, 0]);
    });

    for (const how of ["drain", "stop"] as const) {
      test(`${how}() ends it at once, and after the next start it goes on`, async () => {
        await insert(runtime, "old", 6 * MOST, 1000);
        watch(driver, (seen) => {
          if (seen.length === 6) void (how === "drain" ? runtime.drain(0) : runtime.stop());
        });
        expect(await forget(runtime)).toBe(3 * 2 * MOST);
        await driver.close();
        driver = D.make(dir);
        runtime = new Runtime({ driver, log: quiet, ...app });
        await runtime.init();
        expect(await left(runtime, "old")).toEqual([4 * MOST, 4 * MOST, 4 * MOST]);
        AuthService.cleanupChance = 1;
        await byPassword("signUp", "ada@example.com");
        await until(() => none(runtime, "old"), 20_000);
      });
    }

    test("a failed write leaves them for the next time, and the sign-in works", async () => {
      await byPassword("signUp", "ada@example.com");
      await insert(runtime, "old", 2 * MOST, 1000);
      const warned: string[] = [];
      runtime.log.warn = (m) => void warned.push(m);
      const write = driver.write.bind(driver);
      driver.write = ((fn: any, ...rest: any[]) => (write as any)((tx: Exec) => fn({ ...tx, run: (sql: string, params?: unknown[]) => (/ IN \(SELECT/.test(sql) ? Promise.reject(new Error("the disk is full")) : tx.run(sql, params)) }), ...rest)) as typeof driver.write;
      AuthService.cleanupChance = 1;
      expect((await byPassword("signIn", "ada@example.com")).status).toBe(200);
      await until(() => !forgetting(runtime));
      expect(warned[0]).toContain("the disk is full");
      expect(await left(runtime, "old")).toEqual([2 * MOST, 2 * MOST, 2 * MOST]);
      driver.write = write as typeof driver.write;
      await byPassword("signIn", "ada@example.com");
      await until(() => none(runtime, "old"), 20_000);
      runtime.log.warn = quiet.warn;
    });

    // Nothing below deletes anything that expired: each of these finds the row, and has to see that its time is over.

    test("a session that expired but is still there signs nobody in", async () => {
      const { token } = (await byPassword("signUp", "ada@example.com")).body;
      expect(await runtime.identify(token)).toMatchObject({ email: "ada@example.com" });
      await set("UPDATE _auth_sessions SET expires = ?, last_used = 0", [Date.now() - 1]);
      for (let i = 0; i < 2; i++) await expect(runtime.identify(token)).rejects.toThrow("Your session has expired"); // nor does asking extend it
      expect((await auth("signout", {}, token)).status).toBe(200);
      expect(await runtime.withReader((tx) => tx.all("SELECT id FROM _auth_sessions"))).toEqual([]);
    });

    test("a code that expired but is still there doesn't work, and the next one does", async () => {
      const email = "ada@example.com";
      const user = (await byPassword("signUp", email)).body;
      const expire = () => set("UPDATE _auth_codes SET expires = ?", [Date.now() - 1]);
      const code = () => sent.get(email)!;

      const reset = () => byPassword("reset-verification", email, { code: code(), newPassword: "another horse" });
      await byPassword("reset", email);
      await until(() => sent.has(email));
      await expire();
      expect((await reset()).status).toBe(401);
      sent.clear();
      await byPassword("reset", email);
      await until(() => sent.has(email));
      expect((await reset()).status).toBe(200);

      for (const withChallenge of [true, false]) {
        const verify = (challenge: string) => byCode("verify", email, { code: code(), ...(withChallenge ? { challenge } : {}) });
        const old = (await byCode("start", email)).body.challenge;
        await expire();
        expect((await verify(old)).status).toBe(401);
        const next = (await byCode("start", email)).body.challenge;
        expect((await verify(next)).status).toBe(200);
      }

      const change = "new@example.com";
      await runtime.auth!.sendEmailChangeCode(user.userId, change);
      await expire();
      await expect(runtime.auth!.changeEmail(user.userId, change, sent.get(change))).rejects.toThrow("wrong or has expired");
      await runtime.auth!.sendEmailChangeCode(user.userId, change);
      await runtime.auth!.changeEmail(user.userId, change, sent.get(change));
    });

    test("a device's code that expired but is still there can't be approved or used", async () => {
      const { token } = (await byPassword("signUp", "ada@example.com")).body;
      for (const approvedFirst of [false, true]) {
        const { deviceCode, userCode } = (await auth("device/start", {})).body;
        const approve = () => auth("device/approve", { code: userCode, approve: true }, token);
        if (approvedFirst) expect((await approve()).status).toBe(200);
        await set("UPDATE _auth_codes SET expires = ? WHERE kind LIKE 'device%'", [Date.now() - 1]);
        if (!approvedFirst) expect((await approve()).status).toBe(404);
        expect((await auth("device/poll", { deviceCode })).body).toEqual({ status: "expired" });
      }
    });

    /** How many wrong passwords for this address are answered until there have been too many. */
    const guesses = async (email: string, r = runtime) => {
      for (let n = 0; ; n++) {
        const { status } = await byPassword("signIn", email, { password: "wrong horse" }, r);
        if (status === 429) return n;
        expect(status).toBe(401);
      }
    };

    test("wrong passwords are limited as before while old attempts are deleted, and an hour later", async () => {
      const email = "ada@example.com";
      await byPassword("signUp", email);
      expect(await guesses(email)).toBe(10);
      await insert(runtime, "old", 10 * MOST, 1000);
      runtime.forgetExpired();
      expect(await guesses(email)).toBe(0);
      expect(await guesses("other@example.com")).toBe(10);
      await until(() => none(runtime, "old"), 20_000);
      expect(await guesses(email)).toBe(0);
      // The hour is over: the count starts again, whether the old one is still there or not.
      for (const deleted of [false, true]) {
        await set("UPDATE _auth_attempts SET window_start = ?", [Date.now() - HOUR - 1]);
        if (deleted) await forget(runtime);
        expect(await guesses(email)).toBe(10);
      }
      // Not over yet: neither forgotten nor counted anew.
      await set("UPDATE _auth_attempts SET window_start = ?", [Date.now() - HOUR + 30_000]);
      await forget(runtime);
      expect(await guesses(email)).toBe(0);
    }, 60_000);

    test.if(D.name !== "sqlite")("several servers at once: each row goes once, and no attempt is lost", async () => {
      await insert(runtime, "old", 6 * MOST, 1000);
      await insert(runtime, "live", 10, -HOUR / 2);
      const others = [D.make(dir), D.make(dir)];
      const runtimes = [runtime];
      try {
        for (const d of others) {
          const r = new Runtime({ driver: d, log: quiet, ...app });
          await r.init();
          runtimes.push(r);
        }
        let deleted = 0;
        // As clean-ups do that sign-ins start again and again: one that had to give up is no harm.
        const clean = Promise.all(
          runtimes.map(async (r) => {
            while (!(await none(r, "old"))) {
              const n = await forget(r);
              deleted += n;
            }
          }),
        );
        const answers = await Promise.all(runtimes.flatMap((r) => Array.from({ length: 6 }, () => byPassword("signIn", "ada@example.com", { password: "wrong horse" }, r))));
        expect(answers.filter((a) => a.status === 401)).toHaveLength(10);
        expect(answers.filter((a) => a.status === 429)).toHaveLength(8);
        await clean;
        expect(deleted).toBe(3 * 6 * MOST);
        expect(await left(runtime, "live")).toEqual([10, 10, 10]);
      } finally {
        for (const r of runtimes.slice(1)) r.stop();
        for (const d of others) await d.close();
      }
    }, 60_000);
  });
}

test("SQLite finds them in an index, with statistics and without", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-expired-"));
  let { driver, runtime } = await openRuntime(() => new SqliteDriver(`${dir}/db.sqlite`), app);
  try {
    await insert(runtime, "live", 3000, -HOUR / 2);
    for (const reopened of [false, true]) {
      if (reopened) {
        await driver.close();
        driver = new SqliteDriver(`${dir}/db.sqlite`); // it reads the table's statistics as it opens
      }
      for (const { sql, params } of expired()) {
        const plan = (await driver.read((tx) => driver.explain!(tx, sql, [...params, MOST]))).join("\n");
        expect(plan).toMatch(/SEARCH _auth_\w+ USING (COVERING )?INDEX _auth_(sessions_expires|codes_expires|attempts_window) \(\w+<\?\)/);
        expect(plan).not.toContain("SCAN _auth");
        expect(plan).not.toContain("TEMP B-TREE");
      }
    }
  } finally {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

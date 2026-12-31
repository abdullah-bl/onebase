import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "../src/components";
import { presence } from "../src/components/presence";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { SubscriptionManager } from "../src/engine/sync";
import { DRIVERS, openRuntime } from "./helpers";

const components = defineComponents({ here: presence({ heartbeatInterval: 10_000, heartbeatTimer: 500 }) });

const schema = defineSchema({ unused: defineTable({ n: v.number() }) });

const modules = {
  admin: {
    heartbeat: mutation({
      args: { room: v.string(), user: v.string(), sessionId: v.string(), interval: v.optional(v.number()) },
      handler: (ctx: any, args) => ctx.components.here.heartbeat(args),
    }),
    disconnect: mutation({ args: { sessionId: v.string() }, handler: (ctx: any, { sessionId }) => ctx.components.here.disconnect({ sessionId }) }),
    list: query({ args: { room: v.string() }, handler: (ctx: any, { room }) => ctx.components.here.list({ room }) }),
  },
};

for (const D of DRIVERS) describe(`${D.name}: presence`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-presence-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, components: components as any }));
    await runtime.startScheduler();
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const list = async (room: string) => (await runtime.runQuery("admin:list", { room })).value as any[];
  const until = async (check: () => Promise<boolean>, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
    throw new Error("timed out waiting");
  };

  /** Runs one of the component's own functions, as the scheduler would. */
  const own = (fn: string, args: Record<string, unknown> = {}) => runtime.call(`components/here:${fn}`, args, { allowInternal: true, source: "dashboard" });
  const stored = (table: "presence" | "beats", sessionId: string) =>
    runtime.adminRead((db) => db.query(`here.${table}`).filter((q: any) => q.eq(q.field("sessionId"), sessionId)).unique()) as Promise<any>;
  const change = (table: "presence" | "beats", sessionId: string, fields: Record<string, unknown>) =>
    runtime.adminWrite(async (db) => {
      const doc = await db.query(`here.${table}`).filter((q: any) => q.eq(q.field("sessionId"), sessionId)).unique();
      await db.patch(doc!._id, fields);
    });
  const pendingChecks = () => runtime.adminRead((_db, tx) => tx.all("SELECT id FROM _scheduled WHERE state = 'pending' AND fn = 'components/here:checkSession'"));

  test("a heartbeat shows the session online, and disconnect marks it offline", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
    const [entry] = await list("lobby");
    expect(entry).toMatchObject({ user: "ada", online: true });
    expect(entry.id).toEqual(expect.any(String));
    expect(entry).not.toHaveProperty("sessionId");
    expect(await runtime.runMutation("admin:disconnect", { sessionId: "s1" })).toBe(true);
    expect((await list("lobby"))[0]!.online).toBe(false);
    expect(await runtime.runMutation("admin:disconnect", { sessionId: "s1" })).toBe(false);
  });

  test("rooms are independent", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "a", user: "ada", sessionId: "s1" });
    await runtime.runMutation("admin:heartbeat", { room: "b", user: "bob", sessionId: "s2" });
    expect((await list("a")).map((e) => e.user)).toEqual(["ada"]);
    expect((await list("b")).map((e) => e.user)).toEqual(["bob"]);
  });

  test("the scheduled check marks a quiet session offline", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
    // 20s of silence: past the 10s window (plus 500ms grace).
    const { checkAt: at } = await stored("presence", "s1");
    const heard = Date.now() - 20_000;
    await change("presence", "s1", { lastActive: heard - 30_000 });
    await change("beats", "s1", { at: heard });
    // A check that isn't the live one leaves the session alone.
    await own("checkSession", { sessionId: "s1", at: at - 1 });
    expect((await list("lobby"))[0]!.online).toBe(true);
    await own("checkSession", { sessionId: "s1", at });
    // Offline, it shows its last heartbeat, however long ago the row was brought up to date.
    expect((await list("lobby"))[0]!).toMatchObject({ online: false, lastActive: heard });
    expect(await stored("beats", "s1")).toBeNull();
  });

  test("a session keeps one check however many heartbeats it sends", async () => {
    const pendingJobs = async () => (await runtime.adminRead((_db, tx) => tx.all("SELECT id FROM _scheduled WHERE state = 'pending'"))).length;
    // Past the 1.5s window, so checks fire and re-arm while the heartbeats keep coming.
    for (const end = Date.now() + 4_000; Date.now() < end; await Bun.sleep(100)) {
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1", interval: 1000 });
    }
    expect((await list("lobby"))[0]!.online).toBe(true);
    expect(await pendingJobs()).toBe(1);
    // It still goes offline once they stop.
    await until(async () => (await list("lobby"))[0]!.online === false);
    expect(await pendingJobs()).toBe(0);
  }, 15_000);

  test("a fresh session survives its check and goes offline once heartbeats stop", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1", interval: 1000 });
    // The check is scheduled at ~1.5s; 500ms in, the session is still fresh.
    await Bun.sleep(500);
    expect((await list("lobby"))[0]!.online).toBe(true);
    // No further heartbeats: the chained checks take it offline (10s window + grace + scheduling slack).
    await until(async () => (await list("lobby"))[0]!.online === false, 15_000);
  });

  test("a client can't ask for an interval past the limit", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1", interval: 1e12 });
    let interval = 0;
    await runtime.adminWrite(async (db) => {
      const row = await db.query("here.presence").withIndex("by_session", (q: any) => q.eq("sessionId", "s1")).unique();
      interval = row!.interval as number;
    });
    expect(interval).toBe(5 * 60_000);
  });

  test("sessions offline past the retention window are forgotten", async () => {
    for (const sessionId of ["old", "recent", "live"]) await runtime.runMutation("admin:heartbeat", { room: "lobby", user: sessionId, sessionId });
    await runtime.runMutation("admin:disconnect", { sessionId: "old" });
    await runtime.runMutation("admin:disconnect", { sessionId: "recent" });
    await runtime.adminWrite(async (db) => {
      const row = await db.query("here.presence").withIndex("by_session", (q: any) => q.eq("sessionId", "old")).unique();
      await db.patch(row!._id, { disconnectedAt: Date.now() - 2 * 3_600_000 });
    });
    await runtime.runMutation("components/here:prune", {}, { allowInternal: true, source: "dashboard" });
    expect((await list("lobby")).map((e) => e.user).sort()).toEqual(["live", "recent"]);
  });

  test("heartbeats that change nothing re-run no live list; a refresh does, once for the whole room", async () => {
    const people = Array.from({ length: 20 }, (_, i) => ({ room: "lobby", user: `u${i}`, sessionId: `s${i}` }));
    for (const p of people) await runtime.runMutation("admin:heartbeat", p);
    const sync = new SubscriptionManager(runtime);
    let sent = 0;
    const unsubscribe = sync.subscribe("admin:list", { room: "lobby" }, null, () => void sent++);
    await Bun.sleep(100);
    const before = { sent, runs: sync.counts.runs };
    const written: string[] = [];
    runtime.onCommit(async (event) => void written.push(...(event.writes ?? []).map((w) => w.table)));

    await Bun.sleep(5);
    for (let round = 0; round < 3; round++) for (const p of people) await runtime.runMutation("admin:heartbeat", p);
    await Bun.sleep(100);
    // One small document per heartbeat, which no list reads.
    expect(written).toEqual(Array(60).fill("here.beats"));
    expect({ sent, runs: sync.counts.runs }).toEqual(before);

    await own("refresh");
    await until(async () => sent > before.sent);
    await Bun.sleep(100);
    expect(sent).toBe(before.sent + 1);
    for (const e of await list("lobby")) expect(e.lastActive).toBe((await stored("beats", `s${e.user.slice(1)}`)).at);
    // Nobody was heard from since: nothing to send.
    await own("refresh");
    await Bun.sleep(100);
    expect(sent).toBe(before.sent + 1);
    unsubscribe();
  });

  test("a heartbeat reads its beat by id, so on Postgres it doesn't conflict with those of sessions that joined just before or after", async () => {
    const beat = () => runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
    await beat();
    const read: string[] = [];
    const write = driver.write.bind(driver);
    driver.write = (fn, ...rest) =>
      write((tx) => fn({ ...tx, all: (sql, params, choose) => (read.push(sql), tx.all(sql, params, choose)), get: (sql, params) => (read.push(sql), tx.get(sql, params)) }), ...rest);
    await beat();
    expect(read.length).toBeGreaterThan(0);
    expect(read.filter((sql) => /\bct *(>|<)/.test(sql))).toEqual([]);

    // The id it knows is of a beat that's gone, or that isn't the row's: there's a new one then, with a check.
    await runtime.adminWrite(async (db) => db.delete((await db.query("here.beats").first())!._id));
    await beat();
    expect((await stored("presence", "s1")).checkAt).toBe(Math.floor((await stored("beats", "s1"))._creationTime));
    expect(await pendingChecks()).toHaveLength(2); // the first one's does nothing
  });

  test("a refresh reaches every session, however many there are", async () => {
    const behind = Date.now() - 50_000;
    await runtime.adminWrite(async (db) => {
      for (let i = 0; i < 620; i++) {
        const session = { sessionId: `s${i}`, room: `r${i % 7}`, interval: 300_000 };
        const beat = await db.get(await db.insert("here.beats", { ...session, at: behind + 40_000, checkDue: Date.now() + 300_000 }));
        await db.insert("here.presence", { ...session, user: `u${i}`, online: true, lastActive: behind, checkAt: Math.floor(beat!._creationTime) });
      }
    });
    await own("refresh");
    await until(async () => (await Promise.all([0, 1, 2, 3, 4, 5, 6].map((r) => list(`r${r}`)))).flat().filter((e) => e.lastActive === behind + 40_000).length === 620, 20_000);
  }, 40_000);

  test("a refresh that can't write a page tries it in halves", async () => {
    for (let i = 0; i < 5; i++) await runtime.runMutation("admin:heartbeat", { room: "lobby", user: `u${i}`, sessionId: `s${i}` });
    await Bun.sleep(5);
    for (let i = 0; i < 5; i++) await runtime.runMutation("admin:heartbeat", { room: "lobby", user: `u${i}`, sessionId: `s${i}` });
    const write = driver.write.bind(driver);
    driver.write = (fn, ...rest) =>
      write((tx) => {
        let updates = 0;
        return fn({ ...tx, run: async (sql, params) => {
          if (sql.startsWith("UPDATE documents") && ++updates > 1) throw new Error("conflict");
          return tx.run(sql, params);
        } });
      }, ...rest);
    await own("refresh");
    for (const e of await list("lobby")) expect(e.lastActive).toBe((await stored("beats", `s${e.user.slice(1)}`)).at);
  });

  test("disconnect keeps the last heartbeat's time, and coming back keeps the one check", async () => {
    for (let i = 0; i < 4; i++) {
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
      const { at } = await stored("beats", "s1");
      await runtime.runMutation("admin:disconnect", { sessionId: "s1" });
      expect((await list("lobby"))[0]!).toMatchObject({ online: false, lastActive: at });
    }
    expect(await pendingChecks()).toHaveLength(1);
    // The check that finds it gone forgets its beat.
    await change("beats", "s1", { at: Date.now() - 20_000 });
    await own("checkSession", { sessionId: "s1", at: (await stored("presence", "s1")).checkAt });
    expect(await stored("beats", "s1")).toBeNull();
    expect((await stored("presence", "s1")).checkAt).toBeUndefined();
  });

  test("a session that heartbeats another room moves there, and a user's tabs are separate", async () => {
    for (const sessionId of ["tab1", "tab2"]) await runtime.runMutation("admin:heartbeat", { room: "a", user: "ada", sessionId });
    await runtime.runMutation("admin:heartbeat", { room: "b", user: "ada", sessionId: "tab2" });
    expect([(await list("a")).length, (await list("b")).length]).toEqual([1, 1]);
    await runtime.runMutation("admin:disconnect", { sessionId: "tab1" });
    expect([(await list("a"))[0]!.online, (await list("b"))[0]!.online]).toEqual([false, true]);
    expect(await pendingChecks()).toHaveLength(2);
  });

  test("a row deleted by hand comes back with the next heartbeat, and its beat is forgotten if there's none", async () => {
    for (const sessionId of ["back", "gone"]) {
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: sessionId, sessionId });
      await runtime.adminWrite(async (db) => db.delete((await db.query("here.presence").withIndex("by_session", (q: any) => q.eq("sessionId", sessionId)).unique())!._id));
      await change("beats", sessionId, { checkDue: Date.now() - 1 });
    }
    await Bun.sleep(2); // beats are told apart by the millisecond they were made in
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "back", sessionId: "back" });
    await own("refresh");
    expect((await list("lobby")).map((e) => e.user)).toEqual(["back"]);
    expect(await stored("beats", "gone")).toBeNull();
    expect(Math.floor((await stored("beats", "back"))._creationTime)).toBe((await stored("presence", "back")).checkAt);
  });

  // Before `beats`, the listed row had the last heartbeat and when the check is due.
  describe("sessions stored by an older onebase", () => {
    const old = async (sessionId: string, fields: Record<string, unknown>) => {
      const row = { room: "lobby", user: sessionId, sessionId, online: true, lastActive: Date.now(), interval: 10_000, ...fields };
      await runtime.adminWrite((db) => db.insert("here.presence", row));
      return row as typeof row & { checkAt: number };
    };
    const online = async () => Object.fromEntries((await list("lobby")).map((e) => [e.user, e.online]));

    test("their pending checks still take them offline, or wait for them", async () => {
      const now = Date.now();
      const silent = await old("silent", { lastActive: now - 20_000, checkAt: now - 9_500 });
      const fresh = await old("fresh", { lastActive: now - 2_000, checkAt: now - 1 });
      const left = await old("left", { online: false, disconnectedAt: now - 1_000, checkAt: now - 1 });
      for (const row of [silent, fresh, left]) await own("checkSession", { sessionId: row.sessionId, at: row.checkAt });
      expect(await online()).toEqual({ silent: false, fresh: true, left: false });
      expect((await list("lobby")).find((e) => e.user === "silent").lastActive).toBe(silent.lastActive);
      // Only the fresh one is checked again.
      expect(await pendingChecks()).toHaveLength(1);
    });

    test("a heartbeat starts a check of its own, and the pending one then does nothing", async () => {
      const row = await old("ada", { lastActive: Date.now() - 20_000, checkAt: Date.now() - 1 });
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "ada" });
      await own("checkSession", { sessionId: "ada", at: row.checkAt });
      expect(await online()).toEqual({ ada: true });
      expect(await pendingChecks()).toHaveLength(1);
    });

    test("going back to it and forward again leaves nobody online for ever", async () => {
      await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "ada" });
      const now = Date.now();
      // The older onebase started a check of its own and heard from the session last.
      await change("beats", "ada", { at: now - 90_000, checkDue: now - 80_000 });
      await change("presence", "ada", { lastActive: now - 3_000, checkAt: now + 7_500 });
      await own("checkSession", { sessionId: "ada", at: now + 7_500 });
      expect(await online()).toEqual({ ada: true });
      await change("presence", "ada", { lastActive: now - 20_000 });
      await own("checkSession", { sessionId: "ada", at: now + 7_500 });
      expect(await online()).toEqual({ ada: false });
      expect((await list("lobby"))[0]!.lastActive).toBe(now - 20_000);
    });
  });

  test("reconnecting flips a session back online", async () => {
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
    await runtime.runMutation("admin:disconnect", { sessionId: "s1" });
    await runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
    expect((await list("lobby"))[0]!.online).toBe(true);
  });
});

// Mounted as the docs show for browser clients: exposed, with auth. The user is the caller.
const exposed = defineComponents({ here: presence({ auth: true, expose: ["heartbeat", "list"] }) });

for (const D of DRIVERS) describe(`${D.name}: presence exposed with auth`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  const ada = { subject: "user_ada", tokenIdentifier: "onebase|user_ada" };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-presence-auth-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules: {}, components: exposed as any }));
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const heartbeat = (args: Record<string, unknown>, identity?: typeof ada) =>
    runtime.runMutation("components/here:heartbeat", { room: "doc1", sessionId: "s1", ...args }, identity ? { identity } : {});
  const list = async () => (await runtime.runQuery("components/here:list", { room: "doc1" })).value as any[];

  test("the user is the caller's identity", async () => {
    await heartbeat({}, ada);
    expect((await list()).map((e) => e.user)).toEqual(["user_ada"]);
    // Passing your own id is fine.
    await heartbeat({ user: "user_ada" }, ada);
    expect((await list()).map((e) => e.user)).toEqual(["user_ada"]);
  });

  test("a client can't appear as someone else", async () => {
    await expect(heartbeat({ user: "user_bob" }, ada)).rejects.toThrow("must be the signed-in user");
    // Nor, signed out, as anyone at all.
    await expect(heartbeat({ user: "user_bob" })).rejects.toThrow("sign in first");
    await expect(heartbeat({})).rejects.toThrow("sign in first");
    expect(await list()).toEqual([]);
  });
});

test("without auth, heartbeat needs the user from the app", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-presence-noauth-"));
  const { driver, runtime } = await openRuntime(() => DRIVERS[0]!.make(dir), { schema, modules, components: components as any });
  try {
    await expect(runtime.runMutation("admin:heartbeat", { room: "lobby", sessionId: "s1" } as any)).rejects.toThrow();
    await expect(runtime.runMutation("components/here:heartbeat", { room: "lobby", sessionId: "s1" }, { allowInternal: true, source: "dashboard" })).rejects.toThrow(
      "pass `user`",
    );
  } finally {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with exactLastActive, every heartbeat updates the list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-presence-"));
  const exact = defineComponents({ here: presence({ exactLastActive: true }) });
  const { driver, runtime } = await openRuntime(() => DRIVERS[0]!.make(dir), { schema, modules, components: exact as any });
  const beat = () => runtime.runMutation("admin:heartbeat", { room: "lobby", user: "ada", sessionId: "s1" });
  const seen = async () => ((await runtime.runQuery("admin:list", { room: "lobby" })).value as any[])[0]!.lastActive as number;
  await beat();
  for (let last = await seen(), i = 0; i < 3; i++) {
    await Bun.sleep(5);
    await beat();
    expect(await seen()).toBeGreaterThan(last);
    last = await seen();
  }
  runtime.stop();
  await driver.close();
  rmSync(dir, { recursive: true, force: true });
});

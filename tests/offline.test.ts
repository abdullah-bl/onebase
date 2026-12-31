// Offline support: query results cached across sessions, mutations queued while the server is
// unreachable and sent (in order) once it is, and the cache never crossing users.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient, type AuthStorage } from "../src/client/index";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const modules = {
  notes: {
    list: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n: any) => ({ text: n.text })) }),
    add: mutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("notes", { text }) }),
  },
  echo: { n: query({ args: { n: v.number() }, handler: (_ctx, { n }) => n }) },
};

/** In-memory stand-in for localStorage, shared between "sessions" to survive a reload. */
function memoryStorage(): AuthStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const entries = (storage: ReturnType<typeof memoryStorage>, key: string) =>
  Object.keys((JSON.parse(storage.data.get(key) ?? "{}") as { entries?: object }).entries ?? {});

/** Storage that lists its keys, like localStorage, with a limit in characters, and a note of everything written to it. */
function pageStorage(limit = Infinity) {
  const data = new Map<string, string>();
  const writes: { key: string; size: number }[] = [];
  return {
    data,
    writes,
    limit,
    /** Runs after every change: the page could be gone by the next one. */
    changed: () => {},
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem(k: string, v: string) {
      let size = k.length + v.length;
      for (const [other, text] of data) if (other !== k) size += other.length + text.length;
      if (size > this.limit) throw new Error("QuotaExceededError");
      data.set(k, v);
      writes.push({ key: k, size: v.length });
      this.changed();
    },
    removeItem(k: string) {
      data.delete(k);
      this.changed();
    },
  };
}

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(25);
  expect(ready()).toBe(true);
};

describe("offline support", () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let url: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "onebase-offline-"));
    app = await startApp({ schema: null, modules: modules as any, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    url = `http://127.0.0.1:${app.server.port}`;
  });
  afterAll(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("the newest results are cached, and hydrate the next session before the server answers", async () => {
    const storage = memoryStorage();
    const first = new OnebaseClient(url, { offline: { storage } });
    await first.mutation("notes:add", { text: "cached" } as any);
    await first.mutation("notes:add", { text: "also cached" } as any);
    const seen: string[][] = [];
    first.onUpdate("notes:list", {}, (v) => seen.push(v.map((n: any) => n.text)));
    for (let i = 0; i < 100 && seen.length === 0; i++) await Bun.sleep(50);
    expect(seen.at(-1)).toEqual(["cached", "also cached"]);
    first.close(); // flushes the cache

    // Data changes while this "reload" is offline; the cache is what the new session sees first.
    const writer = new OnebaseClient(url);
    await writer.mutation("notes:add", { text: "fresh" } as any);
    writer.close();

    const seen2: string[][] = [];
    const second = new OnebaseClient(url, { offline: { storage } });
    second.onUpdate("notes:list", {}, (v) => seen2.push(v.map((n: any) => n.text)));
    for (let i = 0; i < 100 && seen2.length < 2; i++) await Bun.sleep(50);
    expect(seen2[0]).toEqual(["cached", "also cached"]); // from the cache, before the network
    expect(seen2.at(-1)).toEqual(["cached", "also cached", "fresh"]); // then live
    second.close();
  });

  test("only the newest maxCachedQueries results are kept", async () => {
    const storage = memoryStorage();
    const client = new OnebaseClient(url, { offline: { storage, maxCachedQueries: 3 } });
    for (const n of [1, 2, 3, 4, 5]) {
      const seen: number[] = [];
      client.onUpdate("echo:n", { n }, (v) => seen.push(v));
      for (let i = 0; i < 100 && seen.length === 0; i++) await Bun.sleep(50);
      expect(seen.at(-1)).toBe(n);
    }
    client.close();
    const keys = entries(storage, `onebase:cache:${url}`);
    expect(keys).toHaveLength(3);
    expect(keys.some((k) => k.includes('"n":1'))).toBe(false); // the oldest fell out
    expect(keys.some((k) => k.includes('"n":5'))).toBe(true);
  });

  test("mutations made while disconnected are queued, replayed in order, and never cross users' caches", async () => {
    // A port nothing is listening on yet: the client queues, the "server appears" later.
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {} } });
    const port = holder.port;
    holder.stop();

    const storage = memoryStorage();
    const offline = new OnebaseClient(`http://127.0.0.1:${port}`, { offline: { storage } });
    await Bun.sleep(200); // clearly in its retry loop, not connected
    void offline.mutation("notes:add", { text: "queued-1" } as any).catch(() => {});
    void offline.mutation("notes:add", { text: "queued-2" } as any).catch(() => {});
    expect(offline.queuedMutations).toBe(2);
    offline.close(); // the page goes away; the queue lives in storage

    const dir = mkdtempSync(join(tmpdir(), "onebase-offline-late-"));
    const late = await startApp({ schema: null, modules: modules as any, dataDir: dir, port, hostname: "127.0.0.1", dev: false, quiet: true });
    try {
      const reloaded = new OnebaseClient(`http://127.0.0.1:${port}`, { offline: { storage } });
      for (let i = 0; i < 100 && reloaded.queuedMutations > 0; i++) await Bun.sleep(50);
      expect(reloaded.queuedMutations).toBe(0); // drained
      const texts = ((await reloaded.query("notes:list", {})) as any[]).map((n) => n.text);
      expect(texts).toEqual(["queued-1", "queued-2"]); // in the order they were made
      reloaded.close();
    } finally {
      await late.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("offline cache is held back until the server confirms who is asking", () => {
  const whoami = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
  const who = {
    auth: { who: query({ args: {}, handler: whoami }) },
    notes: {
      add: mutation({ args: { text: v.string() }, handler: async (ctx: any, { text }) => ctx.db.insert("notes", { text, by: await whoami(ctx) }) }),
      list: query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("notes").collect()).map((n: any) => `${n.by}:${n.text}`) }),
    },
  };
  const authenticate = (token: string) => ({ subject: token, tokenIdentifier: `test|${token}` });
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let url: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "onebase-offline-auth-"));
    app = await startApp({
      schema: null,
      modules: who as any,
      authenticate,
      dataDir,
      port: 0,
      hostname: "127.0.0.1",
      dev: false,
      quiet: true,
    });
    url = `http://127.0.0.1:${app.server.port}`;
  });
  afterAll(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a cached result waits for the same user; another user never sees it", async () => {
    const storage = memoryStorage();
    const alice = new OnebaseClient(url, { offline: { storage } });
    alice.setAuth(() => "alice");
    const seenA: (string | null)[] = [];
    alice.onUpdate("auth:who", {}, (v) => seenA.push(v));
    for (let i = 0; i < 100 && !seenA.includes("alice"); i++) await Bun.sleep(50);
    expect(seenA.at(-1)).toBe("alice");
    alice.close(); // the cache is written under alice

    // The same user, next session: the cached answer shows once the server confirms the token.
    const aliceAgain = new OnebaseClient(url, { offline: { storage } });
    aliceAgain.setAuth(() => "alice");
    const seenAgain: (string | null)[] = [];
    aliceAgain.onUpdate("auth:who", {}, (v) => seenAgain.push(v));
    for (let i = 0; i < 100 && seenAgain.length === 0; i++) await Bun.sleep(50);
    expect(seenAgain[0]).toBe("alice");
    aliceAgain.close();

    // A different user on the same storage: alice's cached answer never reaches them.
    const bob = new OnebaseClient(url, { offline: { storage } });
    bob.setAuth(() => "bob");
    const seenB: (string | null)[] = [];
    bob.onUpdate("auth:who", {}, (v) => seenB.push(v));
    for (let i = 0; i < 100 && seenB.length === 0; i++) await Bun.sleep(50);
    expect(seenB[0]).toBe("bob");
    expect(seenB).not.toContain("alice");
    bob.close();
  });

  test("a signed-out client never sees the cache of the user who was signed in", async () => {
    const storage = memoryStorage();
    const alice = new OnebaseClient(url, { offline: { storage }, authStorage: null });
    alice.setAuth(() => "alice");
    const seenA: (string | null)[] = [];
    alice.onUpdate("auth:who", {}, (v) => seenA.push(v));
    for (let i = 0; i < 100 && !seenA.includes("alice"); i++) await Bun.sleep(50);
    alice.close(); // the cache is written under alice

    const anonymous = new OnebaseClient(url, { offline: { storage }, authStorage: null });
    const seen: (string | null)[] = [];
    anonymous.onUpdate("auth:who", {}, (v) => seen.push(v));
    for (let i = 0; i < 100 && seen.length === 0; i++) await Bun.sleep(50);
    expect(seen[0]).toBeNull(); // the live, signed-out answer
    expect(seen).not.toContain("alice");
    anonymous.close();
    expect(entries(storage, `onebase:cache:${url}`).length).toBeGreaterThan(0); // still cached, but now as anonymous
    expect(JSON.parse(storage.data.get(`onebase:cache:${url}`)!).subject).toBeNull();
  });

  test("a mutation queued by one user is never sent as another", async () => {
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {} } });
    const port = holder.port;
    holder.stop();
    const offlineUrl = `http://127.0.0.1:${port}`;
    const start = (dataDir: string) =>
      startApp({ schema: null, modules: who as any, authenticate, dataDir, port, hostname: "127.0.0.1", dev: false, quiet: true });

    const dir = mkdtempSync(join(tmpdir(), "onebase-offline-users-"));
    let server = await start(dir);
    try {
      // Alice is confirmed by the server, then loses the connection and queues a mutation.
      const storage = memoryStorage();
      const alice = new OnebaseClient(offlineUrl, { offline: { storage }, authStorage: null });
      alice.setAuth(() => "alice");
      const seenA: (string | null)[] = [];
      alice.onUpdate("auth:who", {}, (v) => seenA.push(v));
      for (let i = 0; i < 100 && !seenA.includes("alice"); i++) await Bun.sleep(50);
      await server.close();
      for (let i = 0; i < 100 && alice.connectionState === "open"; i++) await Bun.sleep(50);
      void alice.mutation("notes:add", { text: "alice-private" } as any).catch(() => {});
      expect(alice.queuedMutations).toBe(1);
      alice.close(); // the page goes away; the queue lives in storage

      server = await start(dir);
      // Bob signs in on the same storage: alice's queued mutation is dropped, not sent as bob.
      const bob = new OnebaseClient(offlineUrl, { offline: { storage }, authStorage: null });
      bob.setAuth(() => "bob");
      for (let i = 0; i < 100 && bob.queuedMutations > 0; i++) await Bun.sleep(50);
      expect(bob.queuedMutations).toBe(0);
      expect(await bob.query("notes:list", {})).toEqual([]);
      bob.close();

      // Nothing was left behind to replay later: alice signing back in sends nothing of the old queue.
      const again = new OnebaseClient(offlineUrl, { offline: { storage }, authStorage: null });
      again.setAuth(() => "alice");
      await again.mutation("notes:add", { text: "alice-live" } as any);
      expect(await again.query("notes:list", {})).toEqual(["alice:alice-live"]);
      again.close();
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a user's queued mutations are sent, as that user, once the server confirms them", async () => {
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {} } });
    const port = holder.port;
    holder.stop();
    const offlineUrl = `http://127.0.0.1:${port}`;

    const storage = memoryStorage();
    const first = new OnebaseClient(offlineUrl, { offline: { storage }, authStorage: null });
    first.setAuth(() => "carol");
    await Bun.sleep(200);
    void first.mutation("notes:add", { text: "one" } as any).catch(() => {});
    void first.mutation("notes:add", { text: "two" } as any).catch(() => {});
    first.close();

    const dir = mkdtempSync(join(tmpdir(), "onebase-offline-same-"));
    const late = await startApp({ schema: null, modules: who as any, authenticate, dataDir: dir, port, hostname: "127.0.0.1", dev: false, quiet: true });
    try {
      const reloaded = new OnebaseClient(offlineUrl, { offline: { storage }, authStorage: null });
      reloaded.setAuth(() => "carol");
      for (let i = 0; i < 100 && reloaded.queuedMutations > 0; i++) await Bun.sleep(50);
      expect(reloaded.queuedMutations).toBe(0);
      expect(await reloaded.query("notes:list", {})).toEqual(["carol:one", "carol:two"]);
      reloaded.close();
    } finally {
      await late.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("offline cache in storage that lists its keys, like localStorage", () => {
  const whoami = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
  const app = {
    // Who asked, for what, and how often it was changed, several times over: half of one, or one of someone else, shows.
    list: query({
      args: { n: v.number() },
      handler: async (ctx: any, { n }) => {
        const by = await whoami(ctx);
        const version = (await ctx.db.query("bumps").withIndex("by_n", (q: any) => q.eq("n", n)).collect()).length;
        return { version, rows: Array.from({ length: 20 }, () => `${by}/${n}/${version}`) };
      },
    }),
    // Large enough that a change comes as a delta, and the same for everyone.
    long: query({
      args: { n: v.number() },
      handler: async (ctx: any, { n }) => {
        const version = (await ctx.db.query("bumps").withIndex("by_n", (q: any) => q.eq("n", n)).collect()).length;
        return [{ version }, ...Array.from({ length: 500 }, (_, row) => ({ row, n }))];
      },
    }),
    bump: mutation({ args: { n: v.number() }, handler: (ctx: any, { n }) => ctx.db.insert("bumps", { n }) }),
  };
  const schema = defineSchema({ bumps: defineTable({ n: v.number() }).index("by_n", ["n"]) });
  let server: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let url: string;
  let main: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "onebase-offline-keys-"));
    const authenticate = (token: string) => ({ subject: token, tokenIdentifier: `test|${token}` });
    server = await startApp({ schema, modules: { app } as any, authenticate, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    url = `http://127.0.0.1:${server.server.port}`;
    main = `onebase:cache:${url}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  type Page = { client: OnebaseClient; seen: Map<number, any> };
  /** A page that shows queries 0 up to `count`. */
  const open = (storage: AuthStorage, count: number, user: string | null = null, offline = {}): Page => {
    const client = new OnebaseClient(url, { offline: { storage, ...offline }, authStorage: null });
    if (user) client.setAuth(() => user);
    const seen = new Map<number, any>();
    for (let n = 0; n < count; n++) client.onUpdate("app:list", { n }, (value) => seen.set(n, value));
    return { client, seen };
  };
  const keyOf = (n: number) => `${main} app:list|{"n":${n}}`;
  const stored = (storage: ReturnType<typeof pageStorage>, n: number) => JSON.parse(storage.data.get(keyOf(n)) ?? "null");
  const cachedKeys = (storage: ReturnType<typeof pageStorage>) => [...storage.data.keys()].filter((k) => k.startsWith(`${main} `));
  /** What a page that never reaches a server shows of queries 0 up to `count`. */
  const offlinePage = async (storage: AuthStorage, count: number, options = {}) => {
    const NoServer = class { close() {} } as any;
    const client = new OnebaseClient(url, { offline: { storage, ...options }, authStorage: null, webSocketConstructor: NoServer });
    const seen = new Map<number, any>();
    for (let n = 0; n < count; n++) client.onUpdate("app:list", { n }, (value) => seen.set(n, value));
    await Bun.sleep(0);
    return seen;
  };

  test("a change writes the result that changed, not the other ones", async () => {
    const storage = pageStorage();
    const page = open(storage, 40);
    await until(() => cachedKeys(storage).length === 40);
    const all = storage.writes.reduce((sum, w) => sum + w.size, 0);
    await Bun.sleep(350); // nothing changes: nothing is written
    storage.writes.length = 0;
    for (let i = 1; i <= 3; i++) {
      const before = stored(storage, 7).value.version;
      await bump(7);
      await until(() => stored(storage, 7).value.version === before + 1);
    }
    expect([...new Set(storage.writes.map((w) => w.key))]).toEqual([keyOf(7)]);
    expect(storage.writes).toHaveLength(3);
    expect(storage.writes.reduce((sum, w) => sum + w.size, 0)).toBeLessThan(all / 5);
    page.client.close();
    expect(await offlinePage(storage, 40)).toEqual(page.seen);
  });

  const bump = async (n: number) => {
    const writer = new OnebaseClient(url, { authStorage: null });
    await writer.mutation("app:bump", { n });
    writer.close();
  };

  test("a cache written by an older version is read, and one written by this version is an empty one to it", async () => {
    const storage = pageStorage();
    const old = (text: string, at: number) => ({ value: { version: 0, rows: [text] }, at });
    storage.setItem(main, JSON.stringify({ subject: null, entries: { 'app:list|{"n":100}': old("a", 1), 'app:list|{"n":0}': old("b", 2) } }));
    expect((await offlinePage(storage, 1)).get(0).rows).toEqual(["b"]);

    const page = open(storage, 1);
    await until(() => cachedKeys(storage).length === 2); // both moved, and the one on screen is up to date
    expect(stored(storage, 100)).toEqual({ subject: null, ...old("a", 1) });
    expect(stored(storage, 0).value).toEqual(page.seen.get(0));
    expect(JSON.parse(storage.data.get(main)!)).toEqual({ subject: null, entries: {} }); // what the older version reads
    page.client.close();

    // Back to the older version for a while, which knows nothing of the other keys: what it wrote last counts.
    storage.setItem(main, JSON.stringify({ subject: null, entries: { 'app:list|{"n":0}': old("newer", Date.now() + 1) } }));
    expect((await offlinePage(storage, 1)).get(0).rows).toEqual(["newer"]);
    // It cleared the cache for someone else: nothing of the user before is shown or kept.
    storage.setItem(main, JSON.stringify({ subject: "bob", entries: {} }));
    expect((await offlinePage(storage, 1)).size).toBe(0);
    expect(cachedKeys(storage)).toEqual([]);
  });

  test("signing out or in as someone else empties the cache at once", async () => {
    const storage = pageStorage();
    const page = open(storage, 5, "alice");
    await until(() => cachedKeys(storage).length === 5);
    expect(stored(storage, 3).subject).toBe("alice");
    for (const user of ["bob", null, "alice"]) {
      const before = page.client as any;
      const last = before.cacheSubject;
      page.client.setAuth(user);
      await until(() => before.authConfirmed && before.cacheSubject === user);
      expect([...storage.data.values()].some((text) => text.includes(`${last}/`))).toBe(false);
      await until(() => cachedKeys(storage).length === 5);
      for (let n = 0; n < 5; n++) expect(stored(storage, n)).toMatchObject({ subject: user, value: { rows: Array(20).fill(`${user}/${n}/${stored(storage, n).value.version}`) } });
    }
    page.client.close();
  });

  test("keeps the newest maxCachedQueries results, across tabs and reloads", async () => {
    const storage = pageStorage();
    const one = open(storage, 3, null, { maxCachedQueries: 4 });
    await until(() => cachedKeys(storage).length === 3);
    const two = open(storage, 0, null, { maxCachedQueries: 4 });
    const seen: any[] = [];
    for (const n of [10, 11]) two.client.onUpdate("app:list", { n }, (value) => seen.push(value));
    await until(() => cachedKeys(storage).includes(keyOf(11)));
    one.client.close();
    two.client.close();
    // The second tab read three, added two and dropped the oldest; the first one's others are still there.
    expect(cachedKeys(storage)).toHaveLength(4);
    expect(stored(storage, 10).value).toEqual(seen[0]);
    await offlinePage(storage, 0, { maxCachedQueries: 2 });
    expect(cachedKeys(storage).sort()).toEqual([keyOf(10), keyOf(11)]);
  });

  test("in full storage: what fits is kept, and a queued mutation takes the place of cached results", async () => {
    const storage = pageStorage(4000);
    const page = open(storage, 20);
    await until(() => page.seen.size === 20 && cachedKeys(storage).length > 3);
    await Bun.sleep(350);
    const kept = cachedKeys(storage).length;
    expect(kept).toBeLessThan(20);
    for (const [n, value] of await offlinePage(storage, 20)) expect(value).toEqual(page.seen.get(n));

    (page.client as any).ws.close();
    await until(() => page.client.connectionState !== "open");
    (page.client as any).connect = () => {};
    void page.client.mutation("app:bump", { n: 50, note: "x".repeat(1500) } as any).catch(() => {});
    const outbox = JSON.parse(storage.data.get(`onebase:outbox:${url}`)!);
    expect(outbox).toHaveLength(1);
    expect(cachedKeys(storage).length).toBeGreaterThan(0);
    expect(cachedKeys(storage).length).toBeLessThan(kept);
    page.client.clearQueuedMutations();
    page.client.close();
  });

  test("keeps results that came as what changed, or as the same as before, also for the next user", async () => {
    const storage = pageStorage();
    const got: string[] = [];
    const Spy = class extends WebSocket {
      override set onmessage(handler: any) {
        super.onmessage = (event: any) => {
          got.push(event.data);
          handler(event);
        };
      }
    };
    const client = new OnebaseClient(url, { offline: { storage }, authStorage: null, webSocketConstructor: Spy as any });
    client.setAuth(() => "alice");
    let seen: any;
    client.onUpdate("app:long", { n: 200 }, (value) => (seen = value));
    const cached = () => JSON.parse(storage.data.get(`${main} app:long|{"n":200}`) ?? "null");
    await until(() => cached()?.value[0].version === 0);
    await bump(200);
    await until(() => cached()?.value[0].version === 1);
    expect(got.some((text) => text.includes('"delta":'))).toBe(true);
    expect(cached()).toMatchObject({ subject: "alice", value: seen });

    client.setAuth(() => "bob");
    await until(() => got.some((text) => text.includes('"same":')) && cached()?.subject === "bob");
    expect(cached().value).toEqual(seen);
    client.close();
  });

  test("results that came while it wasn't clear whose they are aren't cached", async () => {
    let socket: any;
    const Scripted = class {
      readyState = 1;
      onmessage: any;
      constructor() {
        socket = this;
      }
      send() {}
      close() {}
    } as any;
    const say = (msg: object) => socket.onmessage({ data: JSON.stringify(msg) });
    const answer = (subject: string | null) => say({ type: "auth", ok: true, identity: subject ? { subject } : null });
    const storage = pageStorage();
    const client = new OnebaseClient(url, { offline: { storage }, authStorage: null, webSocketConstructor: Scripted });
    client.setAuth(() => "alice");
    client.onUpdate("app:list", { n: 0 }, () => {});
    const id = (client as any).subs.values().next().value.id;
    socket.onopen();
    await Bun.sleep(1);
    answer("alice");
    say({ type: "update", id, ok: true, value: "of alice" });

    // Someone else for a moment: the server answers for both, and sends what each of them sees.
    client.setAuth(() => "bob");
    await Bun.sleep(1);
    client.setAuth(() => "alice");
    await Bun.sleep(1);
    answer("bob");
    say({ type: "update", id, ok: true, value: "of bob" });
    answer("alice");
    client.close();
    expect(stored(storage, 0)).toMatchObject({ subject: "alice", value: "of alice" });

    // The session ends: what is sent from then on is what a signed-out user sees.
    const last = new OnebaseClient(url, { offline: { storage }, authStorage: null, webSocketConstructor: Scripted });
    last.setAuth(() => "alice");
    last.onUpdate("app:list", { n: 0 }, () => {});
    socket.onopen();
    await Bun.sleep(1);
    answer("alice");
    say({ type: "auth", ok: false, ended: true, error: "You were signed out." });
    say({ type: "update", id: (last as any).subs.values().next().value.id, ok: true, value: "of nobody" });
    last.close();
    expect(stored(storage, 0)).toMatchObject({ subject: "alice", value: "of alice" });
  });

  test("storage that refuses everything stops neither the queries nor the mutations", async () => {
    const no = () => {
      throw new Error("SecurityError");
    };
    const storage = { getItem: no, setItem: no, removeItem: no, key: no, length: 0 };
    const page = open(storage, 2);
    await until(() => page.seen.size === 2);
    await page.client.mutation("app:bump", { n: 60 } as any);
    page.client.setAuth(() => "alice");
    await until(() => page.seen.get(1).rows[0].startsWith("alice/"));
    page.client.close();
  });

  test("whenever the page is gone, the cache holds only whole results of the user it belongs to", async () => {
    const storage = pageStorage();
    let looked = 0;
    const problems: string[] = [];
    storage.changed = () => {
      const { subject, entries } = JSON.parse(storage.data.get(main) ?? "{}");
      if (entries && Object.keys(entries).length) problems.push("results in the shared key");
      for (const key of cachedKeys(storage)) {
        const result = JSON.parse(storage.data.get(key)!);
        if (result.subject !== subject) continue; // never read
        const n = JSON.parse(key.slice(key.indexOf("|") + 1)).n;
        const { version, rows } = result.value;
        looked++;
        if (rows.length !== 20 || rows.some((row: string) => row !== `${subject}/${n}/${version}`)) problems.push(`${key} for ${subject}: ${rows[0]}`);
      }
    };
    const pages = [open(storage, 6, "alice"), open(storage, 8, "alice")];
    const users = ["alice", "bob", null];
    for (let i = 0; i < 40; i++) {
      await bump(i % 8);
      const page = pages[i % 2]!;
      const client = page.client as any;
      if (i % 5 === 0 && client.authConfirmed) page.client.setAuth(users[(i / 5) % 3]!);
      if (i % 9 === 0) {
        page.client.close(); // a reload
        pages[i % 2] = open(storage, 7, users[i % 3]!);
      }
      await Bun.sleep((i * 7) % 60);
    }
    for (const page of pages) page.client.close();
    expect(problems).toEqual([]);
    expect(looked).toBeGreaterThan(100);
  });
});

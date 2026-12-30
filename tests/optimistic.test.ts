import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient } from "../src/client/index";
import { OneBaseError, defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const schema = defineSchema({ counters: defineTable({ name: v.string(), value: v.number() }).index("by_name", ["name"]) });

const get = (ctx: any, name: string) => ctx.db.query("counters").withIndex("by_name", (q: any) => q.eq("name", name)).unique();

const modules = {
  counters: {
    value: query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await get(ctx, name))?.value ?? 0 }),
    add: mutation({
      args: { name: v.string(), by: v.number() },
      handler: async (ctx, { name, by }) => {
        await Bun.sleep(30); // long enough to observe the optimistic value
        if (by < 0) throw new OneBaseError("Counters only go up");
        const doc = await get(ctx, name);
        if (doc) await ctx.db.patch(doc._id, { value: doc.value + by });
        else await ctx.db.insert("counters", { name, value: by });
      },
    }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let client: OnebaseClient;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-optimistic-"));
  app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
  client = new OnebaseClient(`http://127.0.0.1:${app.server.port}`);
});

afterAll(async () => {
  client.close();
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const bump = (store: any, { name, by }: { name: string; by: number }) => {
  const current = store.getQuery("counters:value", { name });
  if (current !== undefined) store.setQuery("counters:value", { name }, current + by);
};

test("optimistic updates show at once, then give way to the server's result without flicker", async () => {
  const seen: number[] = [];
  client.onUpdate("counters:value", { name: "a" }, (value: number) => seen.push(value));
  await Bun.sleep(50);
  expect(seen).toEqual([0]);

  const done = client.mutation("counters:add", { name: "a", by: 5 }, { optimisticUpdate: bump });
  expect(seen).toEqual([0, 5]); // synchronously, before any server round trip
  expect(client.localQueryResult("counters:value", { name: "a" })).toEqual({ ok: true, value: 5 });
  await done;
  await Bun.sleep(20);
  expect(seen).toEqual([0, 5]); // the server confirmed 5: no extra updates
});

test("a failed mutation rolls its optimistic update back", async () => {
  const seen: number[] = [];
  client.onUpdate("counters:value", { name: "b" }, (value: number) => seen.push(value));
  await Bun.sleep(50);
  const err = (await client.mutation("counters:add", { name: "b", by: -1 }, { optimisticUpdate: bump }).catch((e) => e)) as Error;
  expect(err.message).toBe("Counters only go up");
  expect(seen).toEqual([0, -1, 0]);
});

test("updates stack, can read every instance of a query, and survive unrelated server updates", async () => {
  const seen: Record<string, number[]> = { c: [], d: [] };
  for (const name of ["c", "d"]) client.onUpdate("counters:value", { name }, (value: number) => seen[name]!.push(value));
  await Bun.sleep(50);
  const everyCounter = (store: any) => {
    for (const { args, value } of store.getAllQueries("counters:value")) {
      if (["c", "d"].includes(args.name) && value !== undefined) store.setQuery("counters:value", args, value + 100);
    }
  };
  const first = client.mutation("counters:add", { name: "c", by: 1 }, { optimisticUpdate: bump });
  const second = client.mutation("counters:add", { name: "d", by: 2 }, { optimisticUpdate: everyCounter });
  expect(seen.c!.at(-1)).toBe(101); // 0 + 1, then + 100
  expect(seen.d!.at(-1)).toBe(100);
  await Promise.all([first, second]);
  await Bun.sleep(20);
  expect(seen.c!.at(-1)).toBe(1);
  expect(seen.d!.at(-1)).toBe(2);
});

// ---- Without a server: a socket the test plays by hand ----

/** A connected client, and `receive` to hand it a message as if the server had sent it. */
async function offlineClient() {
  let socket: any;
  class FakeSocket {
    readyState = 1;
    constructor() {
      socket = this;
    }
    send() {}
    close() {}
  }
  const fake = new OnebaseClient("http://fake.test", { webSocketConstructor: FakeSocket as any, authStorage: null });
  socket.onopen({});
  await Bun.sleep(0);
  return { client: fake, receive: (msg: unknown) => socket.onmessage({ data: JSON.stringify(msg) }) };
}

/** Repeatable random numbers, so that a failure can be run again. */
function randomFrom(seed: number) {
  const int = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((seed / 2 ** 31) * n);
  };
  return { int, pick: <T>(items: T[]) => items[int(items.length)]! };
}

/** What counts as the same result: sorted keys, no undefined fields, everything else as JSON. Objects are marked, to differ from lists. */
const canonical = (value: any): any =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]).concat([["{}"]])
      : value;
const text = (value: unknown) => JSON.stringify(canonical(value) ?? null);

test("updates made at once run once each, and leave the documents they don't change unread", async () => {
  const { client, receive } = await offlineClient();
  let shown = 0;
  client.subscribe("m:list", {}, () => shown++);
  const list = Array.from({ length: 100 }, (_, i) => ({ _id: `d${i}`, likes: 0 }));
  receive({ type: "update", id: 1, ok: true, value: [...list, { _id: "watched" }] });
  let reads = 0;
  const watched = (client.localQueryResult("m:list", {}) as any).value[100];
  Object.defineProperty(watched, "text", { enumerable: true, get: () => (reads++, "hello") });

  let runs = 0;
  const optimisticUpdate = (store: any, { i }: { i: number }) => {
    runs++;
    store.setQuery("m:list", {}, store.getQuery("m:list", {}).map((d: any) => (d._id === `d${i}` ? { ...d, likes: d.likes + 1 } : d)));
  };
  for (let i = 0; i < 100; i++) client.mutation("m:like", { i }, { optimisticUpdate }).catch(() => {});
  expect({ runs, reads, shown }).toEqual({ runs: 100, reads: 0, shown: 101 });
  expect((client.localQueryResult("m:list", {}) as any).value.slice(0, 100).every((d: any) => d.likes === 1)).toBe(true);

  // A new result from the server: all of them run again, on top of it.
  receive({ type: "update", id: 1, ok: true, value: list.map((d) => ({ ...d, likes: 5 })) });
  expect({ runs, shown }).toEqual({ runs: 200, shown: 102 });
  expect((client.localQueryResult("m:list", {}) as any).value.every((d: any) => d.likes === 6)).toBe(true);
  client.close();
});

test("a result is shown again exactly when it differs as JSON", async () => {
  const { int, pick } = randomFrom(1);
  const { client, receive } = await offlineClient();
  let shown = 0;
  client.subscribe("m:any", {}, () => shown++);
  let requestId = 1;
  /** Shows `a`, then `b` in its place; says whether listeners were told. */
  const told = (a: unknown, b: unknown) => {
    const show = (value: unknown) => {
      client.mutation("m:set", {}, { optimisticUpdate: (store) => store.setQuery("m:any", {}, value as any) }).catch(() => {});
      requestId++;
    };
    receive({ type: "update", id: 1, ok: true, value: "nothing else is equal to this" });
    show(a);
    const before = shown;
    show(b);
    const result = shown > before;
    receive({ type: "transition", updates: [], results: [requestId - 1, requestId].map((id) => ({ type: "result", requestId: id, ok: true })) });
    return result;
  };
  const leaves = [0, -0, 1, 1.5, NaN, Infinity, null, "", "0", "null", "\ud800", "\\ud800", true, false, new Date(1), new Date(2), new Map([[1, 2]]), new Uint8Array([1])];
  // Names every object inherits must not be mistaken for fields it has.
  const names = ["a", "b", "1", "_id", "constructor", "toString", "__proto__", "hasOwnProperty"];
  const field = (o: object, name: string, value: unknown) => Object.defineProperty(o, name, { value, enumerable: true, configurable: true });
  const random = (depth: number): unknown => {
    const kind = depth ? int(3) : 0;
    if (kind === 1) return Array.from({ length: int(4) }, () => random(depth - 1));
    if (kind === 2) return Array.from({ length: int(5) }, () => pick(names)).reduce((o, name) => field(o, name, int(6) ? random(depth - 1) : undefined), {});
    return pick(leaves);
  };
  /** Mostly equal to `value`: parts copied or shared, fields in another order, a few changes. */
  const vary = (value: any, changes: boolean): any => {
    if (changes && !int(12)) return random(1);
    if (!int(5)) return value;
    if (Array.isArray(value)) return value.map((v) => vary(v, changes));
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
      const keys = (int(2) ? Object.keys(value) : Object.keys(value).reverse()).filter(() => !changes || int(8));
      const copy = keys.reduce((o, name) => field(o, name, vary(value[name], changes)), {});
      return int(8) ? copy : field(copy, pick(names.filter((n) => !keys.includes(n))) ?? "z", changes ? 1 : undefined);
    }
    return value === 0 ? pick([0, -0]) : value === null ? pick([null, NaN, Infinity]) : value;
  };
  let same = 0;
  for (let i = 0; i < 5000; i++) {
    const a = random(3) ?? null;
    const b = vary(a, i % 2 === 0) ?? null;
    const differs = text(a) !== text(b);
    if (!differs) same++;
    if (told(a, b) !== differs) throw new Error(`told: ${!differs}, but ${Bun.inspect(a)} and ${Bun.inspect(b)} ${differs ? "differ" : "are the same"}`);
  }
  expect(same).toBeGreaterThan(1000);
  expect(same).toBeLessThan(4500);
  client.close();
});

test("whatever happens meanwhile, callers see the server's results with every update in flight on top", async () => {
  const queries = [{ q: 0 }, { q: 1 }, { q: 2 }];
  type Store = { get(q: number): any; set(q: number, value: any): void };
  // Functions of the store alone, as documented. They read other queries, or none, or fail half way.
  const updates: ((s: Store, n: number) => void)[] = [
    (s, n) => s.get(n % 3) !== undefined && s.set(n % 3, s.get(n % 3).map((d: any) => (d.id === n ? { ...d, likes: d.likes + 1 } : d))),
    (s, n) => s.get(n % 3) !== undefined && s.set(n % 3, [...s.get(n % 3), { id: n, likes: 0, sending: true }]),
    (s, n) => s.set(n % 3, [{ id: n, likes: 100 }]),
    (s) => s.set(0, s.get(1) ?? []),
    (s, n) => s.set(n % 3, undefined),
    (s, n) => {
      s.set(n % 3, []);
      throw new Error("half way");
    },
  ];
  const logged = console.error;
  console.error = () => {}; // the update that fails
  try {
    for (let seed = 1; seed <= 300; seed++) {
      const { int, pick } = randomFrom(seed);
      const { client, receive } = await offlineClient();
      let nextId = 1;
      const server = new Map<number, { id: number; value: any; off: () => void }>();
      let flying: { requestId: number; run: (s: Store) => void }[] = [];
      const seen: Record<number, string> = {};
      const subscribe = (q: number) => {
        if (server.has(q)) return;
        delete seen[q];
        const off = client.watch("m:list", queries[q], (r: any) => (seen[q] = r ? text(r.value) : "loading"));
        server.set(q, { id: nextId++, value: undefined, off });
      };
      const list = () => Array.from({ length: int(4) }, () => ({ id: int(6), likes: int(3) }));
      const news = (q: number) => {
        const s = server.get(q);
        if (!s) return [];
        s.value = list();
        return [{ type: "update", id: s.id, ok: true, value: s.value }];
      };
      subscribe(0);
      subscribe(1);
      for (let step = 0; step < 30; step++) {
        const what = int(10);
        if (what < 4) {
          const [update, n] = [pick(updates), int(6)];
          client
            .mutation("m:do", {}, { optimisticUpdate: (s) => update({ get: (q) => s.getQuery("m:list", queries[q]), set: (q, v) => s.setQuery("m:list", queries[q]!, v) }, n) })
            .catch(() => {});
          flying.push({ requestId: nextId++, run: (s) => update(s, n) });
        } else if (what < 6 && flying.length) {
          const { requestId } = pick(flying);
          flying = flying.filter((f) => f.requestId !== requestId);
          const ok = int(4) > 0;
          receive({ type: "transition", updates: ok ? news(int(3)) : [], results: [{ type: "result", requestId, ok, error: "no" }] });
        } else if (what < 8) {
          const [update] = news(int(3));
          if (!update) continue;
          receive(update);
        } else {
          // Seen by the updates in flight the next time anything happens.
          const q = int(3);
          if (what === 8) subscribe(q);
          else {
            server.get(q)?.off();
            server.delete(q);
          }
          continue;
        }
        // The same from scratch.
        const expected = new Map([...server].map(([q, s]) => [q, s.value]));
        for (const { run } of flying) {
          try {
            run({ get: (q) => expected.get(q), set: (q, v) => expected.has(q) && expected.set(q, v) });
          } catch {}
        }
        for (const [q, value] of expected) {
          const now = client.localQueryResult("m:list", queries[q]) as any;
          const want = value === undefined ? "loading" : text(value);
          expect([seed, step, q, now ? text(now.value) : "loading"]).toEqual([seed, step, q, want]);
          expect(seen[q] ?? "loading").toBe(want);
        }
      }
      client.close();
    }
  } finally {
    console.error = logged;
  }
});

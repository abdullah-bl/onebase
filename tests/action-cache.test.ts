import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "../src/components";
import { actionCache, cached, prefixBounds } from "../src/components/action-cache";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { anyApi, action, defineSchema, defineTable, internalAction, internalMutation, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

const internal = anyApi;

let slowMs = 0;
let failNext = false;

const compute = internalAction({
  args: { q: v.string() },
  handler: async (ctx, { q }) => {
    if (slowMs > 0) await Bun.sleep(slowMs);
    if (failNext) {
      failNext = false;
      throw new Error("compute blew up");
    }
    await ctx.runMutation(internal.data.log, { q });
    return `result:${q}`;
  },
});

const log = internalMutation({
  args: { q: v.string() },
  handler: async (ctx, { q }) => {
    await ctx.db.insert("runs", { q });
  },
});

const components = defineComponents({ cache: actionCache({ ttl: 60_000 }) });

const schema = defineSchema({ runs: defineTable({ q: v.string() }) });

const modules = {
  data: { compute, log },
  admin: {
    run: action({
      args: { q: v.string(), ttl: v.optional(v.number()), timeoutMs: v.optional(v.number()) },
      handler: (ctx: any, { q, ttl, timeoutMs }) => {
        const report = cached("cache", internal.data.compute, (args: { q: string }) => args.q, { ttl, timeoutMs, pollMs: 10 });
        return report(ctx, { q });
      },
    }),
    parallel: action({
      args: { q: v.string() },
      handler: async (ctx: any, { q }) => {
        const report = cached("cache", internal.data.compute, (args: { q: string }) => args.q);
        const [a, b] = await Promise.all([report(ctx, { q }), report(ctx, { q })]);
        return [a, b];
      },
    }),
    invalidate: mutation({ args: { key: v.optional(v.string()), prefix: v.optional(v.string()) }, handler: (ctx: any, args) => ctx.components.cache.invalidate(args) }),
    peek: query({ args: { key: v.string() }, handler: (ctx: any, { key }) => ctx.components.cache.peek({ key }) }),
    read: mutation({ args: { key: v.string() }, handler: (ctx: any, { key }) => ctx.components.cache.read({ key }) }),
    write: mutation({ args: { key: v.string(), value: v.any(), claim: v.optional(v.string()) }, handler: (ctx: any, args) => ctx.components.cache.write(args) }),
    fill: mutation({
      args: { keys: v.array(v.string()) },
      handler: async (ctx: any, { keys }) => {
        for (const key of keys) await ctx.components.cache.write({ key, value: 1 });
      },
    }),
    runs: query({ args: {}, handler: async (ctx) => (await ctx.db.query("runs").collect()).length }),
  },
};

for (const D of DRIVERS) describe(`${D.name}: action cache`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-cache-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, components: components as any }));
    await runtime.startScheduler();
    slowMs = 0;
    failNext = false;
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const q = async (name: string, args: Record<string, unknown> = {}) => (await runtime.runQuery(name, args)).value as any;
  const until = async (check: () => Promise<boolean>, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
    throw new Error("timed out waiting");
  };

  test("a cached action runs once; the second call is a hit", async () => {
    expect(await runtime.runAction("admin:run", { q: "sales" })).toBe("result:sales");
    expect(await q("admin:runs")).toBe(1);
    expect(await runtime.runAction("admin:run", { q: "sales" })).toBe("result:sales");
    expect(await q("admin:runs")).toBe(1);
    expect(await q("admin:peek", { key: "data:compute:sales" })).toMatchObject({ result: "result:sales" });
  });

  test("different arguments are different keys", async () => {
    await runtime.runAction("admin:run", { q: "a" });
    await runtime.runAction("admin:run", { q: "b" });
    expect(await q("admin:runs")).toBe(2);
  });

  test("a short TTL expires", async () => {
    await runtime.runAction("admin:run", { q: "x", ttl: 150 });
    await Bun.sleep(300);
    await runtime.runAction("admin:run", { q: "x", ttl: 150 });
    expect(await q("admin:runs")).toBe(2);
  });

  test("invalidate forgets one key or a prefix", async () => {
    await runtime.runAction("admin:run", { q: "a" });
    await runtime.runAction("admin:run", { q: "b" });
    expect(await runtime.runMutation("admin:invalidate", { key: "data:compute:a" })).toBe(1);
    await runtime.runAction("admin:run", { q: "a" });
    expect(await q("admin:runs")).toBe(3);
    expect(await runtime.runMutation("admin:invalidate", { prefix: "data:compute:" })).toBe(2);
    await runtime.runAction("admin:run", { q: "b" });
    expect(await q("admin:runs")).toBe(4);
  });

  test("concurrent callers share one run", async () => {
    slowMs = 150;
    const [a, b] = (await runtime.runAction("admin:parallel", { q: "hot" })) as string[];
    expect(a).toBe("result:hot");
    expect(b).toBe("result:hot");
    await until(async () => (await q("admin:runs")) === 1, 100);
    expect(await q("admin:runs")).toBe(1);
  });

  test("a failing computation isn't cached and is rethrown", async () => {
    failNext = true;
    await expect(runtime.runAction("admin:run", { q: "boom" })).rejects.toThrow("compute blew up");
    await expect(q("admin:peek", { key: "data:compute:boom" })).resolves.toBeNull();
    await runtime.runAction("admin:run", { q: "boom" });
    expect(await q("admin:runs")).toBe(1);
  });

  test("invalidating mid-run keeps the old result out of the cache", async () => {
    slowMs = 100;
    const running = runtime.runAction("admin:run", { q: "live" });
    await Bun.sleep(30);
    await runtime.runMutation("admin:invalidate", { key: "data:compute:live" });
    expect(await running).toBe("result:live");
    await expect(q("admin:peek", { key: "data:compute:live" })).resolves.toBeNull();
    slowMs = 0;
    await runtime.runAction("admin:run", { q: "live" });
    expect(await q("admin:runs")).toBe(2);
  });

  test("a claimed write only lands while its claim holds", async () => {
    const first = (await runtime.runMutation("admin:read", { key: "k" })) as any;
    expect(first.state).toBe("miss");
    await runtime.runMutation("admin:invalidate", { key: "k" });
    const second = (await runtime.runMutation("admin:read", { key: "k" })) as any;
    await runtime.runMutation("admin:write", { key: "k", value: "stale", claim: first.claim });
    await expect(q("admin:peek", { key: "k" })).resolves.toBeNull();
    await runtime.runMutation("admin:write", { key: "k", value: "fresh", claim: second.claim });
    expect(await q("admin:peek", { key: "k" })).toMatchObject({ result: "fresh" });
    await runtime.runMutation("admin:write", { key: "k", value: "direct" });
    expect(await q("admin:peek", { key: "k" })).toMatchObject({ result: "direct" });
  });

  test("a caller that gave up waiting leaves the holder's claim alone", async () => {
    const held = (await runtime.runMutation("admin:read", { key: "data:compute:busy" })) as any;
    failNext = true;
    await expect(runtime.runAction("admin:run", { q: "busy", timeoutMs: 30 })).rejects.toThrow("compute blew up");
    expect(await runtime.runAction("admin:run", { q: "busy", timeoutMs: 30 })).toBe("result:busy");
    await expect(q("admin:peek", { key: "data:compute:busy" })).resolves.toBeNull();
    await runtime.runMutation("admin:write", { key: "data:compute:busy", value: "from holder", claim: held.claim });
    expect(await q("admin:peek", { key: "data:compute:busy" })).toMatchObject({ result: "from holder" });
  });

  test("a prefix forgets exactly the keys that start with it, whatever the characters", async () => {
    // Letters that collations fold or skip, LIKE's wildcards, and the edges of UTF-8 and UTF-16.
    const chars = ["a", "A", "b", "é", "e\u0301", "ß", "-", "_", "%", "\\", '"', " ", ":", "\u0001", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "😀", "😁", "\u{10ffff}"];
    if (D.name !== "postgres") chars.push("\0"); // jsonb can't hold it
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const text = (max: number) => Array.from({ length: pick(max + 1) }, () => chars[pick(chars.length)]).join("");
    const keys = [...new Set([...Array.from({ length: 150 }, () => text(4)), "\u{10ffff}", "\u{10ffff}a", "a\u{10ffff}", "a\u{10ffff}\u{10ffff}b", "a😀", "a😁"])];
    const prefixes = ["\u{10ffff}", "a\u{10ffff}", "a\ud83d", "\ud83d", "a\ude00", "nothing", "", ...Array.from({ length: 40 }, () => text(2))];
    await runtime.runMutation("admin:fill", { keys });
    for (const prefix of prefixes) {
      const matching = keys.filter((k) => k.startsWith(prefix));
      const got = { prefix, n: await runtime.runMutation("admin:invalidate", { prefix }) };
      expect(got).toEqual({ prefix, n: matching.length });
      if (matching.length) await runtime.runMutation("admin:fill", { keys: matching });
    }
  }, 60_000);

  // Postgres orders text by its collation, so there a prefix still reads the whole cache.
  test.if(D.name !== "postgres")("a prefix reads the keys that start with it, not the whole cache", async () => {
    await runtime.runMutation("admin:fill", { keys: Array.from({ length: 200 }, (_, i) => `f:${String(i).padStart(3, "0")}`) });
    let read = 0;
    const write = driver.write.bind(driver);
    driver.write = ((fn: any) =>
      write((tx) =>
        fn({
          ...tx,
          all: async (sql: string, params?: unknown[]) => {
            const rows = await tx.all(sql, params);
            if (sql.includes("cache.entries")) read += rows.length;
            return rows;
          },
        }),
      )) as Driver["write"];
    expect(await runtime.runMutation("admin:invalidate", { prefix: "f:01" })).toBe(10);
    expect(read).toBe(10);
  });
});

test("prefixBounds holds every text with the prefix and ends right after them", () => {
  const order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b)); // UTF-8 bytes: code point order
  expect(prefixBounds("f:a")).toEqual({ from: "f:a", before: "f:b" });
  expect(prefixBounds("")).toEqual({ from: "", before: null });
  expect(prefixBounds("\u{10ffff}\u{10ffff}")).toEqual({ from: "\u{10ffff}\u{10ffff}", before: null });
  expect(prefixBounds("a\ud7ff")).toEqual({ from: "a\ud7ff", before: "a\ue000" });
  expect(prefixBounds("a\uffff")).toEqual({ from: "a\uffff", before: "a\u{10000}" });
  expect(prefixBounds("a\ud83dz")).toEqual({ from: "a", before: "b" });
  expect(prefixBounds("x".repeat(500_000)).before).toHaveLength(500_000);
  for (const prefix of ["f:a", "a\ud7ff", "a\uffff", "😀", "a\u{10ffff}"]) {
    const { from, before } = prefixBounds(prefix);
    for (const rest of ["", "\0", "a", "\uffff", "😀", "\u{10ffff}\u{10ffff}"]) {
      expect(order(from, prefix + rest)).toBeLessThanOrEqual(0);
      expect(order(prefix + rest, before!)).toBeLessThan(0);
    }
  }
});

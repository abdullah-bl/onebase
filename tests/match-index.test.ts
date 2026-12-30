// Which subscriptions a commit can affect is looked up by the values they asked for. That may offer
// too many (each is checked exactly afterwards), but never too few: a screen would silently go stale.
// So on random reads and writes, it is compared with checking every subscription.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresDialect, sqliteDialect } from "../src/engine/dialect";
import type { ReadRange, Write } from "../src/engine/database";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { SubscriptionManager } from "../src/engine/sync";
import { mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

/** The same numbers every run (mulberry32), so a failure can be repeated. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p, pick: <T>(from: readonly T[]) => from[below(from.length)]! };
}

const long = "long ".repeat(100);
/** Values a document can hold. Few enough that reads and writes often meet, and full of near misses. */
const STORED = [
  null, true, false, 0, 1, -1, 1.5, "", "0", "1", "true", "null", "a", "b", "a|b", "|", "a|string:b", "string:a", "json:null", "a,b", "\0", "é",
  long, `${long}x`, `${long}y`, [], [1], ["1"], [1, 2], {}, { a: 1 }, { a: "1" }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: null }, { text: long }, { text: `${long}x` },
];

describe("finding the subscriptions a commit can affect", () => {
  const PATHS = ["org", "owner", "state", "profile.name", "profile.org", "profile", "_id"];
  /** In what is read there can also be values no document holds. */
  const ASKED = [...STORED, undefined, -0, NaN, Infinity, new Date(0), new Date(NaN)];

  const sync = (dialect = sqliteDialect) =>
    new SubscriptionManager({ driver: { shared: false, dialect }, stats: {}, onCommit() {} } as unknown as Runtime) as any;
  const entry = (ranges: ReadRange[], ids: string[] = []) => ({ readSet: { ids: new Set(ids), ranges }, keys: [] as string[] });

  for (const [name, dialect] of [["sqlite", sqliteDialect], ["postgres", postgresDialect]] as const)
    test(`never misses one that checking them all finds (${name})`, () => {
      let found = 0;
      let offered = 0;
      for (let seed = 1; seed <= 60; seed++) {
        const r = random(seed);
        // Few values per round, so that whole combinations meet.
        const asked = Array.from({ length: 4 }, () => r.pick(ASKED));
        const stored = [...asked.map((x) => (x === undefined ? null : JSON.parse(JSON.stringify(x)))), r.pick(STORED)];
        const value = () => r.pick(stored);
        const doc = (id: string) => {
          const d: Record<string, unknown> = { _id: id, _creationTime: r.below(100) };
          for (const f of ["org", "owner", "state"]) if (r.chance(0.85)) d[f] = value();
          if (r.chance(0.8)) d.profile = r.chance(0.7) ? { ...(r.chance(0.8) && { name: value() }), ...(r.chance(0.8) && { org: value() }) } : value();
          return d;
        };
        const range = (): ReadRange => {
          const eq = Array.from({ length: r.below(5) }, (): [string, unknown] => {
            const path = r.pick(PATHS); // the same one twice, too
            return [path, path === "_id" ? `d${r.below(20)}` : r.pick(asked)];
          });
          return {
            table: r.pick(["tasks", "other", "comp.tasks"]),
            eq,
            ...(r.chance(0.2) && { bounds: [{ field: "_creationTime", op: r.pick(["gt", "lte"] as const), value: r.below(100) }] }),
          };
        };
        const manager = sync(dialect);
        const entries = Array.from({ length: 150 }, () => entry(Array.from({ length: r.below(4) }, range), r.chance(0.2) ? [`d${r.below(20)}`] : []));
        for (const e of entries) manager.index.add(e);
        for (let step = 0; step < 60; step++) {
          // Subscriptions come, go and read something else in between.
          const changed = r.below(entries.length);
          manager.index.remove(entries[changed]);
          entries[changed] = entry(Array.from({ length: r.below(4) }, range));
          manager.index.add(entries[changed]);
          if (r.chance(0.3)) {
            const again = r.pick(entries);
            again.readSet.ranges = [range(), range()];
            manager.index.add(again);
          }

          const writes = Array.from({ length: 1 + r.below(3) }, (): Write => {
            const id = `d${r.below(20)}`;
            const before = r.chance(0.7) ? doc(id) : null;
            // A document that moves usually changes one field and keeps the rest.
            const after = before && r.chance(0.2) ? null : before && r.chance(0.6) ? { ...before, [r.pick(["org", "owner", "state"])]: value() } : doc(id);
            return { table: r.pick(["tasks", "other", "comp.tasks"]), id, before, after } as Write;
          });
          const event = { writes };
          const candidates: Set<unknown> = manager.index.candidates(writes);
          const needed = entries.filter((e) => manager.affected(e, event));
          const missed = needed.filter((e) => !candidates.has(e));
          if (missed.length) throw new Error(`seed ${seed}: missed ${JSON.stringify(missed[0]!.readSet.ranges)} for ${JSON.stringify(writes)}`);
          found += needed.length;
          offered += candidates.size;
        }
        // Nothing stays behind.
        for (const e of entries) manager.index.remove(e);
        expect([manager.index.byKey.size, manager.index.always.size, ...[...manager.index.paths.values()].map((m: Map<string, unknown>) => m.size)].every((n) => n === 0)).toBe(true);
      }
      expect(found).toBeGreaterThan(10_000);
      expect(offered).toBeLessThan(found * 1.2); // and it hardly offers more than those
    });

  test("values that count as equal are found under each other", () => {
    for (const [asked, stored] of [[0, -0], [-0, 0], [undefined, null], [null, undefined], [new Date(0), new Date(0).toJSON()], [new Date(NaN), null], [{ a: 1 }, { a: 1 }]] as const) {
      const manager = sync();
      const e = entry([{ table: "t", eq: [["org", "o"], ["x", asked]] }]);
      manager.index.add(e);
      const writes = [{ table: "t", id: "1", before: null, after: { org: "o", x: stored } }];
      // A date is stored as text, which a date asked for isn't equal to.
      const equal = manager.affected(e, { writes });
      if (typeof stored !== "string") expect(equal).toBe(true);
      if (equal) expect(manager.index.candidates(writes).has(e)).toBe(true);
    }
  });

  test("a long value is filed under a short key", () => {
    const manager = sync();
    const e = entry([{ table: "t", eq: [["org", "o"], ["body", "x".repeat(1_000_000)]] }]);
    manager.index.add(e);
    expect(e.keys[0]!.length).toBeLessThan(300);
  });
});

for (const D of DRIVERS) describe(`${D.name}: live queries on random data`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  const anything = v.optional(v.any());
  const modules = {
    t: {
      // No schema: any value in any field, missing ones too.
      add: mutation({ args: { doc: v.any() }, handler: (ctx: any, { doc }: any) => ctx.db.insert("rows", doc) }),
      edit: mutation({ args: { id: v.string(), change: v.any() }, handler: (ctx: any, { id, change }: any) => ctx.db.replace(id, change) }),
      drop: mutation({ args: { id: v.string() }, handler: (ctx: any, { id }: any) => ctx.db.delete(id) }),
      find: query({
        args: { eq: v.array(v.object({ path: v.string(), value: anything })), or: v.optional(v.any()), take: v.optional(v.number()) },
        handler: async (ctx: any, { eq, or, take }: any) => {
          const found = ctx.db.query("rows").filter((q: any) => {
            const all = eq.map((c: any) => q.eq(q.field(c.path), c.value));
            if (or) all.push(q.or(q.eq(q.field(or.path), or.a), q.eq(q.field(or.path), or.b)));
            return q.and(...all);
          });
          return (take ? await found.take(take) : await found.collect()).map((d: any) => d.n);
        },
      }),
    },
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-match-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { modules } as any));
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("each shows what the query returns when asked again", async () => {
    const subs = new SubscriptionManager(runtime, { cacheBytes: 0 });
    const r = random(7);
    // Not both 1 and true: SQLite's JSON functions call them equal, the check for what a write affects doesn't.
    const VALUES = [null, false, 1, 2, "1", "a", "a|b", "|", [1], { a: 1 }, long, `${long}x`];
    const PATHS = ["org", "owner", "profile.name"];
    const shown = new Map<string, { args: any; value: unknown }>();
    const watch = () => {
      const eq = Array.from({ length: 1 + r.below(3) }, () => ({ path: r.pick(PATHS), value: r.pick(VALUES) }));
      const args = { eq, ...(r.chance(0.2) && { or: { path: r.pick(PATHS), a: r.pick(VALUES), b: r.pick(VALUES) } }), ...(r.chance(0.3) && { take: 2 }) };
      const key = JSON.stringify(args);
      if (shown.has(key)) return;
      const seen = { args, value: undefined as unknown };
      shown.set(key, seen);
      return new Promise<void>((resolve) => subs.subscribe("t:find", args, null, (u) => (resolve(), (seen.value = u.ok ? u.value : u.error))));
    };
    for (let i = 0; i < 60; i++) await watch();

    const doc = (n: number) => ({ n, ...(r.chance(0.9) && { org: r.pick(VALUES) }), ...(r.chance(0.9) && { owner: r.pick(VALUES) }), ...(r.chance(0.7) && { profile: { name: r.pick(VALUES) } }) });
    const ids: string[] = [];
    for (let step = 0; step < 80; step++) {
      if (!ids.length || r.chance(0.4)) ids.push((await runtime.runMutation("t:add", { doc: doc(step) }, { settle: "all" } as any)) as string);
      else if (r.chance(0.8)) await runtime.runMutation("t:edit", { id: r.pick(ids), change: doc(step) }, { settle: "all" } as any);
      else await runtime.runMutation("t:drop", { id: ids.splice(r.below(ids.length), 1)[0] }, { settle: "all" } as any);
      await watch();
      if (step % 8 === 7) for (const s of shown.values()) expect({ args: s.args, value: s.value }).toEqual({ args: s.args, value: (await runtime.runQuery("t:find", s.args)).value });
    }
    expect([...shown.values()].filter((s) => (s.value as unknown[]).length).length).toBeGreaterThan(10);
  }, 60_000);
});

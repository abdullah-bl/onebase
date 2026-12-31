// Live queries over an aggregate: one re-runs only when an item that matters to it changed, and
// what it shows is always what asking again would answer, and what a plain sorted array gives.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "../src/components";
import { aggregate } from "../src/components/aggregate";
import { before, compareItems, compareKeys, type Edge, type Item } from "../src/components/aggregate/btree";
import type { Driver } from "../src/engine/driver";
import { Runtime } from "../src/engine/runtime";
import { SubscriptionManager } from "../src/engine/sync";
import { changesCovered } from "../src/engine/totals";
import { loadProjectCode } from "../src/project";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime, quiet } from "./helpers";

const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 60);

const schema = defineSchema({ scores: defineTable({ game: v.string(), key: v.any(), worth: v.number(), hidden: v.optional(v.boolean()) }) });
type Score = { game: string; key: any; worth: number; hidden?: boolean };
const components = defineComponents({
  byGame: aggregate({ table: "scores", sortKey: (d: Score) => d.key, sumValue: (d) => d.worth, namespace: (d) => d.game, filter: (d) => !d.hidden, maxNodeSize: 4 }),
  manual: aggregate<any, string>({ maxNodeSize: 5 }),
});

type Op = { do: "add"; doc: Score } | { do: "set"; id: string; doc: Partial<Score> } | { do: "remove"; id: string };
const apply = async (ctx: any, op: Op) => {
  if (op.do === "add") await ctx.db.insert("scores", op.doc);
  else if (op.do === "set") await ctx.db.patch(op.id, op.doc);
  else await ctx.db.delete(op.id);
};
const modules = {
  s: {
    ask: query({ args: { mount: v.string(), fn: v.string(), args: v.any() }, handler: (ctx: any, { mount, fn, args }) => ctx.components[mount][fn](args) }),
    /** Two answers in one query, as "#3 of 10" is. */
    rankOf: query({ args: { key: v.any() }, handler: async (ctx: any, { key }) => [await ctx.components.byGame.indexOf({ namespace: "a", key, order: "desc" }), await ctx.components.byGame.count({ namespace: "a" })] }),
    /** Several changes in one mutation; the ones in `undone` are rolled back again. */
    write: mutation({
      args: { ops: v.array(v.any()), undone: v.optional(v.array(v.any())) },
      handler: async (ctx: any, { ops, undone }) => {
        if (undone) await ctx.runMutation("s:fail", { ops: undone }).catch(() => {});
        for (const op of ops) await apply(ctx, op);
      },
    }),
    fail: mutation({
      args: { ops: v.array(v.any()) },
      handler: async (ctx: any, { ops }) => {
        for (const op of ops) await apply(ctx, op);
        await ctx.components.byGame.count({ namespace: "a" }); // the aggregate has seen them
        throw new Error("changed my mind");
      },
    }),
    manual: mutation({ args: { fn: v.string(), args: v.any() }, handler: (ctx: any, { fn, args }) => ctx.components.manual[fn](args) }),
  },
};

/** Small steps, so that equal keys, bounds on a key and empty namespaces come up all the time. */
function randomness(seed: number) {
  const int = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), (seed >> 8) % n);
  const pick = <T>(list: T[]): T => list[int(list.length)]!;
  const key = () => pick<() => any>([() => int(12), () => int(12), () => int(12) / 2, () => pick(["", "a", "b", "Z", "é"]), () => [int(3), pick(["x", "y"])], () => pick([null, true, false, { a: int(2) }])])();
  const bound = () => (int(3) === 0 ? undefined : { key: key(), inclusive: int(2) === 0 });
  const order = () => pick(["asc", "desc", undefined] as const);
  const doc = (): Score => ({ game: pick(["a", "a", "b"]), key: key(), worth: int(8) === 0 ? int(10) / 10 : int(5) });
  const question = (): [fn: string, args: any] => {
    const namespace = pick(["a", "a", "b", "none"]);
    const bounds = int(4) === 0 ? undefined : { lower: bound(), upper: bound() };
    return pick<() => [string, any]>([
      () => ["count", { namespace, bounds }],
      () => ["sum", { namespace, bounds }],
      () => ["indexOf", { namespace, key: key(), order: order() }],
      () => ["indexOf", { namespace, key: key(), id: pick(["", "m1", "zz"]), order: order() }],
      () => ["at", { namespace, index: int(15) - 1, order: order() }],
      () => [pick(["min", "max"]), { namespace }],
      () => ["paginate", { namespace, bounds, numItems: int(5), order: order(), cursor: int(3) ? null : JSON.stringify({ k: key(), id: "m1" }) }],
    ])();
  };
  return { int, pick, key, doc, question };
}

const shown = (x: Item | undefined) => (x ? { key: x.k, id: x.id, sumValue: x.s } : null);
/** The answer from a plain sorted array. */
function expected(all: Item[], fn: string, a: any): unknown {
  const items = [...all].sort(compareItems);
  const from: Edge | undefined = a.bounds?.lower && { k: a.bounds.lower.key, after: !a.bounds.lower.inclusive };
  const to: Edge | undefined = a.bounds?.upper && { k: a.bounds.upper.key, after: a.bounds.upper.inclusive };
  const within = items.filter((x) => (!from || !before(from)(x)) && (!to || before(to)(x)));
  const crossed = from && to && compareKeys(from.k, to.k) >= 0;
  const down = a.order === "desc";
  const inOrder = down ? items.toReversed() : items;
  if (fn === "count") return within.length;
  if (fn === "sum") return crossed ? undefined : within.reduce((n, x) => n + x.s, 0);
  if (fn === "indexOf") {
    const c = (x: Item) => (a.id === undefined ? compareKeys(x.k, a.key) : compareItems(x, { k: a.key, id: a.id }));
    return items.filter((x) => (down ? c(x) > 0 : c(x) < 0)).length;
  }
  if (fn === "at") return shown(inOrder[a.index]);
  if (fn === "min") return shown(items[0]);
  if (fn === "max") return shown(items.at(-1));
  if (crossed) return undefined;
  const last = a.cursor ? JSON.parse(a.cursor) : null;
  // A cursor before the bounds isn't one that paginate() gave.
  if (last && (from || to)) return undefined;
  const rest = (down ? within.toReversed() : within).filter((x) => !last || (down ? compareItems(x, last) < 0 : compareItems(x, last) > 0));
  const page = rest.slice(0, a.numItems);
  return { page: page.map(shown), isDone: rest.length <= a.numItems, continueCursor: page.length ? JSON.stringify({ k: page.at(-1)!.k, id: page.at(-1)!.id }) : (a.cursor ?? "") };
}

const close = (a: unknown, b: unknown) => (typeof b === "number" ? expect(a as number).toBeCloseTo(b, 9) : expect(a).toEqual(b as any));

for (const D of DRIVERS) describe(`${D.name}: live queries over an aggregate`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let subs: SubscriptionManager;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-live-aggregate-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules, components: components as any }));
    await runtime.hooksReady();
    subs = new SubscriptionManager(runtime);
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = (mount: string, fn: string, args: any) => runtime.runQuery("s:ask", { mount, fn, args }).then((r) => r.value);
  const write = (ops: Op[], undone?: Op[]) => runtime.runMutation("s:write", { ops, undone });
  const docs = async () => (await runtime.adminRead((db) => db.query("scores").collect())) as unknown as (Score & { _id: string })[];
  /** Subscribes, and keeps the latest value. */
  const watch = async (mount: string, fn: string, args: any, manager = subs) => {
    const w = { mount, fn, args, value: undefined as unknown, off: () => {} };
    await new Promise<void>((first) => (w.off = manager.subscribe("s:ask", { mount, fn, args }, null, (u) => ((w.value = u.ok ? u.value : u), first()))));
    return w;
  };
  const settled = async (manager: SubscriptionManager) => {
    while (manager.waiting || (manager as any).executing.size || (manager as any).pumping) await Bun.sleep(1);
  };

  /** What's stored: every node reached once, its totals those of the nodes below, and in the leaves exactly `board`. */
  const checkTrees = async (board: (Item & { ns: string })[]) => {
    const [trees, nodes] = (await runtime.adminRead(async (db) => [await db.query("byGame.trees").collect(), await db.query("byGame.nodes").collect()])) as any[][];
    const byId = new Map(nodes!.map((n) => [n._id, n]));
    const found: (Item & { ns: string })[] = [];
    const walk = (id: string, ns: string, depth: number): { count: number; sum: number; first: Item | undefined; depth: number } => {
      const node = byId.get(id);
      expect(byId.delete(id)).toBe(true);
      expect(Math.max(node.items.length, node.children.length)).toBeLessThanOrEqual(4);
      if (node.leaf) {
        found.push(...node.items.map((x: Item) => ({ ns, ...x })));
        return { count: node.items.length, sum: node.items.reduce((n: number, x: Item) => n + x.s, 0), first: node.items[0], depth };
      }
      const below = node.children.map((c: any) => {
        const is = walk(c.node, ns, depth + 1);
        expect(c.count).toBe(is.count);
        expect(c.sum).toBeCloseTo(is.sum, 9);
        expect(c.first).toEqual(is.first);
        return is;
      });
      expect(new Set(below.map((b: any) => b.depth)).size).toBe(1);
      return { count: below.reduce((n: number, b: any) => n + b.count, 0), sum: below.reduce((n: number, b: any) => n + b.sum, 0), first: below[0].first, depth: below[0].depth };
    };
    for (const tree of trees!) {
      const is = walk(tree.root, JSON.parse(tree.ns), 0);
      expect(tree.count).toBe(is.count);
      expect(tree.sum).toBeCloseTo(is.sum, 9);
    }
    expect([...byId.keys()]).toEqual([]); // nothing left behind
    const sorted = (list: (Item & { ns: string })[]) => list.map(({ ns, k, id, s }) => ({ ns, k, id, s })).sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : compareItems(a, b)));
    expect(sorted(found)).toEqual(sorted(board));
  };

  test("random changes: live answers, fresh ones and a plain array agree", async () => {
    const seed = Number(process.env.FUZZ_SEED ?? 11);
    const r = randomness(seed);
    // On a shared database, a second server that hears about the changes.
    const other = driver.shared ? new Runtime({ driver: D.make(dir), schema, modules, components: components as any, log: quiet }) : null;
    try {
      await other?.init();
      const far = other && new SubscriptionManager(other);
      const live = [];
      for (let i = 0; i < 80; i++) {
        const [fn, args] = r.question();
        live.push(await watch(i % 3 ? "byGame" : "manual", fn, args, far && i % 2 ? far : subs));
      }
      let manual: (Item & { ns: string })[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const known = await docs();
        const op = (): Op => {
          const victim = known.length ? r.pick(known) : null;
          if (!victim || r.int(3) === 0) return { do: "add", doc: r.doc() };
          if (r.int(4) === 0) return known.splice(known.indexOf(victim), 1), { do: "remove", id: victim._id };
          return { do: "set", id: victim._id, doc: r.pick<() => Partial<Score>>([() => ({ key: r.key() }), () => ({ worth: r.int(5) }), () => ({ hidden: !victim.hidden }), () => r.doc()])() };
        };
        // Now and then so many that the tree splits and shrinks several times over in one mutation.
        const several = () => Array.from({ length: 1 + (r.int(5) ? r.int(3) : r.int(40)) }, op);
        if (r.int(4) === 0) {
          // Not waiting for one another, and for the live queries only at the end.
          await Promise.all([1, 2, 3].map((i) => runtime.runMutation("s:write", { ops: several() }, { settle: i === 3 ? "all" : "none" })));
        } else await write(several(), r.int(4) === 0 ? several() : undefined);
        // The one fed by hand.
        const x = { ns: r.pick(["a", "b"]), k: r.key(), id: `m${round}`, s: r.int(5) };
        const old = manual.length ? r.pick(manual) : null;
        const what = r.int(8);
        if (what === 0) {
          await runtime.runMutation("s:manual", { fn: "clear", args: { namespace: x.ns } });
          manual = manual.filter((m) => m.ns !== x.ns);
        } else if (old && what < 3) {
          await runtime.runMutation("s:manual", { fn: "delete", args: { namespace: old.ns, key: old.k, id: old.id } });
          manual = manual.filter((m) => m !== old);
        } else if (old && what < 6) {
          await runtime.runMutation("s:manual", { fn: "replace", args: { from: { namespace: old.ns, key: old.k, id: old.id }, to: { namespace: x.ns, key: x.k, id: x.id, sumValue: x.s } } });
          manual = [...manual.filter((m) => m !== old), x];
        } else {
          await runtime.runMutation("s:manual", { fn: "insert", args: { namespace: x.ns, key: x.k, id: x.id, sumValue: x.s } });
          manual.push(x);
        }
        await settled(subs);
        const fresh: unknown[] = await Promise.all(live.map((w) => ask(w.mount, w.fn, w.args)));
        // The other server hears a moment later.
        for (let i = 0; far && i < 400 && !live.every((w, j) => Bun.deepEquals(w.value, fresh[j])); i++) await Bun.sleep(5);
        const board = (await docs()).filter((d) => !d.hidden).map((d) => ({ ns: d.game, k: d.key, id: d._id, s: d.worth }));
        for (const [i, w] of live.entries()) {
          expect({ seed, round, ...w, off: null }).toEqual({ seed, round, ...w, off: null, value: fresh[i] });
          const model = expected((w.mount === "manual" ? manual : board).filter((d) => d.ns === w.args.namespace), w.fn, w.args);
          if (model !== undefined) close(fresh[i], model);
        }
        await checkTrees(board);
        // Some leave and others come, so that queries start at every state of the tree.
        for (let i = 0; i < 4; i++) {
          const at = r.int(live.length);
          live[at]!.off();
          const [fn, args] = r.question();
          live[at] = await watch(live[at]!.mount, fn, args, far && at % 2 ? far : subs);
        }
      }
    } finally {
      other?.stop();
      await other?.driver.close();
    }
  }, 120_000);

  test("only the queries for which it makes a difference re-run", async () => {
    await write(Array.from({ length: 40 }, (_, i) => ({ do: "add", doc: { game: "a", key: i * 10, worth: 1 } })));
    const all = await docs();
    const idOf = (key: number) => all.find((d) => d.key === key)!._id;
    const namespace = "a";
    const ranks = await Promise.all(Array.from({ length: 40 }, (_, i) => watch("byGame", "indexOf", { namespace, key: i * 10, order: "desc" })));
    const rest = {
      count: await watch("byGame", "count", { namespace }),
      low: await watch("byGame", "count", { namespace, bounds: { upper: { key: 100, inclusive: true } } }),
      sumLow: await watch("byGame", "sum", { namespace, bounds: { upper: { key: 100, inclusive: true } } }),
      top: await watch("byGame", "max", { namespace }),
      page: await watch("byGame", "paginate", { namespace, numItems: 5, order: "desc" }),
    };
    const runs = countRuns(runtime);
    const reran = async (ops: Op[]) => {
      for (const k of Object.keys(runs)) delete runs[k];
      await write(ops);
      const names = Object.keys(runs).map((k) => JSON.parse(k.slice("s:ask".length)));
      const others = names.filter((n) => n.fn !== "indexOf");
      const name = (n: any) => Object.entries(rest).find(([, w]) => w.fn === n.fn && JSON.stringify(w.args) === JSON.stringify(n.args))![0];
      return { ranks: names.length - others.length, others: others.map(name).sort() };
    };
    // A better score, but still between the same two players: only whoever asked about 200 has someone above now.
    expect(await reran([{ do: "set", id: idOf(200), doc: { key: 205 } }])).toEqual({ ranks: 1, others: [] });
    expect(await reran([{ do: "set", id: idOf(200), doc: { key: 207 } }])).toEqual({ ranks: 0, others: [] });
    // One that overtakes three.
    expect(await reran([{ do: "set", id: idOf(200), doc: { key: 235 } }])).toEqual({ ranks: 3, others: [] });
    // Someone new, last: everyone's rank stays.
    expect(await reran([{ do: "add", doc: { game: "a", key: -1, worth: 1 } }])).toEqual({ ranks: 0, others: ["count", "low", "sumLow"] });
    // Someone new, first: everyone's changes.
    expect(await reran([{ do: "add", doc: { game: "a", key: 1000, worth: 1 } }])).toEqual({ ranks: 40, others: ["count", "page", "top"] });
    // The same place, worth more.
    expect(await reran([{ do: "set", id: idOf(50), doc: { worth: 3 } }])).toEqual({ ranks: 0, others: ["sumLow"] });
    expect(await reran([{ do: "add", doc: { game: "b", key: 5, worth: 1 } }])).toEqual({ ranks: 0, others: [] });
    expect(ranks.map((w) => w.value)).toEqual(await Promise.all(ranks.map((w) => ask("byGame", "indexOf", w.args))));
    // Many in one mutation count as each of them would: these are all between the players at 150 and 160.
    expect(await reran(Array.from({ length: 30 }, (_, i) => ({ do: "add", doc: { game: "a", key: 151 + i / 10, worth: 1 } })))).toEqual({ ranks: 16, others: ["count"] });
    const added = (await docs()).filter((d) => d.key >= 151 && d.key < 154);
    expect(added.length).toBe(30);
    expect(await reran(added.map((d) => ({ do: "set", id: d._id, doc: { key: d.key + 4 } })))).toEqual({ ranks: 0, others: [] });
    expect(await reran([...added.map((d) => ({ do: "set", id: d._id, doc: { key: d.key + 1 } }) as Op), { do: "add", doc: { game: "b", key: 1, worth: 1 } }])).toEqual({ ranks: 0, others: [] });
    expect(ranks.map((w) => w.value)).toEqual(await Promise.all(ranks.map((w) => ask("byGame", "indexOf", w.args))));
  });

  test("a mutation writes each node and each tree once, however many documents it changes", async () => {
    await write(Array.from({ length: 200 }, (_, i) => ({ do: "add", doc: { game: i % 4 ? "a" : "b", key: i, worth: 1 } })));
    const before = await docs();
    const updated: string[] = [];
    const transaction = driver.write.bind(driver);
    driver.write = (fn, committed) =>
      transaction((tx) => {
        updated.length = 0; // it may run again
        return fn({ ...tx, run: (sql, params) => (/^UPDATE documents/.test(sql) && updated.push(params!.at(-1) as string), tx.run(sql, params)) });
      }, committed);
    try {
      await write([
        ...before.slice(0, 80).map((d) => ({ do: "set", id: d._id, doc: { key: d.key + 0.5 } }) as Op),
        ...before.slice(80, 120).map((d) => ({ do: "set", id: d._id, doc: { game: d.game === "a" ? "b" : "a" } }) as Op),
        ...before.slice(120, 160).map((d) => ({ do: "remove", id: d._id }) as Op),
        ...Array.from({ length: 60 }, (_, i) => ({ do: "add", doc: { game: "a", key: i * 3, worth: 2 } }) as Op),
      ]);
    } finally {
      driver.write = transaction;
    }
    expect(updated.length).toBeGreaterThan(130); // 120 documents, and the nodes and trees
    expect(updated.length).toBe(new Set(updated).size);
    await checkTrees((await docs()).map((d) => ({ ns: d.game, k: d.key, id: d._id, s: d.worth })));
  });

  test("a change that doesn't say which item it was re-runs them all", async () => {
    await write([{ do: "add", doc: { game: "a", key: 1, worth: 1 } }]);
    const rank = await watch("byGame", "indexOf", { namespace: "a", key: 0 });
    const runs = countRuns(runtime);
    // As from a server of an earlier version.
    await runtime.adminWrite(async (db) => {
      const tree = (await db.query("byGame.trees").first())!;
      await db.patch(tree._id, { count: 1 });
    });
    expect(Object.values(runs)).toEqual([1]);
    expect(rank.value).toBe(0);
  });

  test("a query that also reads the count re-runs for it", async () => {
    await write([{ do: "add", doc: { game: "a", key: 5, worth: 1 } }]);
    let value: unknown;
    subs.subscribe("s:rankOf", { key: 5 }, null, (u) => (value = u.ok && u.value));
    await settled(subs);
    expect(value).toEqual([0, 1]);
    await write([{ do: "add", doc: { game: "a", key: 1, worth: 1 } }]);
    expect(value).toEqual([0, 2]);
  });
});

test("sums with fractions, and changes of unknown or both items, are judged on the safe side", () => {
  const item = (k: number, s: number): Item => ({ k, id: `i${k}`, s });
  const to: Edge = { k: 10, after: true };
  expect(changesCovered({ of: "sum", to }, { added: item(20, 3) })).toBe(false);
  expect(changesCovered({ of: "sum", to }, { added: item(20, 0.1) })).toBe(true);
  expect(changesCovered({ of: "sum", to }, { removed: item(1, 3), added: item(2, 3) })).toBe(false);
  expect(changesCovered({ of: "sum", to }, { removed: item(1, 3), added: item(2, 4) })).toBe(true);
  expect(changesCovered({ of: "items", to }, { removed: item(1, 3), added: item(2, 3) })).toBe(true);
  // Bounds the wrong way round: a sum of minus what's between them.
  expect(changesCovered({ of: "sum", from: { k: 30, after: false }, to }, { added: item(20, 3) })).toBe(true);
});

test("what a query depends on comes back from query workers too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onebase-live-aggregate-workers-"));
  const files: Record<string, string> = {
    "schema.ts": `import { defineSchema, defineTable } from "onebase/server"; import { v } from "onebase/values"; export default defineSchema({ scores: defineTable({ points: v.number() }) });`,
    "components.ts": `import { defineComponents } from "onebase/components"; import { aggregate } from "onebase/components/aggregate"; export default defineComponents({ board: aggregate({ table: "scores", sortKey: (d: any) => d.points }) });`,
    "s.ts": `import { mutation, query } from "onebase/server"; import { v } from "onebase/values";
      export const add = mutation({ args: { points: v.number() }, handler: (ctx, a) => ctx.db.insert("scores", a) });
      export const rank = query({ args: { points: v.number() }, handler: async (ctx: any, { points }) => ({ rank: await ctx.components.board.indexOf({ key: points, order: "desc" }), worker: !Bun.isMainThread }) });`,
  };
  const project = join(dir, "onebase");
  mkdirSync(join(project, "_generated"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
  writeFileSync(join(project, "_generated", "api.ts"), `import { anyApi } from "onebase/server"; export const api: any = anyApi; export const internal: any = anyApi;`);
  const code = await loadProjectCode(project);
  // Every background re-run goes to a worker.
  const { driver, runtime } = await openRuntime(() => DRIVERS[0]!.make(dir), { ...code, queryWorkers: 1, queryWorkersAfterMs: 0 });
  await runtime.hooksReady();
  const subs = new SubscriptionManager(runtime);
  const add = (points: number) => runtime.runMutation("s:add", { points }, { settle: "none" });
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 1000 && !ready(); i++) await Bun.sleep(5);
    expect(ready()).toBe(true);
  };
  try {
    let latest: any;
    subs.subscribe("s:rank", { points: 10 }, null, (u) => (latest = u.ok && u.value));
    await until(() => !!latest);
    await add(20);
    await until(() => latest.rank === 1);
    expect(latest).toEqual({ rank: 1, worker: true });
    const { runs } = subs.counts;
    await add(5); // below: no difference
    expect(subs.waiting).toBe(0);
    expect(subs.counts.runs).toBe(runs);
    await add(30);
    await until(() => latest.rank === 2);
    expect(subs.counts.runs).toBe(runs + 1);
  } finally {
    runtime.stop();
    await driver.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

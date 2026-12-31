// Counts, sums, ranks and "the n-th item" over a table, in O(log n), kept in step with the table
// by a table hook (or fed by hand).
//
//   // onebase/components.ts
//   export default defineComponents({
//     leaderboard: aggregate({ table: "scores", sortKey: (d: Doc<"scores">) => d.points, sumValue: (d) => d.points }),
//   });
//   // in a query
//   const players = await ctx.components.leaderboard.count();
//   const rank = await ctx.components.leaderboard.indexOf({ key: points, order: "desc" });

import {
  componentServer,
  defineComponent,
  splitMountOptions,
  tableChangesValidator,
  type ComponentFn,
  type HookStatus,
  type Mount,
  type MountOptions,
} from "..";
import { deleteAll } from "../portions";
import { defineSchema, defineTable, type DataModelFromSchema } from "../../schema";
import { v } from "../../values";
import type { Cover, ItemChange } from "../../engine/totals";
import { at, before, compareItems, countBefore, insert, remove, type Edge, type Item, type NodeDoc, type NodeFields, type Store } from "./btree";

export { compareKeys } from "./btree";

const item = v.object({ k: v.any(), id: v.string(), s: v.number() });
const schema = defineSchema({
  /** One tree per namespace (the JSON of the namespace value). */
  trees: defineTable({ ns: v.string(), root: v.string(), count: v.number(), sum: v.number() }).index("by_ns", ["ns"]),
  nodes: defineTable({
    leaf: v.boolean(),
    items: v.array(item),
    children: v.array(v.object({ node: v.string(), count: v.number(), sum: v.number(), first: item })),
  }),
});

type Config = {
  /** The app table to follow. Without it, the app adds and removes items itself (insert / delete / replace). */
  table?: string;
  sortKey?: (doc: any) => unknown;
  sumValue?: (doc: any) => number;
  namespace?: (doc: any) => unknown;
  filter?: (doc: any) => boolean;
  /** Items per tree node (default 32). */
  maxNodeSize?: number;
};

const DEFAULT_NODE_SIZE = 32;
const { query, mutation, internalMutation } = componentServer<DataModelFromSchema<typeof schema>, Config>();
type Ctx = { db: any; config: Config };
/**
 * What the engine gives components besides that, for totals only (see engine/totals.ts): a live
 * query says which items its answer depends on, a write which item it took out and put in.
 */
type Totals<T> = { totals: T };
type TotalsReader = { read<T>(read: (db: any) => Promise<{ value: T; covers?: Cover[] }>): Promise<T> };
type TotalsWriter = { patch(id: string, value: object, items: ItemChange | ItemChange[]): Promise<void> };

/** Node reads cached for the length of one call: a query walks the same top nodes again and again. */
function store(db: any): Store {
  const cache = new Map<string, NodeDoc>();
  return {
    async node(id) {
      let node = cache.get(id);
      if (!node) {
        node = (await db.get(id)) as NodeDoc | null ?? undefined;
        if (!node) throw new Error(`Aggregate node ${id} is missing; reset the component's data.`);
        cache.set(id, node);
      }
      return node;
    },
    async newNode(fields) {
      const id = await db.insert("nodes", fields);
      cache.set(id, { _id: id, ...fields });
      return id;
    },
    async saveNode(id, fields) {
      await db.patch(id, fields);
      cache.set(id, { ...(cache.get(id) as NodeDoc), ...fields, _id: id });
    },
    async deleteNode(id) {
      await db.delete(id);
      cache.delete(id);
    },
  };
}

/**
 * Many changes at once. They work on the nodes in memory, one after the other, and what they
 * changed is written at the end: each node once, however many of them it holds.
 */
class Batch implements Store {
  private readonly stored: Store;
  private readonly changed = new Map<string, NodeDoc>();
  /** The namespaces' trees as they are now, and which items came and went. */
  readonly trees = new Map<string, { tree: Tree; moves: ItemChange[] }>();

  constructor(private readonly ctx: Ctx) {
    this.stored = store(ctx.db);
  }

  async node(id: string) {
    return this.changed.get(id) ?? this.stored.node(id);
  }
  newNode(fields: NodeFields) {
    return this.stored.newNode(fields); // written now, since the database gives it its id
  }
  async saveNode(id: string, fields: Partial<NodeFields>) {
    this.changed.set(id, { ...(await this.node(id)), ...fields });
  }
  deleteNode(id: string) {
    this.changed.delete(id);
    return this.stored.deleteNode(id);
  }

  async write() {
    for (const [id, { leaf, items, children }] of this.changed) await this.stored.saveNode(id, { leaf, items, children });
    for (const { tree, moves } of this.trees.values()) await saveTree(this.ctx, tree, moves);
  }
}

const saveTree = (ctx: Ctx, { _id, root, count, sum }: Tree, items: ItemChange | ItemChange[]) =>
  (ctx as unknown as Totals<TotalsWriter>).totals.patch(_id, { root, count, sum }, items);

const nsKey = (namespace: unknown) => JSON.stringify(namespace ?? null);

/** A key as stored: undefined becomes null, and it must be plain data. */
function storedKey(key: unknown): unknown {
  if (key === undefined) return null;
  const json = JSON.stringify(key);
  if (json === undefined) throw new Error(`Aggregate keys must be numbers, strings, booleans, null, arrays or objects, got ${typeof key}.`);
  return JSON.parse(json);
}

type Tree = { _id: string; root: string; count: number; sum: number };

async function getTree(db: any, namespace: unknown): Promise<Tree | null> {
  return db.query("trees").withIndex("by_ns", (q: any) => q.eq("ns", nsKey(namespace))).unique();
}

/**
 * Takes an item out of a namespace, puts one in, or both: a changed document is one change, so that
 * live queries can tell when it makes no difference to them. Returns whether it found the one to take out.
 */
async function update(ctx: Ctx, namespace: unknown, out: { k: unknown; id: string } | null, added: Item | null, batch?: Batch): Promise<boolean> {
  const s = batch ?? store(ctx.db);
  const ns = nsKey(namespace);
  const known = batch?.trees.get(ns);
  let tree = known?.tree ?? (await getTree(ctx.db, namespace));
  let removed: Item | null = null;
  if (tree && out) {
    const r = await remove(s, tree.root, out);
    removed = r.removed;
    if (removed) tree = { ...tree, root: r.root, count: tree.count - 1, sum: tree.sum - removed.s };
  }
  if (added) {
    if (!tree) {
      const root = await s.newNode({ leaf: true, items: [], children: [] });
      const id = await ctx.db.insert("trees", { ns, root, count: 0, sum: 0 });
      tree = { _id: id, root, count: 0, sum: 0 };
    }
    const root = await insert(s, tree.root, added, ctx.config.maxNodeSize ?? DEFAULT_NODE_SIZE);
    tree = { ...tree, root, count: tree.count + 1, sum: tree.sum + added.s };
  }
  if (tree && (removed || added)) {
    const move: ItemChange = { removed: removed ?? undefined, added: added ?? undefined };
    if (known) Object.assign(known, { tree }).moves.push(move);
    else if (batch) batch.trees.set(ns, { tree, moves: [move] });
    else await saveTree(ctx, tree, move);
  }
  return removed !== null;
}

/** What a document of the followed table contributes, or null when `filter` leaves it out. */
function itemOf(config: Config, doc: any): { namespace: unknown; item: Item } | null {
  if (config.filter && !config.filter(doc)) return null;
  const s = config.sumValue ? config.sumValue(doc) : 0;
  if (typeof s !== "number" || !Number.isFinite(s)) throw new Error(`aggregate sumValue must return a finite number, got ${String(s)} for ${doc._id}.`);
  return { namespace: config.namespace ? (config.namespace(doc) ?? null) : null, item: { k: storedKey(config.sortKey!(doc)), id: doc._id, s } };
}

// ---- Queries ----

const bound = v.optional(v.object({ key: v.any(), inclusive: v.boolean() }));
const boundsArg = v.optional(v.object({ lower: bound, upper: bound }));
type Bound = { key: unknown; inclusive: boolean } | undefined;

/** Reads a namespace's tree, or answers `none` if there isn't one. `covers` are the items the answer depends on. */
function overTree<T>(ctx: unknown, namespace: unknown, none: T, read: (s: Store, tree: Tree) => Promise<{ value: T; covers?: Cover[] }>): Promise<T> {
  return (ctx as Totals<TotalsReader>).totals.read(async (db) => {
    const tree = await getTree(db, namespace);
    return tree ? read(store(db), tree) : { value: none };
  });
}

/** Whether a key is plain data, which can be kept with a live query and sent to other threads. */
const plain = (k: unknown): boolean => k === null || typeof k === "string" || typeof k === "boolean" || Number.isFinite(k) || (Array.isArray(k) && k.every(plain));
/** A copy, since the app may change an array it passed or got. */
const kept = (e: Edge | undefined): Edge | undefined => e && { ...e, k: Array.isArray(e.k) ? structuredClone(e.k) : e.k };
const covering = (...covers: Cover[]): Cover[] | undefined =>
  covers.every((c) => [c.from, c.to].every((e) => !e || plain(e.k))) ? covers.map((c) => ({ of: c.of, from: kept(c.from), to: kept(c.to) })) : undefined;

/** Positions (in key order) of the first item within the bounds and just past the last, and the edges between items there. */
async function range(s: Store, tree: Tree, bounds?: { lower?: Bound; upper?: Bound }) {
  const from: Edge | undefined = bounds?.lower && { k: bounds.lower.key, after: !bounds.lower.inclusive };
  const to: Edge | undefined = bounds?.upper && { k: bounds.upper.key, after: bounds.upper.inclusive };
  const lower = from ? await countBefore(s, tree.root, before(from)) : { count: 0, sum: 0 };
  const upper = to ? await countBefore(s, tree.root, before(to)) : { count: tree.count, sum: tree.sum };
  return { lower, upper, from, to };
}

const out = (x: Item | null) => (x ? { key: x.k, id: x.id, sumValue: x.s } : null);

/** How many items (within `bounds`, if given). */
const count = query({
  args: { namespace: v.optional(v.any()), bounds: boundsArg },
  handler: (ctx, { namespace, bounds }) =>
    overTree(ctx, namespace, 0, async (s, tree) => {
      const { lower, upper, from, to } = await range(s, tree, bounds);
      return { value: Math.max(0, upper.count - lower.count), covers: covering({ of: "count", from, to }) };
    }),
});

/** The total of sumValue over the items (within `bounds`, if given). */
const sum = query({
  args: { namespace: v.optional(v.any()), bounds: boundsArg },
  handler: (ctx, { namespace, bounds }) =>
    overTree(ctx, namespace, 0, async (s, tree) => {
      const { lower, upper, from, to } = await range(s, tree, bounds);
      // With fractions in the tree, items outside the bounds can change the last digits too.
      const whole = [tree.sum, lower.sum, upper.sum].every(Number.isSafeInteger);
      return { value: upper.sum - lower.sum, covers: whole ? covering({ of: "sum", from, to }) : undefined };
    }),
});

/**
 * How many items come before `key` (in "desc" order: after it). With `id`, the position of that
 * exact item; without, of the first item with this key: a rank.
 */
const indexOf = query({
  args: { namespace: v.optional(v.any()), key: v.any(), id: v.optional(v.string()), order: v.optional(v.union(v.literal("asc"), v.literal("desc"))) },
  handler: (ctx, { namespace, key, id, order }) =>
    overTree(ctx, namespace, 0, async (s, tree) => {
      const edge: Edge = { k: storedKey(key), id, after: order === "desc" };
      const { count } = await countBefore(s, tree.root, before(edge));
      return order === "desc"
        ? { value: tree.count - count, covers: covering({ of: "count", from: edge }) }
        : { value: count, covers: covering({ of: "count", to: edge }) };
    }),
});

/** An item stays at its position for as long as it's there and as many come before it (in "desc" order: after it). */
const atPosition = (ctx: unknown, namespace: unknown, index: number, order: "asc" | "desc" = "asc") =>
  overTree(ctx, namespace, null, async (s, tree) => {
    if (!Number.isInteger(index) || index < 0 || index >= tree.count) return { value: null, covers: covering({ of: "count" }) };
    const x = (await at(s, tree.root, order === "desc" ? tree.count - 1 - index : index))!;
    const [from, to] = [false, true].map((after): Edge => ({ k: x.k, id: x.id, after }));
    return { value: out(x), covers: covering({ of: "items", from, to }, order === "desc" ? { of: "count", from: to } : { of: "count", to: from }) };
  });

/** The item at a 0-based position, in key order or (with order: "desc") from the largest. */
const atIndex = query({
  args: { namespace: v.optional(v.any()), index: v.number(), order: v.optional(v.union(v.literal("asc"), v.literal("desc"))) },
  handler: (ctx, { namespace, index, order }) => atPosition(ctx, namespace, index, order),
});

const min = query({
  args: { namespace: v.optional(v.any()) },
  handler: (ctx, { namespace }) => atPosition(ctx, namespace, 0),
});

const max = query({
  args: { namespace: v.optional(v.any()) },
  handler: (ctx, { namespace }) => atPosition(ctx, namespace, 0, "desc"),
});

/** Items in key order (or "desc"), a page at a time; pass back continueCursor for the next page. */
const paginate = query({
  args: {
    namespace: v.optional(v.any()),
    bounds: boundsArg,
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.number(),
    order: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
  },
  handler: (ctx, { namespace, bounds, cursor, numItems, order }) =>
    overTree(ctx, namespace, { page: [] as ReturnType<typeof out>[], isDone: true, continueCursor: cursor ?? "" }, async (s, tree) => {
      const { lower, upper, from, to } = await range(s, tree, bounds);
      const desc = order === "desc";
      const last = cursor ? (JSON.parse(cursor) as { k: unknown; id: string }) : null;
      // Where the page starts: after the last item of the one before, or at the bound.
      const start: Edge | undefined = last ? { ...last, after: !desc } : desc ? to : from;
      const begin = last ? (await countBefore(s, tree.root, before(start!))).count : desc ? upper.count : lower.count;
      const page: Item[] = [];
      let i = desc ? begin - 1 : begin;
      for (; (desc ? i >= lower.count : i < upper.count) && page.length < numItems; i += desc ? -1 : 1) page.push((await at(s, tree.root, i))!);
      const isDone = desc ? i < lower.count : i >= upper.count;
      // It isn't the last page for as long as the item after it is there, so that one matters too.
      const next = isDone ? null : (await at(s, tree.root, i))!;
      const end: Edge | undefined = next ? { k: next.k, id: next.id, after: !desc } : desc ? from : to;
      return {
        value: { page: page.map(out), isDone, continueCursor: page.length ? JSON.stringify({ k: page.at(-1)!.k, id: page.at(-1)!.id }) : (cursor ?? "") },
        covers: covering({ of: "items", ...(desc ? { from: end, to: start } : { from: start, to: end }) }),
      };
    }),
});

/** Whether the aggregate has caught up with its table (it counts only part of it while backfilling). */
const status = query({
  args: {},
  handler: async (ctx): Promise<HookStatus | { table: null; state: "ready"; ready: true }> =>
    ctx.config.table ? ctx.hooks.status(ctx.config.table) : { table: null, state: "ready", ready: true },
});

// ---- Manual mode ----

function manualOnly(config: Config) {
  if (config.table) throw new Error(`This aggregate follows table "${config.table}" and updates itself; it can't be changed by hand.`);
}

const insertItem = mutation({
  args: { namespace: v.optional(v.any()), key: v.any(), id: v.string(), sumValue: v.optional(v.number()) },
  handler: async (ctx, { namespace, key, id, sumValue }) => {
    manualOnly(ctx.config);
    await update(ctx, namespace, null, { k: storedKey(key), id, s: sumValue ?? 0 });
    return null;
  },
});

const deleteItem = mutation({
  args: { namespace: v.optional(v.any()), key: v.any(), id: v.string() },
  handler: async (ctx, { namespace, key, id }) => {
    manualOnly(ctx.config);
    return update(ctx, namespace, { k: storedKey(key), id }, null);
  },
});

const replaceItem = mutation({
  args: {
    from: v.object({ namespace: v.optional(v.any()), key: v.any(), id: v.string() }),
    to: v.object({ namespace: v.optional(v.any()), key: v.any(), id: v.string(), sumValue: v.optional(v.number()) }),
  },
  handler: async (ctx, { from, to }) => {
    manualOnly(ctx.config);
    const item = { k: storedKey(to.key), id: to.id, s: to.sumValue ?? 0 };
    const within = nsKey(from.namespace) === nsKey(to.namespace);
    if (!(await update(ctx, from.namespace, { k: storedKey(from.key), id: from.id }, within ? item : null))) throw new Error(`Item ${from.id} isn't in the aggregate.`);
    if (!within) await update(ctx, to.namespace, null, item);
    return null;
  },
});

// ---- Following a table ----

const onChange = internalMutation({
  args: tableChangesValidator,
  handler: async (ctx, { changes }) => {
    const batch = new Batch(ctx);
    for (const change of changes) {
      const before = change.before ? itemOf(ctx.config, change.before) : null;
      const after = change.after ? itemOf(ctx.config, change.after) : null;
      if (before && after && nsKey(before.namespace) === nsKey(after.namespace)) {
        if (compareItems(before.item, after.item) === 0 && before.item.s === after.item.s) continue;
        await update(ctx, after.namespace, before.item, after.item, batch);
        continue;
      }
      if (before) await update(ctx, before.namespace, before.item, null, batch);
      if (after) await update(ctx, after.namespace, null, after.item, batch);
    }
    await batch.write();
    return null;
  },
});

/** Deletes what was built, a batch at a time; done once nothing is left. */
const reset = internalMutation({
  args: {},
  handler: async (ctx) => {
    const batch = [...(await ctx.db.query("nodes").take(200)), ...(await ctx.db.query("trees").take(200))];
    await deleteAll(ctx.db, batch);
    return { done: batch.length === 0 };
  },
});

/** Empties a namespace (or, without one, the aggregate). Manual mode only. */
const clear = mutation({
  args: { namespace: v.optional(v.any()) },
  handler: async (ctx, { namespace }) => {
    manualOnly(ctx.config);
    const tree = await getTree(ctx.db, namespace);
    if (!tree) return null;
    const s = store(ctx.db);
    const drop = async (id: string): Promise<void> => {
      const node = await s.node(id);
      for (const child of node.children) await drop(child.node);
      await s.deleteNode(id);
    };
    await drop(tree.root);
    await s.deleteNode(tree._id);
    return null;
  },
});

export const definition = defineComponent({
  name: "aggregate",
  schema,
  functions: { count, sum, indexOf, at: atIndex, min, max, paginate, status, insert: insertItem, delete: deleteItem, replace: replaceItem, clear, onChange, reset },
  checkConfig: (config: Config) => {
    if (config.table !== undefined && typeof config.sortKey !== "function") throw new Error(`aggregate({ table: "${config.table}" }) needs sortKey: (doc) => key.`);
    if (config.table === undefined && (config.sortKey || config.sumValue || config.namespace || config.filter)) {
      throw new Error("aggregate(): sortKey, sumValue, namespace and filter describe a table's documents; add table, or insert items by hand.");
    }
    const size = config.maxNodeSize ?? DEFAULT_NODE_SIZE;
    if (!Number.isInteger(size) || size < 4 || size > 1024) throw new Error("aggregate(): maxNodeSize must be a whole number from 4 to 1024.");
  },
  hooks: (config: Config) =>
    config.table
      ? [
          {
            table: config.table,
            onChange,
            reset,
            // A different key, value, namespace or node size means rebuilding from the table.
            fingerprint: [config.sortKey, config.sumValue, config.namespace, config.filter, config.maxNodeSize].map(String).join("\n"),
          },
        ]
      : [],
});

// ---- Types for the app ----

export type AggregateItem<K> = { key: K; id: string; sumValue: number };
export type AggregateBounds<K> = { lower?: { key: K; inclusive: boolean }; upper?: { key: K; inclusive: boolean } };
type Order = "asc" | "desc";
type NsArg<N> = { namespace?: N };

export type AggregateApi<K, N> = {
  count: ComponentFn<"query", (args?: NsArg<N> & { bounds?: AggregateBounds<K> }) => Promise<number>>;
  sum: ComponentFn<"query", (args?: NsArg<N> & { bounds?: AggregateBounds<K> }) => Promise<number>>;
  indexOf: ComponentFn<"query", (args: NsArg<N> & { key: K; id?: string; order?: Order }) => Promise<number>>;
  at: ComponentFn<"query", (args: NsArg<N> & { index: number; order?: Order }) => Promise<AggregateItem<K> | null>>;
  min: ComponentFn<"query", (args?: NsArg<N>) => Promise<AggregateItem<K> | null>>;
  max: ComponentFn<"query", (args?: NsArg<N>) => Promise<AggregateItem<K> | null>>;
  paginate: ComponentFn<
    "query",
    (args: NsArg<N> & { bounds?: AggregateBounds<K>; cursor?: string | null; numItems: number; order?: Order }) => Promise<{
      page: AggregateItem<K>[];
      isDone: boolean;
      continueCursor: string;
    }>
  >;
  status: ComponentFn<"query", (args?: {}) => Promise<{ ready: boolean; state: HookStatus["state"] }>>;
};

export type ManualAggregateApi<K, N> = AggregateApi<K, N> & {
  insert: ComponentFn<"mutation", (args: NsArg<N> & { key: K; id: string; sumValue?: number }) => Promise<null>>;
  delete: ComponentFn<"mutation", (args: NsArg<N> & { key: K; id: string }) => Promise<boolean>>;
  replace: ComponentFn<
    "mutation",
    (args: { from: NsArg<N> & { key: K; id: string }; to: NsArg<N> & { key: K; id: string; sumValue?: number } }) => Promise<null>
  >;
  clear: ComponentFn<"mutation", (args?: NsArg<N>) => Promise<null>>;
};

/**
 * Mounts an aggregate. With `table`, it follows that table: every insert, patch, replace and
 * delete updates it in the same transaction, and existing documents are added in the background
 * (`status()` says when that's done). Without `table`, add items yourself with insert / delete / replace.
 */
export function aggregate<D, K, N = undefined, const E extends keyof AggregateApi<K, N> & string = never>(
  opts: {
    table: string;
    sortKey: (doc: D) => K;
    sumValue?: (doc: NoInfer<D>) => number;
    namespace?: (doc: NoInfer<D>) => N;
    filter?: (doc: NoInfer<D>) => boolean;
    maxNodeSize?: number;
  } & MountOptions<E>,
): Mount<AggregateApi<K, N>, E>;
export function aggregate<K = unknown, N = undefined, const E extends keyof AggregateApi<K, N> & string = never>(
  opts?: { maxNodeSize?: number } & MountOptions<E>,
): Mount<ManualAggregateApi<K, N>, E>;
export function aggregate(opts: Config & MountOptions = {}): Mount<any, any> {
  const { config, options } = splitMountOptions(opts);
  return definition.mount(config, options);
}

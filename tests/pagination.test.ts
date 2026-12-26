// Paging through an index returns every document exactly once, also those that lack an indexed
// field or hold null in it. The database keeps both as NULL (or JSON null), which no comparison matches.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { SubscriptionManager, type QueryUpdate } from "../src/engine/sync";
import { defineSchema, defineTable, mutation, paginationOptsValidator, query } from "../src/server";
import { v } from "../src/values";
import { countRuns, DRIVERS, openRuntime } from "./helpers";

const optional = v.optional(v.union(v.number(), v.string(), v.boolean(), v.null()));

const schema = defineSchema({
  notes: defineTable({ text: v.string(), team: optional, rank: optional })
    .index("by_rank", ["rank"])
    .index("by_team_rank", ["team", "rank"]),
});

const order = v.union(v.literal("asc"), v.literal("desc"));
const index = v.union(v.literal("by_rank"), v.literal("by_team_rank"));
/** Pins the first field of by_team_rank with q.eq(). */
const team = v.optional(v.union(v.string(), v.null()));

const read = (ctx: any, a: { index: string; order: "asc" | "desc"; team?: string | null }) =>
  ctx.db
    .query("notes")
    .withIndex(a.index, a.team === undefined ? undefined : (q: any) => q.eq("team", a.team))
    .order(a.order);

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string(), team: optional, rank: optional },
      handler: (ctx, doc) => ctx.db.insert("notes", doc),
    }),
    edit: mutation({ args: { id: v.string(), text: v.string() }, handler: (ctx, { id, text }) => ctx.db.patch(id as any, { text }) }),
    all: query({ args: { index, order, team }, handler: async (ctx, a) => (await read(ctx, a).collect()).map((d: any) => d.text) }),
    page: query({
      args: { index, order, team, paginationOpts: paginationOptsValidator },
      handler: async (ctx, { paginationOpts, ...a }) => {
        const result = await read(ctx, a).paginate(paginationOpts);
        return { ...result, page: result.page.map((d: any) => d.text) };
      },
    }),
  },
};

type Page = { page: string[]; isDone: boolean; continueCursor: string };
type Read = { index: "by_rank" | "by_team_rank"; order: "asc" | "desc"; team?: string | null };

for (const D of DRIVERS) describe(`${D.name}: paging past missing fields`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-pagination-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (text: string, fields: Record<string, unknown> = {}) => runtime.runMutation("notes:add", { text, ...fields }) as Promise<string>;
  const all = async (r: Read) => (await runtime.runQuery("notes:all", r)).value as string[];
  const page = async (r: Read, paginationOpts: Record<string, unknown>) =>
    (await runtime.runQuery("notes:page", { ...r, paginationOpts })).value as Page;

  /** Pages to the end, returning each page with the cursors around it. */
  const pages = async (r: Read, numItems: number) => {
    const out: { texts: string[]; from: string | null; to: string }[] = [];
    for (let cursor: string | null = null; ; ) {
      const p: Page = await page(r, { numItems, cursor });
      out.push({ texts: p.page, from: cursor, to: p.continueCursor });
      if (p.isDone) return out;
      if (out.length > 100) throw new Error("paging never ends");
      cursor = p.continueCursor;
    }
  };

  /** Every mix of missing, null and set fields, twice each, in an order unlike the index's. */
  const seed = async () => {
    const values = [undefined, 2, null, "b", 1, true, "a"];
    let n = 0;
    for (let copy = 0; copy < 2; copy++) {
      for (const rank of values) {
        for (const t of ["red", undefined, null, "blue"]) {
          await add(`n${n++}`, { ...(t !== undefined && { team: t }), ...(rank !== undefined && { rank }) });
        }
      }
    }
    return n;
  };

  test("documents without the indexed field are paged like any other", async () => {
    for (const text of ["a", "b", "c"]) await add(text);
    await add("d", { rank: 1 });
    await add("e", { rank: 2 });
    for (const order of ["asc", "desc"] as const) {
      const seen = (await pages({ index: "by_rank", order }, 2)).flatMap((p) => p.texts);
      expect([...seen].sort()).toEqual(["a", "b", "c", "d", "e"]);
    }
  });

  const reads: Read[] = (["asc", "desc"] as const).flatMap((order) => [
    { index: "by_rank", order },
    { index: "by_team_rank", order },
    { index: "by_team_rank", order, team: "red" },
    { index: "by_team_rank", order, team: null }, // null and missing alike
  ]);

  for (const r of reads) {
    const pinned = r.team === undefined ? "" : `, team = ${r.team}`;
    test(`${r.index} ${r.order}${pinned}: each document once, in order, also between cursors`, async () => {
      const total = await seed();
      const expected = await all(r);
      expect(new Set(expected).size).toBe(r.team === undefined ? total : r.team === null ? total / 2 : total / 4);
      for (const numItems of [1, 3, 5]) {
        const got = await pages(r, numItems);
        expect(got.flatMap((p) => p.texts)).toEqual(expected);
        // A page read again up to its end cursor is the same page, and so are two pages read as one.
        for (const [i, p] of got.entries()) {
          expect((await page(r, { numItems, cursor: p.from, endCursor: p.to })).page).toEqual(p.texts);
          const next = got[i + 1];
          if (next) expect((await page(r, { numItems, cursor: p.from, endCursor: next.to })).page).toEqual([...p.texts, ...next.texts]);
        }
      }
    }, 60_000);
  }

  test("live pages notice writes to documents without the field, and only their own", async () => {
    const ids: Record<string, string> = {};
    for (const text of ["a", "b", "c", "d"]) ids[text] = await add(text);
    ids.e = await add("e", { rank: 1 });
    ids.f = await add("f", { rank: 2 });
    const subs = new SubscriptionManager(runtime);
    const runs = countRuns(runtime);
    for (const order of ["asc", "desc"] as const) {
      const r: Read = { index: "by_rank", order };
      const live = [];
      for (const p of await pages(r, 2)) {
        const args = { ...r, paginationOpts: { numItems: 2, cursor: p.from, endCursor: p.to } };
        const entry = { texts: p.texts, key: `notes:page${JSON.stringify(args)}`, last: null as QueryUpdate | null };
        subs.subscribe("notes:page", args, null, (u) => (entry.last = u));
        live.push(entry);
      }
      await Bun.sleep(50);
      expect(live.flatMap((p) => p.texts).length).toBe(6);
      for (const text of Object.keys(ids)) {
        const before = live.map((p) => runs[p.key]);
        await runtime.runMutation("notes:edit", { id: ids[text]!, text: `${text}!` });
        await Bun.sleep(20);
        for (const [i, p] of live.entries()) {
          const mine = p.texts.includes(text);
          if (mine) expect((p.last as any).value.page).toContain(`${text}!`);
          // Postgres and MySQL leave comparisons with null undecided, so there a page may re-run needlessly.
          else if (driver.dialect.name === "sqlite") expect(runs[p.key]).toBe(before[i]);
        }
        await runtime.runMutation("notes:edit", { id: ids[text]!, text });
      }
    }
  });

  test("a cursor whose document can't exist is refused", async () => {
    await add("a", { rank: 1 });
    for (const key of [[1, null, "x"], [1, 5, null], [1, 5, "x", [1]], [1, 5, "x", [2]], [1, 5, [0]]]) {
      const cursor = Buffer.from(JSON.stringify(key)).toString("base64url");
      await expect(page({ index: "by_rank", order: "asc" }, { numItems: 1, cursor })).rejects.toThrow("This cursor belongs to a different query.");
    }
  });
});

describe("query plans", () => {
  test("SQLite reads the index in order on every page, without sorting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onebase-pagination-"));
    const { driver, runtime } = await openRuntime(() => DRIVERS[0]!.make(dir), { schema, modules });
    try {
      for (let i = 0; i < 40; i++) {
        await runtime.runMutation("notes:add", { text: `n${i}`, team: "red", ...(i % 2 && { rank: i }) });
      }
      const plans: string[] = [];
      const original = driver.read.bind(driver);
      driver.read = ((fn: any) =>
        original((tx) =>
          fn({
            ...tx,
            all: async (sql: string, params: unknown[]) => {
              if (/FROM documents .*ORDER BY/.test(sql)) plans.push((await driver.explain!(tx, sql, params)).join("\n"));
              return tx.all(sql, params);
            },
          }),
        )) as typeof driver.read;
      for (const order of ["asc", "desc"] as const) {
        let cursor: string | null = null;
        for (let n = 0; n < 4; n++) {
          const args: Record<string, unknown> = { index: "by_team_rank", order, team: "red", paginationOpts: { numItems: 10, cursor } };
          cursor = ((await runtime.runQuery("notes:page", args)).value as Page).continueCursor;
        }
      }
      expect(plans).toHaveLength(8);
      for (const plan of plans) {
        expect(plan).toMatch(/USING INDEX cl_\S*by_team_rank/);
        expect(plan).not.toContain("TEMP B-TREE");
        expect(plan).not.toContain("MULTI-INDEX");
      }
    } finally {
      runtime.stop();
      await driver.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

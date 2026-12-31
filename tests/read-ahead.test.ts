// Which documents are asked for before a mutation runs. tests/postgres-writes.test.ts has what that does on Postgres.

import { describe, expect, test } from "bun:test";
import { newId } from "../src/ids";
import { comesEarly, LOAD_SMALL_DOCUMENT, LoadedDocuments } from "../src/engine/loaded-documents";
import { ReadAhead } from "../src/engine/read-ahead";

describe("the documents in a mutation's arguments", () => {
  /** A call that loads `loads`. Returns what was asked for before. */
  const call = (ahead: ReadAhead, args: unknown, loads: string[], name = "f") => {
    const a = ahead.for(name, args);
    for (const id of loads) a?.loaded(id);
    a?.done();
    return a?.ids ?? [];
  };
  const [a, b, c] = Array.from({ length: 3 }, () => newId("notes")) as [string, string, string];

  test("are those that the function has loaded before, by the same argument", () => {
    const ahead = new ReadAhead();
    expect(call(ahead, { id: a, other: b }, [a])).toEqual([]);
    expect(call(ahead, { id: b, other: c }, [b])).toEqual([b]);
    expect(call(ahead, { id: b }, [b], "another")).toEqual([]);
    expect(call(ahead, { list: [a, b], in: { side: c } }, [a, c])).toEqual([]);
    expect(call(ahead, { list: [b, c], in: { side: a } }, [])).toEqual([b, c, a]);
  });

  test("aren't asked for any more after three calls that didn't load them, until one does", () => {
    const ahead = new ReadAhead();
    call(ahead, { id: a }, [a]);
    expect([1, 2, 3, 4, 5].map(() => call(ahead, { id: a }, []).length)).toEqual([1, 1, 1, 0, 0]);
    expect(call(ahead, { id: a }, [a])).toEqual([]);
    expect(call(ahead, { id: a }, [a])).toEqual([a]);
  });

  test("are few, whatever is sent", () => {
    const ahead = new ReadAhead();
    const many = Array.from({ length: 100_000 }, () => a.slice(0, 16) + Math.random().toString(32).slice(2, 6).padEnd(4, "0").replace(/[ilou]/g, "0"));
    call(ahead, { ids: many }, [many[0]!]);
    expect(call(ahead, { ids: many }, []).length).toBeLessThanOrEqual(16);
    // An id is found behind a few other values, but not behind any number of them, or at any depth.
    const behind = (n: number) => ({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])), id: a });
    call(ahead, behind(0), [a], "wide");
    expect([10, 1000].map((n) => call(ahead, behind(n), [a], "wide").length)).toEqual([1, 0]);
    let deep: unknown = a;
    for (let i = 0; i < 100_000; i++) deep = { deep };
    for (const args of [deep, null, 5, "x", undefined]) expect(call(ahead, args, [a], "odd")).toEqual([]);
    for (let i = 0; i < 500; i++) call(ahead, { [`k${i}`]: a }, [a], "any");
    expect((ahead as any).functions.get("any").size).toBeLessThanOrEqual(50);
  });
});

describe("documents loaded ahead", () => {
  const start = (size = (_id: string) => 1) => {
    const asked: string[] = [];
    const early: string[] = [];
    const row = (id: string) => ({ id, tbl: "t", ct: 1, doc: "x".repeat(size(id)) });
    const loaded = new LoadedDocuments(
      async (id) => (asked.push(id), row(id)),
      async (id) => (early.push(id), size(id) > 10 ? { ...row(id), doc: null } : row(id)),
    );
    return { loaded, asked, early };
  };
  const UPDATE = "UPDATE documents SET doc = ?::text::jsonb WHERE id = ?";

  test("stay loaded from one mutation to the next, unless one changes them", async () => {
    const { loaded, asked, early } = start();
    loaded.loadEarly(["a", "b", "a"]);
    expect(early).toEqual(["a", "b"]);
    loaded.begin();
    await loaded.load("a");
    loaded.sending(UPDATE, ["{}", "a"], true);
    await loaded.load("a");
    expect(asked).toEqual(["a"]);
    // Undoing that brings an older version back, which isn't the one that was loaded last.
    loaded.sending("ROLLBACK TO SAVEPOINT onebase_nested_1", [], true);
    await loaded.load("a");
    loaded.begin();
    await loaded.load("a");
    await loaded.load("b");
    expect(asked).toEqual(["a", "a", "a"]);
    loaded.sending("TRUNCATE documents", [], true);
    await loaded.load("b");
    expect(asked).toEqual(["a", "a", "a", "b"]);
  });

  test("a large one is only loaded when it's needed, and once", async () => {
    const { loaded, asked } = start((id) => (id === "large" ? 100 : 1));
    loaded.loadEarly(["large", "small"]);
    loaded.begin();
    expect(asked).toEqual([]);
    const rows = await Promise.all([loaded.load("large"), loaded.load("large"), loaded.load("small")]);
    expect(rows.map((r) => r!.doc.length)).toEqual([100, 100, 1]);
    expect(asked).toEqual(["large"]);
  });

  test("one that's too large for it doesn't count as a good guess", () => {
    const limit = Number(/length\(doc\) <= (\d+)/.exec(LOAD_SMALL_DOCUMENT)![1]);
    const row = (doc: string) => ({ id: "a", tbl: "t", ct: 1, doc });
    // What JavaScript counts is never less than what Postgres does.
    expect([row("x".repeat(limit)), row("x".repeat(limit + 1)), row("\u{1f600}".repeat(limit / 2)), null].map(comesEarly)).toEqual([true, false, true, true]);
  });

  test("the ones a query found are loaded together once a mutation goes through them", async () => {
    const { loaded, asked, early } = start();
    const ids = Array.from({ length: 200 }, (_, i) => `d${i}`);
    loaded.begin();
    loaded.listed(ids.map((id) => ({ id })));
    await loaded.load("d0");
    expect(early).toEqual([]); // it may be the only one
    await loaded.load("d1");
    expect(early).toEqual(ids.slice(2, 66));
    for (const id of ids) await loaded.load(id);
    expect(asked.length).toBeLessThanOrEqual(5);
    expect(new Set([...asked, ...early]).size).toBe(200);
    expect(asked.length + early.length).toBe(200);
  });

  const QUERY = `SELECT id, ct, doc, doc #> '{by}' AS k0 FROM documents WHERE tbl = 'notes' AND doc #> '{by}' = ?::text::jsonb ORDER BY ct ASC LIMIT 2`;

  test("the few that a query found aren't loaded again, until something may have changed them", async () => {
    const { loaded, asked } = start();
    const find = (rows: { id: string; ct: number; doc: unknown }[], sql = QUERY) => {
      const found = loaded.finding(sql);
      loaded.sending(sql, [], false);
      return () => found(rows);
    };
    const doc = { by: { deep: [1] } };
    loaded.begin();
    find([{ id: "a", ct: 7, doc }])();
    doc.by.deep.push(2); // the handler's own
    expect(await loaded.load("a")).toEqual({ id: "a", tbl: "notes", ct: 7, doc: '{"by":{"deep":[1]}}' });
    expect(asked).toEqual([]);
    loaded.sending(UPDATE, ["{}", "a"], true);
    await loaded.load("a");
    expect(asked).toEqual(["a"]);
    // Changed, undone, or another mutation's turn, while the query was on its way.
    for (const meanwhile of [() => loaded.sending(UPDATE, ["{}", "b"], true), () => loaded.sending("ROLLBACK TO SAVEPOINT onebase_nested_1", [], true), () => loaded.begin()]) {
      asked.length = 0;
      const answer = find([{ id: "b", ct: 1, doc }]);
      meanwhile();
      answer();
      await loaded.load("b");
      expect(asked).toEqual(["b"]);
      loaded.begin();
    }
    asked.length = 0;
    find(["c", "d", "e", "f", "g"].map((id) => ({ id, ct: 1, doc })))(); // too many
    find([{ id: "h", ct: 1, doc: { text: "x".repeat(40_000) } }])(); // too large
    find([{ id: "i", ct: 1, doc }], "SELECT id, ct, doc FROM other o JOIN documents d ON o.doc_id = d.id")(); // who knows
    for (const id of ["c", "h", "i"]) await loaded.load(id);
    expect(asked).toEqual(["c", "h", "i"]);
  });

  test("nothing is loaded ahead for one that picks some of them", async () => {
    const { loaded, early } = start();
    loaded.begin();
    loaded.listed(Array.from({ length: 200 }, (_, i) => ({ id: `d${i}` })));
    for (const i of [5, 0, 7, 100, 3]) await loaded.load(`d${i}`);
    loaded.begin();
    await loaded.load("d1");
    await loaded.load("d2");
    expect(early).toEqual([]);
  });
});

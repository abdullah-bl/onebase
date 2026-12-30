// A search index has to hold exactly the text that's in the documents, whatever was written and how. And a write that
// leaves the text alone mustn't index it again: for a long text that takes many times as long as the write itself.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Driver, Exec } from "../src/engine/driver";
import type { Runtime } from "../src/engine/runtime";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, openRuntime } from "./helpers";

const fields = { title: v.optional(v.any()), meta: v.optional(v.any()), views: v.optional(v.number()) };
const schema = defineSchema({
  notes: defineTable(fields)
    .searchIndex("search_title", { searchField: "title", filterFields: ["views"] })
    .searchIndex("search_body", { searchField: "meta.body" as any }),
});
const INDEXES = [
  { name: "sx_notes__search_title", search: "search_title", field: "title", text: (doc: any) => doc.title },
  { name: "sx_notes__search_body", search: "search_body", field: "meta.body", text: (doc: any) => doc.meta?.body },
];

type Step = { op: "insert" | "patch" | "replace" | "delete"; at: number; value?: any } | { op: "nested"; steps: Step[]; fail: boolean };

const modules = {
  notes: {
    write: mutation({
      args: { steps: v.any(), fail: v.optional(v.boolean()) },
      handler: async (ctx: any, { steps, fail }) => {
        for (const step of steps as Step[]) {
          if (step.op === "nested") {
            await ctx.runMutation("notes:write", { steps: step.steps, fail: step.fail }).catch(() => null);
            continue;
          }
          if (step.op === "insert") {
            await ctx.db.insert("notes", step.value);
            continue;
          }
          const ids = (await ctx.db.query("notes").collect()).map((d: any) => d._id);
          if (!ids.length) continue;
          const id = ids[step.at % ids.length];
          // JSON has no undefined: null under `unset` stands for it.
          const value = step.value && Object.fromEntries(Object.entries(step.value).map(([k, x]) => [k, x === "unset" ? undefined : x]));
          if (step.op === "delete") await ctx.db.delete(id);
          else await ctx.db[step.op](id, value);
        }
        if (fail) throw new Error("undo this");
      },
    }),
    add: mutation({ args: fields, handler: (ctx, args) => ctx.db.insert("notes", args as any) }),
    patch: mutation({ args: { id: v.string(), value: v.any() }, handler: (ctx, { id, value }) => ctx.db.patch(id as any, value) }),
    search: query({
      args: { index: v.string(), field: v.string(), text: v.string(), views: v.optional(v.number()) },
      handler: async (ctx: any, { index, field, text, views }) =>
        (await ctx.db.query("notes").withSearchIndex(index, (q: any) => (views === undefined ? q.search(field, text) : q.search(field, text).eq("views", views))).collect()).map((d: any) => d._id),
    }),
  },
};

for (const D of DRIVERS) describe(`${D.name}: search indexes and writes`, () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-search-sync-"));
    ({ driver, runtime } = await openRuntime(() => D.make(dir), { schema, modules }));
    // openRuntime() empties a shared database's documents, but not its search indexes.
    if (driver.shared && D.name !== "postgres") {
      await driver.write(async (tx) => {
        for (const i of INDEXES) await tx.run(`DELETE FROM "${i.name}"`);
        if (D.name === "libsql") await tx.run("DELETE FROM _search_ids");
      });
    }
  });
  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const search = async (i: (typeof INDEXES)[number], text: string, views?: number) =>
    (await runtime.runQuery("notes:search", { index: i.search, field: i.field, text, views })).value as string[];
  const add = (value: object) => runtime.runMutation("notes:add", value) as Promise<string>;
  const patch = (id: string, value: object) => runtime.runMutation("notes:patch", { id, value });

  /** What each index holds, next to what it would hold if it were made now. */
  async function checkIndexes() {
    if (D.name === "postgres") return; // it indexes the documents themselves
    await driver.write(async (tx) => {
      const docs = (await tx.all("SELECT id, doc FROM documents WHERE tbl = 'notes'")).map((r) => ({ id: r.id as string, doc: driver.dialect.parseDoc(r.doc) as any }));
      const anyText = new Set<string>();
      for (const i of INDEXES) {
        const wanted = docs.filter((d) => typeof i.text(d.doc) === "string").map((d) => [d.id, i.text(d.doc)]);
        for (const [id] of wanted) anyText.add(id);
        const held = await tx.all(
          D.name === "mysql" ? `SELECT doc_id, text FROM "${i.name}"` : `SELECT s.doc_id, x.text FROM "${i.name}" x LEFT JOIN _search_ids s ON s.rid = x.rowid`,
        );
        expect(held.map((r) => [r.doc_id, r.text]).sort()).toEqual(wanted.sort());
        if (D.name !== "sqlite") continue;
        // The words too, with their places: the same as in an index made from scratch of the documents.
        await tx.run(`INSERT INTO "${i.name}" ("${i.name}") VALUES ('integrity-check')`);
        const words = async (index: string) => {
          await tx.run(`CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, "${index}", instance)`);
          const all = await tx.all("SELECT term, doc, offset FROM temp.words ORDER BY 1, 2, 3");
          await tx.run("DROP TABLE temp.words");
          return all;
        };
        await tx.run("CREATE VIRTUAL TABLE again USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')");
        for (const [id, text] of wanted) await tx.run("INSERT INTO again (rowid, text) SELECT rid, ? FROM _search_ids WHERE doc_id = ?", [text, id]);
        expect(await words(i.name)).toEqual(await words("again"));
        await tx.run("DROP TABLE again");
      }
      if (D.name !== "mysql") expect((await tx.all("SELECT doc_id FROM _search_ids")).map((r) => r.doc_id).sort()).toEqual([...anyText].sort());
    });
  }

  /** The statements that change a search index while `run` runs. */
  async function indexWrites(run: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const write = driver.write.bind(driver);
    driver.write = ((fn: (tx: Exec) => Promise<unknown>, ...rest: []) =>
      write(
        (tx) =>
          fn(
            new Proxy(tx, {
              get: (target, key) => {
                const f = (target as any)[key];
                if (typeof f !== "function") return f;
                return (sql: string, ...params: unknown[]) => {
                  if (/^\s*(INSERT|DELETE|UPDATE)/i.test(sql) && sql.includes("sx_")) seen.push(sql);
                  return f.call(target, sql, ...params);
                };
              },
            }),
          ),
        ...rest,
      )) as typeof driver.write;
    try {
      await run();
    } finally {
      driver.write = write;
    }
    return seen;
  }

  test.if(D.name === "sqlite" || D.name === "libsql")("only a changed text is indexed again", async () => {
    const id = await add({ title: "red apples", meta: { body: "from the garden", n: 1 }, views: 0 });
    expect(await indexWrites(() => patch(id, { views: 1 }))).toEqual([]);
    expect(await indexWrites(() => patch(id, { title: "red apples", meta: { body: "from the garden", n: 2 } }))).toEqual([]);
    // One of the two indexes.
    const changed = await indexWrites(() => patch(id, { title: "green apples" }));
    expect(changed).toHaveLength(2);
    expect(changed.every((sql) => sql.includes("search_title"))).toBe(true);
    // A document without any text, which isn't in the indexes.
    const bare = await add({ views: 0 });
    expect(await indexWrites(() => patch(bare, { views: 1 }))).toEqual([]);
    expect(await search(INDEXES[0]!, "green")).toEqual([id]);
    expect(await search(INDEXES[0]!, "red")).toEqual([]);
    await checkIndexes();
  });

  test.if(D.name === "sqlite")("asking what an index holds doesn't read all of it", async () => {
    let asked = "";
    const id = await add({ title: "apples" });
    await driver.write(async (tx) => {
      const spy: Exec = { ...tx, get: (sql, params) => ((asked = sql), tx.get(sql, params)) };
      await driver.dialect.syncSearch!(spy, id, INDEXES.map((i) => ({ name: i.name, text: "apples" })));
      expect(asked).toContain("held1");
      const plan = await driver.explain!(tx, asked, ["apples", "apples", id]);
      // "0:=" is FTS5's way to say that it looks up one row by its id. "0:" alone is a scan.
      expect(plan.filter((line) => line.includes("VIRTUAL TABLE")).map((line) => line.replace(/.*INDEX /, ""))).toEqual(["0:=", "0:="]);
      expect(plan.some((line) => /SEARCH _search_ids USING .*\(doc_id=\?\)/.test(line))).toBe(true);
    });
  });

  test("a text that goes away, comes back or stops being a text", async () => {
    const [title, body] = INDEXES as [(typeof INDEXES)[number], (typeof INDEXES)[number]];
    const id = await add({ title: "apples", meta: { body: "pears" }, views: 1 });
    for (const gone of [null, 7, ["plums"], { plums: "plums" }, "", undefined]) {
      await patch(id, { title: gone });
      expect(await search(title, "apples")).toEqual([]);
      expect(await search(body, "pears")).toEqual([id]);
      await patch(id, { views: 2 });
      await checkIndexes();
      await patch(id, { title: "apples" });
      expect(await search(title, "apples")).toEqual([id]);
      await checkIndexes();
    }
    await patch(id, { meta: "pears" }); // the field the index looks inside
    expect(await search(body, "pears")).toEqual([]);
    await patch(id, { meta: { body: "pears" } });
    expect(await search(body, "pears")).toEqual([id]);
    await checkIndexes();
  });

  test("filter fields are read from the document, so a write of one of them counts at once", async () => {
    const id = await add({ title: "apples", views: 1 });
    await patch(id, { views: 2 });
    expect(await search(INDEXES[0]!, "apples", 1)).toEqual([]);
    expect(await search(INDEXES[0]!, "apples", 2)).toEqual([id]);
  });

  test("a changed text that a rollback undoes, and the same text again", async () => {
    const [title] = INDEXES as [(typeof INDEXES)[number]];
    const id = await add({ title: "apples" });
    const to = (value: string) => ({ op: "patch", at: 0, value: { title: value } });
    // In the nested call that fails, and after it, the text was "pears" for a moment.
    await runtime.runMutation("notes:write", { steps: [{ op: "nested", steps: [to("pears")], fail: true }, to("apples")] });
    expect(await search(title, "apples")).toEqual([id]);
    expect(await search(title, "pears")).toEqual([]);
    await runtime.runMutation("notes:write", { steps: [to("pears"), { op: "nested", steps: [to("apples")], fail: true }, { op: "patch", at: 0, value: { views: 1 } }] });
    expect(await search(title, "pears")).toEqual([id]);
    expect(await search(title, "apples")).toEqual([]);
    await checkIndexes();
    await runtime.runMutation("notes:write", { steps: [to("apples"), to("pears"), to("plums")], fail: true }).catch(() => null);
    expect(await search(title, "pears")).toEqual([id]);
    await checkIndexes();
  });

  // An older instance, or one that hasn't got a deploy's schema yet, can write a document without its search index.
  test.if(D.name !== "postgres")("a document that an index is out of step with is put right by any write to it", async () => {
    const [title] = INDEXES as [(typeof INDEXES)[number]];
    const missing = await add({ title: "apples" });
    const old = await add({ title: "pears" });
    const extra = await add({ views: 1 });
    await driver.write(async (tx) => {
      if (D.name === "mysql") {
        await tx.run(`DELETE FROM "${title.name}" WHERE doc_id = ?`, [missing]);
        await tx.run(`UPDATE "${title.name}" SET text = 'plums' WHERE doc_id = ?`, [old]);
        await tx.run(`INSERT INTO "${title.name}" (doc_id, text) VALUES (?, 'plums')`, [extra]);
      } else {
        const rid = async (id: string) => (await tx.get("SELECT rid FROM _search_ids WHERE doc_id = ?", [id]))!.rid;
        await tx.run(`DELETE FROM "${title.name}" WHERE rowid = ?`, [await rid(missing)]);
        await tx.run(`UPDATE "${title.name}" SET text = 'plums' WHERE rowid = ?`, [await rid(old)]);
        await tx.run("INSERT INTO _search_ids (doc_id) VALUES (?)", [extra]);
        await tx.run(`INSERT INTO "${title.name}" (rowid, text) VALUES (?, 'plums')`, [await rid(extra)]);
      }
    });
    expect((await search(title, "plums")).sort()).toEqual([old, extra].sort());
    for (const id of [missing, old, extra]) await patch(id, { views: 5 });
    expect(await search(title, "plums")).toEqual([]);
    expect(await search(title, "apples")).toEqual([missing]);
    expect(await search(title, "pears")).toEqual([old]);
    await checkIndexes();
  });

  test("after random writes the indexes hold what new ones would", async () => {
    let seed = Number(process.env.SEARCH_SYNC_SEED ?? 20261230);
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(list: T[]) => list[random(list.length)]!;
    const texts = [
      "apples", "Apples", "ápples", "apples ", "", " ", "apples pears", "pears apples", "日本語 テキスト", "naïve café 🍏", "half \ud83c emoji",
      "it's \"quoted\" -- 'text'", "1", "null", "a".repeat(5000), "many words of a long text ".repeat(400), "many words of a long text ".repeat(400) + "x",
      ...(D.name === "postgres" ? [] : ["with\u0000zero", "with\u0000another"]),
    ];
    const text = () => (random(4) ? pick(texts) : pick<any>([null, 1, true, ["apples"], { body: "apples" }, "unset"]));
    const value = () => {
      const all: Record<string, any> = { title: text(), meta: pick<any>([{ body: text(), n: random(3) }, { n: random(3) }, "apples", "unset"]), views: random(100) };
      for (const key of Object.keys(all)) if (random(2)) delete all[key];
      if (all.meta?.body === "unset") delete all.meta.body;
      return all;
    };
    const whole = () => Object.fromEntries(Object.entries(value()).filter(([, x]) => x !== "unset"));
    const step = (depth: number): Step => {
      const op = pick(["insert", "patch", "patch", "patch", "patch", "replace", "replace", "delete", ...(depth < 2 ? ["nested"] : [])]);
      if (op === "nested") return { op, steps: Array.from({ length: 1 + random(4) }, () => step(depth + 1)), fail: random(2) === 0 };
      return { op: op as any, at: random(1000), value: op === "patch" ? value() : op === "delete" ? undefined : whole() };
    };
    for (let round = 0; round < (driver.shared ? 5 : 30); round++) {
      for (let i = 0; i < 5; i++) {
        await runtime.runMutation("notes:write", { steps: Array.from({ length: 1 + random(6) }, () => step(0)), fail: random(5) === 0 }).catch((err) => {
          if (!/undo this/.test(String(err))) throw err;
        });
      }
      await checkIndexes();
    }
  }, 60_000);
});

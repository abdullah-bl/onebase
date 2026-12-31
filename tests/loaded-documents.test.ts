// What a mutation on Postgres remembers of the documents it loaded, and when it forgets them.
// tests/postgres-writes.test.ts has what that does to mutations.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { postgresDialect } from "../src/engine/dialect";
import type { Row } from "../src/engine/driver";
import { LoadedDocuments } from "../src/engine/loaded-documents";

/** Loads "a" and "b" and says which of them are still known after `statement`. */
async function knownAfter(sql: string, params: unknown[] = [], write = true) {
  const asked: string[] = [];
  const loaded = new LoadedDocuments(async (id) => (asked.push(id), { id, tbl: "t", ct: 1, doc: "{}" }));
  for (const id of ["a", "b"]) await loaded.load(id);
  loaded.sending(sql, params, write);
  asked.length = 0;
  for (const id of ["a", "b"]) await loaded.load(id);
  return ["a", "b"].filter((id) => !asked.includes(id)).join("");
}

describe("loaded documents", () => {
  test("a document that was loaded isn't asked for again, and each gets a row of its own", async () => {
    let asked = 0;
    const loaded = new LoadedDocuments(async (id) => (asked++, id === "none" ? null : { id, tbl: "t", ct: 1, doc: "{}" }));
    const [one, two] = await Promise.all([loaded.load("a"), loaded.load("a")]);
    one!.doc = "changed";
    expect(two!.doc).toBe("{}");
    expect((await loaded.load("a"))!.doc).toBe("{}");
    expect([await loaded.load("none"), await loaded.load("none")]).toEqual([null, null]);
    expect(asked).toBe(2);
  });

  test("the engine's own three statements forget the document they change", async () => {
    const doc = postgresDialect.docPlaceholder;
    expect(await knownAfter(`INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ${doc})`, ["a", "t", 1, "{}"])).toBe("b");
    expect(await knownAfter(`UPDATE documents SET doc = ${doc} WHERE id = ?`, ["{}", "a"])).toBe("b");
    expect(await knownAfter("DELETE FROM documents WHERE id = ?", ["b"])).toBe("a");
  });

  test("any other statement forgets all of them, unless it's known to leave documents alone", async () => {
    for (const sql of [
      "UPDATE documents SET doc = ?::text::jsonb WHERE tbl = ?",
      "UPDATE documents SET doc = ?::text::jsonb WHERE id = ? OR tbl = ?",
      "DELETE FROM documents WHERE tbl = ?",
      "DELETE FROM documents",
      "INSERT INTO documents (id, tbl, ct, doc) SELECT id, tbl, ct, doc FROM old",
      "INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?::text::jsonb) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
      "WITH gone AS (DELETE FROM documents RETURNING id) SELECT * FROM gone",
      "TRUNCATE documents",
      "ALTER TABLE documents RENAME TO old",
      "ROLLBACK TO SAVEPOINT onebase_nested_1",
      "INSERT INTO _scheduled (id, fn, args, run_at, state) SELECT * FROM changing()",
      "UPDATE _scheduled SET state = 'done', error = NULL WHERE id = changing(?) AND state = 'running'",
      "UPDATE _scheduled SET state = 'done', error = NULL, run_at = changing(?) WHERE id = ? AND state = 'pending'",
      "UPDATE _scheduled SET state = 'done', error = changing(?) WHERE id = ? AND state = 'running'",
      "SELECT changing(?)",
    ])
      expect([sql, await knownAfter(sql)]).toEqual([sql, ""]);
    // As a read, only SELECT is taken for one.
    expect(await knownAfter("WITH gone AS (DELETE FROM documents RETURNING id) SELECT * FROM gone", [], false)).toBe("");
    expect(await knownAfter("DELETE FROM documents WHERE tbl = ? RETURNING id", [], false)).toBe("");
    expect(await knownAfter("SELECT 1", [], false)).toBe("ab");
    for (const sql of ["SELECT pg_notify(?, ?)", "INSERT INTO _scheduled (id, fn, args, run_at, state) VALUES (?, ?, ?, ?, 'pending')", "UPDATE _scheduled SET state = 'done', error = NULL WHERE id = ? AND state = 'running'", "UPDATE _scheduled SET state = 'done', error = NULL, run_at = ? WHERE id = ? AND state = 'pending'", "SAVEPOINT onebase_nested_1", "RELEASE SAVEPOINT onebase_nested_1"])
      expect([sql, await knownAfter(sql)]).toEqual([sql, "ab"]);
  });

  test("no statement in src/ that changes documents is taken for one that doesn't", async () => {
    const dir = join(import.meta.dir, "../src/engine");
    let found = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "loaded-documents.ts"))
      for (const [, , text] of readFileSync(join(dir, file), "utf8").matchAll(/(["`])((?:INSERT|UPDATE|DELETE|WITH|TRUNCATE|ALTER|DROP|MERGE|CREATE)\b(?:(?!\1).)*)\1/g)) {
        const sql = text!.replaceAll("${this.dialect.docPlaceholder}", postgresDialect.docPlaceholder);
        if (!/\b(INTO|UPDATE|FROM|TABLE|TRUNCATE)\s+"?documents\b/.test(sql) || /^WITH RECURSIVE/.test(sql)) continue;
        found++;
        const known = await knownAfter(sql, ["a", "a", "a", "a"]);
        expect([sql, known === "b" || known === ""]).toEqual([sql, true]);
      }
    expect(found).toBeGreaterThanOrEqual(3);
  });

  test("one that couldn't be loaded is asked for again", async () => {
    let asked = 0;
    const loaded = new LoadedDocuments(async (id) => {
      if (!asked++) throw new Error("lost");
      return { id, tbl: "t", ct: 1, doc: "{}" };
    });
    await expect(loaded.load("a")).rejects.toThrow("lost");
    expect((await loaded.load("a"))!.id).toBe("a");
  });

  test("a document that changes while it's being loaded is asked for again", async () => {
    const answers: ((row: Row) => void)[] = [];
    const loaded = new LoadedDocuments((_id) => new Promise((resolve) => answers.push(resolve)));
    const before = loaded.load("a");
    loaded.sending("UPDATE documents SET doc = ?::text::jsonb WHERE id = ?", ["{}", "a"], true);
    const after = loaded.load("a");
    expect(answers.length).toBe(2);
    answers[1]!({ id: "a", doc: "new" });
    answers[0]!({ id: "a", doc: "old" });
    expect([(await before)!.doc, (await after)!.doc, (await loaded.load("a"))!.doc]).toEqual(["old", "new", "new"]);
  });

  test("large ones aren't kept for long", async () => {
    let asked = 0;
    const loaded = new LoadedDocuments(async (id) => (asked++, { id, tbl: "t", ct: 1, doc: "x".repeat(1 << 20) }));
    for (let i = 0; i < 40; i++) await loaded.load(`d${i}`);
    expect((loaded as any).rows.size).toBeLessThanOrEqual(4);
    for (let i = 0; i < 40; i++) await loaded.load(`d${i}`);
    expect(asked).toBeGreaterThan(70);
  });
});

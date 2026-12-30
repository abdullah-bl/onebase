// A change of the schema reads the documents of a table only when they might not match anymore.
// Skipping one wrongly would leave documents behind that the schema refuses, so what it skips is
// compared with checking everything, on random validators, documents and series of schemas.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentServer, defineComponent, defineComponents } from "../src/components";
import type { Driver, Exec } from "../src/engine/driver";
import { Runtime, type ProjectCode } from "../src/engine/runtime";
import { defineSchema, defineTable, type SchemaDefinition } from "../src/schema";
import { mutation } from "../src/server";
import { covers, v, validate, type AnyValidator } from "../src/values";
import { DRIVERS, openRuntime, quiet } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-schema-check-"));
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Random numbers that are the same every time. */
function dice(seed: number) {
  const roll = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  return { roll, pick: <T>(list: T[]): T => list[roll(list.length)]! };
}
type Dice = ReturnType<typeof dice>;

const FIELDS = ["a", "b", "c", "constructor"];
/** Any validator, up to `depth` levels deep. */
function anyValidator({ roll, pick }: Dice, depth: number): AnyValidator {
  const inner = () => anyValidator({ roll, pick }, depth - 1);
  const simple = [v.string, v.number, v.boolean, v.null, v.any, () => v.id(pick(["t", "u"])), () => v.literal(pick<any>(["x", "y", "", 0, 1, true, false]))];
  const nested = [
    () => v.object(Object.fromEntries(FIELDS.filter(() => roll(2)).map((k) => [k, inner()]))),
    () => v.array(inner()),
    () => v.record(v.string(), inner()),
    () => v.union(...Array.from({ length: roll(4) }, inner)),
  ];
  const made = pick<() => AnyValidator>(depth > 0 ? [...simple, ...nested, ...nested] : simple)();
  return roll(4) ? made : v.optional(made);
}

const shuffled = <T>({ roll }: Dice, list: T[]) => list.map((x) => [roll(1000), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

/** `val` with something small changed somewhere: often wider, often narrower, sometimes only in another order. */
function changed(d: Dice, val: AnyValidator): AnyValidator {
  const { roll, pick } = d;
  switch (roll(9)) {
    case 0: return { ...val, isOptional: !val.isOptional };
    case 1: return v.union(val, anyValidator(d, 1));
    case 2: return { ...v.any(), isOptional: val.isOptional };
    case 3: return anyValidator(d, 2);
  }
  if (val.fields) {
    const fields = shuffled(d, Object.entries(val.fields)).map(([k, f]) => [k, roll(3) ? f : changed(d, f)] as const);
    if (roll(4) === 0) fields.pop();
    const extra = pick(FIELDS);
    if (roll(2) && !Object.hasOwn(val.fields, extra)) fields.push([extra, roll(3) ? v.optional(anyValidator(d, 1)) : anyValidator(d, 1)]);
    return { ...val, fields: Object.fromEntries(fields) };
  }
  if (val.members) {
    const members = shuffled(d, val.members).map((m) => (roll(3) ? m : changed(d, m)));
    if (roll(4) === 0) members.pop();
    return { ...val, members: roll(2) ? members : [...members, anyValidator(d, 1)] };
  }
  if (val.element) return { ...val, element: changed(d, val.element) };
  if (val.values) return { ...val, values: changed(d, val.values) };
  return val;
}

/** A value as it's stored that `val` probably accepts; sometimes with something else in it. */
function value(d: Dice, val: AnyValidator): any {
  const { roll, pick } = d;
  if (roll(12) === 0) return pick<any>(["x", "", 1, 0, true, false, null, [], {}, { a: 1 }, ["x"], { constructor: "x" }]);
  switch (val.kind) {
    case "string": case "id": return pick(["x", "y", "z", ""]);
    case "number": return pick([0, 1, 2, -1.5]);
    case "boolean": return pick([true, false]);
    case "null": return null;
    case "literal": return val.value;
    case "any": return pick<any>(["x", 1, false, null, [1], { b: "x" }]);
    case "array": return Array.from({ length: roll(3) }, () => value(d, val.element!));
    case "record": return Object.fromEntries(FIELDS.filter(() => roll(2)).map((k) => [k, value(d, val.values!)]));
    case "union": return val.members!.length ? value(d, pick(val.members!)) : "x";
    case "object": return Object.fromEntries(Object.entries(val.fields!).filter(([, f]) => !f.isOptional || roll(2)).map(([k, f]) => [k, value(d, f)]));
  }
}

describe("covers", () => {
  const { object, optional, string, number, union, literal, array, record, id, any } = v;
  const user = object({ name: string(), plan: union(literal("free"), literal("pro")) });

  test("says yes to the same validator and to the plainly wider ones", () => {
    const yes: [now: AnyValidator, old: AnyValidator][] = [
      [user, user],
      [object({ plan: union(literal("pro"), literal("free")), name: string() }), user], // another order
      [object({ ...user.fields!, avatar: optional(string()) }), user],
      [object({ ...user.fields!, plan: union(literal("free"), literal("pro"), literal("team")) }), user],
      [object({ ...user.fields!, name: optional(string()) }), user],
      [object({ ...user.fields!, name: union(string(), v.null()) }), user],
      [object({ ...user.fields!, name: any() }), user],
      [array(union(string(), number())), array(string())],
      [record(string(), optional(number())), record(string(), number())],
      [union(id("teams"), id("users")), id("users")],
      [union(object({ kind: literal("a") }), object({ kind: literal("b") })), object({ kind: literal("a") })],
    ];
    for (const [now, old] of yes) expect([JSON.stringify(now), JSON.stringify(old), covers(now, old)]).toEqual([JSON.stringify(now), JSON.stringify(old), true]);
  });

  test("says no to what is narrower or can't be told", () => {
    const no: [now: AnyValidator, old: AnyValidator][] = [
      [object({ name: string() }), user], // a field that's gone is refused where it's still stored
      [object({ ...user.fields!, age: number() }), user],
      [object({ ...user.fields!, name: number() }), user],
      [object({ name: string(), plan: literal("free") }), user],
      [user, object({ ...user.fields!, name: optional(string()) })],
      [object({}), object({ constructor: optional(string()) })],
      [string(), any()],
      [id("teams"), id("users")],
      [literal(1), literal("1")],
      [literal("free"), string()],
      [array(string()), record(string(), string())],
      [union(), string()],
      [{ ...string(), kind: "date" as any }, { ...string(), kind: "date" as any }], // a kind it doesn't know
    ];
    for (const [now, old] of no) expect([JSON.stringify(now), JSON.stringify(old), covers(now, old)]).toEqual([JSON.stringify(now), JSON.stringify(old), false]);
  });

  test("never says yes when the new validator refuses something the old one accepted", () => {
    const d = dice(Number(process.env.FUZZ_SEED ?? 7));
    let yes = 0;
    let tried = 0;
    for (let i = 0; i < Number(process.env.FUZZ ?? 30_000); i++) {
      const old = anyValidator(d, 3);
      const now = changed(d, old);
      // As a stored validator is read back.
      if (!covers(now, JSON.parse(JSON.stringify(old)))) continue;
      yes++;
      if (old.isOptional) expect(validate(now, undefined)).toEqual([]);
      for (let j = 0; j < 12; j++) {
        const x = value(d, old);
        if (validate(old, x).length) continue;
        tried++;
        if (validate(now, x).length) throw new Error(`${JSON.stringify(now)} refuses ${JSON.stringify(x)}, which ${JSON.stringify(old)} accepts`);
      }
    }
    expect(yes).toBeGreaterThan(Number(process.env.FUZZ ?? 30_000) / 5);
    expect(tried).toBeGreaterThan(yes * 5);
  });
});

const put = mutation({ args: { table: v.string(), doc: v.any() }, handler: (ctx, { table, doc }) => ctx.db.insert(table as any, doc) });
const modules = { docs: { put } } as any;
const project = (schema: SchemaDefinition<any> | null, components: any = null): ProjectCode => ({ schema, modules, http: null, auth: null, crons: [], components });
/** Pushed "code" is a key of this. */
const pushed: Record<string, ProjectCode> = {};
const loadCode = async (code: string) => pushed[code]!;
let names = 0;
const push = (runtime: Runtime, schema: SchemaDefinition<any> | null, components: any = null) => {
  const code = `code${names++}`;
  pushed[code] = project(schema, components);
  return runtime.deploy({ code });
};
const asJson = (schema: SchemaDefinition<any>) =>
  JSON.stringify({ schemaValidation: schema.schemaValidation, open: false, tables: Object.fromEntries(Object.entries(schema.tables).map(([t, d]: any) => [t, { validator: d.validator }])) });

/** The tables whose documents `work` read to check them, in order. */
async function tablesRead(driver: Driver, work: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const { read, write } = driver;
  const watch = (fn: any) => (tx: Exec) =>
    fn({ ...tx, get: tx.get.bind(tx), run: tx.run.bind(tx), all: (sql: string, params: unknown[]) => (sql.startsWith("SELECT id, ct, doc FROM documents WHERE tbl = ?") && seen.push(params[0] as string), tx.all(sql, params)) });
  driver.read = ((fn: any) => read.call(driver, watch(fn))) as Driver["read"];
  driver.write = ((fn: any, ...rest: []) => write.call(driver, watch(fn), ...rest)) as Driver["write"];
  try {
    await work();
  } finally {
    Object.assign(driver, { read, write });
  }
  return seen;
}

const meta = (driver: Driver, key: string) => driver.read(async (tx) => ((await tx.get(`SELECT value FROM _meta WHERE "key" = ?`, [key]))?.value as string | undefined) ?? null);
const setMeta = (driver: Driver, key: string, value: string) => driver.write((tx) => tx.run(`UPDATE _meta SET value = ? WHERE "key" = ?`, [value, key]));

const A = { n: v.number() };
const B = { text: v.string() };
const schema = (a: any = A, b: any = B, more: Record<string, any> = {}, options = {}) => defineSchema({ a: defineTable(a), b: defineTable(b), ...more }, options);

let opened = 0;
for (const { name, make } of DRIVERS) {
  describe(`${name}: a schema change`, () => {
    const dir = () => {
      const d = join(root, `db${opened++}`);
      mkdirSync(d);
      return d;
    };
    /** A server on a new database with one document in `a` and `b`, checked twice, so nothing is due anymore. */
    const start = async () => {
      const folder = dir();
      const { driver, runtime } = await openRuntime(() => make(folder), { schema: null, modules: {}, loadCode, actionWorkers: 0, queryWorkers: 0 });
      cleanup.push(() => driver.close(), () => runtime.stop());
      await push(runtime, schema());
      await runtime.runMutation("docs:put", { table: "a", doc: { n: 1 } });
      await runtime.runMutation("docs:put", { table: "b", doc: { text: "x" } });
      await push(runtime, schema(A, B, { settled: defineTable({}) }));
      return { driver, runtime, folder };
    };
    /** SQLite: until the last group of writes is committed, so another connection can write. */
    const committed = () => Bun.sleep(50);
    const second = async (folder: string, opts: object = {}) => {
      await committed();
      const driver = make(folder);
      const runtime = new Runtime({ driver, log: quiet, schema: null, modules: {}, loadCode, actionWorkers: 0, queryWorkers: 0, ...opts });
      cleanup.push(() => driver.close(), () => runtime.stop());
      await runtime.init();
      return { driver, runtime };
    };

    test("reads only the tables whose documents might not match", async () => {
      const { driver, runtime } = await start();
      const wider = { n: v.union(v.number(), v.null()), extra: v.optional(v.string()) };
      expect(await tablesRead(driver, () => push(runtime, schema(wider)))).toEqual([]);
      expect(await tablesRead(driver, () => push(runtime, schema({ extra: wider.extra, n: wider.n })))).toEqual([]); // only another order
      expect(await tablesRead(driver, () => push(runtime, schema()))).toEqual(["a"]); // narrower again
      const more = { c: defineTable(A) };
      expect(await tablesRead(driver, () => push(runtime, schema(A, B, more)))).toEqual(["a", "c"]); // a: once more, see below
      expect(await tablesRead(driver, () => push(runtime, schema(A, { text: v.any() }, more)))).toEqual(["c"]);
      expect(await tablesRead(driver, () => push(runtime, schema(A, { text: v.any() }, { ...more, d: defineTable(A) })))).toEqual(["d"]);
      expect(await tablesRead(driver, () => push(runtime, schema(A, { text: v.any() }, { ...more, d: defineTable(A) })))).toEqual([]); // the same
    }, 30_000);

    test("still refuses documents that don't match, in a deploy, a dry run and a start", async () => {
      const { driver, runtime, folder } = await start();
      const narrower = schema({ n: v.literal(2) });
      const before = [await meta(driver, "schema"), await meta(driver, "schema:tables")];
      await expect(push(runtime, narrower)).rejects.toThrow("doesn't match 1 existing document");
      await expect(runtime.deploy({ code: "x", dryRun: true, schema: asJson(narrower), functions: 1 })).rejects.toThrow("doesn't match 1 existing document");
      await runtime.deploy({ code: "x", dryRun: true, schema: asJson(schema({ n: v.any() })), functions: 1 });
      expect([await meta(driver, "schema"), await meta(driver, "schema:tables")]).toEqual(before);
      await expect(second(folder, { ...project(narrower), loadCode: null })).rejects.toThrow("doesn't match 1 existing document");
    }, 30_000);

    test("checks a table that comes back, and everything after schemaValidation was off", async () => {
      const { driver, runtime } = await start();
      await push(runtime, defineSchema({ a: defineTable(A) }));
      expect(await tablesRead(driver, () => push(runtime, schema()))).toEqual(["b"]);
      await push(runtime, schema(A, B, {}, { schemaValidation: false }));
      await runtime.runMutation("docs:put", { table: "a", doc: { n: "not a number" } });
      await expect(push(runtime, schema())).rejects.toThrow("document.n must be v.number()");
      await expect(push(runtime, schema({ n: v.any() }, { text: v.number() }))).rejects.toThrow("document.text must be v.number()");
      await push(runtime, null); // no schema at all, then one again
      await expect(push(runtime, schema())).rejects.toThrow("document.n must be v.number()");
      expect(await tablesRead(driver, () => push(runtime, schema({ n: v.any() })))).toEqual(["a", "b"]);
    }, 30_000);

    test("catches what another server wrote with the old schema right after the check, at the next change", async () => {
      const { runtime, folder } = await start();
      const other = await second(folder);
      (other.runtime as any).syncDeployment = async () => {}; // it doesn't hear of the deploy
      await committed();
      await push(runtime, schema({ n: v.literal(1) }));
      await committed();
      await other.runtime.runMutation("docs:put", { table: "a", doc: { n: 5 } });
      await committed();
      await expect(push(runtime, schema({ n: v.literal(1) }, B, { c: defineTable(B) }))).rejects.toThrow("document.n must be v.literal(1), got number (5)");
    }, 30_000);

    test("deployed from a server that missed the last ones goes by what that server wrote, too", async () => {
      const { driver, runtime, folder } = await start();
      const other = await second(folder);
      (other.runtime as any).syncDeployment = async () => {};
      await committed();
      await push(runtime, schema({ n: v.literal(1) }));
      expect(await tablesRead(driver, () => push(runtime, schema({ n: v.literal(1) }, B, { c: defineTable(B) })))).toEqual(["a", "c"]);
      await committed();
      await other.runtime.runMutation("docs:put", { table: "a", doc: { n: 5 } });
      await expect(push(other.runtime, schema({ n: v.literal(1), extra: v.optional(v.string()) }))).rejects.toThrow("document.n must be v.literal(1)");
    }, 30_000);

    test("checks everything after another version of onebase, which finds what it knows", async () => {
      const { driver, runtime } = await start();
      const now = (more: Record<string, any>) => schema(A, B, { settled: defineTable({}), ...more });
      // The fingerprint older versions compare: a hash of all validators, in this form.
      const theirs = (s: SchemaDefinition<any>) => new Bun.CryptoHasher("sha256").update(JSON.stringify(Object.entries(s.tables).map(([t, d]: any) => [t, d.validator]))).digest("hex");
      expect(await meta(driver, "schema")).toBe(theirs(now({})));
      // One checked by an older version, which leaves "schema:tables" as it was.
      await setMeta(driver, "schema", theirs(schema({ n: v.any() })));
      expect(await tablesRead(driver, () => push(runtime, now({})))).toEqual(["a", "b", "settled"]);
      // The first start after the upgrade doesn't read documents; the first change does.
      await driver.write((tx) => tx.run(`DELETE FROM _meta WHERE "key" = 'schema:tables'`));
      expect(await tablesRead(driver, () => push(runtime, now({})))).toEqual([]);
      expect(await tablesRead(driver, () => push(runtime, now({ c: defineTable(A) })))).toEqual(["a", "b", "settled", "c"]);
      expect(await tablesRead(driver, () => push(runtime, now({})))).toEqual([]);
      // Another version since, and something that isn't JSON.
      await setMeta(driver, "schema:tables", (await meta(driver, "schema:tables"))!.replace(/"onebase":"[^"]+"/, '"onebase":"0.0.1"'));
      expect(await tablesRead(driver, () => push(runtime, schema()))).toEqual(["a", "b"]);
      await setMeta(driver, "schema:tables", "{");
      expect(await tablesRead(driver, () => push(runtime, now({})))).toEqual(["a", "b", "settled"]);
    }, 30_000);

    test("isn't recorded when the deploy fails after creating its indexes", async () => {
      const { driver, runtime } = await start();
      const before = [await meta(driver, "schema"), await meta(driver, "schema:tables")];
      const { write } = driver;
      driver.write = ((fn: any, ...rest: []) =>
        write.call(driver, (tx: Exec) => fn({ ...tx, get: tx.get.bind(tx), all: tx.all.bind(tx), run: (sql: string, params: unknown[]) => (sql.includes("INTO _deployments") ? Promise.reject(new Error("cut off")) : tx.run(sql, params)) }), ...rest)) as Driver["write"];
      const narrower = defineSchema({ a: defineTable({ n: v.literal(1) }).index("by_n", ["n"]), b: defineTable(B) });
      await expect(push(runtime, narrower)).rejects.toThrow("cut off");
      driver.write = write;
      expect([await meta(driver, "schema"), await meta(driver, "schema:tables")]).toEqual(before);
      // The old code goes on writing, and the next try sees it.
      await runtime.runMutation("docs:put", { table: "a", doc: { n: 5 } });
      await expect(push(runtime, narrower)).rejects.toThrow("got number (5)");
    }, 30_000);

    test("of a component checks that component's tables, also with schemaValidation off", async () => {
      const { driver, runtime } = await start();
      const mounted = (n: AnyValidator) => {
        const own = defineSchema({ notes: defineTable({ n }) });
        const { mutation } = componentServer<any>();
        const add = mutation({ args: { n: v.any() }, handler: (ctx, doc) => (ctx as any).db.insert("notes", doc) });
        return defineComponents({ box: defineComponent({ name: "box", schema: own, functions: { add } }).mount({}) });
      };
      const off = schema(A, B, {}, { schemaValidation: false });
      await push(runtime, off, mounted(v.number()));
      await runtime.runMutation("components/box:add", { n: 5 }, { allowInternal: true });
      await push(runtime, off, mounted(v.union(v.number(), v.string())));
      expect(await tablesRead(driver, () => push(runtime, off, mounted(v.union(v.number(), v.string(), v.null()))))).toEqual([]);
      await expect(push(runtime, off, mounted(v.string()))).rejects.toThrow("box.notes");
    }, 30_000);
  });
}

test("a long series of schemas and documents gives the same answers as checking every document", async () => {
  const d = dice(Number(process.env.FUZZ_SEED ?? 11));
  const folder = join(root, "series");
  mkdirSync(folder);
  const make = DRIVERS[0]!.make;
  let tables: Record<string, AnyValidator> = {};
  let validating = true;
  let { driver, runtime } = await openRuntime(() => make(folder), { ...project(defineSchema({})), loadCode, actionWorkers: 0, queryWorkers: 0 });
  const counts = { taken: 0, refused: 0, skipped: 0, started: 0 };
  for (let step = 0; step < Number(process.env.FUZZ_STEPS ?? 400); step++) {
    const next = { ...tables };
    for (const t of ["a", "b", "c"]) {
      const dies = d.roll(12);
      if (dies === 0) delete next[t];
      else if (dies < 4 || !next[t]) {
        const val = next[t] ? changed(d, next[t]!) : anyValidator(d, 2);
        next[t] = val.kind === "object" ? { ...val, isOptional: false } : v.object({ a: val });
      }
    }
    const check = d.roll(10) > 0;
    const code = project(defineSchema(Object.fromEntries(Object.entries(next).map(([t, val]) => [t, defineTable(val)])), { schemaValidation: check }));
    const stored = await driver.read((tx) => tx.all("SELECT tbl, doc FROM documents"));
    const wrong = check ? stored.filter((r) => next[r.tbl as string] && validate(next[r.tbl as string]!, JSON.parse(r.doc as string)).length).length : 0;
    let read: string[] = [];
    let refused: string | null = null;
    const attempt = async (work: () => Promise<unknown>) => {
      read = await tablesRead(driver, () => work().catch((err: Error) => void (refused = err.message)));
    };
    if (d.roll(3)) await attempt(() => push(runtime, code.schema));
    else {
      // The same as a restart with other code in the folder.
      counts.started++;
      runtime.stop();
      const again = new Runtime({ driver, log: quiet, ...code, actionWorkers: 0, queryWorkers: 0, loadCode: null } as any);
      await attempt(() => again.init());
      if (!refused) runtime = Object.assign(again, { loadCode });
    }
    if (wrong) expect(refused ?? "taken").toContain(`doesn't match ${wrong} existing document`);
    else expect(refused).toBeNull();
    if (refused) counts.refused++;
    else {
      counts.taken++;
      if (check && read.length < Object.keys(next).length) counts.skipped++;
      [tables, validating] = [next, check];
    }
    for (const t of Object.keys(tables)) {
      const doc = value(d, tables[t]!);
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) continue;
      await runtime.runMutation("docs:put", { table: t, doc }).catch((err: Error) => {
        if (!validating) throw err;
      });
    }
    // Room for schemas to change: only the newest few documents stay.
    await driver.write((tx) => tx.run("DELETE FROM documents WHERE id NOT IN (SELECT id FROM documents ORDER BY ct DESC LIMIT 6)"));
  }
  runtime.stop();
  await driver.close();
  // All of it happened, or this test would say nothing.
  for (const n of Object.values(counts)) expect(n).toBeGreaterThan(30);
}, 60_000);

// A change of the schema reads the documents of a table only when they might not match anymore.
// Skipping one wrongly would leave documents behind that the schema refuses, so what it skips is
// compared with checking everything, on random validators, documents and series of schemas.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentServer, defineComponent, defineComponents } from "../src/components";
import { covers } from "../src/engine/catalog";
import type { Driver, Exec } from "../src/engine/driver";
import { Runtime, type ProjectCode } from "../src/engine/runtime";
import { defineSchema, defineTable, type SchemaDefinition } from "../src/schema";
import { mutation } from "../src/server";
import { v, validate, type AnyValidator } from "../src/values";
import { VERSION } from "../src/version";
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

/** An object validator that only gets other fields that may be missing, in another order. */
function widened(d: Dice, val: AnyValidator): AnyValidator {
  const fields = Object.entries(val.fields!);
  for (const k of FIELDS) if (!Object.hasOwn(val.fields!, k) && d.roll(2)) fields.push([k, v.optional(anyValidator(d, 2))]);
  return { ...val, fields: Object.fromEntries(shuffled(d, fields)) };
}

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

  const check = (cases: [now: AnyValidator, old: AnyValidator][], answer: boolean) => {
    for (const [now, old] of cases) expect([JSON.stringify(now), JSON.stringify(old), covers(now, JSON.parse(JSON.stringify(old)))]).toEqual([JSON.stringify(now), JSON.stringify(old), answer]);
  };

  test("says yes to the same validator, and to one with more fields that may be missing", () => {
    check([
      [user, user],
      [object({ plan: user.fields!.plan!, name: string() }), user], // another order
      [object({ ...user.fields!, avatar: optional(string()) }), user],
      [object({ avatar: optional(object({ url: string() })), constructor: optional(any()), ...user.fields! }), user],
      [union(user, string()), union(user, string())],
      [any(), any()],
    ], true);
  });

  test("says no to everything else, also where it would be safe", () => {
    check([
      [object({ name: string() }), user], // a field that's gone is refused where it's still stored
      [object({ ...user.fields!, age: number() }), user],
      [object({ ...user.fields!, name: number() }), user],
      [object({ name: string(), plan: literal("free") }), user],
      [user, object({ ...user.fields!, name: optional(string()) })],
      [object({ constructor: number() }), object({})],
      [object({}), object({ constructor: optional(string()) })],
      [object({ ref: id("teams") }), object({ ref: id("users") })],
      [object({ n: literal(1) }), object({ n: literal("1") })],
      [object({ n: array(string()) }), object({ n: record(string(), string()) })],
      [string(), any()],
      [union(), string()],
      // Not worth a rule of their own: those tables are read.
      [any(), user],
      [union(user, string()), user],
      [optional(user), user],
      [object({ ...user.fields!, name: optional(string()) }), user],
      [object({ ...user.fields!, plan: union(literal("free"), literal("pro"), literal("team")) }), user],
      [object({ in: object({ a: string(), b: optional(string()) }) }), object({ in: object({ a: string() }) })],
      // Something a validator doesn't have yet.
      [{ ...user, loose: false } as any, user],
      [{ ...user, loose: false } as any, { ...user, loose: true } as any],
    ], false);
  });

  test("never says yes when the new validator refuses something the old one accepted", () => {
    const d = dice(Number(process.env.FUZZ_SEED ?? 7));
    let yes = 0;
    let tried = 0;
    for (let i = 0; i < Number(process.env.FUZZ ?? 30_000); i++) {
      const any = anyValidator(d, 3);
      const old = any.fields || d.roll(2) ? any : v.object({ a: any });
      const now = old.fields && d.roll(2) ? widened(d, old) : changed(d, old);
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
  return runtime.deploy({ code, onebaseVersion: VERSION });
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
      const wider = { n: v.number(), extra: v.optional(v.string()) };
      expect(await tablesRead(driver, () => push(runtime, schema(wider)))).toEqual([]);
      expect(await tablesRead(driver, () => push(runtime, schema({ extra: wider.extra, n: wider.n })))).toEqual([]); // only another order
      expect(await tablesRead(driver, () => push(runtime, schema()))).toEqual(["a"]); // narrower again
      const more = { c: defineTable(A) };
      expect(await tablesRead(driver, () => push(runtime, schema(A, B, more)))).toEqual(["a", "c"]); // a: once more, see below
      expect(await tablesRead(driver, () => push(runtime, schema(A, { text: v.any() }, more)))).toEqual(["b", "c"]);
      expect(await tablesRead(driver, () => push(runtime, schema(A, { text: v.any() }, { ...more, d: defineTable(A) })))).toEqual(["b", "d"]);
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

    /** A server that checks everything again as soon as it can, and what it says about it. */
    const rechecking = async (runtime: Runtime) => {
      const said: string[] = [];
      Object.assign(runtime, { recheckAfterMs: 0, log: { ...quiet, warn: (m: string) => said.push(m) } });
      await runtime.startScheduler();
      return said;
    };
    const until = async (ready: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 400 && !(await ready()); i++) await Bun.sleep(10);
      expect(await ready()).toBe(true);
    };
    /**
     * Postgres can count a document written just before a change as written during it, while any
     * older transaction is open (Driver.moment). The deploy then refuses it at once; here it doesn't see it.
     */
    const unseen = (driver: Driver) => {
      if (driver.writtenSince) driver.writtenSince = async () => [];
    };
    const rechecked = async (driver: Driver) => JSON.parse((await meta(driver, "schema:tables"))!).rechecked as boolean;

    test("is followed by a check of everything, so a document that got past the validators is heard of", async () => {
      const { driver, runtime } = await start();
      unseen(driver);
      const said = await rechecking(runtime);
      const id = await runtime.runMutation("docs:put", { table: "a", doc: { n: 2 } });
      const write = (doc: object) => driver.write((tx) => tx.run(`UPDATE documents SET doc = ${driver.dialect.docPlaceholder} WHERE id = ?`, [JSON.stringify(doc), id]));
      await write({ n: "directly" });
      // Nothing changed for its table, so the deploy doesn't see it.
      await push(runtime, schema(A, B, { c: defineTable(A) }));
      expect(await rechecked(driver)).toBe(false);
      await until(() => said.length > 0);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`schema.ts doesn't match 1 existing document:\n  - a ${id}: document.n must be v.number()`);
      expect(await rechecked(driver)).toBe(true);
      const next = schema(A, B, { c: defineTable(A), d: defineTable(A) });
      await expect(push(runtime, next)).rejects.toThrow(`a ${id}: document.n must be v.number()`);
      await write({ n: 3 });
      await push(runtime, next);
      await until(() => rechecked(driver));
      expect(said).toHaveLength(1);
    }, 30_000);

    test("on one server finds what another with an older schema still writes long after", async () => {
      const { driver, runtime, folder } = await start();
      const old = await second(folder, { ...project(schema()), loadCode: null }); // like --no-deploy
      unseen(driver);
      await committed();
      const narrower = (more: string[]) => schema({ n: v.literal(1) }, B, Object.fromEntries(more.map((t) => [t, defineTable(B)])));
      await push(runtime, narrower([]));
      await push(runtime, narrower(["c"]));
      const said = await rechecking(runtime);
      await committed();
      await old.runtime.runMutation("docs:put", { table: "a", doc: { n: 5 } });
      await committed();
      await push(runtime, narrower(["c", "d"]));
      await until(() => said.length > 0);
      expect(said[0]).toContain("document.n must be v.literal(1), got number (5)");
      await expect(push(runtime, narrower(["c", "d", "e"]))).rejects.toThrow("got number (5)");
    }, 30_000);

    test("that's cut off by a stop is checked after the next start, and one another server replaced isn't reported", async () => {
      const { driver, runtime, folder } = await start();
      await rechecking(runtime);
      Object.assign(runtime, { recheckAfterMs: 50 });
      await push(runtime, schema(A, B, { c: defineTable(A) }));
      runtime.stop();
      await Bun.sleep(150);
      expect(await rechecked(driver)).toBe(false);
      const next = await second(folder);
      expect(await tablesRead(next.driver, async () => {
        await rechecking(next.runtime);
        await until(() => rechecked(next.driver));
      })).toEqual(["a", "b", "c"]);
      // Started again with nothing due.
      const last = await second(folder);
      expect(await tablesRead(last.driver, async () => (await rechecking(last.runtime), await Bun.sleep(100)))).toEqual([]);
      // Its documents are right for a schema it doesn't know of yet.
      unseen(last.driver);
      const said = await rechecking(last.runtime);
      await last.driver.write((tx) => tx.run(`UPDATE documents SET doc = ${last.driver.dialect.docPlaceholder} WHERE tbl = 'a'`, [JSON.stringify({ n: "x" })]));
      const { read } = last.driver;
      last.driver.read = (async (fn: any) => {
        const result = await read.call(last.driver, fn);
        if ((last.runtime as any).rechecking) await setMeta(last.driver, "schema", "another").then(() => setMeta(last.driver, "schema:tables", '{"schema":"another","onebase":"","tables":{},"again":[],"rechecked":false}'));
        return result;
      }) as Driver["read"];
      await push(last.runtime, schema(A, B, { c: defineTable(A), d: defineTable(A) }));
      await until(() => !(last.runtime as any).rechecking);
      last.driver.read = read;
      expect(said).toEqual([]);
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
      expect(await tablesRead(driver, () => push(runtime, schema(A, B, { c: defineTable(A) }, { schemaValidation: false }), mounted(v.union(v.number(), v.string()))))).toEqual([]);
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
        const val = next[t] ? (d.roll(2) ? widened(d, next[t]!) : changed(d, next[t]!)) : anyValidator(d, 2);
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

test("the check that follows reads a few documents at a time and rests in between", async () => {
  const folder = join(root, "rest");
  mkdirSync(folder);
  const { driver, runtime } = await openRuntime(() => DRIVERS[0]!.make(folder), { ...project(schema()), loadCode, actionWorkers: 0, queryWorkers: 0 });
  await driver.write(async (tx) => {
    for (let i = 0; i < 950; i++) await tx.run("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'a', ?, ?)", [`doc${i}`, i + 1, JSON.stringify({ n: i })]);
  });
  const rows: number[] = [];
  const { read } = driver;
  driver.read = ((fn: any) =>
    read.call(driver, (tx: Exec) =>
      fn({ ...tx, get: tx.get.bind(tx), all: async (sql: string, params: unknown[]) => {
        const found = await tx.all(sql, params);
        if ((runtime as any).rechecking && sql.includes("FROM documents WHERE tbl = ?")) rows.push(found.length);
        return found;
      } }))) as Driver["read"];
  (runtime as any).recheckAfterMs = 0;
  const from = performance.now();
  await runtime.startScheduler(); // the first start of a new database is a schema change, too
  while ((runtime as any).rechecking) await Bun.sleep(5);
  expect(rows).toEqual([...Array(9).fill(100), 50, 0]);
  expect(performance.now() - from).toBeGreaterThan(10 * 11 - 5); // at least 10 ms after each
  runtime.stop();
  await driver.close();
});

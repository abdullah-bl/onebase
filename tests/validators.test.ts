// validate() first asks fits() whether a value is right and only then writes messages. The two have to agree.

import { describe, expect, test } from "bun:test";
import { isIdForTable, newId } from "../src/ids";
import { describeValidator, describeValue, isPlainObject, v, validate, type AnyValidator } from "../src/values";

const idTable = (table: string) => (table === "users" ? "auth.users" : table);

/** The rules as validate() had them before fits(): every member of a union is checked to its end, with its messages. */
function reference(val: AnyValidator, value: any, path: string): string[] {
  if (value === undefined) return val.isOptional ? [] : [`${path} is required (expected ${describeValidator(val)})`];
  const check = (ok: boolean) => (ok ? [] : [`${path} must be ${describeValidator(val)}, got ${describeValue(value)}`]);
  switch (val.kind) {
    case "any":
      return [];
    case "null":
      return check(value === null);
    case "number":
      return check(typeof value === "number" && !Number.isNaN(value));
    case "literal":
      return check(value === val.value);
    case "id":
      if (typeof value !== "string" || !value) return check(false);
      return isIdForTable(value, idTable(val.tableName!)) ? [] : [`${path} must be an id for table "${val.tableName}", got ${describeValue(value)}`];
    case "array":
      return Array.isArray(value) ? value.flatMap((item, i) => reference(val.element!, item, `${path}[${i}]`)) : check(false);
    case "record":
      return isPlainObject(value) ? Object.entries(value).flatMap(([k, item]) => reference(val.values!, item, `${path}.${k}`)) : check(false);
    case "object": {
      if (!isPlainObject(value)) return check(false);
      const known = Object.keys(val.fields!);
      return [
        ...known.flatMap((k) => reference(val.fields![k]!, Object.hasOwn(value, k) ? value[k] : undefined, `${path}.${k}`)),
        ...Object.keys(value).flatMap((k) => (known.includes(k) || value[k] === undefined ? [] : [`${path}.${k} is not allowed (known fields: ${known.join(", ") || "(none)"})`])),
      ];
    }
    case "union":
      return check(val.members!.some((m) => !reference(m, value, path).length));
    default:
      return check(typeof value === val.kind);
  }
}

test("random validators and values, right and nearly right: the same answer and the same words", () => {
  let seed = 20260101;
  const int = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % 65521 % n;
  const pick = <T>(from: T[]) => from[int(from.length)]!;
  const keys = ["type", "a", "b", "7", "__proto__", "constructor", "toString", ""];
  const literals = ["x", "y", "", "1", 0, -0, 1, true, false, NaN, null] as any[];
  /** Object.fromEntries() makes "__proto__" a field like any other. */
  const object = (n: number, make: () => unknown) => Object.fromEntries(Array.from({ length: n }, () => [pick(keys), make()]));

  const validator = (depth: number): AnyValidator => {
    const inner = () => validator(depth - 1);
    const make: (() => AnyValidator)[] = [v.string, v.number, v.boolean, v.null, v.any, () => v.id(pick(["posts", "users"])), () => v.literal(pick(literals))];
    if (depth > 0) {
      make.push(() => v.array(inner()), () => v.record(v.string(), inner()), () => v.object(object(int(4), inner) as any), () => v.union(...Array.from({ length: int(4) }, inner)));
      // Kinds told apart by a literal, first or last.
      make.push(() => v.union(...["x", "y", "z"].map((type) => (int(2) ? v.object({ type: v.literal(type), a: inner() }) : v.object({ a: inner(), type: v.literal(type) })))));
    }
    const val = pick(make)();
    return int(5) ? val : v.optional(val);
  };
  const junk = (depth = 2): unknown =>
    pick<() => unknown>([
      () => undefined,
      () => pick(literals),
      () => newId(pick(["posts", "auth.users"])),
      () => "long ".repeat(12),
      () => new Uint8Array(2),
      () => new Date(0),
      () => [, "x"],
      () => Object.create({ type: "x", a: 1 }),
      () => (depth ? Array.from({ length: int(3) }, () => junk(depth - 1)) : []),
      () => (depth ? object(int(4), () => junk(depth - 1)) : {}),
    ])();
  const value = (val: AnyValidator, mistakes: number): any => {
    if (int(100) < mistakes) return junk();
    if (val.isOptional && !int(3)) return undefined;
    switch (val.kind) {
      case "string":
        return pick(["", "x", "hello"]);
      case "number":
        return pick([0, -0, 2.5]);
      case "boolean":
        return !int(2);
      case "null":
        return null;
      case "literal":
        return val.value;
      case "id":
        return newId(idTable(val.tableName!));
      case "array":
        return Array.from({ length: int(4) }, () => value(val.element!, mistakes));
      case "record":
        return object(int(4), () => value(val.values!, mistakes));
      case "object":
        return Object.fromEntries([...Object.entries(val.fields!).map(([k, field]) => [k, value(field, mistakes)]), ...(int(100) < mistakes ? [[pick(keys), junk()]] : [])]);
      case "union":
        return val.members!.length ? value(pick(val.members!), mistakes) : junk();
      default:
        return junk();
    }
  };

  let right = 0;
  for (let i = 0; i < 5000; i++) {
    const val = validator(1 + int(3));
    const x = value(val, pick([0, 3, 15]));
    const found = validate(val, x, "args", { idTable });
    expect(found).toEqual(reference(val, x, "args"));
    if (!found.length) right++;
  }
  expect(right).toBeGreaterThan(1000);
  expect(right).toBeLessThan(4500);
});

describe("a union of many kinds", () => {
  const kinds = Array.from({ length: 20 }, (_, i) => `kind${i}`);
  const val = v.array(v.union(...kinds.map((kind) => v.object({ type: v.literal(kind), text: v.string() }))));

  test("looks at a value once, not once for every kind", () => {
    let reads = 0;
    const block = {
      type: "kind19",
      get text() {
        reads++;
        return "x";
      },
    };
    expect(validate(val, [block])).toEqual([]);
    expect(reads).toBe(1);
  });

  test("writes no message about the kinds it isn't", () => {
    let written = 0;
    const big = { a: "x", toJSON: () => (written++, {}) };
    expect(validate(v.union(v.null(), v.string(), v.any()), big)).toEqual([]);
    expect(written).toBe(0);
  });

  test("says what it always said when none fits", () => {
    const blocks = ["kind3", "nope"].map((type) => ({ type, text: "x" }));
    expect(validate(val, blocks, "args.blocks")).toEqual([`args.blocks[1] must be ${kinds.map(() => "v.object({...})").join(" | ")}, got object ({"type":"nope","text":"x"})`]);
  });
});

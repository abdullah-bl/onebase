// Validators: describe the shape of documents and function arguments.
// The API mirrors `convex/values` so existing Convex knowledge applies.

import { ID_PATTERN, isIdForTable } from "./ids";

export type GenericId<T extends string> = string & { readonly __tableName: T };

type Kind =
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "id"
  | "array"
  | "object"
  | "record"
  | "union"
  | "literal"
  | "any";

export type Validator<T = unknown, Optional extends boolean = false> = {
  readonly kind: Kind;
  readonly isOptional: Optional;
  readonly tableName?: string;
  readonly element?: Validator<any, any>;
  readonly fields?: Record<string, Validator<any, any>>;
  readonly values?: Validator<any, any>;
  readonly members?: Validator<any, any>[];
  readonly value?: string | number | boolean;
  /** Type-only marker; never set at runtime. */
  readonly __type?: T;
};

export type AnyValidator = Validator<any, any>;
export type PropertyValidators = Record<string, AnyValidator>;

export type Infer<V> = V extends Validator<infer T, any> ? T : never;

type Expand<T> = T extends object ? { [K in keyof T]: T[K] } : T;

export type ObjectType<F extends PropertyValidators> = Expand<
  { [K in keyof F as F[K] extends Validator<any, true> ? never : K]: Infer<F[K]> } & {
    [K in keyof F as F[K] extends Validator<any, true> ? K : never]?: Infer<F[K]>;
  }
>;

function make<T>(kind: Kind, extra: Partial<Validator<any, any>> = {}): Validator<T, false> {
  return { kind, isOptional: false, ...extra } as Validator<T, false>;
}

export const v = {
  string: () => make<string>("string"),
  number: () => make<number>("number"),
  /** Alias kept for Convex compatibility. */
  float64: () => make<number>("number"),
  boolean: () => make<boolean>("boolean"),
  null: () => make<null>("null"),
  any: () => make<any>("any"),
  id: <T extends string>(tableName: T) => make<GenericId<T>>("id", { tableName }),
  literal: <T extends string | number | boolean>(value: T) => make<T>("literal", { value }),
  array: <E extends AnyValidator>(element: E) => make<Infer<E>[]>("array", { element }),
  object: <F extends PropertyValidators>(fields: F) => make<ObjectType<F>>("object", { fields }),
  record: <K extends AnyValidator, V extends AnyValidator>(_keys: K, values: V) =>
    make<Record<Infer<K> & string, Infer<V>>>("record", { values }),
  union: <M extends AnyValidator[]>(...members: M) =>
    make<Infer<M[number]>>("union", { members }),
  optional: <T>(inner: Validator<T, any>): Validator<T | undefined, true> =>
    ({ ...inner, isOptional: true }) as Validator<T | undefined, true>,
};

export function isValidator(x: unknown): x is AnyValidator {
  return typeof x === "object" && x !== null && typeof (x as any).kind === "string" && "isOptional" in x;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const s = JSON.stringify(value);
  const shown = s && s.length > 40 ? s.slice(0, 37) + "..." : s;
  return `${typeof value} (${shown})`;
}

export function describeValidator(val: AnyValidator): string {
  switch (val.kind) {
    case "id":
      return `v.id("${val.tableName}")`;
    case "literal":
      return `v.literal(${JSON.stringify(val.value)})`;
    case "array":
      return `v.array(${describeValidator(val.element!)})`;
    case "union":
      return val.members!.map(describeValidator).join(" | ");
    case "object":
      return "v.object({...})";
    default:
      return `v.${val.kind}()`;
  }
}

/**
 * How validate() checks ids. With idTable, which maps a v.id() table name to the table its ids
 * are stored under, an id must belong to that table; without it any non-empty string passes.
 */
export type ValidateOptions = { idTable?: (table: string) => string };

/** Returns a list of human-readable problems; empty means valid. */
export function validate(val: AnyValidator, value: unknown, path = "value", opts: ValidateOptions = {}): string[] {
  if (value === undefined) {
    return val.isOptional ? [] : [`${path} is required (expected ${describeValidator(val)})`];
  }
  const expected = () => [`${path} must be ${describeValidator(val)}, got ${describeValue(value)}`];
  switch (val.kind) {
    case "any":
      return [];
    case "string":
      return typeof value === "string" ? [] : expected();
    case "number":
      return typeof value === "number" && !Number.isNaN(value) ? [] : expected();
    case "boolean":
      return typeof value === "boolean" ? [] : expected();
    case "null":
      return value === null ? [] : expected();
    case "id": {
      if (typeof value !== "string" || value.length === 0) return expected();
      if (!opts.idTable) return [];
      // System tables (_scheduled, _storage) don't all tag their ids: only the shape is checked.
      const table = val.tableName!;
      const ok = table.startsWith("_") ? ID_PATTERN.test(value) : isIdForTable(value, opts.idTable(table));
      return ok ? [] : [`${path} must be an id for table "${table}", got ${describeValue(value)}`];
    }
    case "literal":
      return value === val.value ? [] : expected();
    case "array":
      if (!Array.isArray(value)) return expected();
      return value.flatMap((item, i) => validate(val.element!, item, `${path}[${i}]`, opts));
    case "record":
      if (!isPlainObject(value)) return expected();
      return Object.entries(value).flatMap(([k, item]) => validate(val.values!, item, `${path}.${k}`, opts));
    case "object": {
      if (!isPlainObject(value)) return expected();
      const errors: string[] = [];
      for (const [k, fieldVal] of Object.entries(val.fields!)) {
        // Own fields only: every object inherits "constructor", "toString" and so on.
        errors.push(...validate(fieldVal, Object.hasOwn(value, k) ? value[k] : undefined, `${path}.${k}`, opts));
      }
      for (const k of Object.keys(value)) {
        if (!Object.hasOwn(val.fields!, k) && value[k] !== undefined) {
          const known = Object.keys(val.fields!).join(", ") || "(none)";
          errors.push(`${path}.${k} is not allowed (known fields: ${known})`);
        }
      }
      return errors;
    }
    case "union": {
      for (const m of val.members!) {
        if (validate(m, value, path, opts).length === 0) return [];
      }
      return expected();
    }
  }
}

/**
 * Whether every value `old` accepts is sure to pass `now` too: they're the same (fields and
 * members in any order), or `now` is plainly wider: another optional field, another union member,
 * v.optional() or v.any() around what was there. False when it isn't that plain, so it never says
 * that `now` refuses something. Keep it in step with validate(): a deploy skips documents by it.
 */
export function covers(now: AnyValidator, old: AnyValidator): boolean {
  return (now.isOptional || !old.isOptional) && coversValue(now, old);
}

/** covers() for a value that is there, which is all that counts for the members of a union. */
function coversValue(now: AnyValidator, old: AnyValidator): boolean {
  if (now.kind === "any") return true;
  if (old.kind === "union") return old.members!.every((m) => coversValue(now, m));
  if (now.kind === "union") return now.members!.some((m) => coversValue(m, old));
  if (now.kind !== old.kind) return false;
  switch (old.kind) {
    case "string":
    case "number":
    case "boolean":
    case "null":
      return true;
    case "id":
      return now.tableName === old.tableName;
    case "literal":
      return now.value === old.value;
    case "array":
      return covers(now.element!, old.element!);
    case "record":
      return covers(now.values!, old.values!);
    case "object":
      return (
        Object.entries(old.fields!).every(([k, field]) => Object.hasOwn(now.fields!, k) && covers(now.fields![k]!, field)) &&
        Object.entries(now.fields!).every(([k, field]) => field.isOptional || Object.hasOwn(old.fields!, k))
      );
    default:
      return false;
  }
}

export function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Accepts either `{ a: v.string() }` or `v.object({ a: v.string() })`. */
export function asObjectValidator(args: PropertyValidators | AnyValidator): AnyValidator {
  return isValidator(args) ? args : v.object(args);
}

/**
 * Throw this for errors the client should see (e.g. "Not allowed").
 * Other errors are hidden from clients in production.
 */
export class OneBaseError<Data = string> extends Error {
  readonly data: Data;
  constructor(data: Data) {
    super(typeof data === "string" ? data : JSON.stringify(data));
    this.name = "OneBaseError";
    this.data = data;
  }
}

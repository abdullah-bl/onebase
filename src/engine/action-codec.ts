// What the Blood server and a Bun process that runs its heavy actions say to each other (see action-host.ts), as text: a message of
// action-wire.ts on each line. It's JSON, with an object that has only "$" for whatever JSON doesn't have.

const KEY = "$";
const VIEWS = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView } as Record<string, any>;
const ERRORS = { TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError } as Record<string, any>;
/** As deep as values may be for onebase, and a message around them. */
const DEEPEST = 2000;

/** What the two sides do differently. Blobs give their bytes at once on one, and later on the other. */
export type Blobs = { bytes(blob: any): Uint8Array; make(bytes: Uint8Array, type: string, name: string | undefined): unknown; is(value: object): boolean };

export function pack(value: unknown, blobs: Blobs): string {
  return JSON.stringify(out(value, blobs, 0));
}
export function unpack(text: string, blobs: Blobs): any {
  // Mostly there's nothing to put back.
  return text.includes('{"$":') ? back(JSON.parse(text), blobs) : JSON.parse(text);
}

const stands = (kind: string, ...with_: unknown[]) => ({ [KEY]: [kind, ...with_] });
function out(v: unknown, blobs: Blobs, depth: number): unknown {
  switch (typeof v) {
    case "string": case "boolean": return v;
    case "number": return Number.isFinite(v) && !Object.is(v, -0) ? v : stands("n", Object.is(v, -0) ? "-0" : String(v));
    case "undefined": return stands("u");
    case "bigint": return stands("i", String(v));
    case "function": case "symbol": throw new DOMException("The object can not be cloned.", "DataCloneError");
  }
  if (v === null || typeof v !== "object") return null;
  if (depth > DEEPEST) throw new DOMException("The value is nested too deeply, or holds itself.", "DataCloneError");
  const next = (x: unknown) => out(x, blobs, depth + 1);
  if (Array.isArray(v)) return Array.from(v, next);
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    if (v instanceof Date) return stands("d", v.getTime());
    if (v instanceof Map) return stands("m", [...v].map(([k, x]) => [next(k), next(x)]));
    if (v instanceof Set) return stands("s", [...v].map(next));
    if (v instanceof ArrayBuffer) return stands("b", "", base64(new Uint8Array(v)));
    if (ArrayBuffer.isView(v)) return stands("b", v instanceof Uint8Array ? "Uint8Array" : v.constructor.name, base64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
    if (v instanceof Error) return stands("e", v.name, v.message, v.stack ?? null);
    if (blobs.is(v as object)) return stands("f", (v as Blob).type, (v as File).name ?? null, base64(blobs.bytes(v)));
  }
  const keys = Object.keys(v as object), to: Record<string, unknown> = {};
  for (const k of keys) {
    if (k === "__proto__") Object.defineProperty(to, k, { value: next((v as any)[k]), enumerable: true, configurable: true, writable: true });
    else to[k] = next((v as any)[k]);
  }
  return keys.length === 1 && keys[0] === KEY ? stands("o", to[KEY]) : to;
}
function back(v: any, blobs: Blobs): any {
  if (typeof v !== "object" || v === null) return v;
  const next = (x: any) => back(x, blobs);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = next(v[i]);
    return v;
  }
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== KEY) {
    for (const k of keys) {
      const x = v[k];
      if (typeof x === "object" && x !== null) Object.defineProperty(v, k, { value: next(x), enumerable: true, configurable: true, writable: true });
    }
    return v;
  }
  const [kind, a, b, c] = v[KEY];
  switch (kind) {
    case "n": return Number(a);
    case "u": return undefined;
    case "i": return BigInt(a);
    case "d": return new Date(a ?? NaN);
    case "m": return new Map(a.map(([k, x]: [any, any]) => [next(k), next(x)]));
    case "s": return new Set(a.map(next));
    case "b": {
      const bytes = bytesOf(b);
      return a === "Uint8Array" ? bytes : a ? new VIEWS[a](bytes.buffer) : bytes.buffer;
    }
    case "e": return Object.defineProperty(new (ERRORS[a] ?? Error)(b), "stack", { value: c ?? undefined, writable: true, configurable: true });
    case "f": return blobs.make(bytesOf(c), a, b ?? undefined);
    case "o": return { [KEY]: next(a) };
  }
  throw new Error(`Not a message: ${kind}`);
}
const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
/** In a buffer of its own. */
const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

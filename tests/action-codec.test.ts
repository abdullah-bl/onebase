// What the Blood server and its Bun process say to each other. The process itself is tested in blood/compare/heavy.ts.
import { expect, test } from "bun:test";
import { type Blobs, pack, unpack } from "../src/engine/action-codec";

const held = new WeakMap<object, Uint8Array>();
const blobs: Blobs = {
  is: (v) => v instanceof Blob,
  bytes: (b) => held.get(b)!,
  make: (bytes, type, name) => (name === undefined ? new Blob([bytes as any], { type }) : new File([bytes as any], name, { type })),
};
const again = (v: unknown) => unpack(pack(v, blobs), blobs);

test("values come back as they were, on one line", () => {
  const same: unknown[] = [
    null, true, "", "a\nb\u2028\0😀", 1.5, -0, NaN, Infinity, -Infinity, undefined, 2n ** 70n, [], {}, [[undefined, null]], { a: undefined, b: { c: [1n] } },
    new Date(5), new Map<any, any>([["a", 1n], [{ b: 1 }, new Set([NaN])]]), new Uint8Array([1, 2]), new Float64Array([1.5, -0]), new BigInt64Array([-1n]), new Uint8Array([7, 8]).buffer,
    { $: 1 }, { $: ["u"] }, { $: { $: ["n", "NaN"] } }, { $: undefined }, { $: 1, a: 2 }, [{ $: [{ $: [] }] }], JSON.parse('{"__proto__":{"a":-1}}'),
  ];
  for (const v of same) {
    expect(pack(v, blobs)).not.toContain("\n");
    expect(again(v)).toEqual(v as any);
    expect(Bun.inspect(again(v))).toBe(Bun.inspect(v));
  }
  expect(again(new Date(NaN)).getTime()).toBeNaN();
  expect(Object.keys(again(JSON.parse('{"__proto__":{"x":{"$":1}}}')))).toEqual(["__proto__"]);
});

test("a part of a buffer comes without the rest, and a Buffer as bytes", () => {
  const part = again(new Uint8Array([1, 2, 3, 4]).subarray(1, 3));
  expect([...part, part.buffer.byteLength]).toEqual([2, 3, 2]);
  expect(Object.getPrototypeOf(again(Buffer.from("ab")))).toBe(Uint8Array.prototype);
  expect(again(new DataView(new Uint8Array([9, 8]).buffer, 1)).getUint8(0)).toBe(8);
});

test("errors keep their kind, message and stack", () => {
  for (const err of [new Error("a"), new TypeError("b"), new RangeError("c")]) {
    const got = again({ err }).err;
    expect([got.constructor, got.message, got.stack]).toEqual([err.constructor, err.message, err.stack]);
  }
});

test("blobs and files have their bytes, type and name", async () => {
  const blob = new Blob(["ü"], { type: "text/x-odd" }), file = new File([new Uint8Array([0, 200])], "a.bin", { type: "image/png" });
  for (const b of [blob, file]) held.set(b, await b.bytes());
  const got = again([blob, file]) as [Blob, File];
  expect([got[0].type, await got[0].text(), got[0] instanceof File]).toEqual(["text/x-odd", "ü", false]);
  expect([got[1].type, [...(await got[1].bytes())], got[1].name]).toEqual(["image/png", [0, 200], "a.bin"]);
});

test("what can't be passed is refused, as a thread does", () => {
  const circle: any = {};
  circle.a = circle;
  for (const v of [() => 1, Symbol("a"), { a: [() => 1] }, circle]) expect(() => pack(v, blobs)).toThrow(DOMException);
});

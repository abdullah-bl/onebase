// The parts of Node's Buffer that server code uses.

import { native } from "../native";
import { joined, toBytes } from "../web";

type Encoding = "utf8" | "utf-8" | "base64" | "base64url" | "hex" | "latin1" | "binary" | "ascii";

function decode(text: string, encoding: Encoding): Uint8Array {
  switch (encoding) {
    case "base64":
    case "base64url":
      // Like Node: either alphabet, and what's in neither is skipped.
      return (Uint8Array as any).fromBase64(text.replace(/=[^]*$/, "").replace(/[^A-Za-z0-9+/_-]/g, "").replaceAll("-", "+").replaceAll("_", "/"));
    case "hex":
      return Uint8Array.from(/^(?:[0-9a-fA-F]{2})*/.exec(text)![0].match(/../g) ?? [], (h) => parseInt(h, 16));
    case "latin1":
    case "binary":
    case "ascii":
      return Uint8Array.from(text, (c) => c.charCodeAt(0));
    default:
      return native.encode(text);
  }
}

// @ts-expect-error: Node's Buffer.from() doesn't fit Uint8Array's either
export class Buffer extends Uint8Array {
  // @ts-expect-error: a string is something Uint8Array.from() doesn't take
  static from(data: string | ArrayBuffer | ArrayBufferView | ArrayLike<number>, encoding: Encoding | number = "utf8", length?: number): Buffer {
    if (typeof data === "string") return Buffer.over(decode(data, encoding as Encoding));
    if (data instanceof ArrayBuffer) return new Buffer(data, typeof encoding === "number" ? encoding : 0, length);
    return Buffer.over(ArrayBuffer.isView(data) ? toBytes(data).slice() : Uint8Array.from(data));
  }
  private static over(bytes: Uint8Array) { return new Buffer(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length); }
  static alloc(n: number, fill = 0) { return new Buffer(n).fill(fill); }
  static allocUnsafe(n: number) { return new Buffer(n); }
  static concat(parts: Uint8Array[], length?: number) { return Buffer.over(joined([new Uint8Array(0), ...parts]).slice(0, length)); }
  static byteLength(data: string | ArrayBuffer | ArrayBufferView) { return typeof data === "string" ? native.byteLength(data) : data.byteLength; }
  static isBuffer(x: unknown) { return x instanceof Buffer; }

  override toString(encoding: Encoding = "utf8"): string {
    switch (encoding) {
      case "base64":
        return (this as any).toBase64();
      case "base64url":
        return (this as any).toBase64({ alphabet: "base64url", omitPadding: true });
      case "hex":
        return (this as any).toHex();
      case "latin1":
      case "binary":
      case "ascii":
        return Array.from(this, (b) => String.fromCharCode(b)).join("");
      default:
        return native.decode(this);
    }
  }
  equals(other: Uint8Array) { return this.length === other.length && this.every((b, i) => b === other[i]); }
  toJSON() { return { type: "Buffer", data: Array.from(this) }; }
}
export default { Buffer };

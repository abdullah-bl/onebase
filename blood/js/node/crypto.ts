import { CryptoHasher } from "../crypto";
import { native } from "../native";
import { Buffer } from "./buffer";

type Data = string | Uint8Array;
const bytes = (data: Data) => (typeof data === "string" ? native.encode(data) : data);

export const randomBytes = (n: number) => Buffer.from(native.random(new Uint8Array(n)));
export const randomUUID = () => crypto.randomUUID();
export const randomInt = (min: number, max?: number) => {
  const [from, to] = max === undefined ? [0, min] : [min, max];
  const most = Math.floor(2 ** 32 / (to - from)) * (to - from);
  let n: number;
  do n = native.random(new Uint32Array(1))[0]!;
  while (n >= most);
  return from + (n % (to - from));
};
export function timingSafeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) throw new RangeError("Input buffers must have the same byte length");
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i]! ^ b[i]!;
  return different === 0;
}
export const createHash = (name: string) => new CryptoHasher(name);
export function createHmac(name: string, key: Data) {
  if (!/^sha-?256$/i.test(name)) throw new Error(`createHmac(): only sha256 is here, not ${name}.`);
  const parts: Uint8Array[] = [];
  const hmac = {
    update: (data: Data) => (parts.push(bytes(data)), hmac),
    digest: (encoding?: "hex" | "base64" | "base64url") => {
      const out = Buffer.from(native.hmac(bytes(key), Buffer.concat(parts)));
      return encoding ? out.toString(encoding) : out;
    },
  };
  return hmac;
}
export const webcrypto = crypto;
export default { randomBytes, randomUUID, randomInt, timingSafeEqual, createHash, createHmac, webcrypto };

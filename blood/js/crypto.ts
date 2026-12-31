// Hashes, passwords, and the part of WebCrypto that tokens and stored secrets use. The work is C's: engines/services.c.

import { native } from "./native";
import { Buffer } from "./node/buffer";
import { enqueue } from "./tasks";
import { joined, toBytes } from "./web";

type Data = string | ArrayBuffer | ArrayBufferView;
const bytesOf = (data: Data): Uint8Array<ArrayBuffer> => (typeof data === "string" ? native.encode(data) : toBytes(data));

/** As the C side knows them: SHA256, SHA384… */
const digestName = (name: string | { name: string } | undefined) => {
  const plain = (typeof name === "string" ? name : (name?.name ?? "")).toUpperCase().replace("-", "");
  if (!/^(SHA(1|224|256|384|512)|MD5)$/.test(plain)) throw new Error(`Hashes: "${plain}" isn't supported.`);
  return plain;
};

export class CryptoHasher {
  /** SHA-256 is worked out as it goes: a file may be large. The others keep what they get. */
  private readonly state: Uint8Array | null;
  private parts: Uint8Array[] = [];
  private readonly name: string;
  /** With a key, an HMAC: of SHA-256 only. */
  constructor(name: string, private readonly key?: Data) {
    this.name = digestName(name);
    if (key !== undefined && this.name !== "SHA256") throw new Error(`Hashes: "${name}" with a key isn't supported.`);
    this.state = this.name === "SHA256" && key === undefined ? native.sha256() : null;
  }
  update(data: Data) {
    if (this.state) native.sha256(this.state, bytesOf(data));
    else this.parts.push(typeof data === "string" ? native.encode(data) : bytesOf(data).slice());
    return this;
  }
  digest(): Buffer;
  digest(encoding: "hex" | "base64" | "base64url"): string;
  digest(encoding?: "hex" | "base64" | "base64url") {
    const all = () => joined([new Uint8Array(0), ...this.parts]);
    const out = Buffer.from(this.state ? native.sha256(this.state, null) : this.key === undefined ? native.digest(this.name, all()) : native.hmac(bytesOf(this.key), all()));
    return encoding ? out.toString(encoding) : out;
  }
}

/** Bun.password: Argon2id, on a thread of its own. */
const passwordCall = (password: Data, hash?: string) =>
  new Promise<[number, string]>((resolve, reject) => {
    const id = enqueue((status, _head, body) => (status < 0 ? reject(new Error(native.decode(body))) : resolve([status, native.decode(body)])));
    native.password(id, bytesOf(password), hash);
  });
export const password = {
  hash: async (password: Data) => (await passwordCall(password))[1],
  verify: async (password: Data, hash: string) => (await passwordCall(password, hash))[0] === 1,
};

// ---------- crypto.subtle ----------

type Algorithm = { name: string; hash?: string | { name: string }; namedCurve?: string; saltLength?: number; iv?: Data; additionalData?: Data };
class CryptoKey {
  readonly extractable = false;
  constructor(readonly type: "secret" | "public" | "private", readonly algorithm: Algorithm, readonly usages: string[], /** @internal */ readonly held: Uint8Array) {}
}
Object.defineProperty(CryptoKey.prototype, "held", { enumerable: false });

/** A piece of DER: a tag, the length, and what's in it. */
function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = joined([new Uint8Array(0), ...parts]);
  const n = body.length;
  return joined([Uint8Array.of(tag, ...(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255])), body]);
}
/** A number: with a zero in front if it would look negative. */
const integer = (b: Uint8Array) => {
  let at = 0;
  while (at < b.length - 1 && !b[at]) at++;
  const n = b.subarray(at);
  return der(2, n[0]! >= 0x80 ? Uint8Array.of(0) : new Uint8Array(0), n);
};
const oid = (hex: string) => der(6, Buffer.from(hex, "hex"));
const CURVES: Record<string, [id: string, size: number]> = { "P-256": ["2a8648ce3d030107", 32], "P-384": ["2b81040022", 48], "P-521": ["2b81040023", 66] };

/** The key in a JWK as SubjectPublicKeyInfo. */
function publicKey(jwk: Record<string, string>): Uint8Array {
  const part = (name: string) => Buffer.from(jwk[name] ?? "", "base64url");
  const info = (algorithm: Uint8Array, key: Uint8Array) => der(0x30, algorithm, der(3, Uint8Array.of(0), key));
  if (jwk.kty === "RSA") return info(der(0x30, oid("2a864886f70d010101"), der(5)), der(0x30, integer(part("n")), integer(part("e"))));
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return info(der(0x30, oid("2b6570")), part("x"));
  const curve = jwk.kty === "EC" ? CURVES[jwk.crv!] : undefined;
  if (!curve) throw new Error(`crypto.subtle: a key of type ${jwk.kty} ${jwk.crv ?? ""} isn't supported.`);
  const pad = (b: Uint8Array) => joined([new Uint8Array(Math.max(0, curve[1] - b.length)), b]);
  return info(der(0x30, oid("2a8648ce3d0201"), oid(curve[0])), joined([Uint8Array.of(4), pad(part("x")), pad(part("y"))]));
}

/** WebCrypto writes an ECDSA signature as two numbers of a fixed length; libcrypto as DER. */
const toDer = (s: Uint8Array) => der(0x30, integer(s.subarray(0, s.length / 2)), integer(s.subarray(s.length / 2)));
function fromDer(s: Uint8Array, size: number) {
  const out = new Uint8Array(size * 2);
  let at = s[1]! & 0x80 ? 2 + (s[1]! & 0x7f) : 2;
  for (const end of [size, size * 2]) {
    const n = s[at + 1]!;
    const number = s.subarray(at + 2, at + 2 + n);
    const kept = number.subarray(Math.max(0, n - size));
    out.set(kept, end - kept.length);
    at += 2 + n;
  }
  return out;
}

const named = (a: string | Algorithm): Algorithm => (typeof a === "string" ? { name: a } : a);
const buffer = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** What to sign or check with: the hash, and whether it's PSS. */
function scheme(given: Algorithm, key: CryptoKey): [digest: string | null, pss: boolean] {
  if (given.name === "Ed25519") return [null, false];
  return [digestName(given.hash ?? key.algorithm.hash), given.name === "RSA-PSS"];
}
const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  let different = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) different |= a[i]! ^ (b[i] ?? 0);
  return different === 0;
};

export const subtle = {
  async digest(name: string | { name: string }, data: Data) {
    return buffer(native.digest(digestName(name), bytesOf(data)));
  },
  async importKey(format: string, data: any, algorithm: string | Algorithm, _extractable: boolean, usages: string[]) {
    const a = named(algorithm);
    if (format === "raw") return new CryptoKey(a.name === "Ed25519" ? "public" : "secret", a, usages, a.name === "Ed25519" ? publicKey({ kty: "OKP", crv: "Ed25519", x: Buffer.from(data).toString("base64url") }) : bytesOf(data).slice());
    if (format === "pkcs8") return new CryptoKey("private", a, usages, bytesOf(data).slice());
    if (format === "spki") return new CryptoKey("public", a, usages, bytesOf(data).slice());
    if (format !== "jwk") throw new Error(`crypto.subtle: the format "${format}" isn't supported.`);
    if (data.kty === "oct") return new CryptoKey("secret", a, usages, Buffer.from(data.k, "base64url"));
    if (data.d) throw new Error("crypto.subtle: private keys must be in PKCS #8 here.");
    return new CryptoKey("public", a, usages, publicKey(data));
  },
  async sign(algorithm: string | Algorithm, key: CryptoKey, data: Data) {
    const a = named(algorithm);
    if (a.name === "HMAC") return buffer(hmac(key, data));
    const [digest, pss] = scheme(a, key);
    if (pss) throw new Error("crypto.subtle: signing with RSA-PSS isn't supported.");
    const signature = native.sign(digest, key.held, bytesOf(data));
    return buffer(a.name === "ECDSA" ? fromDer(signature, CURVES[key.algorithm.namedCurve!]![1]) : signature);
  },
  async verify(algorithm: string | Algorithm, key: CryptoKey, signature: Data, data: Data) {
    const a = named(algorithm);
    if (a.name === "HMAC") return sameBytes(hmac(key, data), bytesOf(signature));
    const given = bytesOf(signature);
    if (a.name === "ECDSA" && given.length !== CURVES[key.algorithm.namedCurve!]![1] * 2) return false;
    return native.verify(...scheme(a, key), key.held, a.name === "ECDSA" ? toDer(given) : given, bytesOf(data));
  },
  async encrypt(algorithm: Algorithm, key: CryptoKey, data: Data) {
    return buffer(aes(true, algorithm, key, data)!);
  },
  async decrypt(algorithm: Algorithm, key: CryptoKey, data: Data) {
    const plain = aes(false, algorithm, key, data);
    if (!plain) throw new DOMException("The data can't be decrypted: the key is another one, or the data was changed.", "OperationError");
    return buffer(plain);
  },
};

function hmac(key: CryptoKey, data: Data) {
  if (digestName(key.algorithm.hash) !== "SHA256") throw new Error("crypto.subtle: HMAC works with SHA-256 only here.");
  return native.hmac(key.held, bytesOf(data));
}
function aes(seal: boolean, a: Algorithm, key: CryptoKey, data: Data) {
  if (a.name !== "AES-GCM") throw new Error(`crypto.subtle: ${a.name} isn't supported, only AES-GCM.`);
  return native.aes(seal, key.held, bytesOf(a.iv!), bytesOf(a.additionalData ?? ""), bytesOf(data));
}

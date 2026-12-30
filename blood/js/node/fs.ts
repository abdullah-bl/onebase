import { native } from "../native";
import { Buffer } from "./buffer";

const failed = (what: string, code: string) => Object.assign(new Error(`${code}: ${what}`), { code });

export const existsSync = (path: string) => native.file(path, 0) >= 0;
export const mkdirSync = (path: string, _options?: unknown) => void native.file(path, 2);
export const rmSync = (path: string, _options?: unknown) => void native.file(path, 1);
export const unlinkSync = rmSync;
export const chmodSync = () => {};
export function readFileSync(path: string, options?: string | { encoding?: string }) {
  const bytes = Buffer.from(native.readFile(path));
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? bytes.toString(encoding as "utf8") : bytes;
}
export const writeFileSync = (path: string, data: string | Uint8Array, options?: { mode?: number }) =>
  native.writeFile(path, typeof data === "string" ? native.encode(data) : data, options?.mode ?? 0o644);
export function mkdtempSync(prefix: string) {
  const path = prefix + Buffer.from(native.random(new Uint8Array(6))).toString("hex");
  native.file(path, 2);
  return path;
}
/** In blocks of one byte. */
export const statfsSync = (path: string) => ({ bsize: 1, bavail: native.file(path, 3), blocks: native.file(path, 4) });
export function statSync(path: string) {
  const size = native.file(path, 0);
  if (size < 0) throw failed(path, "ENOENT");
  return { size, isFile: () => true, isDirectory: () => false };
}
/** For the server's SQLite driver, which isn't used here. */
export function openSync(path: string): number {
  throw failed(path, "ENOSYS");
}
export default { existsSync, mkdirSync, rmSync, unlinkSync, chmodSync, readFileSync, writeFileSync, mkdtempSync, statfsSync, statSync, openSync };

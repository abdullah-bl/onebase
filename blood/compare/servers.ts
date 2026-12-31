// Starts the servers being compared, each on its own port and an empty data folder.
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Server = { name: string; url: string; pid: number; data: string; end(signal?: "SIGTERM" | "SIGINT"): Promise<{ code: number | null; ms: number }>; stop(): Promise<void>; crash(): Promise<void> };

export type Which = "onebase" | "blood" | "rust";
/** The app's bundle (see blood/js/build.ts), for a Blood server that runs it. One with the functions ported by hand takes none. */
const APP = process.env.BLOOD_APP;
/** `COMPARE_HOST`: the address they listen on. It has to include 127.0.0.1. */
const HOST = process.env.COMPARE_HOST ?? "127.0.0.1";
const binaryOf = (which: Which) => process.env[`${which.toUpperCase()}_SERVER`];

/** The servers to compare: those whose executable is given in `ONEBASE_SERVER`, `BLOOD_SERVER` or `RUST_SERVER`. */
export const SERVERS = (["onebase", "blood", "rust"] as const).filter(binaryOf);

/** `COMPARE_DB`: where the servers find an empty Postgres database each, as a URL with WHICH in place of the server's name. */
const databaseOf = (which: Which, url = process.env.COMPARE_DB) => url?.replace("WHICH", which);

/** The end of what a server says, which QUIET shows only if it's its last word. */
async function lastOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let end = "";
  for await (const part of stream) end = (end + decoder.decode(part, { stream: true })).slice(-4000);
  return end;
}

/** Pass `data` to start on a crashed server's folder. `app`: which app onebase runs; Blood runs `bundle`. */
export async function start(which: Which, port: number, data = mkdtempSync(join(tmpdir(), `compare-${which}-`)), app = "onebase", bundle = APP, env: Record<string, string> = {}): Promise<Server> {
  const binary = binaryOf(which);
  if (!binary) throw new Error(`Set ${which.toUpperCase()}_SERVER to its executable.`);
  const database = databaseOf(which, env.COMPARE_DB);
  const args =
    which === "onebase"
      ? ["serve", "--host", HOST, "--port", String(port), "--data", data, "--dir", join(import.meta.dir, app), ...(database ? ["--db", database] : [])]
      : [...(which === "blood" && bundle ? [bundle] : []), String(port), database ?? join(data, "db.sqlite"), HOST];
  const url = `http://127.0.0.1:${port}`;
  // A server left over from another run would answer in place of the new one.
  if (await fetch(url).then(() => true, () => false)) throw new Error(`Something already listens on port ${port}.`);
  // From the start: how many processors there are decides how many threads and engines a server has.
  const pin = process.env.SERVER_CPUS ? ["taskset", "-c", process.env.SERVER_CPUS] : [];
  const proc = Bun.spawn([...pin, binary, ...args], { cwd: import.meta.dir, env: { ...process.env, ...env, ONEBASE_DATA: data }, stdout: "ignore", stderr: process.env.QUIET ? "pipe" : "inherit" });
  const said = proc.stderr ? lastOf(proc.stderr) : undefined;
  process.once("exit", () => proc.kill());
  let ends = false; // because it's told to
  /** Its connections are closed a moment before its end is known, so stop() asks too. */
  const lastWords = async () => console.error(`${which} on port ${port} ended by itself: ${proc.signalCode ?? `exit code ${proc.exitCode}`}\n${(await said) ?? ""}`);
  void proc.exited.then(() => (ends ? undefined : lastWords()));
  const until = Date.now() + 10_000;
  while (!(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) {
    if (Date.now() > until || proc.exitCode !== null) throw new Error(`${which} didn't start`);
    await Bun.sleep(5);
  }
  return {
    name: which,
    url,
    pid: proc.pid,
    data,
    async crash() {
      ends = true;
      proc.kill("SIGKILL");
      await proc.exited;
    },
    /** As a system does that stops it. Its data stays. */
    async end(signal: "SIGTERM" | "SIGINT" = "SIGTERM") {
      ends = true;
      const from = performance.now();
      proc.kill(signal);
      await proc.exited;
      return { code: proc.exitCode, ms: performance.now() - from };
    },
    async stop() {
      // One that no longer answers may be about to say why.
      if (proc.exitCode === null && !(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) await Promise.race([proc.exited, Bun.sleep(5000)]);
      const already = proc.exitCode !== null || proc.signalCode !== null;
      ends = true;
      if (!already) proc.kill();
      await proc.exited;
      if (already) await said;
      const wrong = existsSync(join(data, "db.sqlite")) ? integrity(join(data, "db.sqlite")) : [];
      if (wrong.length) throw new Error(`${which}'s database is broken, see ${data}: ${wrong.slice(0, 5).join("; ")}`);
      rmSync(data, { recursive: true, force: true });
    },
  };
}

/** What SQLite finds wrong with a database: a page, or an index that doesn't say what its documents do. */
function integrity(file: string): string[] {
  const db = new Database(file);
  try {
    return (db.query("PRAGMA integrity_check").all() as { integrity_check: string }[]).map((r) => r.integrity_check).filter((x) => x !== "ok");
  } finally {
    db.close();
  }
}

export async function call(url: string, path: string, args: unknown = {}, token = ""): Promise<any> {
  const res = await fetch(`${url}/api/run`, { method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify({ path, args }) });
  const body: any = await res.json();
  if (body.status !== "success") throw new Error(body.errorMessage);
  return body.value;
}

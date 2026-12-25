// Starts the two servers being compared, each on its own port and an empty data folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Server = { name: string; url: string; pid: number; data: string; stop(): Promise<void>; crash(): Promise<void> };

/** `BLOOD_SERVER` and `ONEBASE_SERVER` are the paths of the two executables. Pass `data` to start on a crashed server's folder. */
export async function start(which: "blood" | "onebase", port: number, data = mkdtempSync(join(tmpdir(), `compare-${which}-`))): Promise<Server> {
  const binary = process.env[which === "blood" ? "BLOOD_SERVER" : "ONEBASE_SERVER"];
  if (!binary) throw new Error("Set BLOOD_SERVER and ONEBASE_SERVER to the two executables.");
  const args =
    which === "blood"
      ? [String(port), join(data, "db.sqlite")]
      : ["serve", "--host", "127.0.0.1", "--port", String(port), "--data", data, "--dir", join(import.meta.dir, "onebase")];
  const proc = Bun.spawn([binary, ...args], { cwd: import.meta.dir, stdout: "ignore", stderr: "inherit" });
  const url = `http://127.0.0.1:${port}`;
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
      proc.kill("SIGKILL");
      await proc.exited;
    },
    async stop() {
      proc.kill();
      await proc.exited;
      rmSync(data, { recursive: true, force: true });
    },
  };
}

export async function call(url: string, path: string, args: unknown = {}): Promise<any> {
  const res = await fetch(`${url}/api/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, args }) });
  const body: any = await res.json();
  if (body.status !== "success") throw new Error(body.errorMessage);
  return body.value;
}

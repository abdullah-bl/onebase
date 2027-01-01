// Runs actions and queries for the Blood server that compute for long: its engine for JavaScript has no compiler, and Bun's has. The server starts
// this process when it needs it and talks to it on file descriptor 3, a line for each message (see action-codec.ts): "<worker> <message>".
// Each worker is a thread as in action-pool.ts, which runs over there. So what an action asks of ctx goes back to the Blood server.
// Queries read from the database themselves, as on onebase's query workers: see query-pool.ts.

import { Socket } from "node:net";
import { SHARE_ENV } from "node:worker_threads";
import { type Blobs, pack, unpack } from "./action-codec";
import { defaultWorkerEntry } from "./action-pool";

const read = new WeakMap<Blob, Uint8Array>();
const blobs: Blobs = {
  is: (v) => v instanceof Blob,
  bytes: (b) => read.get(b)!,
  make: (bytes, type, name) => (name === undefined ? new Blob([bytes as any], { type }) : new File([bytes as any], name, { type })),
};
/** Reads the blobs in a message, which pack() can't wait for. */
function held(v: unknown, found: Blob[] = [], depth = 0): Blob[] {
  if (typeof v !== "object" || v === null || depth > 64) return found;
  if (v instanceof Blob) found.push(v);
  else if (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) for (const x of Object.values(v)) held(x, found, depth + 1);
  return found;
}

export function hostActions(fd = 3) {
  const socket = new Socket({ fd, readable: true, writable: true });
  const workers = new Map<string, Worker>();
  let rest: Buffer[] = [];
  const say = (id: string, m: unknown) => socket.write(`${id} ${pack(m, blobs)}\n`);

  const start = (id: string) => {
    const w = new Worker(defaultWorkerEntry(), { env: SHARE_ENV } as WorkerOptions);
    let before = Promise.resolve();
    let waiting = 0;
    workers.set(id, w);
    const tell = (m: any) => {
      try {
        say(id, m);
      } catch (err) {
        if (m.job !== undefined) say(id, { t: "done", job: m.job, ok: false, error: { kind: "error", message: err instanceof Error ? err.message : String(err) } });
      }
    };
    w.onmessage = ({ data }) => {
      const all = held(data);
      if (!all.length && !waiting) return tell(data);
      waiting++;
      before = before.then(async () => {
        for (const b of all) read.set(b, new Uint8Array(await b.arrayBuffer()));
        waiting--;
        tell(data);
      });
    };
    const gone = (why: string) => workers.delete(id) && say(id, { t: "gone", why });
    w.onerror = (e) => gone(e.message);
    w.addEventListener("close", () => gone("it stopped"));
    return w;
  };

  const hear = (line: string) => {
    const at = line.indexOf(" "), id = line.slice(0, at), m = unpack(line.slice(at + 1), blobs);
    if (m.t === "env") {
      for (const [name, value] of Object.entries(m.now as Record<string, string | null>)) value === null ? delete process.env[name] : (process.env[name] = value);
      return;
    }
    const w = workers.get(id);
    if (m.t === "terminate") return void (workers.delete(id), w?.terminate());
    if (w) w.postMessage(m);
    else if (m.t === "init" || m.t === "init-query") start(id).postMessage(m);
  };
  socket.on("data", (data: Buffer) => {
    for (let at; (at = data.indexOf(10)) >= 0; data = data.subarray(at + 1)) {
      const line = rest.length ? Buffer.concat([...rest, data.subarray(0, at)]) : data.subarray(0, at);
      rest = [];
      hear(line.toString());
    }
    if (data.length) rest.push(data);
  });
  // The server is gone.
  socket.on("close", () => process.exit(0));
  socket.on("error", () => process.exit(0));
}

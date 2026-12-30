// Large requests to the app's own HTTP routes: what the servers answer, then how much memory they take and how long others wait.
// ONEBASE_SERVER and BLOOD_SERVER, and BLOOD_APP a bundle of compare/actions. COMPARE_DB as in servers.ts.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { call, start, type Server, type Which } from "./servers";

process.env.ONEBASE_MAX_UPLOAD = "100mb";
const MB = 2 ** 20;
const port = Number(process.env.COMPARE_PORT ?? 3790);
/** Not the same from one part to the next, so that parts in the wrong order show. */
const all = new Uint8Array(new Uint32Array((101 * MB) / 4).map((_, i) => Math.imul(i ^ (i >>> 9), 2654435761)).buffer);
const hash = (x: Uint8Array) => Bun.hash(x).toString(16);
/** With nothing said about its length. */
const pieces = (bytes: Uint8Array, each = 100_000) => {
  let at = 0;
  return new ReadableStream({ pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(bytes.slice(at, (at += each))); } });
};
const post = async (s: Server, path: string, body: Uint8Array, cut = false) => {
  try {
    const res = await fetch(`${s.url}${path}`, { method: "POST", body: cut ? pieces(body) : body, headers: { "Content-Type": "application/x-test" } } as any);
    const bytes = await res.bytes();
    return [res.status, res.headers.get("content-type"), bytes.length > 200 ? [bytes.length, hash(bytes)] : new TextDecoder().decode(bytes)];
  } catch (err) {
    return [String((err as any).code)];
  }
};
/** Sends this as it is, and gives what has come after `ms`, or when `until` is in it. */
const raw = (s: Server, parts: (string | Uint8Array)[], until: string | null, ms = 3000) =>
  new Promise<string>((resolve) => {
    let got = "";
    const socket = connect(Number(new URL(s.url).port), "127.0.0.1", () => parts.forEach((p) => socket.write(p)));
    const end = () => (clearTimeout(timer), socket.destroy(), resolve(got.replace(/^(date|connection|keep-alive|content-length|transfer-encoding): .*\r\n/gim, "").toLowerCase()));
    const timer = setTimeout(end, ms);
    socket.on("data", (d) => ((got += d.toString("latin1")), until !== null && got.includes(until) && end()));
    socket.on("error", () => {});
    socket.on("close", end);
  });

async function answers(which: Which, port: number) {
  const s = await start(which, port, undefined, "actions");
  const out: [string, unknown][] = [];
  const note = (what: string, value: unknown) => out.push([what, value]);
  for (const path of ["/adds-up", "/whole", "/pours", "/catches", "/asks-first"]) {
    for (const size of [0, 1, 65_537, MB, MB + 1, 20 * MB + 3]) {
      for (const cut of [false, true]) if (size || !cut) note(`${path} ${size}${cut ? " in pieces" : ""}`, size || path === "/whole" || path === "/catches" ? await post(s, path, all.subarray(0, size), cut) : null);
    }
  }
  for (const cut of [false, true]) {
    for (const [path, size] of [["/adds-up", 100], ["/adds-up", 101], ["/pours", 70], ["/whole", 70], ["/ignores", 30], ["/starts", 30], ["/nowhere", 30]] as const) note(`${path} ${size} MB${cut ? " in pieces" : ""}`, await post(s, path, all.subarray(0, size * MB), cut));
  }
  // Without its length the handler finds out halfway, and may answer as it likes. In onebase it only runs once everything is there.
  note("/catches 101 MB", await post(s, "/catches", all));
  // The rest of a body that nobody read isn't taken for the next request.
  const head = (path: string, length: number) => `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\n`;
  for (const path of ["/ignores", "/starts", "/adds-up"]) note(`another after ${path}`, (await raw(s, [head(path, 5 * MB), all.subarray(0, 5 * MB), "GET /text HTTP/1.1\r\nHost: x\r\n\r\n"], "some text")).includes("some text"));
  // Once it runs in the first engine: see workers.ts.
  for (let i = 0; i < 60; i++) await post(s, "/adds-up", all.subarray(0, 10));
  for (const cut of [false, true]) for (const size of [10, 3 * MB, 90 * MB]) note(`/adds-up often, ${size}${cut ? " in pieces" : ""}`, await post(s, "/adds-up", all.subarray(0, size), cut));
  note("24 at once", await Promise.all(Array.from({ length: 24 }, (_, i) => post(s, i % 2 ? "/adds-up" : "/pours", all.subarray(i * 1000, i * 1000 + 3 * MB), i % 3 === 0))));
  // Clients that leave halfway.
  for (let i = 0; i < 20; i++) await raw(s, [head(["/adds-up", "/whole", "/pours", "/ignores"][i % 4]!, 50 * MB), all.subarray(0, 2 * MB)], null, 60);
  await Bun.sleep(300);
  note("after those that left", [await post(s, "/adds-up", all.subarray(0, 2 * MB)), await call(s.url, "acts:count", { text: "one" })]);
  await s.stop();
  return out;
}

let bad = 0;
if (process.env.ONEBASE_SERVER) {
  const [want, got] = await Promise.all([answers("onebase", port), answers("blood", port + 1)]);
  for (let i = 0; i < Math.max(want.length, got.length); i++) {
    if (Bun.deepEquals(want[i], got[i])) continue;
    bad++;
    console.log(`DIFFERS ${want[i]?.[0]}\n  onebase: ${JSON.stringify(want[i]?.[1])}\n  blood:   ${JSON.stringify(got[i]?.[1])}`);
  }
  console.log(`${want.length} answers compared, ${bad} differ`);
}

/** How much memory it has, in MB. */
const memory = (s: Server) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) / 1024;
for (const which of (process.env.ONEBASE_SERVER ? ["blood", "onebase"] : ["blood"]) as Which[]) {
  const s = await start(which, port + 2 + (which === "onebase" ? 1 : 0), undefined, "actions");
  for (let i = 0; i < 30; i++) await call(s.url, "acts:add", { text: "warm" });
  for (const [path, size, n] of [["/adds-up", 90, 1], ["/adds-up", 90, 8], ["/whole", 60, 1]] as const) {
    const before = memory(s);
    let most = before, longest = 0, others = 0, over = false;
    const done = Promise.all(Array.from({ length: n }, () => post(s, path, all.subarray(0, size * MB)))).finally(() => (over = true));
    const from = performance.now();
    while (!over) {
      const t = performance.now();
      await call(s.url, "acts:add", { text: "beside" });
      longest = Math.max(longest, performance.now() - t);
      others++;
      most = Math.max(most, memory(s));
    }
    const statuses = (await done).map((r) => r[0]);
    console.log(`${which}: ${n} of ${size} MB to ${path} in ${Math.round(performance.now() - from)} ms, ${statuses.filter((x) => x === 200).length} answered: memory ${Math.round(before)} to ${Math.round(most)} MB; ${others} writes meanwhile, the longest ${Math.round(longest)} ms`);
  }
  await s.stop();
}
process.exit(bad ? 1 : 0);

// Large files: what the servers answer, and how much memory it takes them while files are on their way.
//   BLOOD_APP: the bundle of compare/platform. SIZE: of each file, in MB. AT_ONCE: how many.
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { call, SERVERS, start, type Server } from "./servers.ts";

const SIZE = Number(process.env.SIZE ?? 60) * 2 ** 20;
const AT_ONCE = Number(process.env.AT_ONCE ?? 8);
process.env.ONEBASE_MAX_UPLOAD ??= "100mb";

/** Not the same from one part to the next, so that parts in the wrong order show. */
const file = new Uint8Array(new Uint32Array(SIZE / 4).map((_, i) => Math.imul(i ^ (i >>> 9), 2654435761)).buffer);
const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const whole = sha(file);

const uploadUrl = async (s: Server) => (await call(s.url, "files:uploadUrl")).replace(/^https?:\/\/[^/]+/, s.url) as string;
const answered = async (res: Response) => `${res.status} ${(await res.text()).replace(/"[0-9a-z]{20,}"/, '"ID"')}`;
const stored = (s: Server) => readdirSync(join(s.data, "files")).length;

/** The file in pieces, and with nothing said about its length. */
const pieces = (bytes: Uint8Array, each = 100_000) =>
  new ReadableStream({ start(c) { for (let at = 0; at < bytes.length; at += each) c.enqueue(bytes.subarray(at, at + each)); c.close(); } });

/** Says it sends `length` bytes, sends some and leaves. */
const leaves = (url: string, length: number, bytes: Uint8Array) =>
  new Promise<void>((resolve) => {
    const { hostname, port, pathname, search } = new URL(url);
    const socket = connect(Number(port), hostname, () => {
      socket.write(`POST ${pathname}${search} HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: ${length}\r\n\r\n`);
      socket.write(bytes, () => setTimeout(() => (socket.destroy(), resolve()), 200));
    });
    socket.on("error", () => {});
  });

async function answers(s: Server): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const post = async (url: string, body: BodyInit, type = "application/zip") => fetch(url, { method: "POST", headers: { "Content-Type": type }, body });
  const url = await uploadUrl(s);
  const res = await post(url, file);
  const { storageId } = (await res.clone().json()) as any;
  out.upload = await answered(res);
  out.again = await answered(await post(url, file));
  out.madeUp = await answered(await post(url.replace(/token=.*/, "token=nope"), file));
  const at = `${s.url}/api/storage/${storageId}`;
  const get = async (headers: Record<string, string> = {}, method = "GET") => {
    const r = await fetch(at, { headers, method });
    const bytes = new Uint8Array(await r.arrayBuffer());
    const kept = ["content-type", "content-length", "content-range", "etag", "cache-control", "content-disposition"].map((h) => r.headers.get(h));
    return [r.status, ...kept, bytes.length, sha(bytes)];
  };
  out.get = await get();
  out.right = (out.get as any[]).at(-1) === whole;
  for (const range of ["bytes=0-99", "bytes=1000000-31000000", `bytes=${SIZE - 5}-`, "bytes=-2000000", `bytes=${SIZE}-`, "bytes=9-3", "bytes=0-1,5-6"]) out[range] = await get({ range });
  // As much as one that's sent with its head, and a little more than that.
  for (const size of [0, 1, 1000, 65_536, 65_537, 1_048_576, 1_048_577]) {
    const { storageId: id } = (await (await post(await uploadUrl(s), size ? file.subarray(0, size) : (pieces(file.subarray(0, 0)) as any), "image/png")).json()) as any;
    const of = async (headers = {}) => {
      const r = await fetch(`${s.url}/api/storage/${id}`, { headers });
      return [r.status, r.headers.get("content-range"), r.headers.get("content-length"), sha(new Uint8Array(await r.arrayBuffer()))];
    };
    out[`${size} bytes`] = [await of()];
    for (const range of ["bytes=0-", "bytes=0-0", "bytes=-1", "bytes=-0", "bytes=-9999999", "bytes=1-9999999", `bytes=${size}-`, "bytes=-", "bytes=a-b", "pages=1-2"]) (out[`${size} bytes`] as any[]).push([range, ...(await of({ range }))]);
  }
  out.known = await get({ "if-none-match": (out.get as any[])[4] });
  const chunked = await post(await uploadUrl(s), pieces(file) as any);
  const second = (await chunked.clone().json()) as any;
  out.chunked = [await answered(chunked), sha(new Uint8Array(await (await fetch(`${s.url}/api/storage/${second.storageId}`)).arrayBuffer())) === whole];
  out.small = await answered(await post(await uploadUrl(s), pieces(file.subarray(0, 300_000)) as any));
  out.empty = await answered(await post(await uploadUrl(s), ""));
  const before = stored(s);
  const more = new Uint8Array(101 * 2 ** 20);
  out.tooLarge = await answered(await post(await uploadUrl(s), more)).catch((e) => e.code);
  out.tooLargeChunked = await answered(await post(await uploadUrl(s), pieces(more) as any)).catch((e) => e.code);
  await leaves(await uploadUrl(s), SIZE, file.subarray(0, 20_000_000));
  await leaves(await uploadUrl(s), SIZE, file.subarray(0, 1000));
  await Bun.sleep(500);
  out.leftBehind = stored(s) - before;
  // Whoever only takes the start of it doesn't hold anything up.
  const some = await fetch(at);
  await some.body!.getReader().read().then(() => some.body!.cancel().catch(() => {}));
  out.after = (await get()).at(-1) === whole;
  // Two uploads on one connection, the second sent before the first is answered.
  const { hostname, port } = new URL(s.url), once = file.subarray(0, 3_000_000);
  const both = [await uploadUrl(s), await uploadUrl(s)].flatMap((url) => [`POST ${url.slice(s.url.length)} HTTP/1.1\r\nHost: x\r\nContent-Length: ${once.length}\r\n\r\n`, once]);
  out.both = await new Promise((resolve) => {
    let got = "";
    const socket = connect(Number(port), hostname, () => both.forEach((x) => socket.write(x)));
    socket.on("data", (d) => (got += d).split("storageId").length === 3 && (socket.destroy(), resolve("both stored")));
    socket.on("close", () => resolve("closed")).on("error", () => {});
  });
  // Somebody has tidied up the folder.
  unlinkSync(join(s.data, "files", second.storageId));
  const missing = await fetch(`${s.url}/api/storage/${second.storageId}`);
  out.missing = [missing.status, missing.headers.get("content-type"), await missing.text()];
  return out;
}

const peak = (s: Server) => Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) >> 10;
const forget = (s: Server) => writeFileSync(`/proc/${s.pid}/clear_refs`, "5");

/** The most memory it took meanwhile, how long that was, and how long writes and reads of others took. */
async function during(s: Server, what: () => Promise<unknown>) {
  forget(s);
  const from = peak(s), start = performance.now(), waits: number[] = [];
  let over = false;
  const others = (async () => {
    while (!over) {
      const t = performance.now();
      await call(s.url, "files:uploadUrl");
      waits.push(performance.now() - t);
      await Bun.sleep(5);
    }
  })();
  const good = await what();
  const ms = performance.now() - start;
  over = true;
  await others;
  waits.sort((a, b) => a - b);
  return { good, "MB before": from, "MB most": peak(s), ms: Math.round(ms), "write p50": waits[waits.length >> 1]!.toFixed(1), "write longest": waits.at(-1)!.toFixed(1) };
}

const all: Record<string, Record<string, unknown>> = {};
const costs: Record<string, unknown>[] = [];
for (const [i, which] of SERVERS.entries()) {
  const s = await start(which, 4720 + i, undefined, "platform");
  try {
    if (!process.env.ONLY_COST) all[which] = await answers(s);
    const ids: string[] = [];
    costs.push({ server: which, what: `${AT_ONCE} uploads`, ...(await during(s, async () => {
      const urls = await Promise.all(Array.from({ length: AT_ONCE }, () => uploadUrl(s)));
      const done = await Promise.all(urls.map((u) => fetch(u, { method: "POST", body: file }).then((r) => r.json() as any, (e) => ({ error: e.code }))));
      for (const d of done) d.storageId ? ids.push(d.storageId) : console.log(which, d);
      return done.filter((d) => d.storageId).length;
    })) });
    costs.push({ server: which, what: `${AT_ONCE} downloads`, ...(await during(s, async () => {
      const got = await Promise.all(Array.from({ length: AT_ONCE }, async (_, n) => {
        const hash = new Bun.CryptoHasher("sha256");
        const r = await fetch(`${s.url}/api/storage/${ids[n % ids.length]}`);
        for await (const chunk of r.body as any) { hash.update(chunk); if (n % 2) await Bun.sleep(0.2); }
        return hash.digest("hex") === whole;
      }));
      return got.filter(Boolean).length;
    })) });
  } finally {
    await s.stop();
  }
}
let wrong = 0;
const [first, ...rest] = Object.keys(all);
if (first && !rest.length) console.log(all[first]);
for (const which of rest)
  for (const [k, v] of Object.entries(all[first!]!))
    if (JSON.stringify(v) !== JSON.stringify(all[which]![k])) wrong++, console.log(`DIFFERENT ${k}\n  ${first}: ${JSON.stringify(v)}\n  ${which}: ${JSON.stringify(all[which]![k])}`);
if (rest.length) console.log(`${rest.join(", ")}: ${Object.keys(all[first!]!).length} answers compared with ${first}'s, ${wrong} differ`);
console.table(costs);
process.exit(wrong ? 1 : 0);

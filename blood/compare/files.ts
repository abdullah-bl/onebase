// As platform.ts, for files in S3-compatible storage: the same calls to onebase and to the Blood server, with a real
// store behind both, and the store going away in between. About 15 seconds. Needs Docker with chrislusf/seaweedfs:
//   bun blood/js/build.ts compare/storage /tmp/storage.js
//   ONEBASE_SERVER=... BLOOD_SERVER=... BLOOD_APP=/tmp/storage.js bun compare/files.ts [first port, 4100]
// It starts the store in a container of its own, with keys made up for this run, and removes it afterwards.
import { $ } from "bun";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVERS, start, type Server } from "./servers";

type Step = { name: string; answer: unknown };
const FIRST = Number(process.argv[2] ?? 4100);
const NAME = "blood-s3-test";

// ---------- The store, and a wire to it that can be cut ----------

const accessKeyId = `test-${crypto.randomUUID().slice(0, 8)}`;
const secretAccessKey = crypto.randomUUID();
const folder = mkdtempSync(join(tmpdir(), "compare-store-"));
writeFileSync(join(folder, "s3.json"), JSON.stringify({ identities: [{ name: "test", credentials: [{ accessKey: accessKeyId, secretKey: secretAccessKey }], actions: ["Admin", "Read", "Write", "List", "Tagging"] }] }), { mode: 0o644 });
if ((await $`docker ps -aq --filter name=^${NAME}$`.text()).trim()) throw new Error(`There is a container named ${NAME} already.`);
await $`docker run -d --rm --pull never --name ${NAME} -p 127.0.0.1:${FIRST}:8333 -v ${folder}:/config:ro chrislusf/seaweedfs:latest server -s3 -s3.config=/config/s3.json -dir=/data -volume.max=20 -master.volumeSizeLimitMB=64`.quiet();
const done = async (code: number): Promise<never> => {
  await $`docker rm -f ${NAME}`.quiet().nothrow();
  rmSync(folder, { recursive: true, force: true });
  process.exit(code);
};
process.on("SIGINT", () => void done(1));
process.on("SIGTERM", () => void done(1));

/** What happens to the store's traffic. "silent": connections are taken, but nothing ever answers. */
let wire: "fine" | "down" | "silent" = "fine";
/** Cut every connection once this many bytes have come from a server. */
let cutAfter = Infinity;
let passed = 0;
const open = new Set<any>();
const cut = () => { for (const s of open) (s.terminate(), s.data?.up?.terminate()); };
Bun.listen<any>({
  hostname: "127.0.0.1",
  port: FIRST + 1,
  socket: {
    async open(s) {
      if (wire === "down") return void s.terminate();
      open.add(s);
      const waiting: Uint8Array[] = (s.data = { waiting: [], left: [] }).waiting;
      if (wire === "silent") return;
      const up = await Bun.connect<any>({ hostname: "127.0.0.1", port: FIRST, socket: {
        data: (_u, bytes) => void send(s, s.data, "left", bytes),
        drain: (u) => void send(u, s.data, "waiting"),
        close: () => void (s.data.left.length ? (s.data.ended = true) : s.end()),
      } });
      s.data.up = up;
      waiting.splice(0).forEach((b) => send(up, s.data, "waiting", b));
    },
    data(s, bytes) {
      passed += bytes.length;
      if (passed > cutAfter) return cut();
      if (s.data.up) send(s.data.up, s.data, "waiting", bytes);
      else s.data.waiting.push(Buffer.from(bytes));
    },
    drain(s) { send(s, s.data, "left"); if (s.data.ended && !s.data.left.length) s.end(); },
    close(s) { open.delete(s); s.data?.up?.end(); },
  },
});
function send(to: any, data: any, queue: "left" | "waiting", bytes?: Uint8Array) {
  if (bytes) data[queue].push(Buffer.from(bytes));
  while (data[queue].length) {
    const n = Math.max(0, to.write(data[queue][0]));
    if (n < data[queue][0].length) return void (data[queue][0] = data[queue][0].subarray(n));
    data[queue].shift();
  }
}
const endpoint = `http://127.0.0.1:${FIRST + 1}`;
const settings = { bucket: "files", endpoint, accessKeyId, secretAccessKey };
Object.assign(process.env, { TEST_ENDPOINT: endpoint, TEST_NAME: accessKeyId, TEST_WORD: secretAccessKey, S3_ENDPOINT: endpoint, S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey });
for (const name of ["S3_REGION", "AWS_REGION"]) delete process.env[name];
// In a worker of onebase's, ctx.storage.get() never returns when files are in S3: Bun (1.5.0) loses an S3 file that is
// posted to another thread. On its main thread it works.
process.env.ONEBASE_ACTION_WORKERS = "0";
// The bucket is made with a signed PUT of nothing, which is what Bun sends for an object without a name.
for (const end = Date.now() + 30_000; ; await Bun.sleep(200)) {
  const made = await $`docker exec ${NAME} sh -c ${`echo "s3.bucket.create -name files" | weed shell -master=127.0.0.1:9333`}`.quiet().nothrow().text();
  const ok = await new Bun.S3Client(settings).write("ready", "yes").then(() => true, (err) => err);
  if (ok === true) break;
  if (Date.now() > end) (console.error("The store doesn't start:", made, ok), await done(1));
}

// ---------- The calls ----------

async function run(s: Server, which: string): Promise<Step[]> {
  const steps: Step[] = [];
  const seen = new Map<string, string>();
  const normal = (x: unknown) => x === undefined ? null : JSON.parse(JSON.stringify(x).replaceAll(s.url, "SITE").replaceAll(`/files/${which}/`, "/files/WHICH/").replace(/X-Amz-(Date|Signature)=\w+/g, "X-Amz-$1=...").replace(/%2F\d{8}%2F/g, "%2FDAY%2F")
    .replace(/\b[0-9a-hjkmnp-tv-z]{20}\b/g, (id) => (seen.has(id) || seen.set(id, `id${seen.size}`), seen.get(id)!)).replace(/\b1[78]\d{11}(\.\d+)?\b/g, "0").replace(/token=\w+/g, "token=..."));
  const note = (name: string, x: unknown) => { if (process.env.SHOW) console.log(Math.round(performance.now()), which, name); steps.push({ name, answer: normal(x) }); };
  const raw = async (path: string, args: unknown = {}) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path, args }) });
    return [res.status, await res.json()] as [number, any];
  };
  const call = async (path: string, args: unknown = {}, name = path) => {
    const answer = await raw(path, args);
    note(name, answer);
    return answer[1].value;
  };
  const get = async (name: string, url: string, options: RequestInit = {}) => {
    const res = await fetch(url, { redirect: "manual", ...options });
    const text = await res.text();
    note(name, [res.status, ["content-type", "location", "cache-control", "content-disposition", "content-range"].map((h) => res.headers.get(h)), text]);
    return res.headers.get("location");
  };
  const post = (url: string, body: any, type = "text/plain") => fetch(url, { method: "POST", headers: { "Content-Type": type }, body });

  // The store's client itself.
  for (const key of ["plain.txt", "a folder/with spaces & (more)!.txt", "ünï/日本+plus=1'*.txt", "%41%2Fnot-decoded"]) {
    const all = (await raw("s3:calls", { prefix: `client-${which}`, key }))[1];
    if (!all.value) console.log(which, key, JSON.stringify(all)), note(`s3: ${key}`, all);
    else for (const [name, answer] of Object.entries(all.value)) for (const [i, a] of (Array.isArray((answer as any)[0]) ? (answer as unknown[]) : [answer]).entries()) note(`s3 ${name} ${i} of ${key}`, JSON.parse(JSON.stringify(a).replaceAll(`client-${which}`, "client-WHICH")));
  }

  // Through the server: an upload, its link, and what's behind that.
  for (const [type, body] of [["image/png", "not really a picture"], ["text/html", "<script>1</script>"], ["text/plain;charset=utf-8", "ünï"], ["application/x-empty", ""]]) {
    const up = await raw("files:uploadUrl");
    const uploaded: any = await (await post(up[1].value, body, type)).json();
    note(`upload ${type}`, uploaded);
    if (!uploaded.storageId) continue; // nothing at all isn't a file
    const id = uploaded.storageId;
    const url: string = await call("files:url", { id });
    await call("files:info", { id });
    await call("files:read", { id });
    const where = await get(`the link of ${type}`, url);
    if (where) (await get(`the bytes of ${type}`, where), await get(`a part of ${type}`, where, { headers: { Range: "bytes=2-4" } }));
    await call("files:remove", { id });
    await call("files:url", { id }, "url of a removed file");
    note("its bytes are gone", where && (await until(async () => (await fetch(where)).status, (x) => x === 404)));
  }
  const big = new Uint8Array(20_000_000).map((_, i) => (i * 7) ^ (i >> 11));
  const uploaded: any = await (await post((await raw("files:uploadUrl"))[1].value, big, "application/octet-stream")).json();
  await call("files:info", { id: uploaded.storageId }, "info of 20 MB");
  note("20 MB there and back", Buffer.from(await (await fetch((await raw("files:url", { id: uploaded.storageId }))[1].value)).arrayBuffer()).equals(Buffer.from(big)));
  await call("files:hash", { id: uploaded.storageId }, "20 MB in an action");
  await call("files:store", { text: "from an action" });
  // Parts are of 5 MB: as much as one, and a little more or less than that.
  for (const size of [5 * 2 ** 20 - 1, 5 * 2 ** 20, 5 * 2 ** 20 + 1, 10 * 2 ** 20]) {
    const { storageId: id } = (await (await post((await raw("files:uploadUrl"))[1].value, big.subarray(0, size))).json()) as any;
    await call("files:hash", { id }, `${size} bytes in an action`);
    const straight = (await raw("files:directUrl", {}))[1].value;
    await fetch(straight.url, { method: straight.method, headers: straight.headers, body: big.subarray(0, size) });
    await call("files:confirm", { id: straight.storageId }, `${size} bytes sent straight there`);
    await call("files:hash", { id: straight.storageId }, `${size} bytes sent straight there, in an action`);
  }
  // Many at once, and some whose clients leave.
  writeFileSync(`/proc/${s.pid}/clear_refs`, "5");
  const from = performance.now();
  const many = await Promise.all(Array.from({ length: 24 }, async (_, n) => {
    const url = (await raw("files:uploadUrl"))[1].value;
    if (n % 6) return ((await (await post(url, big)).json()) as any).storageId;
    const leaving = new AbortController();
    setTimeout(() => leaving.abort(), 50 * (n + 1));
    return fetch(url, { method: "POST", body: new ReadableStream({ async pull(c) { c.enqueue(big.subarray(0, 500_000)); await Bun.sleep(20); } }), signal: leaving.signal }).then(() => "not left", () => null);
  }));
  const most = Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]) >> 10;
  console.log(`  ${which}: 24 uploads of 20 MB at once in ${Math.round(performance.now() - from)} ms, ${most} MB of memory at most`);
  note("24 at once", many.map((id) => (id === null ? "left" : typeof id)));
  note("one of them", (await raw("files:hash", { id: many[23] }))[1].value);
  const unfinished = async () => (await $`curl -s --aws-sigv4 aws:amz:auto:s3 -u ${`${accessKeyId}:${secretAccessKey}`} ${`${endpoint}/files?uploads`}`.text()).split("<UploadId>").length - 1;
  note("uploads that nobody finishes", await until(unfinished, (n) => n === 0));

  // Straight into the store.
  const direct = await call("files:directUrl", { contentType: "image/gif" });
  await call("files:confirm", { id: direct.storageId }, "confirmed before it's sent");
  await get("a direct upload", direct.url, { method: direct.method, headers: direct.headers, body: "GIF89a" });
  await call("files:info", { id: direct.storageId }, "info before it's confirmed");
  await call("files:confirm", { id: direct.storageId, options: { contentTypes: ["image/png"] } }, "confirmed as another type");
  await call("files:confirm", { id: direct.storageId, options: { maxBytes: 3 } }, "confirmed as something smaller");
  await call("files:confirm", { id: direct.storageId, options: { contentTypes: ["image/*"], maxBytes: 100 } }, "confirmed");
  await get("sent again afterwards", direct.url, { method: direct.method, headers: direct.headers, body: "other bytes" });
  await call("files:confirm", { id: direct.storageId }, "confirmed twice");
  await call("files:read", { id: direct.storageId }, "read a direct upload");
  await get("the link of a direct upload", (await raw("files:url", { id: direct.storageId }))[1].value);
  return steps;
}

async function until<T>(get: () => Promise<T>, good: (x: T) => boolean, ms = 3000): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(20)) {
    const x = await get();
    if (good(x) || Date.now() > end) return x;
  }
}

/** Without the store: how it says so is each server's own, so only that it does, and that the rest goes on. */
async function without(s: Server, say: boolean): Promise<Step[]> {
  const steps: Step[] = [];
  const call = async (path: string, args: unknown = {}) => {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path, args }), signal: AbortSignal.timeout(20_000) });
    return [res.status, await res.json()] as [number, any];
  };
  const note = (name: string, answer: unknown) => { if (process.env.SHOW) console.log(Math.round(performance.now()), s.name, name); steps.push({ name, answer }); };
  const kept = (await call("files:store", { text: "kept" }))[1].value[0];
  const upload = async (body: any) => fetch((await call("files:uploadUrl"))[1].value, { method: "POST", body }).then(async (r) => [r.status, await r.text()] as const, (err) => [0, err.message] as const);
  const others = async () => {
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      const from = performance.now();
      if ((await call("files:ping"))[1].value !== "pong" || (await call("files:note", { what: "x" }))[0] !== 200) return "failed";
      times.push(performance.now() - from);
    }
    return times.sort((a, b) => a - b)[45]! < 50 ? "answered at once" : `slow: ${times[45]} ms`;
  };
  const failing = async (what: string) => {
    const [stored, read, sent] = await Promise.all([call("files:store", { text: "x" }), call("files:read", { id: kept }), upload("x")]);
    if (say) console.log(`  ${s.name}, ${what}: ${stored[1].errorMessage} | ${read[1].errorMessage} | ${sent.join(" ")}`);
    note(what, [stored[0], read[0], sent[0] >= 400]);
  };
  wire = "down";
  cut();
  await failing("the store is down");
  note("others, with the store down", await others());
  wire = "silent";
  const hanging = failing("the store never answers, and then is gone");
  await Bun.sleep(100);
  note("others, while calls wait for the store", await others());
  wire = "down"; // or they try again, and wait again
  cut();
  await hanging;
  wire = "fine";
  note("the store is back", (await call("files:read", { id: kept }))[1].value);
  passed = 0;
  cutAfter = 5_000_000;
  const [status, text] = await upload(new Uint8Array(20_000_000));
  if (say) console.log(`  ${s.name}, cut off halfway: ${status} ${text}`);
  note("cut off halfway through an upload", status >= 400);
  cutAfter = Infinity;
  note("after that", [(await call("files:store", { text: "again" }))[1].value[1], await others(), (await call("files:remove", { id: kept }))[0]]);
  return steps;
}

/** A server that has the wrong keys to the store. */
async function locked(which: (typeof SERVERS)[number], port: number): Promise<Step[]> {
  process.env.S3_SECRET_ACCESS_KEY = "not the key";
  const s = await start(which, port, undefined, "storage");
  process.env.S3_SECRET_ACCESS_KEY = secretAccessKey;
  const call = async (path: string, args: unknown = {}) => (await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path, args }) })).json() as any;
  const upload = await fetch((await call("files:uploadUrl")).value, { method: "POST", body: "x" });
  const steps: Step[] = [{ name: "wrong keys: storing", answer: await call("files:store", { text: "x" }) }, { name: "wrong keys: an upload", answer: [upload.status, await upload.text()] }, { name: "wrong keys: the rest", answer: await call("files:ping") }];
  await s.stop();
  return steps;
}

/** Signed links of a server's and of Bun's own client, made in the same second. */
async function links(s: Server): Promise<[number, string[]]> {
  const asked: [object, string, object][] = [];
  for (const key of ["a.txt", "/a.txt", "a//b/", "with space/ü+&=?#%41'()*!~.txt", "日本"])
    for (const options of [{}, { method: "PUT", expiresIn: 60 }, { expiresIn: 604800, type: "text/html; charset=utf-8", contentDisposition: "attachment; filename=\"ü b.txt\"" }, { method: "DELETE" }, { method: "HEAD", type: "a/b" }]) asked.push([{}, key, options]);
  for (const client of [{ region: "eu-west-3" }, { endpoint: undefined, region: "eu-west-3" }, { endpoint: "https://s3.eu-central-1.amazonaws.com" }, { endpoint: "https://abc.r2.cloudflarestorage.com" }, { endpoint: "https://example.com:9000/base/" }, { endpoint: "https://nyc3.digitaloceanspaces.com" }, { sessionToken: "a/token+with=signs" }, { bucket: "with.dots" }]) asked.push([client, "k/e y.txt", {}], [client, "k/e y.txt", { method: "PUT", expiresIn: 5, type: "a/b" }]);
  const time = (url: string) => new URL(url).searchParams.get("X-Amz-Date");
  for (;;) {
    const mine = () => asked.map(([client, key, options]) => new Bun.S3Client({ ...settings, ...client }).presign(key, options));
    const want = mine();
    const res: any = await (await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: "s3:links", args: { links: asked.map(([c, ...rest]) => ["endpoint" in c && !c.endpoint ? { ...c, endpoint: null } : c, ...rest]) } }) })).json();
    if (!res.value) return [asked.length, [JSON.stringify(res)]];
    if (new Set([...want, ...res.value].map(time)).size > 1) continue;
    return [asked.length, want.flatMap((w, i) => (w === res.value[i] ? [] : [`${JSON.stringify(asked[i])}\n    Bun's:   ${w}\n    ${s.name}'s: ${res.value[i]}`]))];
  }
}

let differ = 0;
const servers: Server[] = [];
try {
  for (const [i, which] of SERVERS.entries()) {
    process.env.ONEBASE_FILES = `s3://files/${which}`;
    servers.push(await start(which, FIRST + 10 + i, undefined, "storage"));
  }
  const answers = await Promise.all(servers.map((s) => run(s, s.name)));
  // One after another: they share the wire.
  for (const [i, s] of servers.entries()) answers[i]!.push(...(await without(s, true)));
  for (const [i, which] of SERVERS.entries()) answers[i]!.push(...(await locked(which, FIRST + 20 + i)));
  for (const [i, s] of servers.entries()) {
    if (!i) continue;
    for (const [n, want] of answers[0]!.entries()) {
      const got = answers[i]![n];
      if (got?.name === want.name && Bun.deepEquals(got.answer, want.answer)) continue;
      differ++;
      console.log(`DIFFERS ${want.name}${got?.name === want.name ? "" : ` (${got?.name})`}\n  ${servers[0]!.name}: ${JSON.stringify(want.answer).slice(0, 700)}\n  ${s.name}: ${JSON.stringify(got?.answer)?.slice(0, 700)}`);
    }
    console.log(`${s.name}: ${answers[0]!.length} answers compared with ${servers[0]!.name}'s, ${differ} differ`);
    const [count, wrong] = await links(s);
    differ += wrong.length;
    for (const w of wrong) console.log(`DIFFERS link ${w}`);
    console.log(`${s.name}: ${count} signed links compared with those of Bun's own client, ${wrong.length} differ`);
  }
} catch (err) {
  console.error(err);
  differ++;
}
for (const s of servers) await s.stop();
await done(differ ? 1 : 0);

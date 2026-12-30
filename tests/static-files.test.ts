// The frontend's files over HTTP: compression, ETags, ranges and Cache-Control, for all the ways they're served.

import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { directoryAssets, embeddedAssets, startApp, VERSION } from "../src/app";
import { clientBundle } from "../src/client/bundle.generated";
import { acceptsGzip, cacheControlFor, matchesTag, serveStatic, staticFilesKept, type StaticFile } from "../src/engine/static";
import { quiet } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "onebase-static-"));
const pub = join(root, "public");
const script = "export const answer = 42; // some words that repeat\n".repeat(2_000);
const page = `<!doctype html><script src="/app.js"></script>${"<p>text</p>".repeat(200)}`;
const video = crypto.getRandomValues(new Uint8Array(50_000));
const large = new Uint8Array(9 * 1024 * 1024).fill(97);
const IMMUTABLE = "public, max-age=31536000, immutable";

const files: Record<string, string | Uint8Array> = {
  "index.html": page,
  "docs/index.html": "<h1>docs</h1>",
  "app.js": script,
  "assets/index-B71cUw87.js": script,
  "small.css": "a{}",
  "clip.mp4": video,
  "noise.txt": video,
  "large.txt": large,
};

let app: Awaited<ReturnType<typeof startApp>>;
/** The same files from a folder, and from memory as a deployment has them. */
let folder: string;
let deployed: string;
let other: Awaited<ReturnType<typeof startApp>>;

const start = async (name: string) => {
  const started = await startApp({ schema: null, modules: {}, dataDir: join(root, name), port: 0, hostname: "127.0.0.1", dev: false, quiet: true, assets: directoryAssets(pub), cors: ["https://app.example"] });
  Object.assign(started.runtime, { log: quiet });
  return started;
};

beforeAll(async () => {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(pub, name, ".."), { recursive: true });
    writeFileSync(join(pub, name), body);
  }
  app = await start("folder");
  other = await start("deployed");
  await deploy(files);
  folder = `http://127.0.0.1:${app.server.port}`;
  deployed = `http://127.0.0.1:${other.server.port}`;
});
afterAll(async () => {
  await app.close();
  await other.close();
  rmSync(root, { recursive: true, force: true });
});

const deploy = (assets: Record<string, string | Uint8Array>) =>
  other.runtime.deploy({
    code: `export default { modules: {}, onebaseVersion: ${JSON.stringify(VERSION)} };`,
    assets: Object.fromEntries(Object.entries(assets).map(([name, body]) => ["/" + name, Buffer.from(body as string).toString("base64")])),
  } as any);

/** fetch, with the bytes as sent. */
async function get(url: string, headers: Record<string, string> = {}, method = "GET") {
  const res = await fetch(url, { method, headers: { "Accept-Encoding": "identity", ...headers }, decompress: false } as any);
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
}
const gz = { "Accept-Encoding": "gzip, deflate, br" };

test("text is sent gzipped to who takes it, and the same text to who doesn't", async () => {
  for (const base of [folder, deployed]) {
    for (const [path, text] of [["/app.js", script], ["/", page], ["/some/route", page]] as const) {
      const packed = await get(base + path, gz);
      expect(packed.headers.get("Content-Encoding")).toBe("gzip");
      expect(packed.headers.get("Vary")).toBe("Accept-Encoding");
      expect(packed.headers.get("Content-Length")).toBe(String(packed.bytes.length));
      expect(packed.bytes.length).toBeLessThan(text.length / 5);
      expect(Buffer.from(Bun.gunzipSync(packed.bytes)).toString()).toBe(text);
      for (const refuses of ["identity", "gzip;q=0", "br"]) {
        const plain = await get(base + path, { "Accept-Encoding": refuses });
        expect(plain.headers.get("Content-Encoding")).toBeNull();
        expect(plain.headers.get("Vary")).toBe("Accept-Encoding");
        expect(plain.headers.get("Content-Type")).toBe(packed.headers.get("Content-Type"));
        expect(plain.bytes.toString()).toBe(text);
      }
    }
  }
});

test("what's small, compressed already or doesn't get smaller goes as it is", async () => {
  for (const base of [folder, deployed]) {
    for (const name of ["small.css", "clip.mp4", "noise.txt"]) {
      const res = await get(`${base}/${name}`, gz);
      expect(res.headers.get("Content-Encoding")).toBeNull();
      expect(res.bytes.equals(Buffer.from(files[name] as string))).toBe(true);
    }
    expect((await get(`${base}/clip.mp4`, gz)).headers.get("Vary")).toBeNull();
  }
});

test("a file that hasn't changed is answered with 304 and no body", async () => {
  for (const base of [folder, deployed]) {
    for (const name of Object.keys(files)) {
      const first = await get(`${base}/${name}`, gz);
      const tag = first.headers.get("ETag");
      if (!tag) {
        // Written a moment ago and too large to hash.
        expect([base, name]).toEqual([folder, "large.txt"]);
        continue;
      }
      for (const header of [tag, `"other", ${tag}`, "*", tag.replace("W/", "")]) {
        for (const method of ["GET", "HEAD"]) {
          const again = await get(`${base}/${name}`, { ...gz, "If-None-Match": header }, method);
          expect(again.status).toBe(304);
          expect(again.bytes.length).toBe(0);
          for (const kept of ["ETag", "Cache-Control", "Vary"]) expect(again.headers.get(kept)).toBe(first.headers.get(kept));
        }
      }
      expect((await get(`${base}/${name}`, { "If-None-Match": '"other"' })).status).toBe(200);
    }
  }
});

test("HEAD says what GET would send; other methods get the file as before", async () => {
  for (const base of [folder, deployed]) {
    const packed = await get(`${base}/app.js`, gz);
    const head = await get(`${base}/app.js`, gz, "HEAD");
    expect(head.bytes.length).toBe(0);
    for (const h of ["Content-Length", "Content-Encoding", "ETag", "Content-Type"]) expect(head.headers.get(h)).toBe(packed.headers.get(h));
    const post = await get(`${base}/app.js`, { ...gz, "If-None-Match": "*" }, "POST");
    expect([post.status, post.bytes.toString()]).toEqual([200, script]);
  }
});

test("ranges: parts of a file, never of its compressed form", async () => {
  for (const base of [folder, deployed]) {
    const part = await get(`${base}/app.js`, { ...gz, Range: "bytes=10-19" });
    expect([part.status, part.bytes.toString()]).toEqual([206, script.slice(10, 20)]);
    expect(part.headers.get("Content-Encoding")).toBeNull();
    expect(part.headers.get("Content-Range")).toBe(`bytes 10-19/${script.length}`);
    expect((await get(`${base}/clip.mp4`, { Range: "bytes=99999-" })).status).toBe(416);

    const tag = (await get(`${base}/clip.mp4`)).headers.get("ETag")!;
    const range = { Range: "bytes=0-99" };
    expect((await get(`${base}/clip.mp4`, { ...range, "If-Range": tag })).status).toBe(206);
    for (const old of ['"old"', `W/${tag}`, "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      const all = await get(`${base}/clip.mp4`, { ...range, "If-Range": old });
      expect(all.status).toBe(200);
      expect(all.bytes.equals(Buffer.from(video))).toBe(true);
    }
    // One tag stands for the text and its compressed form, so no part may be put together by it.
    const weak = (await get(`${base}/app.js`)).headers.get("ETag")!;
    expect(weak).toStartWith("W/");
    expect((await get(`${base}/app.js`, { ...range, "If-Range": weak })).bytes.length).toBe(script.length);
  }
});

test("a deployment answers any Range as Bun does for a file on disk", async () => {
  const n = () => String(Math.floor(Math.random() * 60_000));
  const headers = ["bytes=0-0", "bytes=-0", "bytes=-", "bytes=5-2", "bytes=0-1,5-6", "items=0-5", "bytes=49999-", "bytes=50000-", "bytes=-90000"];
  for (let i = 0; i < 60; i++) headers.push(`bytes=${Math.random() < 0.2 ? "" : n()}-${Math.random() < 0.3 ? "" : n()}`);
  for (const Range of headers) {
    const [a, b] = await Promise.all([folder, deployed].map((base) => get(`${base}/clip.mp4`, { Range })));
    expect([Range, b!.status, b!.headers.get("Content-Range")]).toEqual([Range, a!.status, a!.headers.get("Content-Range")]);
    expect(b!.bytes.equals(a!.bytes)).toBe(true);
  }
});

test("a changed file shows at once, also when its size stays the same", async () => {
  const file = join(pub, "live.html");
  let tag = "";
  for (let i = 0; i < 40; i++) {
    const text = `<p>${String(i).padStart(4, "0")}</p>`.repeat(200);
    // Half of them the way editors do: a new file in the old one's place.
    if (i % 2) writeFileSync(file, text);
    else {
      writeFileSync(file + ".tmp", text);
      renameSync(file + ".tmp", file);
    }
    const res = await get(`${folder}/live.html`, { ...gz, "If-None-Match": tag });
    expect(res.status).toBe(200);
    expect(Buffer.from(Bun.gunzipSync(res.bytes)).toString()).toBe(text);
    tag = res.headers.get("ETag")!;
  }
  rmSync(file);
  expect((await get(`${folder}/live.html`, { "If-None-Match": tag })).status).toBe(404);
});

test("a deploy shows at once, and files it left alone keep their ETag", async () => {
  const before = await get(`${deployed}/`);
  const image = await get(`${deployed}/clip.mp4`);
  await deploy({ ...files, "index.html": page.replace("text", "news") });
  const after = await get(`${deployed}/`, { "If-None-Match": before.headers.get("ETag")! });
  expect([after.status, after.bytes.toString()]).toEqual([200, page.replace("text", "news")]);
  expect((await get(`${deployed}/clip.mp4`, { "If-None-Match": image.headers.get("ETag")! })).status).toBe(304);
});

test("the browser client and the dashboard's files, and never answers with data", async () => {
  const client = await get(`${folder}/_onebase/client.js`, { ...gz, Origin: "https://app.example" });
  expect(Buffer.from(Bun.gunzipSync(client.bytes)).toString()).toBe(clientBundle);
  expect(client.headers.get("Vary")).toBe("Origin, Accept-Encoding");
  expect(client.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example");
  expect(client.headers.get("Cache-Control")).toBe("no-cache");
  const again = await get(`${folder}/_onebase/client.js`, { "If-None-Match": client.headers.get("ETag")!, Origin: "https://app.example" });
  expect([again.status, again.headers.get("Access-Control-Allow-Origin")]).toEqual([304, "https://app.example"]);

  const admin = await get(`${folder}/_admin/app.js`, gz);
  expect(admin.headers.get("Content-Encoding")).toBe("gzip");
  expect(admin.headers.get("Cache-Control")).toBe("public, max-age=3600");
  expect(admin.headers.get("Content-Security-Policy") ?? admin.headers.get("X-Content-Type-Options")).not.toBeNull();

  for (const path of ["/api/health", "/_admin", "/api/nope"]) expect((await get(folder + path, gz)).headers.get("Content-Encoding")).toBeNull();
});

test("embedded files: an ETag though they have no times", async () => {
  const assets = embeddedAssets({ "/index.html": join(pub, "index.html"), "/assets/index-B71cUw87.js": join(pub, "app.js") });
  const ask = (path: string, headers = {}) => assets(path, new Request(`http://x${path}`, { headers })) as Promise<Response>;
  const res = await ask("/route");
  expect(res.headers.get("Cache-Control")).toBe("no-cache");
  expect((await ask("/route", { "If-None-Match": res.headers.get("ETag")! })).status).toBe(304);
  expect((await ask("/assets/index-B71cUw87.js")).headers.get("Cache-Control")).toBe(IMMUTABLE);
  const part = await ask("/index.html", { Range: "bytes=2-8" });
  expect([part.status, part.headers.get("Content-Range"), await part.text()]).toEqual([206, `bytes 2-8/${page.length}`, page.slice(2, 9)]);
  expect(assets("/nope.js", new Request("http://x/nope.js"))).toBeNull();
});

test("only names that are plainly a hash are cached for good", () => {
  for (const path of ["/assets/index-B71cUw87.js", "/assets/deep/style-x9Kd_2aQ.css", "/static/js/main.3f9a1c2e.js", "/chunk-0a1b2c3d4e5f60718293.mjs"]) {
    expect([path, cacheControlFor(path)]).toEqual([path, IMMUTABLE]);
  }
  for (const path of [
    "/index.html", "/assets/index-B71cUw87.html", "/app.js", "/jquery-3.7.1.min.js", "/banner-july2024.js", "/assets/theme-version2.css", "/assets/frame-iPhone15.css", "/app-20241105.js",
    "/B71cUw87.js", "/index-B71cUw87.js", "/assets/photo-B71cUw87.jpg", "/md5sha256.js", "/assets/convert-md5sha256.js", "/facade2024.js", "/sw.js", "/assets/B71cUw87.js",
  ]) {
    expect([path, cacheControlFor(path)]).toEqual([path, "no-cache"]);
  }
});

test("Accept-Encoding and If-None-Match, as they come", () => {
  for (const yes of ["gzip", "br, GZIP", "gzip;q=0.5", "x-gzip", "*", "br;q=1.0, *;q=0.1", "gzip ; q=0.001"]) expect([yes, acceptsGzip(yes)]).toEqual([yes, true]);
  for (const no of [null, "", "br", "identity", "gzip;q=0", "gzip; q=0.000", "*;q=0", "gzip;q=0, *", "gzipped"]) expect([no, acceptsGzip(no)]).toEqual([no, false]);
  for (const yes of ['"a"', 'W/"a"', '"b", "a"', "*", ' "a" ']) expect([yes, matchesTag(yes, 'W/"a"')]).toEqual([yes, true]);
  for (const no of [null, "", "a", '"b"', '"ab"', '"a']) expect([no, matchesTag(no, '"a"')]).toEqual([no, false]);
});

const inMemory = (key: string, body: string | Uint8Array, more: Partial<StaticFile> = {}): StaticFile => ({
  key, version: "1", body: new Blob([body as string]), type: "text/plain", cacheControl: "no-cache", ...more,
});
const request = (headers: Record<string, string> = gz) => new Request("http://x/", { headers });

test("a file is compressed once, however many ask for it at once or later", async () => {
  const compress = spyOn(zlib, "gzip");
  try {
    const file = inMemory("once", script);
    const answers = await Promise.all(Array.from({ length: 50 }, () => serveStatic(request(), file)));
    for (const res of answers) expect(res.headers.get("Content-Encoding")).toBe("gzip");
    await serveStatic(request(), file);
    expect(compress).toHaveBeenCalledTimes(1);
    await serveStatic(request(), { ...file, version: "2" });
    expect(compress).toHaveBeenCalledTimes(2);
  } finally {
    compress.mockRestore();
  }
});

test("what's kept in memory has a limit, and so has what's read at once", async () => {
  const noise = (i: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(1_500_000)).fill(i, 0, 300_000)).toString("base64");
  for (let i = 0; i < 20; i++) await serveStatic(request(), inMemory(`noise ${i}`, noise(i)));
  expect(staticFilesKept().bytes).toBeGreaterThan(10 * 1024 * 1024);
  expect(staticFilesKept().bytes).toBeLessThanOrEqual(16 * 1024 * 1024);

  // Ten of 4 MB at once: more than may be read, so the rest go as they are.
  const body = "words ".repeat(700_000);
  const all = Array.from({ length: 10 }, (_, i) => serveStatic(request(), inMemory(`many ${i}`, body)));
  expect(staticFilesKept().reading).toBeLessThanOrEqual(8 * 1024 * 1024);
  const answers = await Promise.all(all);
  expect(answers.filter((r) => r.headers.get("Content-Encoding") === "gzip").length).toBe(1);
  for (const res of answers) expect((await new Response(res.headers.get("Content-Encoding") ? Bun.gunzipSync(await res.bytes()) : await res.bytes()).text()).length).toBe(body.length);
  expect(staticFilesKept().reading).toBe(0);
});

test("large files are streamed, never read, and still have an ETag", async () => {
  const kept = staticFilesKept().files;
  const body = Bun.file(join(pub, "large.txt"));
  const file = inMemory("large", "", { body, version: "9 1 1 1" });
  const res = await serveStatic(request(), file);
  expect(res.headers.get("Content-Encoding")).toBeNull();
  expect(res.headers.get("ETag")).toBeTruthy();
  expect((await serveStatic(request({ "If-None-Match": res.headers.get("ETag")! }), file)).status).toBe(304);
  expect((await serveStatic(request(), { ...file, version: "9 1 2 1" })).headers.get("ETag")).not.toBe(res.headers.get("ETag"));
  expect((await serveStatic(request(), { ...file, fresh: true })).headers.get("ETag")).toBeNull();
  expect(staticFilesKept()).toMatchObject({ files: kept, reading: 0 });
  expect((await get(`${folder}/large.txt`, gz)).bytes.length).toBe(large.length);
});

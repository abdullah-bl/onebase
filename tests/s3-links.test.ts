// Links to files in S3: everyone gets the same one for hours, so that browsers find the file in their
// cache. They're signed here and not by Bun, so the signatures are checked as a store checks them.

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { parseS3Url, S3Blobs, type FileMetadata, type S3Location } from "../src/engine/files";
import { resign, signature } from "../src/engine/s3-url";
import { action, mutation } from "../src/server";
import { v } from "../src/values";
import { fakeS3 } from "./fake-s3";

const HOUR = 3_600_000;
const SECRET = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
const meta = (contentType: string | null = "image/png"): FileMetadata => ({ _id: "abc", _creationTime: 0, sha256: null, size: 1, contentType });
const location = (more: Partial<ConstructorParameters<typeof Bun.S3Client>[0]> = {}): S3Location => ({
  client: new Bun.S3Client({ bucket: "b", endpoint: "http://127.0.0.1:9000", region: "us-east-1", accessKeyId: "AKID", secretAccessKey: SECRET, ...more }),
  bucket: "b",
  prefix: "files/",
  description: "s3://b/files/",
  secretAccessKey: SECRET,
});
const linkOf = (blobs: S3Blobs, request?: Request, m = meta()) => blobs.serve("abc", m, request).headers.get("Location")!;
const time = (date: string) => Date.parse(date.replace(/(....)(..)(..)T(..)(..)(..)Z/, "$1-$2-$3T$4:$5:$6Z"));
/** When a link starts and ends, in ms. */
const life = (link: string) => {
  const q = new URL(link).searchParams;
  const from = time(q.get("X-Amz-Date")!);
  return { from, to: from + Number(q.get("X-Amz-Expires")) * 1000 };
};

/** What a store does with a GET: works out the signature from the request itself. Written apart from the code under test. */
function refuses(link: string, secret = SECRET, now = Date.now()): string | null {
  const { host, pathname, searchParams } = new URL(link);
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const given = searchParams.get("X-Amz-Signature");
  const query = [...searchParams].filter(([k]) => k !== "X-Amz-Signature").map(([k, v]) => [enc(k), enc(v)]).sort(([a], [b]) => (a! < b! ? -1 : 1)).map((p) => p.join("=")).join("&");
  const path = pathname.split("/").map((p) => enc(decodeURIComponent(p))).join("/");
  const canonical = ["GET", path, query, `host:${host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const [, day, region, service, end] = /\/(\d{8})\/([^/]+)\/(s3)\/(aws4_request)$/.exec(searchParams.get("X-Amz-Credential")!)!;
  const date = searchParams.get("X-Amz-Date")!;
  if (!date.startsWith(day!)) return "another day in the credential";
  const mac = (key: string | Buffer, s: string) => createHmac("sha256", key).update(s).digest();
  const text = `AWS4-HMAC-SHA256\n${date}\n${day}/${region}/${service}/${end}\n${createHash("sha256").update(canonical).digest("hex")}`;
  const right = mac(mac(mac(mac(mac(`AWS4${secret}`, day!), region!), service!), end!), text).toString("hex");
  if (right !== given) return "SignatureDoesNotMatch";
  const { from, to } = life(link);
  if (to - from > 7 * 24 * HOUR) return "more than 7 days";
  return now < from ? "not yet valid" : now >= to ? "expired" : null;
}

afterEach(() => {
  setSystemTime();
  delete process.env.ONEBASE_FILE_LINK_HOURS;
});

describe("signatures", () => {
  test("the example that AWS publishes for presigned URLs", () => {
    const query = new Map([
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", "AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request"],
      ["X-Amz-Date", "20130524T000000Z"],
      ["X-Amz-Expires", "86400"],
      ["X-Amz-SignedHeaders", "host"],
    ]);
    expect(signature("https://examplebucket.s3.amazonaws.com/test.txt", query, "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")).toBe(
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  test("the same as Bun's, and valid for a store, for any key, type and store", () => {
    const pick = <T,>(from: readonly T[]) => from[Math.floor(Math.random() * from.length)]!;
    const chars = [..."abcXYZ019-_.~ +%&=?#!'()*,;:@$[]{}|\\^`\"<>éüßñ日本語🙂/"];
    const text = (max: number) => Array.from({ length: 1 + Math.floor(Math.random() * max) }, () => pick(chars)).join("");
    const endpoints = [undefined, "http://127.0.0.1:9000", "http://minio.lan", "https://0123abcd.r2.cloudflarestorage.com", "https://s3.eu-central-1.wasabisys.com", "https://s3.us-west-004.backblazeb2.com", "https://fra1.digitaloceanspaces.com"];
    for (let i = 0; i < 3000; i++) {
      const endpoint = pick(endpoints);
      const virtualHostedStyle = !endpoint && Math.random() < 0.5;
      const secretAccessKey = Math.random() < 0.5 ? SECRET : text(40);
      const client = new Bun.S3Client({ bucket: "my-bucket.x", endpoint, virtualHostedStyle, region: pick(["us-east-1", "eu-central-1", "auto", "ap-south-2"]), accessKeyId: pick(["AKIDEXAMPLE", "key_with-more.in~it"]), secretAccessKey });
      const key = pick(["files/", "", text(8) + "/"]) + text(20).replace(/^\/+/, "") + "x";
      const theirs = client.presign(key, { expiresIn: 3600, ...(Math.random() < 0.8 && { type: pick(["image/png", "text/plain; charset=utf-8", "application/x-(odd)*'!+$&^"]) }), ...(Math.random() < 0.5 && { contentDisposition: "attachment" }) });
      const at = Date.UTC(2020, 0, 1) + Math.floor(Math.random() * 1e8) * 1000;
      const ours = resign(theirs, secretAccessKey, at, 46_800, "private, max-age=46800, immutable");
      if (!ours) throw new Error(`Not Bun's signature: ${JSON.stringify(key)} ${theirs}`);
      expect(new URL(ours).pathname).toBe(new URL(theirs).pathname);
      // A browser asks for the link as it is; paths with "." and ".." it would change, also in Bun's.
      if (new URL(ours).href === ours) expect([key, refuses(ours, secretAccessKey, at)]).toEqual([key, null]);
      const [a, b] = [new URL(theirs).searchParams, new URL(ours).searchParams];
      for (const name of ["response-content-type", "response-content-disposition", "X-Amz-SignedHeaders"]) expect(b.get(name)).toBe(a.get(name));
      expect(b.get("response-cache-control")).toBe("private, max-age=46800, immutable");
    }
  });
});

describe("the same link for hours", () => {
  test("on every server and after restarts, until the hours are over", () => {
    setSystemTime(new Date("2026-03-01T12:00:00Z"));
    const first = linkOf(new S3Blobs(location()));
    setSystemTime(new Date("2026-03-01T23:59:59Z"));
    expect(linkOf(new S3Blobs(location()))).toBe(first);
    setSystemTime(new Date("2026-03-02T00:00:00Z"));
    const next = linkOf(new S3Blobs(location()));
    expect(next).not.toBe(first);
    // Whoever got the first a second ago can still use it for an hour, and longer than the redirect to it is cached.
    expect(refuses(first)).toBeNull();
    expect(refuses(first, SECRET, Date.now() + 0.99 * HOUR)).toBeNull();
    expect(refuses(first, SECRET, Date.now() + 1.01 * HOUR)).toBe("expired");
  });

  test("at any moment, a link is signed in the past and works for longer than its redirect is cached", () => {
    const blobs = new S3Blobs(location());
    const cors = new Request("http://x/", { headers: { "Sec-Fetch-Mode": "cors" } });
    for (let i = 0; i < 500; i++) {
      // Every other one just before or after the change.
      const now = Date.UTC(2026, 0, 1) + (i % 2 ? Math.floor(Math.random() * 1000 * HOUR) : 12 * HOUR * Math.floor(Math.random() * 700) + Math.floor(Math.random() * 4000) - 2000);
      setSystemTime(now);
      for (const request of [undefined, cors]) {
        const res = blobs.serve("abc", meta(), request);
        const link = res.headers.get("Location")!;
        const cached = Number(/^private, max-age=(\d+)$/.exec(res.headers.get("Cache-Control")!)![1]) * 1000;
        expect(refuses(link)).toBeNull();
        expect(refuses(link, SECRET, now + cached + 9 * 60_000)).toBeNull();
        expect(life(link).to - now).toBeLessThanOrEqual(13 * HOUR);
        // The browser keeps the file for as long as it can be sent to this link again.
        expect(new URL(link).searchParams.get("response-cache-control")).toBe("private, max-age=46800, immutable");
      }
    }
  });

  test("a request with CORS gets another link than one without", () => {
    setSystemTime(new Date("2026-03-01T15:00:00Z"));
    const blobs = new S3Blobs(location());
    const ask = (headers: Record<string, string>) => linkOf(blobs, new Request("http://x/", { headers }));
    const plain = ask({});
    const cors = ask({ "Sec-Fetch-Mode": "cors" });
    expect(cors).not.toBe(plain);
    expect(ask({ Origin: "https://app.example.com" })).toBe(cors); // a browser too old for Sec-Fetch-Mode
    expect(ask({ "Sec-Fetch-Mode": "no-cors" })).toBe(plain);
    expect([refuses(plain), refuses(cors)]).toEqual([null, null]);
  });

  test("$ONEBASE_FILE_LINK_HOURS: 0 signs each link anew for an hour, and S3's 7 days are the most", () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const plain = (link: string) => {
      expect(Math.abs(life(link).from - now)).toBeLessThan(60_000);
      expect(life(link).to - life(link).from).toBe(HOUR);
      expect(link).not.toContain("response-cache-control");
    };
    process.env.ONEBASE_FILE_LINK_HOURS = "0";
    plain(linkOf(new S3Blobs(location())));
    process.env.ONEBASE_FILE_LINK_HOURS = "9999";
    const long = linkOf(new S3Blobs(location()));
    expect(life(long).to - life(long).from).toBe(7 * 24 * HOUR);
    expect(refuses(long)).toBeNull();
    delete process.env.ONEBASE_FILE_LINK_HOURS;
    // Temporary credentials may end before the link does.
    const temporary = linkOf(new S3Blobs(location({ sessionToken: "token/+=" })));
    plain(temporary);
    expect(temporary).toContain("X-Amz-Security-Token=");
    // A key that isn't the client's, so Bun signs something else.
    plain(linkOf(new S3Blobs({ ...location(), secretAccessKey: "another" })));
    plain(linkOf(new S3Blobs({ ...location(), secretAccessKey: undefined })));
  });

  test("a type that a browser would run still downloads", () => {
    const q = new URL(linkOf(new S3Blobs(location()), undefined, meta("text/html"))).searchParams;
    expect([q.get("response-content-type"), q.get("response-content-disposition")]).toEqual(["text/html", "attachment"]);
    const odd = new URL(linkOf(new S3Blobs(location()), undefined, meta("image/png, text/html"))).searchParams;
    expect([odd.get("response-content-type"), odd.get("response-content-disposition")]).toEqual(["application/octet-stream", "attachment"]);
  });
});

test("through the server: the file, a part of it, and nothing once it's deleted", async () => {
  const s3 = fakeS3();
  const dataDir = mkdtempSync(join(tmpdir(), "onebase-links-"));
  const modules = {
    files: {
      store: action({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.storage.store(new Blob([text], { type: "text/plain" })) }),
      remove: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.delete(id as any) }),
    },
  };
  const app = await startApp({ schema: null, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: true, quiet: true, files: s3.url("files"), cors: ["https://app.example.com"] });
  const base = `http://127.0.0.1:${app.server.port}`;
  try {
    const call = async (kind: string, path: string, args: unknown) =>
      ((await (await fetch(`${base}/api/${kind}`, { method: "POST", body: JSON.stringify({ path, args }) })).json()) as any).value;
    const id = await call("action", "files:store", { text: "hello there" });
    const url = `${base}/api/storage/${id}`;
    const ask = (headers: Record<string, string> = {}) => fetch(url, { redirect: "manual", headers });
    const [one, two, other] = await Promise.all([ask(), ask(), ask({ Origin: "https://app.example.com" })]);
    const link = one.headers.get("Location")!;
    expect(two.headers.get("Location")).toBe(link);
    expect(refuses(link, parseS3Url(s3.url("files")).secretAccessKey)).toBeNull();
    // Caches keep what they got for either kind of request apart, also when only some origins may ask.
    expect(one.headers.get("Vary")).toContain("Sec-Fetch-Mode");
    expect(other.headers.get("Vary")).toContain("Sec-Fetch-Mode");
    expect(other.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.com");
    expect(await (await fetch(url)).text()).toBe("hello there");
    const part = await fetch(url, { headers: { Range: "bytes=6-" } });
    expect([part.status, await part.text()]).toEqual([206, "there"]);
    await call("mutation", "files:remove", { id });
    expect((await ask()).status).toBe(404);
    for (let i = 0; i < 100 && s3.objects.size; i++) await Bun.sleep(10);
    expect((await fetch(link)).status).toBe(404); // the old link too, as soon as the bytes are gone
  } finally {
    await app.close();
    s3.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

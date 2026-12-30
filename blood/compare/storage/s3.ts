import { action } from "onebase/server";
import { v } from "onebase/values";

const S3 = (globalThis as any).Bun.S3Client;
const env = { S3_ENDPOINT: process.env.TEST_ENDPOINT, S3_ACCESS_KEY_ID: process.env.TEST_NAME, S3_SECRET_ACCESS_KEY: process.env.TEST_WORD };
const client = (more: object = {}) => new S3({ bucket: "files", endpoint: env.S3_ENDPOINT, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, ...more });
const sha = async (x: ArrayBuffer | Uint8Array) => Buffer.from(await crypto.subtle.digest("SHA-256", x as any)).toString("hex");
const tried = (p: Promise<unknown>) => p.then((x) => ["ok", x ?? null], (err) => ["failed", err.name, err.code, String(err.message).slice(0, 200)]);

/** The same calls to the store with whichever S3Client the server has. */
export const calls = action({
  args: { prefix: v.string(), key: v.string() },
  handler: async (_ctx: any, { prefix, key }: any) => {
    const s3 = client();
    const name = `${prefix}/${key}`;
    const file = s3.file(name);
    const stat = async (n = name) => { const s = await s3.file(n).stat(); return [s.size, s.type, s.etag, s.lastModified instanceof Date && Math.abs(Date.now() - s.lastModified.getTime()) < 60_000]; };
    const out: Record<string, unknown> = {};
    out.missing = [await tried(file.exists()), await tried(file.text()), await tried(file.stat()), await tried(s3.delete(name))];
    out.text = [await tried(s3.write(name, "héllo wörld", { type: "text/x-mine" })), await tried(stat()), await tried(file.text()), await tried(file.exists())];
    out.untyped = [await tried(s3.write(name, "plain")), await tried(stat())];
    out.types = [];
    for (const type of ["text/plain", "text/html", "text/css", "text/javascript", "application/javascript", "application/json", "text/csv", "image/svg+xml", "text/plain; charset=latin1"]) (await s3.write(`${name}.type`, "x", { type }), (out.types as unknown[]).push(await tried(stat(`${name}.type`))));
    for (const end of [".html", ".json", ".png", ".js", ".css", ".svg", ".pdf", ".md", ".csv", ".xml", ".zip", ".mp4", ".TXT", ".unknown"]) (await s3.write(name + end, "x"), (out.types as unknown[]).push([end, await tried(stat(name + end))]), await s3.delete(name + end));
    out.bytes = [await tried(s3.write(name, new Uint8Array([0, 1, 2, 253, 254, 255]), { type: "image/png" })), await tried(stat()), await tried(file.arrayBuffer().then((b: ArrayBuffer) => [...new Uint8Array(b)]))];
    out.range = [await tried(file.slice(1, 4).arrayBuffer().then((b: ArrayBuffer) => [...new Uint8Array(b)])), await tried(file.slice(4).arrayBuffer().then((b: ArrayBuffer) => [...new Uint8Array(b)]))];
    out.empty = [await tried(s3.write(`${name}.empty`, "")), await tried(stat(`${name}.empty`)), await tried(s3.file(`${name}.empty`).text())];
    out.response = [await tried(s3.write(name, new Response("from a response"), { type: "text/plain" })), await tried(stat()), await tried(file.text())];
    out.copy = [await tried(s3.write(`${name}.copy`, file, { type: "text/x-copy" })), await tried(stat(`${name}.copy`)), await tried(s3.file(`${name}.copy`).text())];
    const big = new Uint8Array(12_345_678).map((_, i) => (i * 31) ^ (i >> 9));
    out.big = [await tried(s3.write(`${name}.big`, big)), await tried(s3.file(`${name}.big`).stat().then((s: any) => s.size)), await tried(s3.file(`${name}.big`).arrayBuffer().then(sha)), await sha(big)];
    const get = async (url: string, options?: RequestInit) => { const r = await fetch(url, options); return [r.status, r.headers.get("content-type"), r.headers.get("content-disposition"), r.ok ? await r.text() : /<Code>(.*?)<\/Code>/.exec(await r.text())?.[1] ?? null]; };
    out.link = [await tried(get(s3.presign(name))), await tried(get(s3.presign(name, { expiresIn: 60, type: "text/x-other", contentDisposition: "attachment; filename=\"a b.txt\"" })))];
    out.put = [await tried(get(s3.presign(`${name}.put`, { method: "PUT", expiresIn: 60 }), { method: "PUT", body: "put by a link", headers: { "Content-Type": "text/x-put" } })), await tried(stat(`${name}.put`)), await tried(s3.file(`${name}.put`).text())];
    out.wrongMethod = await tried(get(s3.presign(name, { method: "PUT" })));
    out.changed = await tried(get(s3.presign(name).replace(/(Signature=)(.)/, (_: string, a: string, b: string) => a + (b === "0" ? "1" : "0"))));
    out.wrongKey = await tried(client({ secretAccessKey: "not the key" }).file(name).text()).then((x) => x.slice(0, 3));
    out.nobody = await tried(client({ accessKeyId: "nobody" }).write(name, "x")).then((x) => x.slice(0, 3));
    out.noBucket = await tried(client({ bucket: "nothere" }).file(name).text()).then((x) => x.slice(0, 3));
    out.gone = [];
    for (const end of ["", ".empty", ".copy", ".big", ".put", ".type"]) (out.gone as unknown[]).push(await tried(s3.delete(name + end)), await tried(s3.file(name + end).exists()));
    return out;
  },
});

/** Signed links, made in the same second by both: they have to be the same. */
export const links = action({
  args: { links: v.array(v.any()) },
  handler: async (_ctx: any, { links }: any) => links.map(([client_, key, options]: any) => client({ ...client_, ...(client_.endpoint === null && { endpoint: undefined }) }).presign(key, options)),
});

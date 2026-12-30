import { action, anyApi, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const loaded = process.env.PLATFORM_GREETING;

export const env = query({ args: {}, handler: async () => [loaded, process.env.PLATFORM_GREETING, process.env.PLATFORM_MISSING ?? null, process.env.STORED ?? null] });

export const get = action({
  args: { url: v.string(), options: v.optional(v.any()) },
  handler: async (_ctx: any, { url, options }: any) => {
    const res = await fetch(url, options);
    return { status: res.status, ok: res.ok, type: res.headers.get("content-type"), redirected: res.url !== url, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
  },
});
/** Side by side: as long as the slowest, not as all of them together. */
export const together = action({
  args: { urls: v.array(v.string()) },
  handler: async (_ctx: any, { urls }: any) => {
    const from = Date.now();
    const all = await Promise.all(urls.map((url: string) => fetch(url).then((r) => r.text(), (err) => err.name)));
    return [all, Date.now() - from < 250];
  },
});
export const giveUp = action({
  args: { url: v.string() },
  handler: async (_ctx: any, { url }: any) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 30);
    const first = await fetch(url, { signal: abort.signal }).then(() => "came", (err) => err.name);
    const second = await fetch(url, { signal: AbortSignal.timeout(30) }).then(() => "came", (err) => err.name);
    return [first, second];
  },
});
export const timers = action({
  args: {},
  handler: async () => {
    const seen: string[] = [];
    const wait = (ms: number, what: string) => new Promise<void>((resolve) => setTimeout(() => (seen.push(what), resolve()), ms));
    const never = setTimeout(() => seen.push("never"), 5);
    clearTimeout(never);
    let n = 0;
    await Promise.all([wait(30, "c"), wait(10, "a"), wait(20, "b"), new Promise<void>((resolve) => { const every = setInterval(() => { if (++n === 3) (clearInterval(every), resolve()); }, 3); })]);
    setImmediate(() => seen.push("soon"));
    await wait(1, "d");
    return [seen, n];
  },
});
export const waits = query({ args: {}, handler: async () => void (await new Promise((resolve) => setTimeout(resolve, 10))) });

/** What a server's code expects to be there. */
export const web = action({
  args: {},
  handler: async () => {
    const url = new URL("../b/ü?x=1&y=a b#h", "https://user:pw@Example.com:443/a/c/d");
    url.searchParams.append("z", "é&=");
    const form = new FormData();
    form.set("a", "1");
    form.append("f", new File(["hello"], "h.txt", { type: "text/plain" }));
    const back = await new Response(form).formData();
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("k"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("text"));
    return {
      url: [url.href, url.host, url.pathname, url.search, [...url.searchParams]],
      form: [back.get("a"), (back.get("f") as File).name, await (back.get("f") as File).text()],
      hmac: Buffer.from(signature).toString("hex"),
      sha: Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ü"))).toString("base64"),
      b64: [btoa("hi there"), atob("aGk="), Buffer.from("héllo").toString("base64url"), Buffer.from("aMOpbGxv", "base64").toString()],
      text: [new TextDecoder().decode(new Uint8Array([0xe2, 0x82, 0xac, 0xff])), encodeURIComponent("a/ü")],
      clone: structuredClone({ d: new Date(5), m: new Map([[1, { a: [1] }]]), s: new Set(["x"]) }).m.get(1),
      uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()),
      request: await new Request("http://x/", { method: "POST", body: JSON.stringify({ a: 1 }) }).json(),
      headers: [...new Headers({ "X-B": "2", "x-a": "1" })],
      json: [Response.json({ ok: 1 }, { status: 201 }).status, Response.redirect("http://x/y", 303).headers.get("location")],
      stream: await new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("a")); c.enqueue(new TextEncoder().encode("b")); c.close(); } })).text(),
    };
  },
});

/** Two actions write the same document one after another, never half of each. */
export const both = action({
  args: {},
  handler: async (ctx: any) => {
    await Promise.all(Array.from({ length: 10 }, () => ctx.runMutation((anyApi as any).outside.bump, {})));
    return await ctx.runQuery((anyApi as any).outside.count, {});
  },
});
export const bump = mutation({
  args: {},
  handler: async (ctx: any) => {
    const doc = (await ctx.db.query("log").collect()).find((d: any) => d.what === "bump");
    if (doc) await ctx.db.patch(doc._id, { n: doc.n + 1 });
    else await ctx.db.insert("log", { what: "bump", n: 1 });
  },
});
export const count = query({ args: {}, handler: async (ctx: any) => (await ctx.db.query("log").collect()).find((d: any) => d.what === "bump")?.n });

import { anyApi, httpAction, httpRouter } from "onebase/server";
import { OneBaseError } from "onebase/values";

const http = httpRouter();
const { acts } = anyApi as any;
const get = (path: string, handler: (ctx: any, req: Request) => Promise<Response>) => http.route({ path, method: "GET", handler: httpAction(handler as any) });
const post = (path: string, handler: (ctx: any, req: Request) => Promise<Response>) => http.route({ path, method: "POST", handler: httpAction(handler as any) });

get("/text", async () => new Response("some text"));
get("/none", async () => new Response(null, { status: 204, headers: { "X-A": "1" } }));
get("/empty", async () => new Response(""));
get("/json", async () => Response.json({ a: 1 }, { status: 201 }));
get("/cookies", async () => { const r = new Response("x"); r.headers.append("Set-Cookie", "a=1"); r.headers.append("Set-Cookie", "b=2"); return r; });
get("/bytes", async () => new Response(new Uint8Array(500_000).fill(3), { headers: { "Content-Type": "application/x-bytes" } }));
get("/blob", async () => new Response(new Blob(["in a blob"], { type: "text/x-blob" })));
get("/form", async () => new Response(new URLSearchParams({ a: "1 2" })));
get("/away", async () => Response.redirect("http://example.com/", 302));
get("/ctx", async (ctx) => Response.json([await ctx.runQuery(acts.count, { text: "one" }), await ctx.runAction(acts.inner, { n: 1 })]));
get("/asks", async (ctx) => Response.json(await ctx.runQuery(acts.ping, {})));
get("/breaks", async () => { throw new Error("secret detail"); });
get("/wrong", async () => "not a Response" as any);
get("/stored", async (ctx) => { const id = await ctx.storage.store(new Blob(["z".repeat(300_000)], { type: "text/plain" })); return new Response(await ctx.storage.get(id)); });
get("/stream", async () => { let n = 0; return new Response(new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 2)); if (n++ < 5) c.enqueue(new TextEncoder().encode(`part ${n};`)); else c.close(); } }), { headers: { "Content-Type": "text/plain" } }); });
get("/fails-late", async () => { let n = 0; return new Response(new ReadableStream({ pull(c) { if (n++ < 3) c.enqueue(new Uint8Array(1000)); else throw new Error("halfway"); } })); });
get("/slow", async (_ctx, req) => { const from = Date.now(), ms = Number(new URL(req.url).searchParams.get("ms")); while (ms < 0 || Date.now() - from < ms); return new Response("done"); });
let left = 0;
get("/waits", async (_ctx, req) => {
  const ms = Number(new URL(req.url).searchParams.get("ms"));
  if (ms < 0) return new Response(`${left} left`);
  req.signal.addEventListener("abort", () => left++);
  await new Promise((r) => setTimeout(r, ms));
  return new Response(req.signal.aborted ? "left" : "stayed");
});
post("/echo", async (_ctx, req) => new Response(await req.arrayBuffer(), { headers: { "X-Type": req.headers.get("content-type") ?? "none", "X-Method": req.method } }));
post("/size", async (_ctx, req) => { let n = 0, sum = 0; for await (const part of req.body as any) { n += part.length; sum = (sum + part[0] + part[part.length - 1]) | 0; } return Response.json([n, sum > 0]); });
post("/reads", async (_ctx, req) => { const again = req.clone(); return Response.json([(await req.text()).length, await again.json(), req.bodyUsed, new URL(req.url).search]); });
post("/ignores", async () => new Response("didn't look"));

/** What a route sees of its request. */
const looks = async (ctx: any, req: Request) => {
  const url = new URL(req.url), tried = (fn: () => unknown) => { try { return fn(); } catch (err: any) { return err.name; } };
  url.host = "a-host:81";
  const own = [...req.headers].filter(([k]) => k.startsWith("x-") || k === "cookie" || k === "authorization");
  const parts = [url.pathname, url.search, [...url.searchParams], url.searchParams.get("a"), url.searchParams.getAll("a"), url.href];
  url.searchParams.set("b", "1 2");
  const again = new Request(req, { headers: { "X-Only": "1" } });
  const h = new Headers(req.headers);
  h.set("X-Added", " y ");
  h.append("x-a", "3");
  h.delete("X-B");
  return Response.json([
    req.method, own, parts, url.search, req.headers.get("X-A"), req.headers.get("x-b"), req.headers.get("X-None"), req.headers.has("X-a"), req.headers.has("x-none"), tried(() => req.headers.get("x-a: 1")) === "1",
    [...h].filter(([k]) => k.startsWith("x-")), [...again.headers].filter(([k]) => k !== "content-type"), again.method, again.url === req.url, req instanceof Request, req.signal instanceof AbortSignal, req.signal.aborted, req.redirect,
    await ctx.auth.getUserIdentity(), req.body === null ? null : await req.text(), req.bodyUsed,
  ]);
};
get("/looks", looks);
post("/looks", looks);
http.route({ pathPrefix: "/under/", method: "GET", handler: httpAction(looks as any) });
/** Answers made in other ways than most. */
const tried = (fn: () => unknown) => { try { return fn(); } catch (err: any) { return err.name; } };
const HEADS: Record<string, () => Response> = {
  own: () => Response.json({ a: 1 }, { headers: { "content-type": "application/x-own", "X-B": "2", "x-a": " 1 " } }),
  pairs: () => new Response("x", { headers: [["X-A", "1"], ["x-a", "2"], ["X-Empty", ""]] }),
  copied: () => { const h = new Headers({ "X-A": "1" }); const r = new Response("x", { headers: h }); h.set("X-A", "changed later"); return r; },
  later: () => { const r = new Response("x"); r.headers.set("Content-Type", "text/html"); r.headers.append("X-A", "ü"); return r; },
  wrong: () => Response.json([tried(() => new Headers({ "a b": "1" })), tried(() => new Headers({ a: "1\n2" })), tried(() => new Headers({ "": "1" })), tried(() => new Response("", { status: 99 }))]),
  clone: () => { const r = Response.json([1], { status: 202, headers: { "X-A": "1" } }); return r.clone(); },
  buffer: () => new Response(new Uint8Array([104, 105]).buffer),
  nothing: () => new Response(undefined, { status: 404 }),
};
get("/heads", async (_ctx, req) => HEADS[new URL(req.url).searchParams.get("how")!]!());
get("/calls", async (ctx) => Response.json(await ctx.runAction(acts.every, {})));
get("/refuses", async () => { throw new OneBaseError({ code: 7 }); });
get("/throws", (() => { throw new Error("at once"); }) as any);
get("/later", async (ctx) => { await ctx.scheduler.runAfter(0, acts.secret, { text: "by a route" }); void ctx.runMutation(acts.add, { text: "forgotten by a route" }); return new Response("soon"); });

// For bodies.ts. A number for what's in a body that doesn't depend on how it's cut.
const EACH = 997;
post("/adds-up", async (_ctx, req) => {
  let at = 0, sum = 0, parts = 0;
  for await (const part of req.body as any) {
    for (let i = (EACH - (at % EACH)) % EACH; i < part.length; i += EACH) sum = (Math.imul(sum, 31) + part[i]) | 0;
    at += part.length;
    parts++;
  }
  return Response.json([at, sum], { headers: { "X-Parts": String(parts) } });
});
post("/whole", async (_ctx, req) => { const bytes = new Uint8Array(await req.arrayBuffer()); let sum = 0; for (let i = 0; i < bytes.length; i += EACH) sum = (Math.imul(sum, 31) + bytes[i]!) | 0; return Response.json([bytes.length, sum]); });
post("/pours", async (_ctx, req) => new Response(req.body, { headers: { "Content-Type": "application/x-poured" } }));
post("/starts", async (_ctx, req) => { const reader = req.body!.getReader(); const { value } = await reader.read(); await reader.cancel(); return Response.json([value![0], value![1]]); });
post("/catches", async (_ctx, req) => { try { return Response.json((await req.arrayBuffer()).byteLength); } catch { return new Response("caught", { status: 418 }); } });
post("/asks-first", async (ctx, req) => { const n = await ctx.runQuery(acts.count, { text: "nobody" }); let size = 0; for await (const part of req.body as any) { if (!size) await ctx.runQuery(acts.count, { text: "nobody" }); size += part.length; } return Response.json([n, size, await ctx.runQuery(acts.count, { text: "nobody" })]); });
export default http;

import { anyApi, httpAction, httpRouter } from "onebase/server";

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
post("/echo", async (_ctx, req) => new Response(await req.arrayBuffer(), { headers: { "X-Type": req.headers.get("content-type") ?? "none", "X-Method": req.method } }));
post("/size", async (_ctx, req) => { let n = 0, sum = 0; for await (const part of req.body as any) { n += part.length; sum = (sum + part[0] + part[part.length - 1]) | 0; } return Response.json([n, sum > 0]); });
post("/reads", async (_ctx, req) => { const again = req.clone(); return Response.json([(await req.text()).length, await again.json(), req.bodyUsed, new URL(req.url).search]); });
post("/ignores", async () => new Response("didn't look"));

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

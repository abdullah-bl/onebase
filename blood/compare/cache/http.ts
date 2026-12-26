import { httpAction, httpRouter } from "onebase/server";

const http = httpRouter();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (s: string) => new TextEncoder().encode(s);
const get = (path: string, handler: (req: Request) => Response | Promise<Response>) => http.route({ path, method: "GET", handler: httpAction(async (_ctx: any, req: Request) => handler(req)) });
/** Tells streams.ts, which has said where it listens. A variable wouldn't do: these don't all run in one engine. */
const tell = (req: Request, what: string) => {
  const to = new URL(req.url).searchParams.get("tell");
  return to ? fetch(`${to}${what}`).then(() => {}) : undefined;
};

get("/words", () => new Response(new ReadableStream({
  async start(c) {
    for (const w of ["one ", "", "two ", "three"]) c.enqueue(text(w)), await wait(120);
    c.close();
  },
}), { status: 201, headers: { "Content-Type": "text/plain", "X-Words": "3" } }));
get("/empty", () => new Response(new ReadableStream({ start: (c) => c.close() })));
get("/breaks-off", () => new Response(new ReadableStream({ async start(c) { c.enqueue(text("half of")); await wait(60); c.error(new Error("secret detail")); } })));
get("/endless", (req) => {
  req.signal.addEventListener("abort", () => void tell(req, "left"));
  let timer: any;
  return new Response(new ReadableStream({ start(c) { timer = setInterval(() => { try { c.enqueue(text(".")); } catch { clearInterval(timer); } }, 20); }, cancel: () => clearInterval(timer) }));
});
get("/large", (req) => {
  const mb = Number(new URL(req.url).searchParams.get("mb"));
  let n = 0;
  return new Response(new ReadableStream({ async pull(c) { if (n === mb * 4) return c.close(); if (n % 4 === 0) await tell(req, "made"); c.enqueue(new Uint8Array(262_144).fill(n++ % 251)); } }));
});
export default http;

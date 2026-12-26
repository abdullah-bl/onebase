import { httpAction, httpRouter } from "onebase/server";

const http = httpRouter();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (s: string) => new TextEncoder().encode(s);
const get = (path: string, handler: (req: Request) => Response | Promise<Response>) => http.route({ path, method: "GET", handler: httpAction(async (_ctx: any, req: Request) => handler(req)) });
/** What became of the endless one, and how much of the large one was made. */
let left = 0;
let made = 0;

get("/words", () => new Response(new ReadableStream({
  async start(c) {
    for (const w of ["one ", "", "two ", "three"]) c.enqueue(text(w)), await wait(120);
    c.close();
  },
}), { status: 201, headers: { "Content-Type": "text/plain", "X-Words": "3" } }));
get("/empty", () => new Response(new ReadableStream({ start: (c) => c.close() })));
get("/breaks-off", () => new Response(new ReadableStream({ async start(c) { c.enqueue(text("half of")); await wait(60); c.error(new Error("secret detail")); } })));
get("/endless", (req) => {
  req.signal.addEventListener("abort", () => void (left += 1));
  let timer: any;
  return new Response(new ReadableStream({ start(c) { timer = setInterval(() => { try { c.enqueue(text(".")); } catch { clearInterval(timer); } }, 20); }, cancel: () => clearInterval(timer) }));
});
get("/large", (req) => {
  const mb = Number(new URL(req.url).searchParams.get("mb"));
  let n = 0;
  made = 0;
  return new Response(new ReadableStream({ pull(c) { if (n === mb * 4) return c.close(); c.enqueue(new Uint8Array(262_144).fill(n++ % 251)); made += 262_144; } }));
});
get("/counts", () => Response.json({ left, made }));
export default http;

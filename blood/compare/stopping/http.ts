import { httpAction, httpRouter } from "onebase/server";

const http = httpRouter(), wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
http.route({ path: "/slow", method: "GET", handler: httpAction(async () => (await wait(900), new Response("slow, but here"))) });
/** One that never ends. */
http.route({
  path: "/ticks",
  method: "GET",
  handler: httpAction(async () => new Response(new ReadableStream({ async pull(c) { await wait(50); c.enqueue(new TextEncoder().encode("tick\n")); } }), { headers: { "Content-Type": "text/event-stream" } })),
});
export default http;

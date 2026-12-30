import { anyApi, httpAction, httpRouter } from "onebase/server";

const http = httpRouter();
const { jobs, notes } = anyApi as any;

http.route({
  path: "/hooks/note",
  method: "POST",
  handler: httpAction(async (ctx: any, req: Request) => {
    const { what } = (await req.json()) as any;
    await ctx.runMutation(jobs.note, { what });
    return Response.json({ saved: what, agent: req.headers.get("x-test") }, { status: 201, headers: { "X-Made-By": "platform" } });
  }),
});
http.route({ path: "/echo", method: "PUT", handler: httpAction(async (_ctx: any, req: Request) => new Response(await req.arrayBuffer(), { headers: { "Content-Type": req.headers.get("content-type") ?? "none" } })) });
http.route({ pathPrefix: "/files/", method: "GET", handler: httpAction(async (_ctx: any, req: Request) => new Response(new URL(req.url).pathname + new URL(req.url).search, { headers: { "Content-Type": "text/plain" } })) });
http.route({ path: "/me", method: "GET", handler: httpAction(async (ctx: any) => Response.json(await ctx.runQuery(notes.mine, {}))) });
http.route({ path: "/moved", method: "GET", handler: httpAction(async () => Response.redirect("http://example.com/new", 302)) });
http.route({ path: "/breaks", method: "GET", handler: httpAction(async () => { throw new Error("secret detail"); }) });
export default http;

import { anyApi, httpAction, httpRouter } from "onebase/server";

const PLAIN = { headers: { "Content-Type": "text/plain" } };
const http = httpRouter();
http.route({ path: "/version", method: "GET", handler: httpAction(async (ctx: any) => new Response(`two ${await ctx.runQuery((anyApi as any).notes.version, {})}`, PLAIN)) });
http.route({ pathPrefix: "/two/", method: "GET", handler: httpAction(async (_ctx: any, req: Request) => new Response(new URL(req.url).pathname, PLAIN)) });
export default http;

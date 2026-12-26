import { anyApi, httpAction, httpRouter } from "onebase/server";

const PLAIN = { headers: { "Content-Type": "text/plain" } };
const http = httpRouter();
http.route({ path: "/version", method: "GET", handler: httpAction(async (ctx: any) => new Response(`one ${await ctx.runQuery((anyApi as any).notes.version, {})}`, PLAIN)) });
http.route({ path: "/one", method: "GET", handler: httpAction(async () => new Response("only in one", PLAIN)) });
export default http;

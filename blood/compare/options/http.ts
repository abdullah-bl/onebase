import { httpAction, httpRouter } from "onebase/server";

const http = httpRouter();
http.route({ path: "/route", method: "GET", handler: httpAction(async () => new Response("a route")) });
http.route({ path: "/rests", method: "GET", handler: httpAction(async () => (await new Promise((resolve) => setTimeout(resolve, 3500)), new Response("after a while"))) });
export default http;

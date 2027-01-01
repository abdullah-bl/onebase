import { httpRouter } from "onebase/server";
import { breaks, echo, parts } from "./work";

const http = httpRouter();
http.route({ path: "/echo", method: "POST", handler: echo });
http.route({ path: "/parts", method: "GET", handler: parts });
http.route({ path: "/breaks", method: "GET", handler: breaks });
export default http;

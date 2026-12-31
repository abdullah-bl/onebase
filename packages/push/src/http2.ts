// A minimal fetch over HTTP/2 for APNs, which refuses HTTP/1.1. Bun's fetch only
// speaks HTTP/1.1, so against APNs it fails with `Malformed_HTTP_Response`.
// One session per origin is kept open and reused, as Apple asks providers to do.
// `node:http2` is imported lazily so bundles for runtimes without it still load.

import type * as Http2 from "node:http2";

type Session = Http2.ClientHttp2Session;

/** Servers send their settings first thing; one that doesn't gets its requests after this. */
const SETTINGS_WAIT_MS = 5_000;

const sessions = new Map<string, Promise<Session>>();

/** True where `node:http2` exists (Bun, Node); false on Workers and browsers. */
export function hasHttp2(): boolean {
  const p = (globalThis as { process?: { versions?: Record<string, string | undefined> } }).process;
  return Boolean(p?.versions?.bun || p?.versions?.node);
}

function session(origin: string): Promise<Session> {
  const existing = sessions.get(origin);
  if (existing) return existing;
  const created = import("node:http2").then(
    (http2) =>
      new Promise<Session>((resolve, reject) => {
        const s = http2.connect(origin);
        const drop = () => {
          if (sessions.get(origin) === created) sessions.delete(origin);
        };
        // Only the server's settings say how many streams it takes at once (Apple starts with one).
        // Requests before that would all be sent, and those over the limit refused; later ones wait.
        const ready = () => {
          clearTimeout(late);
          // An idle session must not keep the process alive.
          s.unref();
          resolve(s);
        };
        let late: ReturnType<typeof setTimeout> | undefined;
        s.once("connect", () => (late ??= setTimeout(ready, SETTINGS_WAIT_MS)));
        s.once("remoteSettings", ready);
        s.once("error", (err) => {
          drop();
          reject(err);
        });
        s.once("close", drop);
        s.once("goaway", drop);
      }),
  );
  sessions.set(origin, created);
  created.catch(() => {});
  return created;
}

/** `fetch`-shaped, for string URLs and string bodies — what the APNs client sends. */
export async function http2Fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const s = await session(url.origin);
  const headers: Record<string, string> = {
    ":method": (init.method ?? "GET").toUpperCase(),
    ":path": `${url.pathname}${url.search}`,
  };
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });

  return new Promise<Response>((resolve, reject) => {
    const req = s.request(headers);
    req.setTimeout(30_000, () => req.close(0x8 /* CANCEL */));
    let status = 0;
    const responseHeaders = new Headers();
    const chunks: Uint8Array[] = [];
    req.on("response", (h) => {
      status = Number(h[":status"]);
      for (const [key, value] of Object.entries(h)) {
        if (key.startsWith(":") || value === undefined) continue;
        responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value));
      }
    });
    req.on("data", (chunk: Uint8Array) => chunks.push(chunk));
    req.on("end", () => {
      if (!status) return reject(new Error(`HTTP/2 stream to ${url.origin} ended without a response`));
      const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
      resolve(new Response(body, { status, headers: responseHeaders }));
    });
    req.on("error", reject);
    req.end(init.body == null ? undefined : String(init.body));
  });
}

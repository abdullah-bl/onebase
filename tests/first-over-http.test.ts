// The first results of a page, over HTTP while its WebSocket is being opened.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import type { OnebaseClient as Client } from "../src/client/index";
import { defineSchema, defineTable } from "../src/schema";
import { internalQuery, mutation, query } from "../src/server";
import { v } from "../src/values";

const before = Object.getOwnPropertyDescriptor(globalThis, "location");
Object.defineProperty(globalThis, "location", { value: { href: "http://app.test/", origin: "http://app.test" }, configurable: true, writable: true });
// A copy of its own: the client looks for the page's address when it's loaded.
const { OnebaseClient } = (await import("../src/client/index.ts" + "?another-page")) as typeof import("../src/client/index");
if (before) Object.defineProperty(globalThis, "location", before);
else delete (globalThis as any).location;

type App = Awaited<ReturnType<typeof startApp>>;
let app: App;
let url: string;
const dirs: string[] = [];
let slow: Promise<void> | null = null;
const who = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
const start = async (opts: object = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), "onebase-first-"));
  dirs.push(dataDir);
  const { AuthError } = await import("../src/engine/auth");
  return startApp({
    schema: defineSchema({ notes: defineTable({ text: v.string() }) }),
    modules: {
      t: {
        me: query({ args: {}, handler: who }),
        notes: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n: any) => n.text) }),
        long: query({ args: {}, handler: async (ctx) => ({ who: await who(ctx), text: "x".repeat(6000) }) }),
        echo: query({ args: { n: v.number() }, handler: async (_ctx, { n }) => n }),
        slow: query({ args: {}, handler: async () => (await slow, "slow") }),
        broken: query({ args: {}, handler: async () => { throw new Error("no"); } }),
        secret: internalQuery({ args: {}, handler: async () => "secret" }),
        add: mutation({ args: { text: v.string() }, handler: async (ctx, { text }) => ctx.db.insert("notes", { text }) }),
      },
    },
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    dev: false,
    quiet: true,
    auth: {
      authenticate: async (token) => {
        if (token.startsWith("gone")) throw new AuthError("Auth token expired.", 401);
        return { subject: token, tokenIdentifier: `test|${token}` };
      },
    },
    ...opts,
  });
};
beforeAll(async () => {
  app = await start();
  url = `http://127.0.0.1:${app.server.port}`;
});
afterAll(async () => {
  await app.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  expect(ok()).toBe(true);
};

describe("POST /api/first", () => {
  const post = async (body: unknown, headers: Record<string, string> = {}, to = url) => {
    const res = await fetch(`${to}/api/first`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers });
    const text = await res.text();
    return { res, text, lines: res.ok ? text.trim().split("\n").map((l) => JSON.parse(l)) : [] };
  };
  const byId = (lines: any[]) => lines.slice(1).sort((a, b) => a.id - b.id);

  test("the messages the WebSocket sends, for the token's user", async () => {
    const subs = [{ id: 1, path: "t:me", args: {} }, { id: 2, path: "t:long", args: {} }, { id: 3, path: "t:echo", args: { n: 7 } }];
    const { res, lines } = await post({ token: "ann", subs });
    expect(res.headers.get("Content-Type")).toBe("application/x-ndjson");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(lines[0]).toEqual({ type: "auth", ok: true, identity: { subject: "ann" } });
    const ws = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
    const got: any[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ type: "auth", token: "ann" }));
    for (const sub of subs) ws.send(JSON.stringify({ type: "sub", delta: true, ...sub }));
    await until(() => got.length === 4);
    ws.close();
    expect(byId(lines)).toEqual(byId(got));
    expect((await post({ token: null, subs })).lines.find((l) => l.id === 1).value).toBeNull();
  });

  test("a token that's refused gets no results; what isn't a public query, or fails, gets no line", async () => {
    expect((await post({ token: "gone", subs: [{ id: 1, path: "t:notes", args: {} }] })).lines).toEqual([{ type: "auth", ok: false }]);
    const { lines } = await post({
      token: "ann",
      subs: [
        { id: 1, path: "t:secret", args: {} }, { id: 2, path: "t:add", args: { text: "no" } }, { id: 3, path: "t:nope", args: {} }, { id: 4, path: "t:broken", args: {} },
        { id: 5, path: "t:echo", args: { n: "7" } }, { id: 6, path: "t:echo" }, { id: "7", path: "t:me" }, { id: 8 }, null, 9, { id: 10, path: "t:me", args: {} },
      ],
    });
    expect(lines.slice(1)).toEqual([{ type: "update", id: 10, ok: true, value: "ann" }]);
    expect((await post({ token: null, subs: [{ id: 1, path: "t:notes", args: {} }] })).lines[1].value).toEqual([]); // nothing was added
  });

  test("bodies that aren't what it expects, are too long, or don't say how long", async () => {
    for (const body of ["{", "[]", "null", "{}", { subs: {} }, { subs: Array(101).fill({ id: 1, path: "t:me", args: {} }) }]) {
      const { res } = await post(body);
      expect([res.status, res.headers.get("Cache-Control")]).toEqual([400, "no-store"]);
    }
    expect((await post({ token: "x".repeat(70_000), subs: [] })).res.status).toBe(413);
    const chunked = await fetch(`${url}/api/first`, { method: "POST", body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"subs":[]}')), c.close()) }) });
    expect(chunked.status).toBe(413);
    expect((await fetch(`${url}/api/first`)).status).toBe(404);
  });

  test("--cors: other origins are refused, like on the WebSocket", async () => {
    const own = await start({ cors: ["https://ok.test"] });
    const at = `http://127.0.0.1:${own.server.port}`;
    try {
      const subs = [{ id: 1, path: "t:me", args: {} }];
      const ok = await post({ token: "ann", subs }, { Origin: "https://ok.test" }, at);
      expect([ok.res.status, ok.res.headers.get("Access-Control-Allow-Origin"), ok.lines.length]).toEqual([200, "https://ok.test", 2]);
      const no = await post({ token: "ann", subs }, { Origin: "https://no.test" }, at);
      expect([no.res.status, no.res.headers.get("Access-Control-Allow-Origin")]).toEqual([403, null]);
      expect(no.text).not.toContain("ann");
    } finally {
      await own.close();
    }
  });

  test("a rate limit counts them apart: the page's own calls and queries keep all of theirs", async () => {
    const own = await start({ rateLimit: { max: 3, windowMs: 600_000 } });
    const at = `http://127.0.0.1:${own.server.port}`;
    try {
      const subs = [1, 2, 3, 4].map((id) => ({ id, path: "t:me", args: {} }));
      expect((await post({ token: "ann", subs }, {}, at)).lines.length).toBe(3); // the request itself, then two queries
      expect((await post({ token: "ann", subs }, {}, at)).res.status).toBe(429);
      const call = async () => (await fetch(`${at}/api/query`, { method: "POST", body: JSON.stringify({ path: "t:me", args: {} }) })).status;
      expect([await call(), await call(), await call(), await call()]).toEqual([200, 200, 200, 429]);
    } finally {
      await own.close();
    }
  });
});

describe("the client", () => {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: globalThis.fetch };
  /** The waits of 150 and 20 ms, kept for the test to end. */
  let held: { fn: () => void; delay: number; cleared: boolean }[] = [];
  const waits = () => held.filter((t) => !t.cleared).map((t) => t.delay);
  const fire = () => held.filter((t) => !t.cleared).forEach((t) => ((t.cleared = true), t.fn()));
  const open: Client[] = [];
  beforeEach(() => {
    held = [];
    (globalThis as any).document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    globalThis.setTimeout = ((fn: () => void, delay = 0, ...rest: any[]) => {
      if (delay !== 150 && delay !== 20) return real.setTimeout(fn, delay, ...rest);
      const timer = { fn, delay, cleared: false };
      held.push(timer);
      return timer;
    }) as any;
    globalThis.clearTimeout = ((t: any) => (held.includes(t) ? void (t.cleared = true) : real.clearTimeout(t))) as any;
  });
  afterEach(() => {
    for (const c of open.splice(0)) c.close();
    Object.assign(globalThis, real);
    delete (globalThis as any).document;
    slow = null;
  });

  /** A page whose WebSocket opens, and whose HTTP answers arrive, when the test says so. */
  const page = (user: string | null, opts: object = {}, at = url) => {
    const sent: any[] = [];
    const requests: { body: any; res: Promise<Response>; pass: () => void; fail: () => void; signal: AbortSignal }[] = [];
    let openSocket!: () => void;
    const opened = new Promise<void>((r) => (openSocket = r));
    class Later {
      onopen: any; onmessage: any; onclose: any;
      ws: WebSocket | null = null;
      constructor(address: string) {
        void opened.then(() => {
          const ws = (this.ws = new WebSocket(address));
          ws.onopen = () => this.onopen?.();
          ws.onmessage = (e) => this.onmessage?.(e);
          ws.onclose = () => this.onclose?.();
        });
      }
      get readyState() {
        return this.ws?.readyState ?? 0;
      }
      send(text: string) {
        sent.push(JSON.parse(text));
        this.ws!.send(text);
      }
      close() {
        this.ws?.close();
      }
    }
    globalThis.fetch = (async (address: any, init: any) => {
      if (!String(address).endsWith("/api/first")) return real.fetch(address, init);
      const { signal, ...rest } = init;
      const res = real.fetch(address, rest);
      let pass!: () => void;
      let fail!: () => void;
      const go = new Promise<void>((ok, no) => ((pass = ok), (fail = () => no(new TypeError("Failed to fetch")))));
      requests.push({ body: JSON.parse(init.body), res, pass, fail, signal });
      await go;
      return res;
    }) as any;
    const storage: Record<string, string> = user ? { [`onebase:auth:${at}`]: user } : {};
    const client = new OnebaseClient(at, { authStorage: { getItem: (k) => storage[k] ?? null, setItem: (k, value) => void (storage[k] = value), removeItem: (k) => void delete storage[k] }, webSocketConstructor: Later as any, ...opts });
    open.push(client);
    const seen: any[] = [];
    const uses = (path: string, args: object = {}) => client.subscribe(path, args, (r) => seen.push(r.ok ? r.value : r.error.message));
    return { client, sent, requests, seen, uses, openSocket, subs: () => sent.filter((m) => m.type === "sub").map((m) => m.path) };
  };
  const answered = async (p: ReturnType<typeof page>, i: number) => (await p.requests[i]!.res, p.requests[i]!.pass());

  test("signed in and results there before the WebSocket is; it then takes over without showing them again", async () => {
    const p = page("ann");
    p.uses("t:me");
    await until(() => p.requests.length === 2); // who is asking, at once, and the query
    await answered(p, 0);
    await until(() => p.client.authState.isAuthenticated);
    expect(p.requests.map((r) => r.body.subs.length)).toEqual([0, 1]);
    p.uses("t:long");
    await until(() => p.requests.length === 3);
    await answered(p, 1);
    await answered(p, 2);
    await until(() => p.seen.length === 2);
    expect(p.seen).toEqual(["ann", { who: "ann", text: "x".repeat(6000) }]);
    expect(p.sent).toEqual([]);
    p.openSocket();
    await until(() => p.subs().length === 2);
    expect(p.sent[0]).toEqual({ type: "auth", token: "ann" });
    expect(typeof p.sent.find((m) => m.path === "t:long").have).toBe("string"); // it needn't be sent again
    await app.runtime.runMutation("t:add", { text: "live" }, { identity: null, source: "client" } as any);
    p.uses("t:notes");
    await until(() => p.seen.some((s) => Array.isArray(s)));
    expect(p.requests.length).toBe(3);
    expect(p.seen[1]).toBe(p.client.localQueryResult("t:long", {})!.ok ? (p.client.localQueryResult("t:long", {}) as any).value : null);
  });

  test("the WebSocket is first: a query waits for its answer, and is subscribed to only after it", async () => {
    const p = page(null);
    p.uses("t:me");
    p.uses("t:echo", { n: 1 });
    await until(() => p.requests.length === 1);
    p.openSocket();
    await until(() => p.client.connectionState === "open");
    p.uses("t:echo", { n: 2 }); // a new one goes over the WebSocket
    await until(() => p.seen.length === 1);
    expect(p.subs()).toEqual(["t:echo"]);
    expect(waits()).toEqual([150]);
    await answered(p, 0);
    await until(() => p.subs().length === 3);
    expect(p.seen.slice(0, 3).sort()).toEqual([1, 2, null].sort());
    expect(waits()).toEqual([]);
    expect(p.requests.length).toBe(1);
  });

  test("an answer that doesn't come: over the WebSocket after a moment, and the late one is dropped", async () => {
    const p = page(null);
    p.uses("t:notes");
    await until(() => p.requests.length === 1);
    await p.requests[0]!.res; // read by the server before the next note
    p.openSocket();
    await until(() => p.client.connectionState === "open");
    expect(p.subs()).toEqual([]);
    const text = `newer ${Math.random()}`;
    await app.runtime.runMutation("t:add", { text }, { identity: null, source: "client" } as any);
    fire();
    await until(() => p.seen.length === 1);
    expect(p.requests[0]!.signal.aborted).toBe(true);
    p.requests[0]!.pass();
    await Bun.sleep(30);
    expect(p.seen.length).toBe(1);
    expect(p.seen[0]).toContain(text);
  });

  test("a slow query in an answer that has begun waits a shorter time, and the others none", async () => {
    let done!: () => void;
    slow = new Promise((r) => (done = r));
    const p = page(null);
    p.uses("t:echo", { n: 1 });
    p.uses("t:slow");
    await until(() => p.requests.length === 1);
    p.openSocket();
    await until(() => p.client.connectionState === "open");
    await answered(p, 0);
    await until(() => p.subs().length === 1);
    expect(p.seen).toEqual([1]);
    expect(waits()).toEqual([20]);
    fire();
    expect(p.subs()).toEqual(["t:echo", "t:slow"]);
    done();
    await until(() => p.seen.includes("slow"));
    expect(p.seen.filter((s) => s === "slow").length).toBe(1);
  });

  test("signing out, or another user, while the answer is on its way: it's dropped", async () => {
    for (const change of ["out", "bob", "signOut", "close", "drop"] as const) {
      for (const opened of [false, true]) {
        const p = page("ann");
        p.uses("t:me");
        await until(() => p.requests.length === 2);
        if (opened) {
          p.openSocket();
          await until(() => p.client.connectionState === "open");
        }
        if (change === "out") p.client.clearAuth();
        if (change === "bob") p.client.setAuth("bob");
        if (change === "signOut") void p.client.signOut();
        if (change === "close") p.client.close();
        if (change === "drop") (p.client as any).ws.onclose();
        p.seen.length = 0;
        await answered(p, 0);
        await answered(p, 1);
        await Bun.sleep(20);
        expect(p.requests.every((r) => r.signal.aborted)).toBe(true);
        if (!opened && change !== "drop") {
          expect(p.seen).toEqual([]);
          expect(p.client.authState.isAuthenticated).toBe(false);
        }
        p.openSocket();
        if (change !== "close" && change !== "drop") {
          await until(() => p.seen.length > 0 && p.client.authState.isAuthenticated === (change === "bob"));
          await until(() => p.seen.at(-1) === (change === "bob" ? "bob" : null));
          expect(p.seen.includes("ann") && !opened).toBe(false);
        }
        p.client.close();
        expect(waits()).toEqual([]);
      }
    }
  });

  test("a session that has ended: nothing over HTTP, signed out by the WebSocket", async () => {
    const p = page("gone");
    p.uses("t:me");
    await until(() => p.requests.length === 2);
    await answered(p, 0);
    await until(() => p.requests[1]!.signal.aborted);
    expect(p.client.authState).toMatchObject({ isLoading: true, isAuthenticated: false });
    p.openSocket();
    await until(() => p.seen.length === 1 && !p.client.authState.isLoading);
    expect([p.seen[0], p.client.authState.isAuthenticated]).toEqual([null, false]);
  });

  test("an older server, no answer at all, or something else that answers: as without it", async () => {
    const answers: (() => Response)[] = [
      () => Response.json({ status: "error" }, { status: 404 }),
      () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
      () => new Response("{oops\n", { headers: { "Content-Type": "application/x-ndjson" } }),
      () => new Response(null, { status: 503 }),
      () => { throw new TypeError("Failed to fetch"); },
      () => new Response("", { headers: { "Content-Type": "application/x-ndjson" } }),
      () => new Response('{"type":"auth","ok":true,"identity":null}\n{"type":"upd', { headers: { "Content-Type": "application/x-ndjson" } }),
    ];
    for (const answer of answers) {
      for (const opened of [false, true]) {
        const p = page(null);
        let go!: () => void;
        const wait = new Promise<void>((r) => (go = r));
        let asked = 0;
        globalThis.fetch = (async () => (asked++, await wait, answer())) as any;
        p.uses("t:me");
        await until(() => asked === 1);
        if (opened) {
          p.openSocket();
          await until(() => p.client.connectionState === "open");
        }
        go();
        await Bun.sleep(5);
        p.openSocket();
        await until(() => p.seen.length === 1);
        expect(p.seen).toEqual([null]);
        p.client.close();
      }
    }
  });

  test("a query the page stopped using, and one that fails", async () => {
    const p = page(null);
    p.uses("t:me")();
    p.uses("t:broken");
    const stop = p.uses("t:echo", { n: 3 });
    await until(() => p.requests.length === 1);
    expect(p.requests[0]!.body.subs.map((s: any) => s.path)).toEqual(["t:broken", "t:echo"]);
    p.openSocket();
    await until(() => p.client.connectionState === "open");
    stop();
    await answered(p, 0);
    await until(() => p.seen.length === 1);
    expect(p.subs()).toEqual(["t:broken"]);
    expect(p.sent.some((m) => m.type === "unsub")).toBe(false);
  });

  test("not used with offline support, another provider's token, outside a browser, or when turned off", async () => {
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const offline = page("ann", { offline: { storage } });
    const off = page("ann", { firstOverHttp: false });
    delete (globalThis as any).document;
    const outside = page("ann");
    (globalThis as any).document = new EventTarget();
    const external = page(null);
    let asked = 0;
    external.client.setAuth(() => (asked++, "ann"));
    for (const p of [offline, off, outside, external]) {
      p.uses("t:me");
      await Bun.sleep(10);
      expect(p.requests).toEqual([]);
      p.openSocket();
      await until(() => p.seen.length === 1);
      expect(p.seen).toEqual(["ann"]);
    }
    expect(asked).toBe(1);
  });

  test("bounded: requests, and queries in one", async () => {
    const p = page(null);
    for (let n = 0; n < 150; n++) p.uses("t:echo", { n });
    await until(() => p.requests.length === 1);
    expect(p.requests[0]!.body.subs.length).toBe(100);
    for (let k = 0; k < 6; k++) {
      p.uses("t:echo", { n: 1000 + k });
      await Bun.sleep(3);
    }
    expect(p.requests.length).toBe(4);
    p.openSocket();
    for (const i of [0, 1, 2, 3]) await answered(p, i);
    await until(() => p.seen.length === 156 && p.subs().length === 156);
    await Bun.sleep(50);
    expect(p.seen.length).toBe(156); // what the WebSocket brings is the same: nothing is shown twice
  });

  test("the first connection only: a reconnect asks for nothing over HTTP", async () => {
    const p = page(null);
    p.uses("t:me");
    await until(() => p.requests.length === 1);
    p.openSocket();
    await answered(p, 0);
    await until(() => p.subs().length === 1);
    (p.client as any).ws.close();
    await until(() => p.subs().length === 2);
    expect(p.requests.length).toBe(1);
  });
});

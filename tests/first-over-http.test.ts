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
let ran = 0;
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
        clock: query({ args: {}, handler: async () => (ran++, Date.now()) }),
        costly: query({ args: { n: v.number() }, handler: async () => (ran++, await slow, 1) }),
        large: query({ args: { n: v.number() }, handler: async () => (ran++, "x".repeat(1_000_000)) }),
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
    expect(got[0]).toEqual({ ...lines[0], first: true }); // which tells the next page that it may ask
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

  test("turned off: neither there nor announced", async () => {
    const own = await start({ firstMs: 0 });
    const ws = new WebSocket(`ws://127.0.0.1:${own.server.port}/api/sync`);
    try {
      const answer = new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)))));
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: null }));
      expect((await post({ token: null, subs: [] }, {}, `http://127.0.0.1:${own.server.port}`)).res.status).toBe(404);
      expect(await answer).toEqual({ type: "auth", ok: true, identity: null });
    } finally {
      ws.close();
      await own.close();
    }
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

  /** A WebSocket that says who it is, if anyone, and subscribes; what it's answered. */
  const socket = async (at: string, token: string | null, subs: { id: number; path: string; args: object }[]) => {
    const ws = new WebSocket(`${at.replace("http", "ws")}/api/sync`);
    const got: any[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ type: "auth", token }));
    for (const sub of subs) ws.send(JSON.stringify({ type: "sub", ...sub }));
    await until(() => got.length === subs.length + 1);
    ws.close();
    return got.filter((m) => m.ok).length;
  };
  const limitedApp = async (max: number, test: (at: string, left: () => Promise<number>) => Promise<void>, opts: object = {}) => {
    const own = await start({ rateLimit: { max, windowMs: 600_000_000 }, ...opts });
    const at = `http://127.0.0.1:${own.server.port}`;
    /** Uses up what's left of the limit. */
    const left = async () => {
      for (let n = 0; ; n++) if ((await fetch(`${at}/api/query`, { method: "POST", body: JSON.stringify({ path: "t:me", args: {} }) })).status === 429) return n;
    };
    try {
      await test(at, left);
    } finally {
      await own.close();
    }
  };
  const echoes = (...ns: number[]) => ns.map((n) => ({ id: n, path: "t:echo", args: { n } }));

  test("a rate limit counts a query once, here and on the WebSocket together", async () => {
    await limitedApp(20, async (at, left) => {
      // A page: who is asking, then its queries in two requests, then all of it on the WebSocket.
      expect((await post({ token: "ann", subs: [] }, {}, at)).lines.length).toBe(1);
      expect((await post({ token: "ann", subs: echoes(1, 2, 3) }, {}, at)).lines.length).toBe(4);
      expect((await post({ token: "ann", subs: echoes(4) }, {}, at)).lines.length).toBe(2);
      expect(await socket(at, "ann", echoes(1, 2, 3, 4))).toBe(5);
      expect(await left()).toBe(20 - 1 - 4); // as if only the WebSocket had asked
    });
    await limitedApp(20, async (at, left) => {
      expect((await post({ token: null, subs: echoes(1, 2) }, {}, at)).lines.length).toBe(3);
      expect(await socket(at, null, echoes(1, 2))).toBe(3);
      expect(await left()).toBe(18);
    });
  });

  test("a rate limit: only the same query of the same user is free, and only once", async () => {
    await limitedApp(20, async (at, left) => {
      await post({ token: "ann", subs: echoes(1) }, {}, at); // 2
      expect(await socket(at, "bob", echoes(1))).toBe(2); // 2
      expect(await socket(at, "ann", echoes(2))).toBe(2); // 1
      expect(await socket(at, "ann", echoes(1))).toBe(2); // 1
      expect(await socket(at, "ann", echoes(1))).toBe(2); // 2
      expect(await left()).toBe(12);
    });
  });

  test("a rate limit that's used up: no lines, and the page's own calls count as always", async () => {
    await limitedApp(3, async (at) => {
      expect((await post({ token: "ann", subs: echoes(1, 2, 3, 4) }, {}, at)).lines.length).toBe(3);
      expect(await socket(at, "ann", echoes(1, 2, 3, 4))).toBe(3); // the same two, and who is asking
      expect((await post({ token: "bob", subs: [] }, {}, at)).res.status).toBe(429);
      expect((await post({ token: null, subs: echoes(9) }, {}, at)).lines.length).toBe(1);
    });
  });

  test("a rate limit: what would run twice, or fails, is counted as if it hadn't been asked for here", async () => {
    await limitedApp(20, async (at, left) => {
      const subs = [{ id: 1, path: "t:broken", args: {} }];
      expect((await post({ token: null, subs }, {}, at)).lines.length).toBe(1);
      expect(await socket(at, null, subs)).toBe(1);
      expect(await left()).toBe(18); // two runs, both counted
    });
    await limitedApp(20, async (at, left) => {
      ran = 0;
      const subs = [{ id: 1, path: "t:clock", args: {} }];
      await post({ token: null, subs }, {}, at); // now it's known to read the clock
      for (let i = 0; i < 5; i++) expect((await post({ token: null, subs }, {}, at)).lines.length).toBe(1);
      expect(ran).toBe(1);
      expect(await left()).toBe(19);
    });
  });

  test("a costly request: a few queries at a time, and none after the client has left", async () => {
    let done!: () => void;
    slow = new Promise((r) => (done = r));
    ran = 0;
    const gone = new AbortController();
    const res = await fetch(`${url}/api/first`, { method: "POST", signal: gone.signal, body: JSON.stringify({ token: null, subs: Array.from({ length: 100 }, (_, id) => ({ id, path: "t:costly", args: { n: id } })) }) });
    await res.body!.getReader().read();
    await until(() => ran > 0);
    gone.abort();
    await Bun.sleep(50);
    done();
    await Bun.sleep(100);
    expect(ran).toBeLessThanOrEqual(8);
    slow = null;
  });

  test("a client that never takes its answer: the server stops, and lets go after a while", async () => {
    const own = await start({ firstMs: 700 });
    ran = 0;
    let bytes = 0;
    const body = JSON.stringify({ token: null, subs: Array.from({ length: 100 }, (_, id) => ({ id, path: "t:large", args: { n: id } })) });
    let closed = false;
    const open = (data: string) =>
      Bun.connect({ hostname: "127.0.0.1", port: own.server.port!, socket: { open: (s) => void (s.write(data), s.pause()), data: (_s, d) => void (bytes += d.length), close: () => void (closed = true), error() {} } });
    try {
      const s = await open(`POST /api/first HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      await until(() => ran > 0);
      await Bun.sleep(300);
      const soFar = ran; // 1 MB each: what fits in the network's buffers, and a few more
      expect(soFar).toBeLessThan(40);
      await Bun.sleep(1000);
      expect(ran).toBe(soFar);
      s.resume();
      await Bun.sleep(200);
      expect(ran).toBe(soFar);
      expect(bytes).toBeLessThan(soFar * 1_100_000);
      s.end();
    } finally {
      await own.close();
    }
  });

  test("many at once from one address: refused past 20, also while bodies are only trickling in, and given back", async () => {
    const own = await start({ firstMs: 600 });
    const at = `http://127.0.0.1:${own.server.port}`;
    const answers: string[] = [];
    const sockets = [];
    try {
      for (let i = 0; i < 25; i++) {
        sockets.push(await Bun.connect({ hostname: "127.0.0.1", port: own.server.port!, socket: { open: (s) => void s.write("POST /api/first HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\n{"), data: (_s, d) => void answers.push(String(d).split("\r\n")[0]!), error() {} } }));
      }
      await until(() => answers.length === 5);
      expect(answers.every((a) => a.includes(" 503 "))).toBe(true);
      expect((await post({ token: null, subs: [] }, {}, at)).res.status).toBe(503);
      await until(() => answers.length === 25);
      expect(answers.filter((a) => a.includes(" 408 ")).length).toBe(20);
      expect((await post({ token: null, subs: echoes(1) }, {}, at)).lines.length).toBe(2);
    } finally {
      for (const s of sockets) s.end();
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
  const page = (user: string | null, opts: object = {}, at = url, kept: Record<string, string> = {}) => {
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
    const storage: Record<string, string> = { [`onebase:first:${at}`]: "0", ...(user && { [`onebase:auth:${at}`]: user }), ...kept };
    const client = new OnebaseClient(at, { authStorage: { getItem: (k) => storage[k] ?? null, setItem: (k, value) => void (storage[k] = value), removeItem: (k) => void delete storage[k] }, webSocketConstructor: Later as any, ...opts });
    open.push(client);
    const seen: any[] = [];
    const uses = (path: string, args: object = {}) => client.subscribe(path, args, (r) => seen.push(r.ok ? r.value : r.error.message));
    return { client, sent, requests, seen, uses, openSocket, may: () => storage[`onebase:first:${at}`], subs: () => sent.filter((m) => m.type === "sub").map((m) => m.path) };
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

  test("only a server that has said so is asked; one that no longer says so isn't again", async () => {
    const none = { getItem: () => null, setItem() {}, removeItem() {} };
    const p = page(null, { authStorage: none });
    p.uses("t:me");
    p.openSocket();
    await until(() => p.seen.length === 1);
    expect([p.requests.length, p.sent[0]]).toEqual([0, { type: "auth", token: null }]); // its answer says it
    const kept: Record<string, string> = {};
    const storage = { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, value: string) => void (kept[k] = value), removeItem: (k: string) => void delete kept[k] };
    for (const [says, asks] of [[false, 0], [true, 0], [true, 1], [false, 1], [false, 0]] as const) {
      const p = page(null, { authStorage: storage });
      p.uses("t:me");
      await Bun.sleep(5);
      expect(p.requests.length).toBe(asks);
      p.openSocket();
      await until(() => p.client.connectionState === "open");
      (p.client as any).onAuthAnswer({ ok: true, identity: null, ...(says && { first: true }) });
      expect(Object.values(kept)).toEqual(says ? ["0"] : []);
      p.client.close();
    }
    // Paused, as after a 404: a signed-out page finds out too.
    kept[`onebase:first:${url}`] = String(Date.now() + 1000);
    const paused = page(null, { authStorage: storage });
    paused.openSocket();
    await until(() => paused.sent.length === 1);
    expect(paused.sent).toEqual([{ type: "auth", token: null }]);
    (paused.client as any).onAuthAnswer({ ok: true, identity: null });
    expect(kept).toEqual({});
  });

  test("where it doesn't work, the pages of the next ten minutes do without", async () => {
    for (const [answer, pauses] of [
      [() => new Response(null, { status: 404 }), true],
      [() => new Response("<html>"), true],
      [() => new Response(null, { status: 429 }), false],
      [() => new Response(null, { status: 503 }), false],
      [() => new Promise<Response>(() => {}), true], // none while the WebSocket was opened, and a moment more
    ] as const) {
      const p = page(null);
      let asked = 0;
      globalThis.fetch = (async () => (asked++, answer())) as any;
      p.uses("t:me");
      await until(() => asked === 1);
      p.openSocket();
      await until(() => p.client.connectionState === "open");
      await Bun.sleep(5);
      fire();
      await until(() => p.seen.length === 1);
      const until10 = Number(p.may()) - Date.now();
      expect(pauses ? until10 > 590_000 && until10 <= 600_000 : p.may() === "0").toBe(true);
      const next = page(null, {}, url, { [`onebase:first:${url}`]: p.may()! });
      next.uses("t:me");
      await Bun.sleep(5);
      expect(next.requests.length).toBe(pauses ? 0 : 1);
      p.client.close();
      next.client.close();
    }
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

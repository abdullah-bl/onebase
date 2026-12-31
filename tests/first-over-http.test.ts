// The first results of a page, over HTTP while its WebSocket is being opened.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import type { OnebaseClient as Client } from "../src/client/index";
import { defineSchema, defineTable } from "../src/schema";
import { mutation, query } from "../src/server";
import { v } from "../src/values";

const before = Object.getOwnPropertyDescriptor(globalThis, "location");
const place = { href: "http://app.test/", origin: "http://app.test" };
Object.defineProperty(globalThis, "location", { value: place, configurable: true, writable: true });
// A copy of its own: the client looks for the page's address when it's loaded.
const { OnebaseClient } = (await import("../src/client/index.ts" + "?another-page")) as typeof import("../src/client/index");
if (before) Object.defineProperty(globalThis, "location", before);
else delete (globalThis as any).location;

let app: Awaited<ReturnType<typeof startApp>>;
let url: string;
let dataDir: string;
const who = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-first-"));
  const { AuthError } = await import("../src/engine/auth");
  app = await startApp({
    schema: defineSchema({ notes: defineTable({ text: v.string() }) }),
    modules: {
      t: {
        me: query({ args: {}, handler: who }),
        notes: query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((n: any) => n.text) }),
        long: query({ args: {}, handler: async (ctx) => ({ who: await who(ctx), text: "x".repeat(6000) }) }),
        echo: query({ args: { n: v.number() }, handler: async (_ctx, { n }) => n }),
        broken: query({ args: {}, handler: async () => { throw new Error("no"); } }),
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
  });
  url = `http://127.0.0.1:${app.server.port}`;
  place.origin = url;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  expect(ok()).toBe(true);
};

const open: Client[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).document = Object.assign(new EventTarget(), { visibilityState: "visible" });
});
afterEach(() => {
  for (const c of open.splice(0)) c.close();
  globalThis.fetch = realFetch;
  delete (globalThis as any).document;
  place.origin = url;
});

/** A page whose WebSocket opens, and whose HTTP answers arrive, when the test says so. */
const page = (user: string | null, opts: object = {}, at = url) => {
  const sent: any[] = [];
  const got: any[] = [];
  const requests: { path: string; token: string | null; res: Promise<Response>; pass: () => void; signal: AbortSignal }[] = [];
  let openSocket!: () => void;
  const opened = new Promise<void>((r) => (openSocket = r));
  let hear!: () => void;
  const heard = new Promise<void>((r) => (hear = r));
  class Later {
    onopen: any; onmessage: any; onclose: any;
    ws: WebSocket | null = null;
    constructor(address: string) {
      void opened.then(() => {
        const ws = (this.ws = new WebSocket(address));
        ws.onopen = () => this.onopen?.();
        ws.onmessage = async (e) => {
          got.push(JSON.parse(String(e.data)));
          if (JSON.parse(String(e.data)).type !== "auth") await heard;
          this.onmessage?.(e);
        };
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
    if (!String(address).endsWith("/api/query")) return realFetch(address, init);
    const { signal, ...rest } = init;
    const res = realFetch(address, rest);
    let pass!: () => void;
    const go = new Promise<void>((r) => (pass = r));
    requests.push({ path: JSON.parse(init.body).path, token: init.headers.Authorization ?? null, res, pass, signal });
    await go;
    return res;
  }) as any;
  const storage: Record<string, string> = user ? { [`onebase:auth:${at}`]: user } : {};
  const client = new OnebaseClient(at, { authStorage: { getItem: (k) => storage[k] ?? null, setItem: (k, value) => void (storage[k] = value), removeItem: (k) => void delete storage[k] }, webSocketConstructor: Later as any, ...opts });
  open.push(client);
  const seen: any[] = [];
  const uses = (path: string, args: object = {}) => client.subscribe(path, args, (r) => seen.push(r.ok ? r.value : r.error.message));
  // hear() lets what the WebSocket brings through: all but auth answers wait for it.
  return { client, sent, got, requests, seen, uses, openSocket, hear, subs: () => sent.filter((m) => m.type === "sub").map((m) => m.path) };
};
const answered = async (p: ReturnType<typeof page>, i: number) => (await p.requests[i]!.res, p.requests[i]!.pass());

test("signed in and results there before the WebSocket is; it asks for all of them, and nothing is shown twice", async () => {
  const p = page("ann");
  p.uses("t:me");
  p.uses("t:long");
  await until(() => p.requests.length === 2);
  expect(p.requests.map((r) => [r.path, r.token])).toEqual([["t:me", "Bearer ann"], ["t:long", "Bearer ann"]]);
  expect(p.client.authState.isAuthenticated).toBe(false);
  await answered(p, 0);
  await until(() => p.seen.length === 1);
  expect([p.client.authState.isAuthenticated, p.client.authState.isLoading]).toEqual([true, false]);
  await answered(p, 1);
  await until(() => p.seen.length === 2);
  expect(p.seen).toEqual(["ann", { who: "ann", text: "x".repeat(6000) }]);
  expect(p.sent).toEqual([]);
  p.openSocket();
  p.hear();
  await until(() => p.got.length === 3);
  expect(p.sent[0]).toEqual({ type: "auth", token: "ann" });
  expect(p.subs()).toEqual(["t:me", "t:long"]);
  p.uses("t:notes");
  await until(() => p.seen.length === 3);
  await app.runtime.runMutation("t:add", { text: "live" }, { identity: null, source: "client" } as any);
  await until(() => p.seen.length === 4);
  expect(p.seen[3]).toContain("live");
  expect(p.requests.length).toBe(2);
});

test("the WebSocket never waits for HTTP, and its first result ends it: an older answer isn't shown", async () => {
  const p = page(null);
  p.uses("t:notes");
  await until(() => p.requests.length === 1);
  await p.requests[0]!.res; // read by the server before the next note
  const text = `newer ${Math.random()}`;
  await app.runtime.runMutation("t:add", { text }, { identity: null, source: "client" } as any);
  p.openSocket();
  p.hear();
  await until(() => p.seen.length === 1);
  expect(p.requests[0]!.signal.aborted).toBe(true);
  p.requests[0]!.pass();
  await Bun.sleep(30);
  expect(p.seen.length).toBe(1);
  expect(p.seen[0]).toContain(text);
});

test("an answer between the WebSocket's opening and its first result is shown, then the newer one", async () => {
  const p = page("ann");
  p.uses("t:notes");
  await until(() => p.requests.length === 1);
  await p.requests[0]!.res;
  const text = `newer ${Math.random()}`;
  await app.runtime.runMutation("t:add", { text }, { identity: null, source: "client" } as any);
  p.openSocket();
  await until(() => p.got.length === 2);
  p.requests[0]!.pass();
  await until(() => p.seen.length === 1);
  expect(p.seen[0]).not.toContain(text);
  p.hear();
  await until(() => p.seen.length === 2);
  expect(p.seen[1]).toContain(text);
});

test("signing out, another user, closing or a lost connection while an answer is on its way: it's dropped", async () => {
  for (const change of ["out", "bob", "signOut", "close", "drop"] as const) {
    for (const opened of [false, true]) {
      const p = page("ann");
      p.uses("t:me");
      await until(() => p.requests.length === 1);
      if (opened) {
        p.openSocket();
        await until(() => p.got.length === 2);
      }
      if (change === "out") p.client.clearAuth();
      if (change === "bob") p.client.setAuth("bob");
      if (change === "signOut") void p.client.signOut();
      if (change === "close") p.client.close();
      if (change === "drop") (p.client as any).ws.onclose();
      await answered(p, 0);
      await Bun.sleep(20);
      expect(p.requests[0]!.signal.aborted).toBe(true);
      expect(p.seen).toEqual([]);
      if (!opened) expect(p.client.authState.isAuthenticated).toBe(false);
      p.client.close();
    }
  }
});

test("a session that has ended: nothing over HTTP, signed out by the WebSocket", async () => {
  const p = page("gone");
  p.uses("t:me");
  await until(() => p.requests.length === 1);
  await answered(p, 0);
  await Bun.sleep(20);
  expect(p.client.authState).toMatchObject({ isLoading: true, isAuthenticated: false });
  p.openSocket();
  p.hear();
  await until(() => p.seen.length === 1 && !p.client.authState.isLoading);
  expect([p.seen[0], p.client.authState.isAuthenticated]).toEqual([null, false]);
});

test("errors, no answer, or something else that answers: as without it", async () => {
  const answers: (() => Response | Promise<Response>)[] = [
    () => Response.json({ status: "error" }, { status: 429 }),
    () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    () => Response.json(null),
    () => new Response(null, { status: 502 }),
    () => { throw new TypeError("Failed to fetch"); },
    () => new Promise<Response>(() => {}),
  ];
  for (const answer of answers) {
    const p = page(null);
    let asked = 0;
    globalThis.fetch = (async () => (asked++, answer())) as any;
    p.uses("t:me");
    p.uses("t:broken");
    await until(() => asked === 2);
    p.openSocket();
    p.hear();
    await until(() => p.seen.length === 2);
    expect(p.seen[0]).toBeNull();
    expect(typeof p.seen[1]).toBe("string");
    p.client.close();
  }
});

test("at most six, only before the connection is open, and none that the page left", async () => {
  const p = page(null);
  p.uses("t:me")();
  for (let n = 0; n < 9; n++) p.uses("t:echo", { n });
  await until(() => p.requests.length === 6);
  expect(p.requests.some((r) => r.path === "t:me")).toBe(false);
  p.openSocket();
  p.hear();
  await until(() => p.seen.length === 9);
  p.uses("t:echo", { n: 10 });
  await until(() => p.seen.length === 10);
  expect([p.requests.length, p.subs().length]).toEqual([6, 10]);
  (p.client as any).ws.close();
  await until(() => p.subs().length === 20);
  expect(p.requests.length).toBe(6);
});

test("what the page used the last time is asked for at once, with nothing used yet", async () => {
  const p = page("ann");
  const early = (p.client as any).listen("t:me", {}, () => {});
  await until(() => p.requests.length === 1);
  await answered(p, 0);
  await until(() => p.client.authState.isAuthenticated);
  p.uses("t:me");
  await until(() => p.seen.length === 1);
  expect(p.seen).toEqual(["ann"]);
  early();
});

test("not used on another address, with offline support, another provider's token, outside a browser, or when turned off", async () => {
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const offline = page("ann", { offline: { storage } });
  const off = page("ann", { firstOverHttp: false });
  delete (globalThis as any).document;
  const outside = page("ann");
  (globalThis as any).document = new EventTarget();
  place.origin = "http://elsewhere.test";
  const elsewhere = page("ann");
  place.origin = url;
  const external = page(null);
  external.client.setAuth(() => "ann");
  for (const p of [offline, off, outside, elsewhere, external]) {
    p.uses("t:me");
    await Bun.sleep(10);
    expect(p.requests).toEqual([]);
    p.openSocket();
    p.hear();
    await until(() => p.seen.length === 1);
    expect(p.seen).toEqual(["ann"]);
  }
});

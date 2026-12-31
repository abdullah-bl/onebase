// The queries a page used when it opened are asked for together with the sign-in the next time.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import type { OnebaseClient as Client } from "../src/client/index";
import { defineSchema, defineTable } from "../src/schema";
import { query } from "../src/server";
import { v } from "../src/values";

const page = { href: "http://app.test/", origin: "http://app.test" };
const before = Object.getOwnPropertyDescriptor(globalThis, "location");
Object.defineProperty(globalThis, "location", { value: page, configurable: true, writable: true });
// A copy of its own: the client looks for the page's address when it's loaded.
const { OnebaseClient } = (await import("../src/client/index.ts" + "?a-page")) as typeof import("../src/client/index");
if (before) Object.defineProperty(globalThis, "location", before);
else delete (globalThis as any).location;

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let url: string;
const who = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
let n = 0;
/** Another token every time, like a provider's. */
const jwt = (sub: string) => `h.${b64({ iss: "test", sub, n: n++ })}.s`;
let refuse = false;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-remember-"));
  const { AuthError } = await import("../src/engine/auth");
  const q = (name: string, args: any = {}) =>
    query({ args, handler: async (ctx, a: any) => ({ name, who: await who(ctx), ...a }) });
  app = await startApp({
    schema: defineSchema({ notes: defineTable({ by: v.string() }) }),
    modules: {
      t: {
        me: q("me"),
        list: q("list", { of: v.any() }),
        item: q("item", { id: v.any() }),
        find: q("find", { search: v.optional(v.any()), at: v.optional(v.any()), apiToken: v.optional(v.any()), filter: v.optional(v.any()) }),
        broken: query({ args: {}, handler: async () => { throw new Error("no"); } }),
      },
    },
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    dev: false,
    quiet: true,
    auth: {
      authenticate: async (token) => {
        if (refuse) throw new AuthError("Auth token expired.", 401);
        const { sub } = token.startsWith("h.") ? JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) : { sub: token };
        return { subject: sub, tokenIdentifier: `test|${sub}` };
      },
    },
  });
  url = `http://127.0.0.1:${app.server.port}`;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// The timers of 3 and 10 seconds are kept for the test to run.
const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
let held: { fn: () => void; delay: number; cleared: boolean }[] = [];
const fire = (delay: number) => {
  const due = held.filter((t) => !t.cleared && t.delay === delay);
  for (const t of due) (t.cleared = true), t.fn();
  return due.length;
};
let store: Map<string, string>;
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, value: string) => void store.set(k, value), removeItem: (k: string) => void store.delete(k) };
const open: Client[] = [];
beforeEach(() => {
  held = [];
  store = new Map();
  page.href = "http://app.test/";
  (globalThis as any).document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.setTimeout = ((fn: () => void, delay = 0, ...rest: any[]) => {
    if (delay !== 3000 && delay !== 10_000) return real.setTimeout(fn, delay, ...rest);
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
  refuse = false;
});
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  expect(ok()).toBe(true);
};

type Use = [path: string, args?: object];
/** Opens the page as `user`. `sent` has every message, `uses(…)` subscribes like the page's components do. */
const visit = (user: string | null, opts: object = {}) => {
  const sent: any[] = [];
  class WS extends WebSocket {
    override send(data: any) {
      sent.push(JSON.parse(data));
      super.send(data);
    }
  }
  const client = new OnebaseClient(url, { authStorage: storage, webSocketConstructor: WS as any, ...opts });
  open.push(client);
  if (user) client.setAuth(() => jwt(user));
  const seen: any[] = [];
  const uses = async (...queries: Use[]) => {
    const stops = queries.map(([path, args]) => client.subscribe(path, args ?? {}, (r) => seen.push(r.ok ? r.value : r.error)));
    await until(() => queries.every(([path, args]) => client.localQueryResult(path, args ?? {})));
    return stops;
  };
  const subs = () => sent.filter((m) => m.type === "sub").map((m) => [m.path, m.args]);
  /** What was asked for before anything was used. */
  const asked = async () => (await until(() => client.connectionState === "open"), subs());
  return { client, sent, seen, uses, subs, asked };
};
/** Opens the page, uses these, and leaves once it has learned them. */
const learn = async (user: string | null, ...queries: Use[]) => {
  const v = visit(user);
  await v.uses(...queries);
  expect(fire(3000)).toBe(1);
  v.client.close();
};
const kept = () => [...store.entries()].filter(([k]) => k.startsWith("onebase:pages:")).map(([, value]) => value).join();
const id = "abcdefghjkmnpqrstv12";

test("the next visit asks for all of them behind the token, and each is an ordinary live query", async () => {
  await learn("ann", ["t:me"], ["t:list", { of: 7 }], ["t:item", { id }]);
  const v = visit("ann");
  expect(await v.asked()).toEqual([["t:me", {}], ["t:list", { of: 7 }], ["t:item", { id }]]);
  expect(v.sent[0].type).toBe("auth");
  await v.uses(["t:me"], ["t:list", { of: 7 }]);
  expect(v.subs().length).toBe(3); // nothing twice
  expect(v.seen.map((s) => [s.name, s.who])).toEqual([["me", "ann"], ["list", "ann"]]);
  // The one nothing used ends, the others stay.
  expect(fire(10_000)).toBe(1);
  expect(v.sent.filter((m) => m.type === "unsub").length).toBe(1);
  expect(v.client.localQueryResult("t:me", {})).toBeTruthy();
  expect(v.client.localQueryResult("t:item", { id })).toBeNull();
  // It isn't remembered any longer.
  fire(3000);
  v.client.close();
  expect(await visit("ann").asked()).toEqual([["t:me", {}], ["t:list", { of: 7 }]]);
});

test("they're there before the connection is, and learning waits for it", async () => {
  await learn("ann", ["t:me"]);
  await learn(null, ["t:list", { of: 639 }]);
  store.set(`onebase:auth:${url}`, "ob_s_session");
  const v = visit(null);
  await v.uses(["t:me"]);
  fire(3000);
  v.client.close();
  const next = new OnebaseClient(url, { authStorage: storage, webSocketConstructor: class { readyState = 0; close() {} } as any });
  open.push(next);
  expect([...(next as any).subs.values()].map((s: any) => s.path)).toEqual(["t:me"]);
  expect(fire(3000)).toBe(0); // or a slow connection would leave the page with nothing learned
});

test("unsubscribing from one that was asked for early ends it at once", async () => {
  await learn("ann", ["t:me"]);
  const v = visit("ann");
  await v.asked();
  const [stop] = await v.uses(["t:me"]);
  stop!();
  expect(v.sent.at(-1).type).toBe("unsub");
  expect(fire(10_000)).toBe(0);
});

test("by page: another address, or another id in it, asks for nothing", async () => {
  page.href = `http://app.test/items/${id}`;
  await learn("ann", ["t:item", { id }]);
  page.href = "http://app.test/items/other";
  const other = visit("ann");
  expect(await other.asked()).toEqual([]);
  other.client.close();
  page.href = `http://app.test/items/${id}`;
  expect(await visit("ann").asked()).toEqual([["t:item", { id }]]);
});

test("arguments that change every time are guessed wrong once at most", async () => {
  const wrong: number[] = [];
  for (let at = 1; at <= 5; at++) {
    const v = visit("ann");
    wrong.push((await v.asked()).length);
    await v.uses(["t:find", { at }]);
    fire(3000);
    v.client.close();
  }
  expect(wrong).toEqual([0, 1, 0, 0, 0]);
  // The same twice in a row: asked for again.
  await learn("ann", ["t:find", { at: 5 }]);
  expect(await visit("ann").asked()).toEqual([["t:find", { at: 5 }]]);
});

test("a query that failed, or that the page left again, isn't remembered", async () => {
  const v = visit("ann");
  const [, stop] = await v.uses(["t:broken"], ["t:list", { of: 427 }], ["t:me"]);
  stop!();
  fire(3000);
  v.client.close();
  expect(await visit("ann").asked()).toEqual([["t:me", {}]]);
});

describe("nobody else's", () => {
  test("another user's visit asks for nothing of the last one's, and nothing of them stays", async () => {
    await learn("ann", ["t:me"], ["t:item", { id }]);
    expect(kept()).toContain(id);
    const v = visit("bob");
    expect(await v.asked()).toEqual([]);
    expect(kept()).toBe("");
    await v.uses(["t:me"]);
    fire(3000);
    v.client.close();
    expect(await visit("ann").asked()).toEqual([]);
    expect(kept()).toBe("");
  });

  test("signing out, another user signing in, a session that ends: all forgotten, before and after the page was learned", async () => {
    for (const learned of [false, true]) {
      for (const how of ["out", "bob", "ended"] as const) {
        await learn("ann", ["t:me"], ["t:item", { id }]);
        const v = visit("ann");
        await v.asked();
        await v.uses(["t:me"]);
        if (learned) fire(3000);
        v.sent.length = 0;
        if (how === "out") v.client.clearAuth();
        if (how === "bob") v.client.setAuth(() => jwt("bob"));
        if (how === "ended") {
          refuse = true;
          v.client.setAuth(() => jwt("ann"));
        }
        await until(() => v.sent.some((m) => m.type === "auth") && kept() === "");
        await until(() => v.client.authState.isAuthenticated === (how === "bob") && !v.client.authState.isLoading);
        // The early one ended before the server heard of anyone else.
        const ended = v.sent.findIndex((m) => m.type === "unsub");
        if (!learned || ended >= 0) expect(ended).toBeLessThan(v.sent.findIndex((m) => m.type === "auth"));
        expect(v.client.localQueryResult("t:item", { id })).toBeNull();
        fire(3000);
        expect(kept()).not.toContain(id);
        v.client.close();
        refuse = false;
        store.clear();
      }
    }
  });

  test("a reconnect as another user: theirs aren't asked for again", async () => {
    await learn("ann", ["t:item", { id }]);
    let user = "ann";
    const v = visit(null);
    v.client.setAuth(() => jwt(user));
    await until(() => v.client.authState.isAuthenticated);
    expect(v.subs()).toEqual([["t:item", { id }]]);
    user = "bob";
    v.sent.length = 0;
    (v.client as any).ws.close();
    await until(() => v.sent.some((m) => m.type === "auth"));
    expect(v.subs()).toEqual([]);
    expect(kept()).toBe("");
  });

  test("a token that runs out: the next one of the same user changes nothing, another user's forgets everything", async () => {
    for (const next of ["ann", "bob"]) {
      await learn("ann", ["t:me"], ["t:item", { id }]);
      let user = "ann";
      const v = visit(null);
      v.client.setAuth(() => jwt(user));
      await v.asked();
      await v.uses(["t:me"]);
      user = next;
      v.sent.length = 0;
      await (v.client as any).renew();
      await until(() => v.seen.at(-1)?.who === next && (v.client as any).authConfirmed);
      expect(v.sent.map((m) => m.type)).toEqual(next === "ann" ? ["auth"] : ["unsub", "auth"]);
      expect(kept().includes(id)).toBe(next === "ann");
      fire(3000);
      expect(kept().includes(id)).toBe(false); // ann didn't use it this time, bob never did
      v.client.close();
      store.clear();
    }
  });

  test("a token that doesn't say whose it is: nothing is kept", async () => {
    const v = visit(null);
    v.client.setAuth("ann");
    await v.uses(["t:me"]);
    fire(3000);
    expect(kept()).toBe("");
    v.client.close();
    // Neither when the page was connected, signed out, before.
    const later = visit(null);
    await later.asked();
    later.client.setAuth("ann");
    await until(() => later.client.authState.isAuthenticated);
    await later.uses(["t:item", { id }]);
    fire(3000);
    expect(kept()).toBe("");
  });

  test("what a page uses signed out stays through signing out, and through clearAuth() at every start", async () => {
    for (let i = 0; i < 2; i++) {
      const v = visit(null);
      v.client.clearAuth();
      expect((await v.asked()).length).toBe(i);
      await v.uses(["t:list", { of: 639 }]);
      fire(3000);
      v.client.close();
    }
    await learn("ann", ["t:item", { id }]);
    const v = visit("ann");
    await v.asked();
    v.client.clearAuth();
    expect(kept()).not.toContain(id);
    v.client.close();
    expect(await visit(null).asked()).toEqual([["t:list", { of: 639 }]]);
  });
});

describe("storage", () => {
  test("no results, no text, no secrets; only ids, numbers, flags and null", async () => {
    const refused: object[] = [
      { search: "ann" }, { search: "internationalization" }, { filter: "two words" }, { filter: "a@b.c" }, { filter: "x".repeat(33) }, { filter: "555123456" }, { filter: 555123456 }, { filter: 123456 }, { filter: "open" }, { filter: ["a", "b-c"] },
      { filter: { at: "2026-12-31" } }, { filter: "internationalizatio1" }, { filter: { passcode: 1234 } },
      { apiToken: "abc" }, { apiToken: id }, { filter: { name: "ann" } }, { filter: { password: id } }, { filter: ["ok", "not ok"] }, { filter: { "a key": 1 } },
    ];
    const fine: object[] = [{}, { filter: 20 }, { filter: null }, { filter: [1, id] }, { search: id }, { filter: { done: false, size: 0.5 } }];
    await learn("ann", ...[...refused, ...fine].map((args): Use => ["t:find", args]));
    const pages = Object.values(JSON.parse(kept()).valueOf() as object).flatMap((p) => Object.values(p as object)).flat() as any[];
    expect(pages.map(([, args]) => args)).toEqual(fine);
    expect(kept()).not.toContain('"who"');
    expect(kept()).not.toContain("app.test");
    expect(kept()).not.toContain("ann");
  });

  test("text that's part of the address is kept as its place there", async () => {
    page.href = "http://app.test/c/general?tag=caf%C3%A9+au+lait&token=s3cret#open";
    const uses: Use[] = [["t:list", { of: "general" }], ["t:find", { search: "café au lait", filter: ["open", ""] }], ["t:find", { apiToken: "s3cret" }], ["t:find", { filter: "gener" }]];
    await learn("ann", ...uses);
    for (const text of ["general", "caf", "s3cret", "open", "gener"]) expect(kept()).not.toContain(text);
    const next = visit("ann");
    expect(await next.asked()).toEqual(uses.slice(0, 3));
    next.client.close();
    page.href = "http://app.test/c/%zz/general";
    await learn("ann", ["t:list", { of: "%zz" }]);
    expect(await visit("ann").asked()).toEqual([["t:list", { of: "%zz" }]]);
  });

  test("bounded: pages, queries of a page, and characters", async () => {
    for (let i = 0; i < 25; i++) {
      page.href = `http://app.test/${i}`;
      await learn("ann", ...Array.from({ length: i === 24 ? 40 : 1 }, (_, k): Use => ["t:item", { id: k }]));
    }
    const pages = (user: any) => Object.values(user as object) as any[][];
    const all = Object.entries(JSON.parse(kept())).find(([user]) => user)![1];
    expect(pages(all).length).toBe(20);
    expect(pages(all).at(-1)!.length).toBe(30);
    for (let i = 0; i < 12; i++) {
      page.href = `http://app.test/long/${i}`;
      await learn("ann", ...Array.from({ length: 10 }, (_, k): Use => ["t:find", { filter: Array.from({ length: 10 }, () => id.slice(0, 19) + k) }]));
    }
    expect(kept().length).toBeLessThanOrEqual(16_000);
    expect((await visit("ann").asked()).length).toBe(10); // the newest page is there
  });

  test("full, refused, or holding something else: the page works as without it", async () => {
    const throws = () => {
      throw new Error("refused");
    };
    for (const authStorage of [{ ...storage, setItem: throws }, { getItem: throws, setItem: throws, removeItem: throws }, null]) {
      const v = visit("ann", { authStorage });
      expect(await v.asked()).toEqual([]);
      await v.uses(["t:me"]);
      fire(3000);
      v.client.clearAuth();
      v.client.close();
      expect(kept()).toBe("");
    }
    await learn("ann", ["t:me"]);
    const key = [...store.keys()].find((k) => k.startsWith("onebase:pages:"))!;
    const user = Object.keys(JSON.parse(kept())).find(Boolean)!;
    const at = Object.keys(JSON.parse(kept())[user])[0]!;
    for (const text of ["", "{", "[]", "1", "null", `{"${user}":1}`, `{"${user}":{"${at}":5}}`, `{"${user}":{"${at}":[1,null,"x",[],[2,{},1],["t:me",7,1]]}}`]) {
      store.set(key, text);
      const v = visit("ann");
      await v.asked();
      await v.uses(["t:me"]);
      expect(v.seen.at(-1).who).toBe("ann");
      fire(3000);
      v.client.close();
    }
    expect(await visit("ann").asked()).toEqual([["t:me", {}]]);
  });

  test("turned off, or not in a browser: nothing is kept or asked for", async () => {
    await learn("ann", ["t:me"]);
    const off = visit("ann", { rememberQueries: false });
    expect(await off.asked()).toEqual([]);
    expect(fire(3000)).toBe(0);
    delete (globalThis as any).document;
    expect(await visit("ann").asked()).toEqual([]);
    expect(fire(3000)).toBe(0);
  });
});

// Tokens from setAuth() that run out while they're in use: replaced without anyone noticing.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient } from "../src/client/index";
import { defineSchema, defineTable } from "../src/schema";
import { mutation, query } from "../src/server";
import { v } from "../src/values";

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let url: string;
/** What the provider says of each token; one that isn't there has run out. */
const valid = new Map<string, { subject: string; tokenIdentifier: string; [claim: string]: unknown }>();
/** The provider's keys don't load. */
let down = false;
let runs = 0;
let n = 0;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A token that says it lasts `life` seconds, of which `age` are over. */
const jwt = (subject: string, life = 60, age = 0, claims: object = {}) => {
  const now = Math.floor(Date.now() / 1000) - age;
  const token = `h.${b64({ sub: subject, iat: now, exp: now + life, n: n++ })}.s`;
  valid.set(token, { subject, tokenIdentifier: `test|${subject}`, ...claims });
  return token;
};

const modules = {
  t: {
    who: query({
      args: {},
      handler: async (ctx) => {
        runs++;
        return (await ctx.auth.getUserIdentity())?.subject ?? null;
      },
    }),
    note: mutation({ args: {}, handler: async (ctx) => ((await ctx.db.insert("notes", { by: (await ctx.auth.getUserIdentity())?.subject ?? "nobody" })), (await ctx.auth.getUserIdentity())?.subject ?? null) }),
  },
};

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-token-renewal-"));
  const { AuthError } = await import("../src/engine/auth");
  app = await startApp({
    schema: defineSchema({ notes: defineTable({ by: v.string() }) }),
    modules,
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    dev: false,
    quiet: true,
    sessionRecheckMs: 30,
    auth: {
      authenticate: async (token) => {
        if (down) throw new Error("The provider's keys didn't load.");
        const identity = valid.get(token);
        if (!identity) throw new AuthError("Auth token expired.", 401);
        return { ...identity };
      },
    },
  });
  url = `http://127.0.0.1:${app.server.port}`;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Timers of 3 seconds and more are kept for the test to run.
const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
let held: { fn: () => void; delay: number; cleared: boolean }[] = [];
const timers = () => held.filter((t) => !t.cleared);
const fire = () => {
  const [timer] = timers();
  timer!.cleared = true;
  timer!.fn();
};
const open: OnebaseClient[] = [];
beforeEach(() => {
  held = [];
  globalThis.setTimeout = ((fn: () => void, delay = 0, ...rest: any[]) => {
    if (delay < 3000 || delay === 120_000) return real.setTimeout(fn, delay, ...rest);
    const timer = { fn, delay, cleared: false };
    held.push(timer);
    return timer;
  }) as any;
  globalThis.clearTimeout = ((t: any) => (held.includes(t) ? void (t.cleared = true) : real.clearTimeout(t))) as any;
});
afterEach(() => {
  for (const c of open.splice(0)) c.close();
  Object.assign(globalThis, real);
  valid.clear();
  down = false;
});

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  expect(ok()).toBe(true);
};

/** A client, everything it showed, and every message it got. */
const start = async (fetchToken: () => any, opts: object = {}, address = url) => {
  const got: any[] = [];
  const sent: any[] = [];
  let socket!: WebSocket;
  class WS extends WebSocket {
    constructor(address: string) {
      super(address);
      socket = this;
      this.addEventListener("message", (e) => got.push(JSON.parse(String((e as MessageEvent).data))));
    }
    override send(data: any) {
      sent.push(JSON.parse(data));
      super.send(data);
    }
  }
  const client = new OnebaseClient(address, { authStorage: null, webSocketConstructor: WS as any, ...opts });
  open.push(client);
  const seen: unknown[] = [];
  const states: boolean[] = [];
  client.setAuth(fetchToken);
  client.onAuthChange((s) => !s.isLoading && states.push(s.isAuthenticated));
  client.onUpdate("t:who", {}, (value) => seen.push(value));
  await until(() => seen.length > 0 && client.authState.isAuthenticated);
  return { client, seen, states, got, sent, drop: () => socket.close() };
};
const auths = (messages: any[]) => messages.filter((m) => m.type === "auth");

describe("ahead of time", () => {
  test("at its end a new token takes over: nothing is run, sent or shown again", async () => {
    const tokens: string[] = [];
    const { client, seen, states, got, sent } = await start(() => (tokens.push(jwt("ann")), tokens.at(-1)!));
    expect(timers().length).toBe(1);
    expect(timers()[0]!.delay).toBeWithin(58_000, 65_001);
    const before = runs;
    fire();
    await until(() => auths(got).length === 2);
    expect(auths(sent)[1]).toEqual({ type: "auth", token: tokens[1], renew: true });
    valid.delete(tokens[0]!); // the server goes by the new one: the old one may run out
    await Bun.sleep(120);
    expect(runs).toBe(before);
    expect(got.filter((m) => m.type === "update").length).toBe(1);
    expect(seen).toEqual(["ann"]);
    expect(states).toEqual([true]);
    expect(client.authState.isAuthenticated).toBe(true);
    expect(timers().length).toBe(1); // for the next one
  });

  test("what the token says about the user changed: their queries run again", async () => {
    let role = "member";
    const { got } = await start(() => jwt("ann", 60, 0, { role }));
    const before = runs;
    role = "admin";
    fire();
    await until(() => auths(got).length === 2 && runs > before);
  });

  test("the fetcher now gives another user's token: that user's results", async () => {
    let user = "ann";
    const { seen } = await start(() => jwt(user));
    user = "bob";
    fire();
    await until(() => seen.at(-1) === "bob");
    expect(seen).toEqual(["ann", "bob"]);
  });

  test("no new token to be had: asks less and less often, and stops", async () => {
    for (const none of [(first: string) => first, () => null, () => undefined, () => { throw new Error("offline"); }, async () => { throw new Error("offline"); }]) {
      let first = "";
      let asked = 0;
      const { states, sent } = await start(() => (asked++ ? none(first) : (first = jwt("ann"))));
      const delays: number[] = [];
      fire();
      for (let i = 0; i < 20; i++) {
        await Bun.sleep(2);
        const [next] = timers();
        if (!next) break;
        delays.push(next.delay);
        fire();
      }
      expect(delays.length).toBe(10);
      expect(delays[0]).toBeWithin(5000, 6001);
      expect(delays[3]).toBeWithin(40_000, 48_001);
      expect(delays[9]).toBeWithin(300_000, 360_001);
      expect(auths(sent).length).toBe(1); // the server hears nothing of it
      expect(states).toEqual([true]);
    }
  });

  test("the server can't check the new token just now: the user stays signed in, and it's tried again", async () => {
    const { client, seen, states, got } = await start(() => jwt("ann"));
    down = true;
    fire();
    await until(() => auths(got).length === 2);
    down = false;
    expect(auths(got)[1]).toMatchObject({ ok: false, kept: true });
    expect(timers()[0]!.delay).toBeWithin(5000, 6001);
    fire();
    await until(() => auths(got).length === 3);
    expect(auths(got)[2].ok).toBe(true);
    expect(client.authState.isAuthenticated).toBe(true);
    expect([seen, states]).toEqual([["ann"], [true]]);
  });

  test("when it's due: by the clock, or by how long it lasts if the clock is hours off", async () => {
    const now = Date.now;
    const delayFor = async (token: string) => {
      const { client } = await start(() => token);
      const delay = timers()[0]?.delay;
      client.close();
      return delay;
    };
    const plain = (payload: unknown) => (valid.set(`h.${b64(payload)}.s`, { subject: "x", tokenIdentifier: "x" }), `h.${b64(payload)}.s`);
    expect(await delayFor(jwt("a", 3600, 3000))).toBeWithin(598_000, 605_001); // 10 minutes left
    expect(await delayFor(jwt("a", 60, 58))).toBeWithin(10_000, 15_001); // nearly over: not in a rush
    try {
      for (const hours of [5, -5]) {
        const token = jwt("a", 600);
        Date.now = () => now() + hours * 3_600_000;
        expect(await delayFor(token)).toBeWithin(598_000, 605_001);
        Date.now = now;
      }
    } finally {
      Date.now = now;
    }
    const seconds = Math.floor(now() / 1000);
    expect(await delayFor(plain({ exp: seconds + 600 }))).toBeWithin(598_000, 605_001); // no iat
    expect(await delayFor(plain({ exp: seconds - 600 }))).toBeUndefined();
    expect(await delayFor(plain({ sub: "no end" }))).toBeUndefined();
    expect(await delayFor(plain({ exp: seconds + 40 * 86_400 }))).toBeUndefined(); // too long for a timer
    for (const token of ["opaque", "a.b.c", "..", "ob_key_1"]) {
      valid.set(token, { subject: "x", tokenIdentifier: "x" });
      expect(await delayFor(token)).toBeUndefined();
    }
  });

  test("signed out, signed in as someone else, closed or reconnected while the new token is fetched: it's dropped", async () => {
    for (const change of ["out", "bob", "close", "drop"] as const) {
      let give!: (token: string) => void;
      let asked = 0;
      const { client, seen, sent, drop } = await start(() => (asked++ === 1 ? new Promise<string>((r) => (give = r)) : jwt("ann")));
      fire();
      await until(() => Boolean(give));
      if (change === "out") client.clearAuth();
      if (change === "bob") client.setAuth(jwt("bob"));
      if (change === "close") client.close();
      if (change === "drop") drop();
      const late = jwt("ann");
      give(late);
      await Bun.sleep(change === "drop" ? 250 : 40);
      expect(auths(sent).some((m) => m.token === late)).toBe(false);
      expect(seen.at(-1)).toBe(({ out: null, bob: "bob", close: "ann", drop: "ann" } as const)[change]);
      client.close();
      expect(timers()).toEqual([]);
    }
  });

  test("a mutation queued offline goes out as the same user", async () => {
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const { client, got } = await start(() => jwt("ann"), { offline: { storage } });
    fire();
    await Bun.sleep(0);
    expect(await client.mutation("t:note", {})).toBe("ann");
    await until(() => auths(got).length === 2);
    down = true;
    fire();
    await until(() => auths(got).length === 3);
    down = false;
    expect(auths(got)[2].kept).toBe(true);
    expect(await client.mutation("t:note", {})).toBe("ann");
    expect(client.queuedMutations).toBe(0);
  });
});

describe("it has already run out", () => {
  test("a new token is fetched, and signed-out results never show", async () => {
    let token = "";
    let asked = 0;
    const { client, seen, states, got } = await start(async () => {
      if (asked++) await Bun.sleep(40);
      return (token = jwt("ann"));
    });
    for (let round = 1; round <= 3; round++) {
      valid.delete(token);
      await until(() => auths(got).filter((m) => m.ended).length === round);
      expect(await client.mutation("t:note", {})).toBe("ann"); // waited for the new token
      await Bun.sleep(30);
    }
    expect(got.some((m) => m.type === "update" && m.value === null)).toBe(true); // the server did send them
    expect(asked).toBe(4);
    expect(seen.every((who) => who === "ann")).toBe(true);
    expect(states).toEqual([true]);
  });

  test("the fetcher gives the same token: signed out, and signed in again once it has a new one", async () => {
    let token = jwt("ann");
    let asked = 0;
    const { client, seen, states, sent } = await start(() => (asked++, token));
    valid.delete(token);
    await until(() => seen.at(-1) === null);
    expect(client.authState).toMatchObject({ isLoading: false, isAuthenticated: false });
    await Bun.sleep(100);
    expect(asked).toBe(2);
    expect(auths(sent).length).toBe(2); // the token and, once, none
    expect(timers().length).toBe(1);
    fire();
    await Bun.sleep(20);
    expect([asked, auths(sent).length]).toEqual([3, 2]);
    token = jwt("ann");
    fire();
    await until(() => seen.at(-1) === "ann");
    expect(states).toEqual([true, false, true]);
  });

  test("null: the user is signed out for good. An error or no answer: signed out, and asked again later", async () => {
    const hang = () => new Promise<string>(() => {});
    for (const [then, again] of [[() => null, false], [() => { throw new Error("offline"); }, true], [hang, true]] as const) {
      let asked = 0;
      let token = "";
      const { client, seen, got } = await start(() => (asked++ ? then() : (token = jwt("ann"))));
      valid.delete(token);
      await until(() => auths(got).some((m) => m.ended));
      if ((then as unknown) === hang) {
        await until(() => timers().some((t) => t.delay === 10_000));
        await Bun.sleep(20);
        expect(client.authState.isAuthenticated).toBe(true);
        expect(seen).toEqual(["ann"]);
        fire();
      }
      await until(() => seen.at(-1) === null && !client.authState.isAuthenticated);
      expect(await client.mutation("t:note", {})).toBeNull(); // calls go on, signed out
      expect(timers().length).toBe(again ? 1 : 0);
      expect(asked).toBe(2);
      client.close();
    }
  });

  test("the new token is refused too: signed out, and that's it", async () => {
    let asked = 0;
    let token = "";
    const { client, seen, sent } = await start(() => (asked++ ? "refused" + asked : (token = jwt("ann"))));
    valid.delete(token);
    await until(() => seen.at(-1) === null && !client.authState.isAuthenticated);
    await Bun.sleep(100);
    expect([asked, auths(sent).length, timers().length]).toEqual([2, 2, 0]);
  });

  test("a token refused when signing in: nothing is asked for twice", async () => {
    let asked = 0;
    const client = new OnebaseClient(url, { authStorage: null });
    open.push(client);
    client.setAuth(() => (asked++, "never valid"));
    expect(await client.query("t:who", {})).toBeNull();
    await Bun.sleep(50);
    expect([asked, client.authState.isAuthenticated, timers().length]).toEqual([1, false, 0]);
  });

  /** An app of its own, whose provider answers when the test says so. */
  const withApp = async (opts: object, fn: (address: string, provider: { hold: Promise<void> | null }) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "onebase-token-renewal-"));
    const provider: { hold: Promise<void> | null } = { hold: null };
    const { AuthError } = await import("../src/engine/auth");
    const own = await startApp({
      schema: defineSchema({ notes: defineTable({ by: v.string() }) }),
      modules,
      dataDir: dir,
      port: 0,
      hostname: "127.0.0.1",
      dev: false,
      quiet: true,
      sessionRecheckMs: 30,
      auth: {
        authenticate: async (token) => {
          if (token.startsWith("slow")) await provider.hold;
          if (token === "slow, not checked") throw new Error("The provider's keys didn't load.");
          const identity = valid.get(token);
          if (!identity) throw new AuthError("Auth token expired.", 401);
          return { ...identity };
        },
      },
      ...opts,
    });
    held = []; // the app's own timers aren't the client's
    try {
      await fn(`http://127.0.0.1:${own.server.port}`, provider);
    } finally {
      for (const c of open.splice(0)) c.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };

  test("signed out by the server, then the renewal hits the rate limit: signed out, and a queued mutation waits for its user", async () => {
    // The first auth message and the query fit, more only after 10 minutes (the clock is moved for that).
    await withApp({ rateLimit: { max: 2, windowMs: 600_000 } }, async (address) => {
      const now = Date.now;
      let token = "";
      const { client, seen, states, got, sent } = await start(() => (token = jwt("ann", 86_400)), { offline: { storage } }, address);
      const first = token;
      // The server's sign-out is on its way while the renewal goes out: the client gets it second.
      const handle = (client as any).handle.bind(client);
      const late: any[] = [];
      (client as any).handle = (msg: any, text: any) => (late.length || msg.unasked ? void late.push([msg, text]) : handle(msg, text));
      valid.delete(first);
      await until(() => late.length > 0);
      fire();
      await until(() => auths(sent).length === 2);
      const wrote = client.mutation("t:note", {});
      let by: unknown = "nobody yet";
      void wrote.then((who) => (by = who), (err) => (by = err));
      (client as any).handle = handle;
      for (const [msg, text] of late.splice(0)) handle(msg, text);
      await until(() => auths(got).length === 3);
      expect(auths(got)[1]).toMatchObject({ ended: true, unasked: true });
      expect(auths(got)[2]).toMatchObject({ ok: false, ended: false });
      expect(auths(got)[2].kept).toBeUndefined(); // the server goes by nobody now
      await until(() => seen.at(-1) === null);
      expect(client.authState.isAuthenticated).toBe(false);
      await Bun.sleep(30);
      expect([by, client.queuedMutations]).toEqual(["nobody yet", 1]);
      expect(sent.some((m) => m.type === "call")).toBe(false);

      expect(timers().length).toBe(1);
      Date.now = () => now() + 3_600_000;
      try {
        fire();
        await until(() => by !== "nobody yet");
      } finally {
        Date.now = now;
      }
      expect(auths(got)[3].ok).toBe(true);
      expect([by, client.queuedMutations]).toEqual(["ann", 0]);
      await until(() => seen.at(-1) === "ann");
      expect(states).toEqual([true, false, true]);
    });
  });

  test("it runs out while the server checks the new one: signed out if that can't be checked, everything run again if it can", async () => {
    for (const next of ["slow, not checked", "slow"]) {
      await withApp({}, async (address, provider) => {
        let release!: () => void;
        provider.hold = new Promise((r) => (release = r));
        let token = "";
        const { client, seen, states, got, sent } = await start(() => (token = token ? next : jwt("ann")), {}, address);
        const first = token;
        valid.set("slow", { subject: "ann", tokenIdentifier: "test|ann" });
        fire();
        await until(() => auths(sent).length === 2);
        valid.delete(first);
        await until(() => auths(got).length === 2 && got.filter((m) => m.type === "update").length === 2);
        expect(auths(got)[1].unasked).toBe(true);
        expect(seen).toEqual(["ann"]); // held back until the new one is answered
        release();
        await until(() => auths(got).length === 3);
        expect(auths(got)[2].kept).toBeUndefined();
        if (next === "slow") {
          await until(() => got.filter((m) => m.type === "update").length === 3);
          expect(got.at(-1).value).toBe("ann"); // the server had gone over to signed-out results
          expect([seen.at(-1), seen.includes(null), states]).toEqual(["ann", false, [true]]);
        } else {
          await until(() => seen.at(-1) === null);
          expect(client.authState.isAuthenticated).toBe(false);
        }
      });
    }
  });

  test("the client doesn't take 'kept' for signed in once it heard the last token ran out", async () => {
    const { client, seen, sent } = await start(() => jwt("ann"), { offline: { storage } });
    const c = client as any;
    c.authAcks = 1; // a renewal on its way
    c.authConfirmed = false;
    c.handle({ type: "auth", ok: false, ended: true, unasked: true, error: "expired" }, "");
    void client.mutation("t:note", {}).catch(() => {});
    c.handle({ type: "auth", ok: false, ended: false, kept: true, error: "too many" }, "");
    expect(client.authState.isAuthenticated).toBe(false);
    expect(client.queuedMutations).toBe(1);
    expect(sent.some((m) => m.type === "call")).toBe(false);
    expect(c.quiet).toBeNull();
    expect(seen).toEqual(["ann"]);
  });

  test("signing out meanwhile: signed-out results, and the late token is dropped", async () => {
    let give!: (token: string) => void;
    let asked = 0;
    let token = "";
    const { client, seen, sent } = await start(() => (asked++ ? new Promise<string>((r) => (give = r)) : (token = jwt("ann"))));
    valid.delete(token);
    await until(() => Boolean(give));
    client.clearAuth();
    const late = jwt("ann");
    give(late);
    await until(() => seen.at(-1) === null);
    await Bun.sleep(40);
    expect(auths(sent).some((m) => m.token === late)).toBe(false);
    expect(client.authState.isAuthenticated).toBe(false);
  });

  test("closed meanwhile, though the socket still says it's open: nothing goes on", async () => {
    let socket: any;
    const Scripted = class {
      readyState = 1;
      sent = 0;
      constructor() {
        socket = this;
      }
      send() {
        this.sent++;
      }
      close() {}
    } as any;
    const token = jwt("ann");
    const client = new OnebaseClient(url, { authStorage: null, webSocketConstructor: Scripted });
    client.setAuth(() => token);
    socket.onopen();
    await Bun.sleep(1);
    socket.onmessage({ data: JSON.stringify({ type: "auth", ok: true, identity: { subject: "ann" } }) });
    socket.onmessage({ data: JSON.stringify({ type: "auth", ok: false, ended: true, unasked: true, error: "Expired." }) });
    client.close();
    const { sent } = socket;
    await Bun.sleep(5);
    expect(socket.sent).toBe(sent);
    expect(timers().filter((t) => t.delay < 10_000)).toEqual([]); // it doesn't ask again
  });

  test("while a new sign-in is on its way: that one counts", async () => {
    let token = "";
    const { client, seen, states } = await start(() => (token = jwt("ann")));
    for (let i = 0; i < 30; i++) {
      const last = token;
      real.setTimeout(() => valid.delete(last), i % 7);
      await Bun.sleep(i % 5);
      client.setAuth(() => (token = jwt("ann")));
      await Bun.sleep(45);
      expect(client.authState.isAuthenticated).toBe(true);
    }
    expect(seen.at(-1)).toBe("ann");
    expect(states.includes(false)).toBe(false);
  });
});

describe("signing in while connecting", () => {
  /** A socket that opens when the test says so. */
  const sockets = () => {
    const all: any[] = [];
    class Slow {
      readyState = 0;
      sent: any[] = [];
      constructor() {
        all.push(this);
      }
      send = (text: string) => this.sent.push(JSON.parse(text));
      close() {}
      open() {
        this.readyState = 1;
        (this as any).onopen();
      }
      drop() {
        this.readyState = 3;
        (this as any).onclose();
      }
    }
    return { all, WS: Slow as any };
  };

  test("the token is fetched while the socket opens, once, and nobody sees a sign-in form", async () => {
    const net = sockets();
    const client = new OnebaseClient(url, { authStorage: null, webSocketConstructor: net.WS });
    open.push(client);
    const states: object[] = [];
    client.onAuthChange((s) => states.push(s));
    let asked = 0;
    client.setAuth(async () => `token ${++asked}`);
    expect(client.authState).toMatchObject({ isLoading: true, isAuthenticated: false });
    expect(asked).toBe(1);
    net.all[0].open();
    await Bun.sleep(5);
    expect(net.all[0].sent).toEqual([{ type: "auth", token: "token 1" }]);
    expect(states.length).toBe(1);

    // Every reconnect has a new one. While the server is away, only the first attempt asks.
    for (const attempt of [1, 2, 3]) {
      net.all.at(-1).drop();
      await until(() => net.all.length === attempt + 1);
    }
    expect(asked).toBe(2);
    const now = Date.now;
    Date.now = () => now() + 60_000; // by now that one may have run out
    try {
      net.all.at(-1).open();
      await Bun.sleep(5);
    } finally {
      Date.now = now;
    }
    expect(net.all.at(-1).sent).toEqual([{ type: "auth", token: "token 3" }]);
  });

  test("another setAuth() before it's open, an error, and no token", async () => {
    for (const [fetcher, token] of [[() => "second", "second"], [() => { throw new Error("offline"); }, null], [async () => { throw new Error("offline"); }, null], [() => null, null]] as const) {
      const net = sockets();
      const client = new OnebaseClient(url, { authStorage: null, webSocketConstructor: net.WS });
      open.push(client);
      client.setAuth(() => new Promise(() => {}));
      client.setAuth(fetcher);
      await Bun.sleep(1);
      expect(client.authState.isLoading).toBe(token !== null); // signed out shows before it's open
      net.all[0].open();
      await Bun.sleep(5);
      expect(net.all[0].sent).toEqual(token ? [{ type: "auth", token }] : []);
      expect(client.authState.isLoading).toBe(token !== null);
      expect(client.connectionState).toBe("open");
    }
  });
});

describe("an older server", () => {
  /** What the client gets from a server that knows nothing of `renew`, `kept` and `unasked`. */
  const older = () => {
    const proxy = Bun.serve<{ up: WebSocket; queue: string[] }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const up = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
        return server.upgrade(req, { data: { up, queue: [] as string[] } }) ? undefined : new Response(null, { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.data.up.onopen = () => ws.data.queue.splice(0).forEach((m) => ws.data.up.send(m));
          ws.data.up.onmessage = (e) => {
            const { unasked, kept, ...msg } = JSON.parse(String(e.data));
            ws.send(JSON.stringify(msg));
          };
        },
        message(ws, text) {
          const { renew, ...msg } = JSON.parse(String(text));
          if (ws.data.up.readyState === 1) ws.data.up.send(JSON.stringify(msg));
          else ws.data.queue.push(JSON.stringify(msg));
        },
        close: (ws) => ws.data.up.close(),
      },
    });
    return { url: `http://127.0.0.1:${proxy.port}`, stop: () => proxy.stop(true) };
  };

  test("renewing works the same, though it runs the queries again", async () => {
    const server = older();
    try {
      let token = "";
      const { seen, states, got } = await start(() => (token = jwt("ann")), {}, server.url);
      fire();
      await until(() => auths(got).length === 2 && got.filter((m) => m.type === "update").length === 2);
      valid.delete(token);
      await until(() => auths(got).some((m) => m.ended));
      await until(() => timers().length === 1);
      await Bun.sleep(40);
      expect(seen.every((who) => who === "ann")).toBe(true);
      expect(states).toEqual([true]);
    } finally {
      server.stop();
    }
  });
});

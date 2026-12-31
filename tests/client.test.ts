import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient } from "../src/client/index";
import { combinePages } from "../src/client/react";
import { mutation, query } from "../src/server";

describe("usePaginatedQuery pages", () => {
  const page = (items: number[], isDone = false) => ({ ok: true as const, value: { page: items, isDone, continueCursor: `c${items.at(-1)}` } });

  test("status and items follow the loaded pages", () => {
    expect(combinePages(0, {}).status).toBe("LoadingFirstPage");
    expect(combinePages(1, {}).status).toBe("LoadingFirstPage");
    expect(combinePages(1, { 0: page([1, 2]) })).toMatchObject({ status: "CanLoadMore", items: [1, 2], error: null });
    expect(combinePages(2, { 0: page([1, 2]) })).toMatchObject({ status: "LoadingMore", items: [1, 2] });
    expect(combinePages(2, { 0: page([1, 2]), 1: page([3], true) })).toMatchObject({ status: "Exhausted", items: [1, 2, 3] });
  });

  test("a failed page is reported as an error (the hook throws it) instead of loading forever", () => {
    const error = new Error("Not allowed");
    expect(combinePages(1, { 0: { ok: false, error } }).error).toBe(error);
    expect(combinePages(2, { 0: page([1]), 1: { ok: false, error } }).error).toBe(error);
  });
});

describe("auth tokens reach the server before anything that depends on them", () => {
  const whoami = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
  const modules = { who: { query: query({ args: {}, handler: whoami }), mutation: mutation({ args: {}, handler: whoami }) } };
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let url: string;
  const slowToken = (name: string) => async () => {
    await Bun.sleep(50);
    return name;
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "onebase-client-"));
    app = await startApp({
      schema: null,
      modules,
      authenticate: (token) => ({ subject: token, tokenIdentifier: `test|${token}` }),
      dataDir,
      port: 0,
      hostname: "127.0.0.1",
      dev: false,
      quiet: true,
    });
    url = `http://127.0.0.1:${app.server.port}`;
  });
  afterAll(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("set before connecting: calls made while the token loads wait for it", async () => {
    const client = new OnebaseClient(url);
    client.setAuth(slowToken("alice"));
    await Bun.sleep(15); // the socket is open, the token isn't there yet
    expect(client.connectionState).toBe("connecting");
    const seen: unknown[] = [];
    client.onUpdate("who:query", {}, (v) => seen.push(v));
    expect(await client.mutation("who:mutation", {})).toBe("alice");
    await Bun.sleep(30);
    expect(seen).toEqual(["alice"]); // never a signed-out result first
    client.close();
  });

  test("the server answers the client's question whether it's still there", async () => {
    const ws = new WebSocket(`${url.replace("http", "ws")}/api/sync`);
    await new Promise((resolve) => (ws.onopen = resolve));
    const answer = new Promise<any>((resolve) => (ws.onmessage = (e) => resolve(JSON.parse(String(e.data)))));
    ws.send(JSON.stringify({ type: "sub", id: 0, path: "" }));
    expect(await answer).toMatchObject({ type: "update", id: 0, ok: false });
    ws.close();
  });

  test("changed after connecting: the next calls run as the new user", async () => {
    const client = new OnebaseClient(url);
    const seen: unknown[] = [];
    client.onUpdate("who:query", {}, (v) => seen.push(v));
    expect(await client.query("who:query", {})).toBeNull();
    client.setAuth(slowToken("bob"));
    expect(await client.mutation("who:mutation", {})).toBe("bob");
    await Bun.sleep(30);
    expect(seen.at(-1)).toBe("bob");
    client.clearAuth();
    expect(await client.mutation("who:mutation", {})).toBeNull();
    client.close();
  });
});

describe("frames the client doesn't understand never strand a call", () => {
  /** A socket the test plays the server for: it sees what the client sends and pushes raw frames back. */
  class FakeSocket {
    static last: FakeSocket;
    readyState = 0;
    sent: any[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(_url: string) {
      FakeSocket.last = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(text: string) {
      this.sent.push(JSON.parse(text));
    }
    close() {}
    push(frame: unknown) {
      this.onmessage!({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
    }
  }

  const connect = async () => {
    const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: FakeSocket as any });
    await Bun.sleep(0);
    return { client, ws: FakeSocket.last };
  };
  const callId = (ws: FakeSocket) => ws.sent.find((m) => m.type === "call").requestId;
  const quietly = async <T>(fn: () => Promise<T>) => {
    const { warn, error } = console;
    console.warn = console.error = () => {};
    try {
      return await fn();
    } finally {
      Object.assign(console, { warn, error });
    }
  };

  test("non-JSON, non-object and malformed transition frames are skipped; the real answer still lands", async () => {
    await quietly(async () => {
      const { client, ws } = await connect();
      const done = client.mutation("notes:add", {});
      await Bun.sleep(0);
      const requestId = callId(ws);
      for (const frame of ["not json", "null", "[1,2]", "42", { type: "transition", updates: {}, results: {} }, { type: "transition", updates: [null, 3], results: [null, "x"] }]) {
        expect(() => ws.push(frame)).not.toThrow();
      }
      ws.push({ type: "result", requestId, ok: true, value: "saved" });
      expect(await done).toBe("saved");
      client.close();
    });
  });

  test("a listener that throws while a transition applies still settles the mutation in it", async () => {
    await quietly(async () => {
      const { client, ws } = await connect();
      client.onUpdate("notes:list", {}, () => {
        throw new Error("render failed");
      });
      const done = client.mutation("notes:add", {});
      await Bun.sleep(0);
      const sub = ws.sent.find((m) => m.type === "sub");
      ws.push({ type: "transition", updates: [{ type: "update", id: sub.id, ok: true, value: [1] }], results: [{ type: "result", requestId: callId(ws), ok: true, value: "saved" }] });
      expect(await Promise.race([done, Bun.sleep(200).then(() => "STILL PENDING")])).toBe("saved");
      client.close();
    });
  });
});

describe("a connection that dropped comes back", () => {
  /** A server the test plays: sockets open only while `up`, and it answers only when told to. */
  const network = () => {
    const sockets: Socket[] = [];
    class Socket {
      readyState = 0;
      sent: any[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
        setTimeout(() => (net.up ? ((this.readyState = 1), this.onopen?.()) : this.drop()), 1);
      }
      send(text: string) {
        this.sent.push(JSON.parse(text));
      }
      close() {
        this.drop();
      }
      drop() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.();
      }
      answer(frame: unknown) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }
    const net = { up: true, sockets, WS: Socket as any, last: () => sockets.at(-1)! };
    return net;
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
    expect(ok()).toBe(true);
  };
  /** The page's document, for as long as `fn` runs. */
  const withDocument = async (fn: (page: EventTarget & { visibilityState: string }) => Promise<void>) => {
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    (globalThis as any).document = page;
    try {
      await fn(page);
    } finally {
      delete (globalThis as any).document;
    }
  };
  /** setTimeout as the client sees it: delays of `ms` and more are kept for the test to run. */
  const holdTimers = (ms: number) => {
    const real = globalThis.setTimeout;
    const held: { fn: () => void; delay: number; cleared: boolean }[] = [];
    const realClear = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: () => void, delay = 0, ...rest: any[]) => {
      if (delay < ms) return real(fn, delay, ...rest);
      const timer = { fn, delay, cleared: false };
      held.push(timer);
      return timer;
    }) as any;
    globalThis.clearTimeout = ((t: any) => (held.includes(t) ? void (t.cleared = true) : realClear(t))) as any;
    return { waiting: () => held.filter((t) => !t.cleared), restore: () => Object.assign(globalThis, { setTimeout: real, clearTimeout: realClear }) };
  };
  const isProbe = (m: any) => m.type === "sub" && m.id === 0;

  test("dropped before the auth answer: the next connection's answer counts", async () => {
    const net = network();
    const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS, authStorage: null });
    client.setAuth("token");
    await until(() => client.connectionState === "open");
    for (let i = 1; i <= 3; i++) {
      net.last().drop(); // the answer to its auth message never comes
      await until(() => net.sockets.length === i + 1 && client.connectionState === "open");
    }
    expect(client.authState.isLoading).toBe(true);
    net.last().answer({ type: "auth", ok: true, identity: { subject: "alice" } });
    expect(client.authState).toEqual({ isLoading: false, isAuthenticated: true, error: null });
    client.close();
  });

  test("dropped before the auth answer: mutations queued offline are still sent", async () => {
    const net = network();
    const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS, authStorage: null, offline: { storage: { getItem: () => null, setItem() {}, removeItem() {} } } });
    await until(() => client.connectionState === "open");
    net.last().drop();
    const done = client.mutation("notes:add", { text: "queued" } as any);
    await until(() => net.sockets.length === 2 && client.connectionState === "open");
    net.last().answer({ type: "auth", ok: true, identity: null });
    const call = net.last().sent.find((m) => m.type === "call");
    expect(call?.args).toEqual({ text: "queued" });
    net.last().answer({ type: "result", requestId: call.requestId, ok: true, value: "saved" });
    expect(await done).toBe("saved");
    client.close();
  });

  test("the network coming back, or the page, ends the wait between two attempts", async () => {
    await withDocument(async (page) => {
      const timers = holdTimers(400); // the backoff stops here: only an event brings the client back
      const net = network();
      net.up = false;
      const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS });
      try {
        for (const back of [() => dispatchEvent(new Event("online")), () => page.dispatchEvent(new Event("visibilitychange"))]) {
          net.up = false;
          net.last().drop();
          await until(() => timers.waiting().length === 1);
          const before = net.sockets.length;
          page.visibilityState = "hidden";
          page.dispatchEvent(new Event("visibilitychange"));
          await Bun.sleep(20);
          expect(net.sockets.length).toBe(before); // hiding the page changes nothing
          page.visibilityState = "visible";
          net.up = true;
          back();
          back(); // several events make one connection
          await until(() => client.connectionState === "open");
          expect(net.sockets.length).toBe(before + 1);
          expect(timers.waiting()).toEqual([]); // and the old wait is over, not still to come
        }
      } finally {
        timers.restore();
        client.close();
      }
    });
  });

  test("an attempt that fails after the network came back is followed by another within a second", async () => {
    const timers = holdTimers(400);
    const net = network();
    net.up = false;
    const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS });
    try {
      for (let i = 0; i < 8; i++) {
        await until(() => timers.waiting().length === 1);
        const [timer] = timers.waiting();
        timer!.cleared = true;
        timer!.fn();
      }
      await until(() => timers.waiting().length === 1);
      expect(timers.waiting()[0]!.delay).toBeGreaterThan(2000);
      dispatchEvent(new Event("online"));
      await until(() => timers.waiting()[0]?.delay === 1000);

      // Also when the event finds an attempt under way, begun before the network was back.
      for (let i = 0; i < 4; i++) {
        const [timer] = timers.waiting();
        timer!.cleared = true;
        timer!.fn();
        if (i === 3) dispatchEvent(new Event("online"));
        await until(() => timers.waiting().length === 1);
        const longest = [2000, 2400, 2880, 1000][i]!;
        expect(timers.waiting()[0]!.delay).toBeLessThanOrEqual(longest);
        expect(timers.waiting()[0]!.delay).toBeGreaterThanOrEqual(i === 3 ? 1000 : longest / 2);
      }
    } finally {
      timers.restore();
      client.close();
    }
  });

  test("after an outage clients come back soon, and not all at the same moment", () => {
    const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
    const realRandom = Math.random;
    let seed = 1;
    Math.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let next: { fn: () => void; delay: number } | null = null;
    Object.assign(globalThis, { setTimeout: (fn: () => void, delay: number) => (next = { fn, delay }), clearTimeout: () => {} });
    try {
      /** When a client whose connection dropped at 0 tries again, for ten minutes, with a server that never answers. */
      const attempts = () => {
        let socket!: { onclose: () => void };
        const WS = class { constructor() { socket = this as any; } close() {} } as any;
        const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: WS, authStorage: null });
        const at: number[] = [];
        for (let now = 0; now < 600_000; ) {
          next = null;
          socket.onclose();
          now += next!.delay;
          at.push(now);
          next!.fn();
        }
        client.close();
        return at;
      };
      const clients = Array.from({ length: 500 }, attempts);
      // A plain restart takes less than that: nobody waits longer than they have to.
      for (const at of clients) expect(at.slice(0, 4)).toEqual([100, 300, 700, 1500]);
      // Doubling up to 10 seconds, the next attempt came this long after the server was back.
      for (const [down, doubling] of [[2000, 1100], [4000, 2300], [7000, 5700], [13_000, 9700]] as const) {
        const waits = clients.map((at) => at.find((t) => t >= down)! - down).sort((a, b) => a - b);
        expect(waits.at(-1)!).toBeLessThan(doubling + 10);
        expect(waits[250]!).toBeLessThan(doubling * 0.8);
        const together = new Map<number, number>();
        for (const w of waits) together.set(Math.floor(w / 100), (together.get(Math.floor(w / 100)) ?? 0) + 1);
        expect(Math.max(...together.values())).toBeLessThan(500 / 4);
      }
      // And a server that stays away isn't asked much more often than every 10 seconds.
      for (const at of clients) expect(at.filter((t) => t > 60_000).length).toBeLessThan(540 / 6);
    } finally {
      Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear });
      Math.random = realRandom;
    }
  });

  test("a connection that looks open is asked, kept if anything comes, and replaced if nothing does", async () => {
    await withDocument(async (page) => {
      const timers = holdTimers(10_000);
      const net = network();
      const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS });
      try {
        const seen: unknown[] = [];
        client.onUpdate("notes:list", {}, (v) => seen.push(v));
        await until(() => client.connectionState === "open");
        const first = net.last();
        const sub = first.sent.find((m) => m.type === "sub");

        // Shown again: asked, which is enough for the browser to notice a connection the server let go of. No limit.
        page.dispatchEvent(new Event("visibilitychange"));
        expect(first.sent.filter(isProbe)).toHaveLength(1);
        expect(timers.waiting()).toEqual([]);

        // Back online: any message shows it's alive, a large result that was on its way included.
        dispatchEvent(new Event("online"));
        dispatchEvent(new Event("online"));
        expect(first.sent.filter(isProbe)).toHaveLength(3);
        expect(timers.waiting().map((t) => t.delay)).toEqual([60_000]);
        first.answer({ type: "update", id: sub.id, ok: true, value: "large" });
        expect(timers.waiting()).toEqual([]);
        first.answer({ type: "update", id: 0, ok: false, error: 'Function ":default" not found.' }); // the answer itself is nobody's
        expect(seen).toEqual(["large"]);
        expect(net.sockets).toHaveLength(1);

        // Nothing for that long: a new connection, and a call nobody answered is rejected, not repeated.
        const lost = client.mutation("notes:add", {}).then(
          () => "resolved",
          (err: Error) => err.message,
        );
        dispatchEvent(new Event("online"));
        timers.waiting()[0]!.fn();
        expect(await lost).toContain("Connection lost");
        await until(() => net.sockets.length === 2 && client.connectionState === "open");
        first.answer({ type: "update", id: sub.id, ok: true, value: "late, from the old connection" });
        expect(net.last().sent.filter((m) => m.type === "sub" && m.path === "notes:list")).toHaveLength(1);
        expect(net.last().sent.filter((m) => m.type === "call")).toEqual([]);
        expect(seen).toEqual(["large"]);
      } finally {
        timers.restore();
        client.close();
      }
    });
  });

  test("a closed client no longer listens", async () => {
    await withDocument(async (page) => {
      const net = network();
      const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS });
      await until(() => client.connectionState === "open");
      client.close();
      const sent = net.last().sent.length;
      dispatchEvent(new Event("online"));
      page.dispatchEvent(new Event("visibilitychange"));
      await Bun.sleep(300);
      expect(net.sockets).toHaveLength(1);
      expect(net.last().sent).toHaveLength(sent);
      expect(client.connectionState).toBe("closed");
    });
  });

  test("without such events (Node, React Native) it works as before", async () => {
    const { addEventListener: add, removeEventListener: remove } = globalThis;
    Object.assign(globalThis, { addEventListener: undefined, removeEventListener: undefined });
    try {
      const net = network();
      const client = new OnebaseClient("http://onebase.test", { webSocketConstructor: net.WS });
      await until(() => client.connectionState === "open");
      net.last().drop();
      await until(() => net.sockets.length === 2 && client.connectionState === "open");
      client.close();
    } finally {
      Object.assign(globalThis, { addEventListener: add, removeEventListener: remove });
    }
  });
});

// What one /api/sync connection may rely on: messages take effect in the order they were sent,
// even when checking a token is slow, and a client that falls behind skips to the newest results but
// never misses anything else: one that can't be sent all of that is disconnected.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const schema = defineSchema({ blobs: defineTable({ version: v.number(), pad: v.string() }) });
const modules = {
  t: {
    whoami: query({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null }),
    whoamiNow: mutation({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null }),
    blob: query({ args: {}, handler: (ctx) => ctx.db.query("blobs").first() }),
    version: query({ args: {}, handler: async (ctx) => (await ctx.db.query("blobs").first())?.version ?? null }),
    big: query({ args: { size: v.number() }, handler: async (_ctx, { size }) => "x".repeat(size) }),
    write: mutation({
      args: { version: v.number(), size: v.number() },
      handler: async (ctx, { version, size }) => {
        const doc = { version, pad: "x".repeat(size) };
        const old = await ctx.db.query("blobs").first();
        if (old) await ctx.db.replace(old._id, doc);
        else await ctx.db.insert("blobs", doc);
      },
    }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let port: number;
/** How long the next checks of a "slow…" token take, first to last; then 100 ms. */
let delays: number[] = [];

const until = async (done: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end && !done(); ) await Bun.sleep(10);
  return done();
};

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-sync-connection-"));
  app = await startApp({
    schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, sessionRecheckMs: 50,
    auth: {
      authenticate: async (token) => {
        if (token.startsWith("slow")) await Bun.sleep(delays.shift() ?? 100);
        return { subject: token, tokenIdentifier: token };
      },
    },
  });
  port = app.server.port!;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const connect = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sync`);
  const got: any[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    got.push(...(m.type === "transition" ? [...m.updates, ...m.results] : [m]));
  };
  await new Promise((r) => (ws.onopen = r));
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  return {
    send,
    auth: (token: string | null) => send({ type: "auth", token }),
    whoami: (requestId: number) => send({ type: "call", requestId, kind: "mutation", path: "t:whoamiNow", args: {} }),
    result: async (requestId: number) => {
      await until(() => got.some((m) => m.requestId === requestId));
      return got.find((m) => m.requestId === requestId)?.value;
    },
    auths: () => got.filter((m) => m.type === "auth").map((m) => m.identity?.subject ?? null),
    lastUpdate: () => got.findLast((m) => m.type === "update")?.value,
    close: () => ws.close(),
  };
};

describe("auth messages on one connection", () => {
  for (const [name, next] of [["signing out", null], ["switching user", "userB"]] as const) {
    test(`${name} while the previous token is still being checked wins`, async () => {
      const c = await connect();
      c.auth("slowA");
      c.auth(next);
      c.send({ type: "sub", id: 1, path: "t:whoami", args: {} });
      c.whoami(1);
      expect(await c.result(1)).toBe(next);
      await Bun.sleep(200); // long enough for a late check to do damage
      c.whoami(2);
      expect(await c.result(2)).toBe(next);
      expect(c.lastUpdate()).toBe(next);
      // One answer each, in order: clients count them to know which is about their newest token.
      expect(c.auths()).toEqual(["slowA", next]);
      c.close();
    });
  }

  test("a call runs as the user it was sent under", async () => {
    const c = await connect();
    c.auth("slowA");
    c.whoami(1);
    c.auth("userB");
    c.whoami(2);
    expect(await c.result(1)).toBe("slowA");
    expect(await c.result(2)).toBe("userB");
    c.close();
  });

  test("a periodic re-check that ends after a sign-out changes nothing", async () => {
    delays = [0, 300];
    const c = await connect();
    c.auth("slowA");
    c.whoami(1);
    expect(await c.result(1)).toBe("slowA");
    expect(await until(() => delays.length === 0)).toBe(true); // the re-check has begun
    c.auth(null);
    c.whoami(2);
    expect(await c.result(2)).toBeNull();
    await Bun.sleep(400);
    c.whoami(3);
    expect(await c.result(3)).toBeNull();
    c.close();
  });
});

/**
 * A client on a plain socket, which can stop reading. Messages come out as the server framed them.
 * It answers pings like any WebSocket client, unless `answers` is off: then they are kept in `pings`.
 */
async function rawClient(answers = true) {
  const socket = net.connect(port, "127.0.0.1");
  const state = { got: [] as any[], closed: false, pings: [] as Buffer[] };
  const frame = (op: number, p: Buffer) => socket.write(Buffer.concat([Buffer.from([0x80 | op, 0x80 | p.length, 0, 0, 0, 0]), p])); // under 126 bytes; masked with zeros
  let buffer = Buffer.alloc(0);
  let open = false;
  socket.on("error", () => {});
  socket.on("close", () => (state.closed = true));
  socket.on("data", (d) => {
    buffer = Buffer.concat([buffer, d as Buffer]);
    if (!open) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      open = true;
      buffer = buffer.subarray(end + 4);
    }
    while (buffer.length >= 2) {
      const short = buffer[1]! & 127;
      const header = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (buffer.length < header) return;
      const size = short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short;
      if (buffer.length < header + size) return;
      const payload = buffer.subarray(header, header + size);
      if ((buffer[0]! & 15) === 1) state.got.push(JSON.parse(payload.toString()));
      if ((buffer[0]! & 15) === 9) answers ? frame(10, payload) : state.pings.push(Buffer.from(payload));
      buffer = buffer.subarray(header + size);
    }
  });
  socket.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await until(() => open);
  return Object.assign(state, {
    socket,
    send: (o: unknown) => void frame(1, Buffer.from(JSON.stringify(o))),
    /** Answers the newest ping, which says that everything before it was read. */
    answer: () => void frame(10, state.pings.splice(0).at(-1)!),
  });
}

const write = (version: number, size = 2 * 2 ** 20) => app.runtime.runMutation("t:write", { version, size });

test("a client that falls behind skips to the newest results, in order with its calls", async () => {
  await write(0);
  const healthy = await connect();
  healthy.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => healthy.lastUpdate()?.version === 0);
  const before = app.runtime.stats.connections;

  const slow = await rawClient();
  slow.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  slow.send({ type: "sub", id: 2, path: "t:version", args: {} });
  await until(() => slow.got.length === 2);
  slow.socket.pause();
  for (let i = 1; i <= 30; i++) {
    await write(i);
    await Bun.sleep(5);
  }
  // 60 MB of results later it is still connected: only the newest is kept for it.
  expect(app.runtime.stats.connections).toBe(before + 1);
  // Its own call commits version 31 while the results before that are still waiting.
  slow.send({ type: "call", requestId: 9, kind: "mutation", path: "t:write", args: { version: 31, size: 10 } });
  await until(() => healthy.lastUpdate()?.version === 31);
  slow.socket.resume();
  expect(await until(() => slow.got.some((m) => m.type === "transition"))).toBe(true);
  await write(32);
  expect(await until(() => slow.got.at(-1)?.value === 32 || slow.got.at(-1)?.value?.version === 32)).toBe(true);
  await Bun.sleep(50);

  const seen = (id: number) => slow.got.flatMap((m) => (m.type === "transition" ? m.updates : [m])).filter((m) => m.type === "update" && m.id === id).map((m) => m.value.version ?? m.value);
  for (const id of [1, 2]) {
    expect(seen(id)).toEqual([...seen(id)].sort((a, b) => a - b)); // never back to an older result
    expect(seen(id).at(-1)).toBe(32);
    expect(seen(id)).toContain(31); // with the answer to its own call
  }
  expect(seen(1).length).toBeLessThan(20);
  // Everyone else got everything.
  expect(healthy.lastUpdate()?.version).toBe(32);
  slow.socket.destroy();
  healthy.close();
}, 20_000);

test("results of a query that was unsubscribed while the client was behind aren't sent", async () => {
  await write(0);
  const slow = await rawClient();
  slow.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  slow.send({ type: "sub", id: 2, path: "t:version", args: {} });
  await until(() => slow.got.length === 2);
  slow.socket.pause();
  for (let i = 1; i <= 10; i++) {
    await write(i);
    await Bun.sleep(5);
  }
  slow.send({ type: "unsub", id: 2 });
  await Bun.sleep(100);
  slow.socket.resume();
  expect(await until(() => slow.got.at(-1)?.value?.version === 10)).toBe(true);
  await Bun.sleep(50);
  expect(slow.got.some((m) => m.id === 2 && m.value === 10)).toBe(false);
  slow.socket.destroy();
}, 20_000);

test("a client that doesn't read its answers is disconnected, not left with some missing", async () => {
  expect(await until(() => app.runtime.stats.connections === 0)).toBe(true); // the clients above are gone
  const slow = await rawClient();
  slow.socket.pause();
  for (let i = 1; i <= 20; i++) slow.send({ type: "call", requestId: i, kind: "query", path: "t:big", args: { size: 2 * 2 ** 20 } });
  // The server lets go while the client is still stalled, so it holds no memory for it.
  expect(await until(() => app.runtime.stats.connections === 0)).toBe(true);
  slow.socket.resume();
  expect(await until(() => slow.closed)).toBe(true);
}, 20_000);

test("a client that stops reading isn't sent results it doesn't read", async () => {
  await write(0, 200_000);
  const slow = await rawClient();
  slow.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => slow.got.length === 1);
  slow.socket.pause();
  for (let i = 1; i <= 60; i++) {
    await write(i, 200_000);
    await Bun.sleep(5);
  }
  slow.socket.resume();
  expect(await until(() => slow.got.at(-1)?.value?.version === 60)).toBe(true);
  // 12 MB of results: at most the first 1 MB was on its way, wherever the system kept it. Without
  // a limit it's what fits in the system's buffers, 20 or more.
  expect(slow.got.length).toBeLessThan(12);
  slow.socket.destroy();
}, 20_000);

test("new results wait until the client says it has read the last ones, but not a new query's first", async () => {
  await write(0);
  const slow = await rawClient(false);
  const versions = (id: number) => slow.got.filter((m) => m.id === id).map((m) => m.value.version ?? m.value);
  slow.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => slow.pings.length === 1);
  await write(1);
  await write(2);
  slow.send({ type: "sub", id: 2, path: "t:version", args: {} });
  expect(await until(() => versions(2).length === 1)).toBe(true);
  await write(3);
  await Bun.sleep(100);
  expect(versions(1)).toEqual([0]);
  expect(versions(2)).toEqual([2]);
  slow.answer();
  expect(await until(() => versions(1).length === 2)).toBe(true);
  await until(() => slow.pings.length > 0);
  slow.answer();
  expect(await until(() => versions(2).length === 2)).toBe(true);
  expect(versions(1)).toEqual([0, 3]);
  expect(versions(2)).toEqual([2, 3]);
  slow.socket.destroy();
}, 20_000);

test("a client that can't answer pings still gets its results", async () => {
  await write(0);
  const slow = await rawClient(false);
  slow.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => slow.got.length === 1);
  for (let i = 1; i <= 3; i++) await write(i);
  expect(await until(() => slow.got.at(-1)?.value?.version === 3, 8000)).toBe(true); // after 5 s without an answer
  for (let i = 4; i <= 8; i++) {
    await write(i);
    expect(await until(() => slow.got.at(-1)?.value?.version === i, 1000)).toBe(true); // and from then on at once
  }
  slow.socket.destroy();
}, 20_000);

test("clients that stop and go on at random never go back, and all end on the newest results", async () => {
  await write(0, 1000);
  const clients = await Promise.all(Array.from({ length: 12 }, () => rawClient()));
  for (const c of clients) for (const [id, path] of [[1, "t:blob"], [2, "t:version"]] as const) c.send({ type: "sub", id, path, args: {} });
  await until(() => clients.every((c) => c.got.length === 2));
  for (let i = 1; i <= 150; i++) {
    for (const c of clients) {
      if (Math.random() < 0.1) c.socket.isPaused() ? c.socket.resume() : c.socket.pause();
      if (Math.random() < 0.02) c.send({ type: "sub", id: 1, path: "t:blob", args: {} }); // starts over
    }
    await write(i, Math.floor(Math.random() * 400_000));
    if (i % 3 === 0) await Bun.sleep(5);
  }
  for (const c of clients) c.socket.resume();
  const seen = (c: (typeof clients)[number], id: number) => c.got.filter((m) => m.id === id).map((m) => m.value.version ?? m.value);
  expect(await until(() => clients.every((c) => [1, 2].every((id) => seen(c, id).at(-1) === 150)))).toBe(true);
  await Bun.sleep(100);
  for (const c of clients) {
    for (const id of [1, 2]) {
      expect(seen(c, id)).toEqual([...seen(c, id)].sort((a, b) => a - b));
      expect(seen(c, id).at(-1)).toBe(150);
    }
    c.socket.destroy();
  }
}, 20_000);

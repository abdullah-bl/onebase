// What one /api/sync connection may rely on: messages take effect in the order they were sent,
// even when checking a token is slow, and a client that stops reading is disconnected rather than
// left connected with messages missing.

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

test("a client that stops reading is disconnected, not left with missing updates", async () => {
  const frame = (o: unknown) => {
    const p = Buffer.from(JSON.stringify(o)); // under 126 bytes; masked with zeros
    return Buffer.concat([Buffer.from([0x81, 0x80 | p.length, 0, 0, 0, 0]), p]);
  };
  const write = (version: number) => app.runtime.runMutation("t:write", { version, size: 2 * 2 ** 20 });
  await write(0);
  const healthy = await connect();
  healthy.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => healthy.lastUpdate()?.version === 0);
  const before = app.runtime.stats.connections;

  const socket = net.connect(port, "127.0.0.1");
  let bytes = 0;
  let closed = false;
  socket.on("data", (d) => (bytes += d.length));
  socket.on("error", () => {});
  socket.on("close", () => (closed = true));
  socket.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await until(() => bytes > 0);
  socket.write(frame({ type: "sub", id: 1, path: "t:blob", args: {} }));
  await until(() => bytes > 2 * 2 ** 20);
  expect(app.runtime.stats.connections).toBe(before + 1);

  socket.pause();
  for (let i = 1; i <= 30; i++) {
    await write(i);
    await Bun.sleep(5);
  }
  // The server lets go while the client is still stalled, so it holds no memory for it.
  expect(await until(() => app.runtime.stats.connections === before)).toBe(true);
  socket.resume();
  expect(await until(() => closed)).toBe(true);
  // One that keeps reading got everything.
  expect(await until(() => healthy.lastUpdate()?.version === 30)).toBe(true);
  healthy.close();
}, 20_000);

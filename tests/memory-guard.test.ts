// Near its memory limit the server turns new connections away and lets go of clients that aren't
// reading, instead of being killed along with everyone who is connected.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { memoryLimit } from "../src/engine/driver";
import { memoryGauge, memoryStatFile } from "../src/engine/memory";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const root = mkdtempSync(join(tmpdir(), "onebase-memory-"));
const MB = 2 ** 20;
const use = { used: 0, limit: 1000 * MB, sockets: 0 };
let app: Awaited<ReturnType<typeof startApp>>;

const schema = defineSchema({ blobs: defineTable({ version: v.number(), pad: v.string() }) });
const modules = {
  t: {
    blob: query({ args: {}, handler: (ctx) => ctx.db.query("blobs").order("desc").first() }),
    version: query({ args: {}, handler: async (ctx) => (await ctx.db.query("blobs").order("desc").first())?.version ?? null }),
    write: mutation({ args: { version: v.number(), size: v.optional(v.number()) }, handler: (ctx, { version, size }) => ctx.db.insert("blobs", { version, pad: "x".repeat(size ?? 2 * MB) }) }),
  },
};

const until = async (done: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end && !done(); ) await Bun.sleep(10);
  return done();
};
const connect = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/sync`);
  const c = { ws, open: false, closed: false, last: null as any };
  ws.onopen = () => (c.open = true);
  ws.onclose = () => (c.closed = true);
  ws.onmessage = (e) => (c.last = JSON.parse(String(e.data)));
  await until(() => c.open || c.closed);
  return c;
};

beforeAll(async () => {
  app = await startApp({ schema, modules, dataDir: join(root, "data"), port: 0, hostname: "127.0.0.1", dev: false, quiet: true, memoryUse: () => use });
});
afterAll(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

test("new connections are refused while memory is short, and those already open stay", async () => {
  use.used = 100 * MB;
  const first = await connect();
  expect(first.open).toBe(true);

  use.used = 900 * MB;
  await Bun.sleep(250);
  const res = await fetch(`http://127.0.0.1:${app.server.port}/api/sync`, { headers: { Upgrade: "websocket", Connection: "Upgrade" } });
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("5");
  expect((await connect()).open).toBe(false);
  expect(app.runtime.stats.refused).toBe(2);
  expect(first.closed).toBe(false);
  // Everything else is still answered.
  expect((await fetch(`http://127.0.0.1:${app.server.port}/api/health`)).status).toBe(200);

  use.used = 100 * MB;
  await Bun.sleep(250);
  const again = await connect();
  expect(again.open).toBe(true);
  again.ws.close();
  first.ws.close();
  expect(await until(() => app.runtime.stats.connections === 0)).toBe(true);
});

test("with nobody connected, a client is let in however much memory is in use", async () => {
  use.used = 100 * MB;
  const one = await connect();
  use.used = 990 * MB;
  await Bun.sleep(250);
  one.ws.close();
  await until(() => app.runtime.stats.connections === 0);
  const next = await connect();
  expect(next.open).toBe(true);
  next.ws.close();
  await until(() => app.runtime.stats.connections === 0);
});

test("clients that aren't reading are let go when memory is short; the others stay", async () => {
  use.used = 100 * MB;
  await app.runtime.runMutation("t:write", { version: 0 });
  const healthy = await connect();
  healthy.ws.send('{"type":"sub","id":1,"path":"t:blob","args":{}}');
  await until(() => healthy.last?.value?.version === 0);

  const slow = net.connect(app.server.port!, "127.0.0.1");
  let bytes = 0;
  slow.on("error", () => {});
  slow.on("data", (d) => (bytes += d.length));
  slow.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await until(() => bytes > 0);
  const sub = Buffer.from('{"type":"sub","id":1,"path":"t:blob","args":{}}');
  slow.write(Buffer.concat([Buffer.from([0x81, 0x80 | sub.length, 0, 0, 0, 0]), sub]));
  await until(() => bytes > 2 * MB);
  slow.pause();
  for (let i = 1; i <= 15; i++) {
    await app.runtime.runMutation("t:write", { version: i });
    await Bun.sleep(5);
  }
  await Bun.sleep(250);
  expect(app.runtime.stats.connections).toBe(2); // behind, but memory is fine

  use.used = 800 * MB;
  expect(await until(() => app.runtime.stats.connections === 1)).toBe(true);
  expect(app.runtime.stats.droppedSlow).toBe(1);
  expect(healthy.closed).toBe(false);
  expect(await until(() => healthy.last?.value?.version === 15)).toBe(true);
  use.used = 0;
  slow.destroy();
  healthy.ws.close();
}, 20_000);

/** A client on a plain socket. It answers pings itself, or keeps them in `pings` with `answers` off. */
async function rawClient(answers = true, port = app.server.port!) {
  const socket = net.connect(port, "127.0.0.1");
  const c = { got: [] as any[], pings: [] as Buffer[], pinged: 0, closed: false };
  const frame = (op: number, p: Buffer) => socket.write(Buffer.concat([Buffer.from([0x80 | op, 0x80 | p.length, 0, 0, 0, 0]), p])); // under 126 bytes; masked with zeros
  let buffer = Buffer.alloc(0);
  let open = false;
  socket.on("error", () => {});
  socket.on("close", () => (c.closed = true));
  socket.on("data", (d: Buffer) => {
    buffer = Buffer.concat([buffer, d]);
    if (!open) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      open = true;
      buffer = buffer.subarray(end + 4);
    }
    while (buffer.length >= 2) {
      const short = buffer[1]!;
      const header = short === 127 ? 10 : short === 126 ? 4 : 2;
      if (buffer.length < header) return;
      const end = header + (short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short);
      if (buffer.length < end) return;
      const payload = Buffer.from(buffer.subarray(header, end));
      if ((buffer[0]! & 15) === 1) c.got.push(JSON.parse(payload.toString()));
      if ((buffer[0]! & 15) === 9) {
        c.pinged++;
        answers ? frame(10, payload) : c.pings.push(payload);
      }
      buffer = buffer.subarray(end);
    }
  });
  socket.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await until(() => open);
  return Object.assign(c, {
    socket,
    send: (o: unknown) => void frame(1, Buffer.from(JSON.stringify(o))),
    pong: (payload: Buffer) => void frame(10, payload),
    versions: (id = 1): number[] => c.got.filter((m) => m.type === "update" && m.id === id).map((m) => m.value.version ?? m.value),
  });
}
const write = (version: number, size = 100_000) => app.runtime.runMutation("t:write", { version, size });
/** Says how much memory sockets hold, and waits until the server has looked. */
const socketsHold = async (bytes: number) => {
  use.sockets = bytes;
  await Bun.sleep(250);
};
const watching = async (answers: boolean) => {
  const c = await rawClient(answers);
  c.send({ type: "sub", id: 1, path: "t:blob", args: {} });
  await until(() => c.pinged > 0);
  return c;
};

test("while sockets hold too much memory, new results wait until a client has read the last ones", async () => {
  await write(0);
  const c = await watching(false);
  // Before that, a client that hasn't answered yet gets every result, and no more pings.
  for (const i of [1, 2, 3]) {
    await write(i);
    expect(await until(() => c.versions().at(-1) === i)).toBe(true);
  }
  expect(c.pinged).toBe(1);
  c.pong(c.pings.pop()!); // so it's one that answers

  await socketsHold(300 * MB);
  expect(c.pinged).toBe(2);
  await write(4);
  await write(5);
  await Bun.sleep(100);
  expect(c.versions()).toEqual([0, 1, 2, 3]);
  c.pong(c.pings.pop()!);
  expect(await until(() => c.versions().length === 5)).toBe(true);
  expect(c.versions()).toEqual([0, 1, 2, 3, 5]);

  // One that never says so gets the newest result when there is room again.
  await write(6);
  await write(7);
  await Bun.sleep(100);
  expect(c.versions().at(-1)).toBe(5);
  await socketsHold(0);
  expect(await until(() => c.versions().at(-1) === 7)).toBe(true);
  expect(c.versions()).toEqual([0, 1, 2, 3, 5, 7]);

  // Bun's own ping, which it sends when nothing else was sent for a while, does as well.
  await socketsHold(300 * MB);
  await write(8);
  await Bun.sleep(100);
  expect(c.versions().at(-1)).toBe(7);
  c.pong(Buffer.alloc(0));
  expect(await until(() => c.versions().at(-1) === 8)).toBe(true);
  await socketsHold(0);
  c.socket.destroy();
}, 20_000);

test("a client that never answers pings gets every result, whatever sockets hold", async () => {
  await write(0);
  const c = await watching(false);
  await socketsHold(300 * MB);
  for (let i = 1; i <= 5; i++) {
    await write(i);
    expect(await until(() => c.versions().at(-1) === i)).toBe(true);
  }
  await socketsHold(0);
  c.socket.destroy();
}, 20_000);

test("clients that stop and go on at random never go back, and all end on the newest results", async () => {
  await write(0, 1000);
  const clients = await Promise.all(Array.from({ length: 12 }, () => rawClient()));
  for (const c of clients) for (const [id, path] of [[1, "t:blob"], [2, "t:version"]] as const) c.send({ type: "sub", id, path, args: {} });
  await until(() => clients.every((c) => c.got.length === 2));
  for (let i = 1; i <= 200; i++) {
    for (const c of clients) {
      if (Math.random() < 0.1) c.socket.isPaused() ? c.socket.resume() : c.socket.pause();
      if (Math.random() < 0.02) c.send({ type: "sub", id: 1, path: "t:blob", args: {} }); // starts over
    }
    if (i % 25 === 0) use.sockets = use.sockets ? 0 : 300 * MB;
    await write(i, Math.floor(Math.random() * 400_000));
    if (i % 3 === 0) await Bun.sleep(10);
  }
  use.sockets = 300 * MB;
  for (const c of clients) c.socket.resume();
  expect(await until(() => clients.every((c) => c.versions(1).at(-1) === 200 && c.versions(2).at(-1) === 200))).toBe(true);
  await Bun.sleep(100);
  for (const c of clients) {
    for (const id of [1, 2]) {
      expect(c.versions(id)).toEqual([...c.versions(id)].sort((a, b) => a - b));
      expect(c.versions(id).at(-1)).toBe(200);
    }
    c.socket.destroy();
  }
  await socketsHold(0);
}, 20_000);

test("the gauge reads the nearest cgroup limit, without the file cache", () => {
  const cgroup = join(root, "cgroup");
  const self = join(root, "self");
  mkdirSync(join(cgroup, "system.slice/onebase.service"), { recursive: true });
  writeFileSync(self, "0::/system.slice/onebase.service\n");
  expect(memoryGauge(cgroup, self)).toBeNull(); // no limit anywhere

  const put = (dir: string, max: string) => {
    writeFileSync(join(cgroup, dir, "memory.max"), `${max}\n`);
    writeFileSync(join(cgroup, dir, "memory.current"), "1000\n");
    writeFileSync(join(cgroup, dir, "memory.stat"), "anon 100\nfile 700\nsock 60\ninactive_file 200\nactive_file 500\n");
  };
  put("system.slice/onebase.service", "max");
  put("system.slice", "4000");
  expect(memoryGauge(cgroup, self)!()).toEqual({ used: 300, limit: 4000, sockets: 60 });
  put("system.slice/onebase.service", "2000");
  const gauge = memoryGauge(cgroup, self)!;
  expect(gauge()).toEqual({ used: 300, limit: 2000, sockets: 60 });
  put("system.slice/onebase.service", "max"); // raised while running
  expect(gauge()).toBeNull();
  expect(memoryGauge(cgroup, join(root, "missing"))).toBeNull(); // not Linux
  expect(memoryStatFile(cgroup, self)).toBe(join(cgroup, "system.slice/onebase.service/memory.stat"));
  expect(memoryStatFile(join(root, "missing"), self)).toBeNull();
  expect(memoryStatFile(cgroup, join(root, "missing"))).toBeNull();
});

test("the server may use the machine's memory, or less where a limit is set", () => {
  const gauge = (limit: number) => () => ({ used: 1, limit });
  expect(memoryLimit(null)).toBe(totalmem()); // no limit, or not Linux
  expect(memoryLimit(() => null)).toBe(totalmem()); // one that was lifted
  expect(memoryLimit(gauge(64 * MB))).toBe(64 * MB);
  expect(memoryLimit(gauge(totalmem() * 2))).toBe(totalmem()); // more than there is
});

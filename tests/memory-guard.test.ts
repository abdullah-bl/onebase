// Near its memory limit the server turns new connections away and lets go of clients that aren't
// reading, instead of being killed along with everyone who is connected.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { memoryGauge, memoryStatFile } from "../src/engine/memory";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const root = mkdtempSync(join(tmpdir(), "onebase-memory-"));
const MB = 2 ** 20;
const use = { used: 0, limit: 1000 * MB };
let app: Awaited<ReturnType<typeof startApp>>;

const schema = defineSchema({ blobs: defineTable({ version: v.number(), pad: v.string() }) });
const modules = {
  t: {
    blob: query({ args: {}, handler: (ctx) => ctx.db.query("blobs").order("desc").first() }),
    write: mutation({ args: { version: v.number() }, handler: (ctx, { version }) => ctx.db.insert("blobs", { version, pad: "x".repeat(2 * MB) }) }),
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

test("the gauge reads the nearest cgroup limit, without the file cache", () => {
  const cgroup = join(root, "cgroup");
  const self = join(root, "self");
  mkdirSync(join(cgroup, "system.slice/onebase.service"), { recursive: true });
  writeFileSync(self, "0::/system.slice/onebase.service\n");
  expect(memoryGauge(cgroup, self)).toBeNull(); // no limit anywhere

  const put = (dir: string, max: string) => {
    writeFileSync(join(cgroup, dir, "memory.max"), `${max}\n`);
    writeFileSync(join(cgroup, dir, "memory.current"), "1000\n");
    writeFileSync(join(cgroup, dir, "memory.stat"), "anon 100\nfile 700\ninactive_file 200\nactive_file 500\n");
  };
  put("system.slice/onebase.service", "max");
  put("system.slice", "4000");
  expect(memoryGauge(cgroup, self)!()).toEqual({ used: 300, limit: 4000 });
  put("system.slice/onebase.service", "2000");
  const gauge = memoryGauge(cgroup, self)!;
  expect(gauge()).toEqual({ used: 300, limit: 2000 });
  put("system.slice/onebase.service", "max"); // raised while running
  expect(gauge()).toBeNull();
  expect(memoryGauge(cgroup, join(root, "missing"))).toBeNull(); // not Linux
  expect(memoryStatFile(cgroup, self)).toBe(join(cgroup, "system.slice/onebase.service/memory.stat"));
  expect(memoryStatFile(join(root, "missing"), self)).toBeNull();
  expect(memoryStatFile(cgroup, join(root, "missing"))).toBeNull();
});

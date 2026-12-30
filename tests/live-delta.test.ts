// A live query's update carries what changed, and a reconnect carries nothing that didn't. Whatever
// is sent, a client must end up with exactly what a fresh query returns: that is what most of this
// file checks, on random changes, drops, sign-ins and results of every shape.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient } from "../src/client";
import { bundleProject } from "../src/deploy";
import { checksum, editsBetween, LiveResult, MIN_CHARS, Sent } from "../src/engine/delta";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";

const schema = defineSchema({
  rows: defineTable({ pos: v.number(), owner: v.optional(v.string()), text: v.string(), data: v.optional(v.any()) }).index("by_pos", ["pos"]).index("by_owner", ["owner"]),
});
const id = v.id("rows");
let unread = 0;
const all = (ctx: any) => ctx.db.query("rows").withIndex("by_pos").collect();
const modules = {
  t: {
    // One query for each shape of result.
    list: query({ args: {}, handler: all }),
    window: query({ args: { n: v.number() }, handler: async (ctx, { n }) => (await ctx.db.query("rows").withIndex("by_pos").order("desc").take(n)).reverse() }),
    page: query({ args: { paginationOpts: v.any() }, handler: (ctx, { paginationOpts }) => ctx.db.query("rows").withIndex("by_pos").paginate(paginationOpts) }),
    nested: query({
      args: {},
      handler: async (ctx) => {
        const rows = await all(ctx);
        return { total: rows.length, groups: [0, 1, 2].map((g) => ({ g, rows: rows.filter((r: any) => r.pos % 3 === g) })), last: rows.at(-1) ?? null, texts: rows.map((r: any) => r.text) };
      },
    }),
    // No _id, and equal rows.
    anonymous: query({ args: {}, handler: async (ctx) => (await all(ctx)).map((r: any) => ({ kind: `kind ${r.pos % 4} of the rows here`, data: r.data ?? null })) }),
    // The same documents more than once.
    twice: query({ args: {}, handler: async (ctx) => { const rows = await all(ctx); return [...rows, ...rows.slice(0, 5)]; } }),
    texts: query({ args: {}, handler: async (ctx) => (await all(ctx)).map((r: any) => r.text) }),
    byId: query({ args: {}, handler: async (ctx) => Object.fromEntries((await all(ctx)).map((r: any) => [r._id, r])) }),
    // Its answer comes from the server's memory, not the database.
    unread: query({ args: {}, handler: async () => ({ unread, rows: Array.from({ length: 50 }, (_, i) => row(i)) }) }),
    count: query({ args: {}, handler: async (ctx) => (await all(ctx)).length }),
    joined: query({ args: {}, handler: async (ctx) => (await all(ctx)).map((r: any) => r.text).join("\n") }),
    mine: query({
      args: {},
      handler: async (ctx) => {
        const me = (await ctx.auth.getUserIdentity())?.subject ?? "nobody";
        return { me, rows: await ctx.db.query("rows").withIndex("by_owner", (q) => q.eq("owner", me)).collect() };
      },
    }),
    fails: query({
      args: {},
      handler: async (ctx) => {
        const rows = await all(ctx);
        if (rows.length % 5 === 0) throw new Error("Five of them");
        return rows;
      },
    }),
    add: mutation({ args: { rows: v.array(v.any()) }, handler: async (ctx, { rows }) => { for (const r of rows) await ctx.db.insert("rows", r); } }),
    edit: mutation({ args: { edits: v.array(v.object({ id, set: v.any() })) }, handler: async (ctx, { edits }) => { for (const e of edits) if (await ctx.db.get(e.id)) await ctx.db.patch(e.id, e.set); } }),
    remove: mutation({ args: { ids: v.array(id) }, handler: async (ctx, { ids }) => { for (const i of ids) if (await ctx.db.get(i)) await ctx.db.delete(i); } }),
  },
};
const shapes: [string, Record<string, unknown>][] = [
  ["t:list", {}], ["t:window", { n: 12 }], ["t:page", { paginationOpts: { numItems: 15, cursor: null } }], ["t:nested", {}], ["t:anonymous", {}], ["t:twice", {}],
  ["t:texts", {}], ["t:byId", {}], ["t:count", {}], ["t:joined", {}], ["t:mine", {}], ["t:fails", {}],
];

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let base: string;
const open = () =>
  startApp({
    schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true,
    auth: { authenticate: async (token) => ({ subject: token, tokenIdentifier: token }) },
  });

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-delta-"));
  app = await open();
  base = `http://127.0.0.1:${app.server.port}`;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const call = async (kind: string, path: string, args: unknown, token: string | null = null) => {
  const res = await fetch(`${base}/api/${kind}`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ path, args }) });
  const body = (await res.json()) as any;
  return body.status === "success" ? { ok: true, value: body.value } : { ok: false, error: body.errorMessage };
};
const until = async (done: () => boolean | Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (await done()) return true;
  return done();
};
/** Always the same "random" numbers. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const row = (pos: number, more: object = {}) => ({ pos, text: `Row ${pos}: something that people write in a row like this one, and a little more of it, so that twenty of them are worth a delta. ${"And more. ".repeat(6)}`, ...more });
const empty = async () => call("mutation", "t:remove", { ids: ((await call("query", "t:list", {})).value as any[]).map((r) => r._id) });

/** Speaks the protocol by hand: every message as text, and the bytes of the updates among them. */
const socket = async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/sync`);
  const got: string[] = [];
  ws.onmessage = (e) => void got.push(String(e.data));
  await new Promise((r) => (ws.onopen = r));
  const next = async () => {
    await until(() => got.length > 0);
    return got.shift()!;
  };
  return { got, next, json: async () => JSON.parse(await next()), send: (m: unknown) => ws.send(JSON.stringify(m)), close: () => ws.close() };
};

describe("edits between two results", () => {
  /** What a client does with them. */
  const apply = (text: string, edits: (string | number)[]) => {
    let out = "";
    for (let i = 0; i < edits.length; i++) out += typeof edits[i] === "string" ? edits[i] : text.slice(edits[i] as number, edits[++i] as number);
    return out;
  };

  test("give exactly the new text, for any two texts, and are far smaller for small changes", () => {
    const r = random(1);
    const pick = <T>(list: T[]) => list[Math.floor(r() * list.length)]!;
    const words = ["},{", "[{", "}]", '"', "\\", "é", "😀", "\ud83d", "\ude00", " ", "plain", "\n", "[", "]", "{}", ",", "12", "null"];
    const thing = (depth = 0): unknown => {
      const k = r();
      if (k < 0.3 || depth > 3) return Array.from({ length: 1 + Math.floor(r() * 6) }, () => pick(words)).join("");
      if (k < 0.45) return pick([0, -0, 1.5, 1e21, null, true, NaN, 5e-324]);
      if (k < 0.7) return Array.from({ length: Math.floor(r() * 5) }, () => thing(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(r() * 5) }, (_, i) => [`${pick(words)}${i}`, thing(depth + 1)]));
    };
    let sent = 0;
    for (let n = 0; n < 3000; n++) {
      const list = Array.from({ length: Math.floor(r() * (r() < 0.3 ? 20 : 300)) }, (_, i) => (r() < 0.9 ? { _id: `id${i}`, a: thing(), b: "padding ".repeat(r() * 20) } : thing()));
      const wrap = pick([(x: unknown[]) => x, (x: unknown[]) => ({ page: x, isDone: false }), (x: unknown[]) => ({ a: { b: x }, c: x.slice(3) })]);
      const next = [...list];
      for (let changes = Math.floor(r() * 5); changes--; ) {
        const at = Math.floor(r() * next.length);
        const kind = r();
        if (kind < 0.4) next[at] = { _id: `id${at}`, a: thing() };
        else if (kind < 0.6) next.splice(at, 1);
        else if (kind < 0.8) next.splice(at, 0, thing());
        else if (kind < 0.9) next.reverse();
        else next.push(...next.slice(0, 3));
      }
      const a = JSON.stringify(wrap(list));
      const b = JSON.stringify(r() < 0.05 ? thing() : wrap(next)) ?? "null";
      const edits = editsBetween(a, b);
      if (edits === null) continue;
      sent++;
      expect(apply(a, JSON.parse(edits))).toBe(b);
      expect(b.length).toBeGreaterThanOrEqual(MIN_CHARS);
      expect(edits.length).toBeLessThan(b.length / 10);
    }
    expect(sent).toBeGreaterThan(1000);
  });

  test("are for a small change in a large result only", () => {
    const list = (n: number, changed = 0) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ _id: `id${i}`, text: `${i < changed ? "new" : "old"} ${"text ".repeat(20)}` })));
    expect(list(30).length).toBeLessThan(MIN_CHARS);
    expect(editsBetween(list(30), list(30, 1))).toBeNull(); // small
    expect(new LiveResult(list(30)).tag).toBeNull(); // so it has no name either, and nothing is kept for it
    expect(editsBetween(list(100), list(100, 1))).not.toBeNull();
    expect(editsBetween(list(100), list(100, 5))).not.toBeNull();
    expect(editsBetween(list(100), list(100, 11))).toBeNull(); // more than a tenth of it is new
    expect(editsBetween(list(100), list(30))).toBeNull(); // became small
  });

  test("the checksum notices any one character, wherever it is, in results of any size", () => {
    const text = JSON.stringify(Array.from({ length: 2000 }, (_, i) => row(i)));
    const right = checksum(text);
    for (let at = 0; at < text.length; at += 997) expect(checksum(`${text.slice(0, at)}\u0000${text.slice(at + 1)}`)).not.toBe(right);
  });

  test("cost what changed, not what the result holds", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ _id: `id${i}`, ...row(i) }));
    const size = (next: unknown[]) => editsBetween(JSON.stringify(rows), JSON.stringify(next))?.length ?? Infinity;
    expect(size(rows.with(500, { _id: "id500", ...row(77) }))).toBeLessThan(200); // edited
    expect(size([...rows.slice(1), { _id: "new", ...row(1000) }])).toBeLessThan(300); // the newest 1,000 of a growing list
    expect(size(rows.filter((_, i) => i % 200))).toBeLessThan(300);
    expect(size([...rows.slice(500), ...rows.slice(0, 500)])).toBeLessThan(100); // moved
    expect(size(rows.map((r, i) => (i % 100 ? r : { ...r, text: "x" })))).toBeLessThan(1500);
    expect(size(rows.map((r) => ({ ...r, text: r.text.toUpperCase() })))).toBe(Infinity); // everything changed: the whole result is better
    // Many equal rows are no more work than different ones.
    const same = Array.from({ length: 50_000 }, () => ({ a: "one of the many equal rows" }));
    const started = performance.now();
    expect(editsBetween(JSON.stringify(same), JSON.stringify([{ a: "x".repeat(600) }, ...same.slice(9), { a: 2 }]))!.length).toBeLessThan(1000);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a delta never builds on what the subscription sent as another user", () => {
    const [a, b] = [0, 1].map((n) => new LiveResult(JSON.stringify({ rows: Array.from({ length: 20 }, (_, i) => row(i)), n })));
    const [ann, bob] = [{}, {}];
    const kind = (text: string) => Object.keys(JSON.parse(text)).find((k) => ["same", "delta", "value"].includes(k));
    const sent = new Sent(null);
    expect(kind(sent.message(1, a!, ann))).toBe("value");
    expect(kind(sent.message(1, b!, bob))).toBe("value");
    expect(kind(sent.message(1, a!, bob))).toBe("delta");
    expect(kind(sent.message(1, a!, ann))).toBe("same");
    sent.clear();
    expect(kind(sent.message(1, a!, ann))).toBe("value");
    expect(checksum(a!.json)).not.toBe(checksum(b!.json));
  });
});

describe("the messages", () => {
  test("a client that doesn't ask for deltas gets what it always got", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 30 }, (_, i) => row(i)) });
    const c = await socket();
    c.send({ type: "sub", id: 7, path: "t:list", args: {} });
    const whole = async () => JSON.stringify((await call("query", "t:list", {})).value);
    expect(await c.next()).toBe(`{"type":"update","id":7,"ok":true,"value":${await whole()}}`);
    await call("mutation", "t:add", { rows: [row(30)] });
    expect(await c.next()).toBe(`{"type":"update","id":7,"ok":true,"value":${await whole()}}`);
    c.send({ type: "call", requestId: 9, kind: "mutation", path: "t:add", args: { rows: [row(31)] } });
    expect(await c.next()).toBe(`{"type":"transition","updates":[{"type":"update","id":7,"ok":true,"value":${await whole()}}],"results":[{"type":"result","requestId":9,"ok":true,"value":null}]}`);
    c.close();
  });

  test("one changed row costs one row, alone and with the mutation that changed it", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 200 }, (_, i) => row(i)) });
    const c = await socket();
    c.send({ type: "sub", id: 1, path: "t:window", args: { n: 150 }, delta: true });
    c.send({ type: "sub", id: 2, path: "t:count", args: {}, delta: true });
    const first = await c.next();
    expect(first.length).toBeGreaterThan(15_000);
    expect(await c.next()).toBe('{"type":"update","id":2,"ok":true,"value":200}'); // too small for a tag
    await call("mutation", "t:add", { rows: [row(200)] });
    const messages = [await c.next(), await c.next()].map((m) => ({ size: m.length, ...JSON.parse(m) })).sort((a, b) => a.id - b.id);
    expect(messages[0]).toMatchObject({ id: 1, ok: true, from: JSON.parse(first).tag });
    expect(messages[0].size).toBeLessThan(500);
    c.send({ type: "call", requestId: 9, kind: "mutation", path: "t:add", args: { rows: [row(201)] } });
    const transition = await c.next();
    expect(transition.length).toBeLessThan(800);
    expect(JSON.parse(transition).updates.find((u: any) => u.id === 1).from).toBe(messages[0].tag);
    // Unsubscribed and subscribed again: everything, as the client may have forgotten it.
    c.send({ type: "unsub", id: 1 });
    c.send({ type: "sub", id: 1, path: "t:window", args: { n: 150 }, delta: true });
    expect((await c.json()).value).toHaveLength(150);
    c.close();
  });

  test("a new connection that names the current result gets no data; any other name gets all of it", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 50 }, (_, i) => row(i)) });
    const sub = async (have: unknown, token: string | null = null, path = "t:list") => {
      const c = await socket();
      if (token) {
        c.send({ type: "auth", token });
        await c.next();
      }
      c.send({ type: "sub", id: 1, path, args: {}, delta: true, have });
      const m = await c.json();
      c.close();
      return m;
    };
    const { tag, value } = await sub(undefined);
    expect(value).toHaveLength(50);
    expect(await sub(tag)).toEqual({ type: "update", id: 1, ok: true, same: tag });
    // The name says what the result is, so another process (or this one restarted) knows it too.
    await app.close();
    app = await open();
    base = `http://127.0.0.1:${app.server.port}`;
    expect(await sub(tag)).toEqual({ type: "update", id: 1, ok: true, same: tag });
    for (const other of ["", "x", `${tag}x`, 5, null, {}, tag.toLowerCase()]) expect((await sub(other)).value).toHaveLength(50);
    // Another user's result has another name, unless it is the same result.
    await call("mutation", "t:add", { rows: Array.from({ length: 20 }, (_, i) => row(i, { owner: i % 2 ? "ann" : "bob" })) });
    const ann = await sub(undefined, "ann", "t:mine");
    expect((await sub(ann.tag, "bob", "t:mine")).value.me).toBe("bob");
    expect((await sub(ann.tag, "ann", "t:mine")).same).toBe(ann.tag);
    await call("mutation", "t:add", { rows: [row(50)] });
    expect((await sub(tag)).value).toHaveLength(71);
  });

  test("switching user on an open connection never sends the difference between two users", async () => {
    await call("mutation", "t:add", { rows: Array.from({ length: 60 }, (_, i) => row(i, { owner: i % 2 ? "ann" : "bob" })) });
    const c = await socket();
    c.send({ type: "auth", token: "ann" });
    await c.next();
    c.send({ type: "sub", id: 1, path: "t:mine", args: {}, delta: true });
    expect((await c.json()).value.me).toBe("ann");
    c.send({ type: "auth", token: "bob" });
    await c.next();
    expect((await c.json()).value.me).toBe("bob");
    c.send({ type: "auth", token: "bob" }); // a refreshed token
    await c.next();
    expect((await c.json()).same).toBeString();
    c.close();
  });

  test("after a deploy a client gets the difference to what the old code gave it, and nobody the old code's result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onebase-delta-deploy-"));
    const own = await startApp({ schema: defineSchema({}), modules: {}, dataDir: dir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    const code = async (version: string) => {
      const at = join(dir, version, "onebase");
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "schema.ts"), `import { defineSchema } from "onebase/server"; export default defineSchema({});`);
      writeFileSync(join(at, "q.ts"), `import { query } from "onebase/server"; const rows = Array.from({ length: 100 }, (_, i) => ({ i, text: "a row of some length, as rows are" }));
        export const changed = query({ args: {}, handler: async () => ({ version: "${version}", rows }) }); export const steady = query({ args: {}, handler: async () => ({ rows }) });`);
      return (await bundleProject(at)).code;
    };
    const open = async (have: Record<string, string> = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${own.server.port}/api/sync`);
      const got: any[] = [];
      ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
      await new Promise((r) => (ws.onopen = r));
      for (const path of ["q:changed", "q:steady"]) ws.send(JSON.stringify({ type: "sub", id: path, path, args: {}, delta: true, have: have[path] }));
      return { got, ws };
    };
    try {
      await own.runtime.deploy({ code: await code("one") });
      const a = await open();
      await until(() => a.got.length === 2);
      const tags = Object.fromEntries(a.got.map((m) => [m.id, m.tag]));
      await own.runtime.deploy({ code: await code("two") });
      await until(() => a.got.length === 3);
      expect(a.got[2]).toMatchObject({ id: "q:changed", from: tags["q:changed"] });
      expect(JSON.stringify(a.got[2].delta)).toContain("tw");
      const b = await open(tags); // back after the deploy, with the old code's results
      await until(() => b.got.length === 2);
      expect(b.got.find((m) => m.id === "q:changed").value.version).toBe("two");
      expect(b.got.find((m) => m.id === "q:steady").same).toBe(tags["q:steady"]);
      a.ws.close();
      b.ws.close();
    } finally {
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a query that reads no documents re-runs late: whoever joins meanwhile gets the old result, then the difference to it", async () => {
    unread = 1;
    const c = await socket();
    c.send({ type: "sub", id: 1, path: "t:unread", args: {}, delta: true });
    const first = await c.json();
    expect(first.value.unread).toBe(1);
    unread = 2;
    await call("mutation", "t:add", { rows: [row(0)] }); // less than a second after its last run
    const d = await socket();
    d.send({ type: "sub", id: 1, path: "t:unread", args: {}, delta: true, have: first.tag });
    expect((await d.json()).same).toBe(first.tag);
    const now = checksum(JSON.stringify({ ...first.value, unread: 2 }));
    for (const socket of [c, d]) expect(await socket.json()).toMatchObject({ from: first.tag, check: now });
    c.close();
    d.close();
  });

  test("ONEBASE_LIVE_DELTAS=off sends whole results to everyone", async () => {
    process.env.ONEBASE_LIVE_DELTAS = "off";
    const dir = mkdtempSync(join(tmpdir(), "onebase-delta-off-"));
    const off = await startApp({ schema, modules, dataDir: dir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    const ws = new WebSocket(`ws://127.0.0.1:${off.server.port}/api/sync`);
    try {
      const got: any[] = [];
      ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
      ws.onopen = () => ws.send(JSON.stringify({ type: "sub", id: 1, path: "t:list", args: {}, delta: true }));
      await until(() => got.length === 1);
      await off.runtime.runMutation("t:add", { rows: Array.from({ length: 30 }, (_, i) => row(i)) });
      await until(() => got.length === 2);
      await off.runtime.runMutation("t:add", { rows: [row(30)] });
      await until(() => got.length === 3);
      expect(got.map((m) => m.value.length)).toEqual([0, 30, 31]);
      expect(got.some((m) => "tag" in m)).toBe(false);
    } finally {
      delete process.env.ONEBASE_LIVE_DELTAS;
      ws.close();
      await off.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a client that fell behind gets the difference to what it last got, or everything", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 200 }, (_, i) => row(i, { data: "x".repeat(20_000) })) });
    // Reads nothing until told to, so that results wait for it on the server.
    const received: Buffer[] = [];
    const tcp = net.connect(app.server.port!, "127.0.0.1");
    await new Promise<void>((r) => tcp.once("connect", () => r()));
    tcp.write("GET /api/sync HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    await new Promise<void>((r) => tcp.once("data", () => r()));
    tcp.pause();
    tcp.on("data", (b) => received.push(b as Buffer));
    tcp.pause();
    const frame = (m: unknown) => {
      const body = Buffer.from(JSON.stringify(m)); // under 126 bytes
      return Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body]);
    };
    for (const n of [1, 2, 3, 4]) tcp.write(frame({ type: "sub", id: n, path: "t:window", args: { n: 200 - n }, delta: true }));
    await Bun.sleep(300);
    const rows = (await call("query", "t:list", {})).value as any[];
    for (let i = 0; i < 6; i++) await call("mutation", "t:edit", { edits: [{ id: rows[100 + i]._id, set: { text: `edited ${i}` } }] });
    await Bun.sleep(100);
    const messages = () => {
      const data = Buffer.concat(received);
      const out: any[] = [];
      for (let at = 0; at + 10 <= data.length; ) {
        const short = data[at + 1]! & 127;
        const size = short === 127 ? Number(data.readBigUInt64BE(at + 2)) : short === 126 ? data.readUInt16BE(at + 2) : short;
        const start = at + (short === 127 ? 10 : short === 126 ? 4 : 2);
        if (start + size > data.length) break;
        const payload = data.subarray(start, start + size);
        if ((data[at]! & 15) === 9) tcp.write(Buffer.concat([Buffer.from([0x8a, 0x80 | size, 0, 0, 0, 0]), payload])); // answers a ping
        else out.push(JSON.parse(payload.toString()));
        at = start + size;
      }
      return out;
    };
    tcp.resume();
    const truth = await Promise.all([1, 2, 3, 4].map(async (n) => JSON.stringify((await call("query", "t:window", { n: 200 - n })).value)));
    const texts = new Map<number, string>();
    const replay = () => {
      texts.clear();
      for (const m of messages()) {
        if (m.value) texts.set(m.id, JSON.stringify(m.value));
        else {
          expect(Bun.hash(m.from)).toBe(Bun.hash(new LiveResult(texts.get(m.id)!).tag!)); // starts from exactly what this client has
          texts.set(m.id, apply(texts.get(m.id)!, m.delta));
          expect(checksum(texts.get(m.id)!)).toBe(m.check);
        }
      }
      return truth.every((t, i) => texts.get(i + 1) === t);
    };
    const apply = (text: string, e: any[]) => e.reduce((out, part, i) => (typeof part === "string" ? out + part : typeof e[i + 1] === "number" && countNumbers(e, i) % 2 === 0 ? out + text.slice(part, e[i + 1]) : out), "");
    const countNumbers = (e: any[], i: number) => e.slice(0, i).filter((x) => typeof x === "number").length;
    expect(await until(replay)).toBe(true);
    const got = messages();
    expect(got.length).toBeLessThan(4 * 7); // not every result in between
    expect(got.filter((m) => m.value).length).toBe(4); // caught up without sending any of them whole again
    tcp.destroy();
  });
});

describe("the client", () => {
  /** A client whose connection can be dropped, and what it received. */
  const connect = (opts: ConstructorParameters<typeof OnebaseClient>[1] = {}) => {
    const sockets: WebSocket[] = [];
    const messages: string[] = [];
    /** Lets a test change what arrives. */
    const wire = { alter: (text: string) => text };
    class Recorded extends WebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
      override set onmessage(f: any) {
        super.onmessage = (e: MessageEvent) => {
          const data = wire.alter(String(e.data));
          messages.push(data);
          f({ data });
        };
      }
    }
    const client = new OnebaseClient(base, { webSocketConstructor: Recorded as any, authStorage: null, ...opts });
    const drop = () => {
      (client as any).retryMs = 1;
      sockets.at(-1)!.close();
    };
    return { client, messages, wire, drop, sockets };
  };

  test("unchanged documents stay the same objects, and an app that changes results in place still gets the right ones", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 20 }, (_, i) => row(i, { data: { tags: ["a", "b"], n: i } })) });
    const { client, drop, messages } = connect();
    const seen: any[][] = [];
    client.onUpdate("t:list", {}, (rows: any) => void seen.push(rows));
    const doubled: any[] = [];
    client.onUpdate("t:twice", {}, (rows: any) => void doubled.push(rows));
    await until(() => seen.length === 1 && doubled.length === 1);
    await call("mutation", "t:edit", { edits: [{ id: seen[0]![3]._id, set: { text: "changed" } }] });
    await until(() => seen.length === 2 && doubled.length === 2);
    expect(seen[1]!.filter((r, i) => r !== seen[0]![i]).map((r) => r.text)).toEqual(["changed"]);
    expect(seen[1]![3].data).toBe(seen[0]![3].data); // nor do the unchanged parts of a changed one
    // Found by _id when they move, and never the same object at two places.
    await call("mutation", "t:add", { rows: [row(-1)] });
    await until(() => seen.length === 3 && doubled.length === 3);
    expect(seen[2]!.slice(1).every((r, i) => r === seen[1]![i])).toBe(true);
    expect(new Set(doubled[2]).size).toBe(26);

    // Sorted, edited and emptied by the app: the next result is right all the same.
    seen[2]!.reverse();
    seen[2]![0].text = "the app's own";
    seen[2]![1].data.tags.push("more");
    seen[2]![2].data = new Map();
    seen[2]!.splice(4, 3);
    await call("mutation", "t:edit", { edits: [{ id: seen[2]![5]._id, set: { text: "changed too" } }] });
    await until(() => seen.length === 4);
    expect(messages.at(-1)).toContain('"delta"');
    expect(seen[3]).toEqual((await call("query", "t:list", {})).value as any);

    // Nothing changed while away: no data, and nothing to tell the app.
    messages.length = 0;
    drop();
    await until(() => messages.length === 2);
    expect(messages.every((m) => m.includes('"same"'))).toBe(true);
    await Bun.sleep(20);
    expect(seen.length).toBe(4);
    client.close();
  });

  test("an app's own change in place that the server then confirms still arrives as a new result", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 20 }, (_, i) => row(i)) });
    const { client, messages } = connect();
    const seen: any[] = [];
    client.onUpdate("t:list", {}, (rows: any) => void seen.push({ rows, first: rows[0], text: rows[0].text }));
    await until(() => seen.length === 1);
    // As in `row.done = true; toggle(row)`: a memoized row shows the change only if it gets another object.
    seen[0].first.text = "done";
    await call("mutation", "t:edit", { edits: [{ id: seen[0].first._id, set: { text: "done" } }] });
    await until(() => seen.length === 2);
    expect(messages.at(-1)).toContain('"delta"');
    expect(seen[1].text).toBe("done");
    expect(seen[1].rows).not.toBe(seen[0].rows);
    expect(seen[1].first).not.toBe(seen[0].first);
    // Nor is an update lost when the app made it something JSON can't hold.
    seen[1].first.self = seen[1].first;
    await call("mutation", "t:edit", { edits: [{ id: seen[1].first._id, set: { text: "done again" } }] });
    await until(() => seen.length === 3);
    expect(seen[2].rows).toEqual((await call("query", "t:list", {})).value);
    client.close();
  });

  test("a delta that doesn't fit is never shown: the client asks for whole results, for every query, once", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 20 }, (_, i) => row(i)) });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const breakIt: ((m: any) => void)[] = [
        (m) => (m.from = "another"), (m) => m.check++, (m) => (m.delta[1] -= 1), (m) => m.delta.splice(0, 2), (m) => (m.delta = null), (m) => (m.delta[0] = "[]"), (m) => delete m.from,
      ];
      for (const change of breakIt) {
        warn.mockClear();
        const { client, wire, messages, drop } = connect();
        const seen: any[] = [];
        client.onUpdate("t:list", {}, (rows: any) => void seen.push(rows));
        // One delta that doesn't fit is enough: another query of this client gets no more of them either.
        let other: any;
        client.onUpdate("t:nested", {}, (value: any) => (other = value));
        await until(() => seen.length === 1 && other);
        wire.alter = (text) => {
          const m = JSON.parse(text);
          if (m.delta) change(m);
          return JSON.stringify(m);
        };
        for (let i = 0; i < 2; i++) {
          await call("mutation", "t:edit", { edits: [{ id: seen[0][5]._id, set: { text: `edit ${Math.random()}` } }] });
          const truth = (await call("query", "t:list", {})).value;
          const nested = (await call("query", "t:nested", {})).value;
          await until(() => Bun.deepEquals(seen.at(-1), truth) && Bun.deepEquals(other, nested));
          expect(seen.at(-1)).toEqual(truth);
          expect(other).toEqual(nested);
          if (!i) messages.length = 0;
        }
        expect(warn).toHaveBeenCalledTimes(1);
        const whole = () => messages.length >= 2 && !messages.some((m) => m.includes('"delta"') || m.includes('"tag"') || m.includes('"same"'));
        expect(whole()).toBe(true); // as without deltas, also on the next connection
        messages.length = 0;
        drop();
        await until(whole);
        expect(whole()).toBe(true);
        client.close();
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("a result kept offline that is shown again after a reconnect doesn't stay", async () => {
    await empty();
    await call("mutation", "t:add", { rows: Array.from({ length: 20 }, (_, i) => row(i, { owner: "ann" })) });
    const saved = new Map<string, string>();
    const storage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, x: string) => void saved.set(k, x), removeItem: (k: string) => void saved.delete(k) };
    const start = () => {
      const c = connect({ offline: { storage } });
      c.client.setAuth("ann");
      return c;
    };
    const first = start();
    await until(() => first.client.connectionState === "open");
    let shown: any;
    first.client.onUpdate("t:mine", {}, (r: any) => (shown = r));
    await until(() => shown?.rows.length === 20);
    first.client.close();
    await call("mutation", "t:edit", { edits: [{ id: shown.rows[0]._id, set: { text: "newer" } }] });

    const second = start();
    await until(() => second.messages.some((m) => m.includes('"auth"'))); // so the kept result waits for the next answer
    second.client.onUpdate("t:mine", {}, (r: any) => (shown = r));
    await until(() => shown.rows[0].text === "newer");
    second.drop();
    await until(() => second.messages.some((m) => m.includes('"same"')));
    expect(shown.rows[0].text).toBe("newer");
    second.client.close();
  });

  // LIVE_DELTA_STEPS=5000 for a long run.
  const steps = Number(process.env.LIVE_DELTA_STEPS ?? 250);
  test(`${steps} random changes, drops, sign-ins and re-subscriptions: always what a fresh query returns`, async () => {
    await empty();
    const r = random(Number(process.env.LIVE_DELTA_SEED ?? 42));
    const upTo = (n: number) => Math.floor(r() * n);
    const odd = [null, -0, 0.1 + 0.2, 1e21, "", "},{", '"}],[{"', "\\", "\u2028", "é😀", "\ud83d", { "1": 1, b: { c: [] }, "a b": "}]" }, [[], [{}], [{ x: 1 }, { x: 1 }]], "long ".repeat(200), { _id: "not an id" }];
    const some = () => odd[upTo(odd.length)]!;
    const fresh = () => ({ pos: upTo(60), text: r() < 0.7 ? `Text ${upTo(1000)} that is as long as such texts are, or longer. ${"More of it. ".repeat(upTo(40))}` : String(some()), ...(r() < 0.5 ? { data: some() } : {}), ...(r() < 0.6 ? { owner: r() < 0.5 ? "ann" : "bob" } : {}) });
    await call("mutation", "t:add", { rows: Array.from({ length: 40 }, fresh) });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const failed = spyOn(console, "error").mockImplementation(() => {});
    const { client, messages, drop } = connect();
    let token: string | null = null;
    const shown = new Map<string, { ok: boolean; value?: unknown }>();
    const stops = new Map<string, () => void>();
    const start = ([path, args]: (typeof shapes)[number]) =>
      stops.set(path, client.subscribe(path as any, args, (u) => {
        shown.set(path, u.ok ? { ok: true, value: structuredClone(u.value) } : { ok: false });
        // Some apps do this to what they get. Not with t:list: an optimistic update that ends without
        // a new result shows the last object again, with the app's changes in it.
        const list: any = u.ok && path !== "t:list" && r() < 0.2 ? ((u.value as any)?.rows ?? (u.value as any)?.page ?? u.value) : null;
        if (!Array.isArray(list)) return;
        if (r() < 0.5) list.reverse();
        for (const x of list) if (x && typeof x === "object" && r() < 0.3) (x as any).text = "mine";
      }));
    const changes: Promise<unknown>[] = [];
    const stop = (path: string) => {
      stops.get(path)!();
      stops.delete(path);
      shown.delete(path);
    };
    for (const shape of shapes) start(shape);
    try {
      for (let step = 0; step < steps; step++) {
        const rows = (await call("query", "t:list", {})).value as any[];
        const one = () => rows[upTo(rows.length)]?._id;
        for (let k = 1 + upTo(3); k--; ) {
          // Over HTTP it's someone else's change; through the client, its own, with or without an optimistic update.
          const own = r() < 0.4;
          const change = (path: string, args: any) =>
            own
              ? client.mutation(path as any, args, r() < 0.5 ? { optimisticUpdate: (store: any) => { const l = store.getQuery("t:list", {}); if (l) store.setQuery("t:list", {}, [{ guess: true }, ...l.slice(1)]); } } : {}).catch(() => {})
              : call("mutation", path, args);
          const what = r();
          let done: Promise<unknown> | undefined;
          if (what < 0.25 && rows.length < 80) done = change("t:add", { rows: Array.from({ length: 1 + upTo(3) }, fresh) });
          else if (what < 0.55 && rows.length) done = change("t:edit", { edits: Array.from({ length: 1 + upTo(r() < 0.1 ? 60 : 3) }, () => ({ id: one(), set: fresh() })) });
          else if (what < 0.7 && rows.length) done = change("t:remove", { ids: Array.from({ length: 1 + upTo(3) }, one) });
          else if (what < 0.78) drop();
          else if (what < 0.86) client.setAuth((token = [null, "ann", "bob"][upTo(3)]!));
          else if (what < 0.95) {
            const shape = shapes[upTo(shapes.length)]!;
            if (stops.has(shape[0])) stop(shape[0]);
            if (r() < 0.8) start(shape);
          } else for (const shape of shapes) if (!stops.has(shape[0])) start(shape);
          if (done) changes.push(done);
          if (r() < 0.5) await done;
        }
        if (r() < 0.3) continue; // compared later, after more of the same
        const wrong: string[] = [];
        for (const [path, args] of shapes) {
          if (!stops.has(path)) continue;
          let truth: any;
          const right = await until(async () => {
            truth = await call("query", path, args, token);
            const now = shown.get(path);
            return now !== undefined && now.ok === truth.ok && (!now.ok || JSON.stringify(now.value) === JSON.stringify(truth.value));
          });
          if (!right) wrong.push(`step ${step}, ${path}: shows ${JSON.stringify(shown.get(path))?.slice(0, 300)}, not ${JSON.stringify(truth).slice(0, 300)}`);
        }
        expect(wrong).toEqual([]);
      }
      await Promise.all(changes); // the last ones may still be under way
      // It was about deltas: they were sent, and each one fitted.
      const count = (what: string) => messages.filter((m) => m.includes(`"${what}":`)).length;
      expect(count("delta")).toBeGreaterThan(steps / 4);
      expect(count("same")).toBeGreaterThan(steps / 25);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("didn't fit"))).toEqual([]);
      if (process.env.LIVE_DELTA_STEPS) console.log({ messages: messages.length, delta: count("delta"), same: count("same"), whole: count("tag") - count("delta") });
    } finally {
      warn.mockRestore();
      failed.mockRestore();
      client.close();
    }
  }, 60_000 + steps * 200);
});

// Odd input from a client, on a server in production mode: it's refused with an error that says
// what's wrong (and nothing about the rest of the app), or stored so that it can be found again.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { action, defineSchema, defineTable, internalMutation, mutation, query } from "../src/server";
import { v, validate } from "../src/values";

const schema = defineSchema({
  items: defineTable({ k: v.string() }).index("by_k", ["k"]),
  loose: defineTable({ x: v.any() }),
});
const modules = {
  t: {
    add: mutation({ args: { k: v.string() }, handler: (ctx, args) => ctx.db.insert("items", args) }),
    byIndex: query({ args: { k: v.string() }, handler: async (ctx, { k }) => (await ctx.db.query("items").withIndex("by_k", (q) => q.eq("k", k)).collect()).map((d) => d.k) }),
    byFilter: query({ args: { k: v.string() }, handler: async (ctx, { k }) => (await ctx.db.query("items").filter({ k }).collect()).map((d) => d.k) }),
    addLoose: mutation({ args: { x: v.any() }, handler: (ctx, args) => ctx.db.insert("loose", args) }),
    loose: query({ args: {}, handler: async (ctx) => (await ctx.db.query("loose").order("desc").first())?.x }),
    echo: query({ args: { x: v.any() }, handler: async (_ctx, { x }) => typeof x }),
    callsMissing: action({ args: {}, handler: (ctx) => ctx.runQuery("t:gone" as any, {}) }),
    secretJob: internalMutation({ args: {}, handler: async () => null }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-input-errors-"));
  app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = async (kind: string, body: string) => {
  const res = await fetch(`http://127.0.0.1:${app.server.port}/api/${kind}`, { method: "POST", body });
  return { status: res.status, ...((await res.json()) as any) };
};
const call = (kind: string, path: string, args: unknown) => post(kind, JSON.stringify({ path, args }));
const nested = (levels: number) => "[".repeat(levels) + "]".repeat(levels);

/** Sends messages on a fresh connection and returns the first `n` answers. */
const overSocket = async (messages: string[], n = messages.length) => {
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/sync`);
  const got: any[] = [];
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  for (const m of messages) ws.send(m);
  for (let i = 0; i < 200 && got.length < n; i++) await Bun.sleep(10);
  ws.close();
  return got;
};

describe("undeclared fields", () => {
  for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    test(`"${key}" is refused like any other`, async () => {
      const res = await post("mutation", `{"path":"t:add","args":{"k":"a","${key}":{"junk":1}}}`);
      expect(res).toMatchObject({ status: "error", errorMessage: expect.stringContaining(`args.${key} is not allowed`) });
    });
  }

  test("a declared field with such a name must really be there", () => {
    const val = v.object({ constructor: v.any() });
    expect(validate(val, {})).toEqual(["value.constructor is required (expected v.any())"]);
    expect(validate(val, { constructor: 1 })).toEqual([]);
    expect(validate(v.object({ toString: v.optional(v.string()) }), {})).toEqual([]);
  });
});

describe("an unknown function", () => {
  test("doesn't tell a client what other functions there are", async () => {
    expect((await call("query", "t:nope", {})).errorMessage).toBe('Function "t:nope" not found.');
    expect((await call("query", "nope:nope", {})).errorMessage).toBe('Function "nope:nope" not found.');
    const [sub, result] = await overSocket([`{"type":"sub","id":1,"path":"t:nope"}`, `{"type":"call","requestId":1,"kind":"mutation","path":"t:nope"}`]);
    expect(sub.error).toBe('Function "t:nope" not found.');
    expect(result.error).toBe('Function "t:nope" not found.');
  });

  test("called by an action doesn't either", async () => {
    expect((await call("action", "t:callsMissing", {})).errorMessage).toBe('Function "t:gone" not found.');
  });

  test("is still explained to server code and the log", async () => {
    const err = await app.runtime.runQuery("t:nope", {}).catch((e) => e);
    expect(err.message).toContain('Functions in "t": t:add');
  });
});

describe("a call without a path", () => {
  for (const body of ["null", "[]", "1", '""', "{}", '{"path":5}', '{"path":null}', '{"path":{"a":1}}']) {
    test(`over HTTP: ${body}`, async () => {
      expect(await post("query", body)).toMatchObject({ status: "error", errorMessage: expect.stringContaining("Body must be JSON: {") });
    });
  }

  test("over the WebSocket", async () => {
    const [sub, result] = await overSocket([`{"type":"sub","id":1}`, `{"type":"call","requestId":7,"kind":"query","path":5}`]);
    expect(sub).toMatchObject({ type: "update", id: 1, ok: false, error: expect.stringContaining('"path"') });
    expect(result).toMatchObject({ type: "result", requestId: 7, ok: false, error: expect.stringContaining('"path"') });
  });
});

describe("deeply nested values", () => {
  test("are stored up to the limit and refused with a reason past it", async () => {
    expect((await post("mutation", `{"path":"t:addLoose","args":{"x":${nested(999)}}}`)).status).toBe("success");
    expect(JSON.stringify((await call("query", "t:loose", {})).value)).toBe(nested(999));
    for (const levels of [1000, 5000, 200_000]) {
      const { errorMessage } = await post("mutation", `{"path":"t:addLoose","args":{"x":${nested(levels)}}}`);
      expect(errorMessage).toContain("nested more than 1,000 levels deep");
      expect(errorMessage.length).toBeLessThan(200);
    }
  });

  test("as a query's arguments", async () => {
    expect((await post("query", `{"path":"t:echo","args":{"x":${nested(200_000)}}}`)).errorMessage).toContain("nested more than 1,000 levels deep");
    const [sub] = await overSocket([`{"type":"sub","id":1,"path":"t:echo","args":{"x":${nested(200_000)}}}`]);
    expect(sub.error).toContain("nested more than 1,000 levels deep");
  });
});

describe("half of a surrogate pair", () => {
  const cut = "hi 👋".slice(0, 4); // what .slice() leaves of a cut emoji

  test("is stored as � and found by the text it was saved with", async () => {
    expect((await call("mutation", "t:add", { k: cut })).status).toBe("success");
    for (const path of ["t:byIndex", "t:byFilter"]) {
      expect((await call("query", path, { k: cut })).value).toEqual(["hi \ufffd"]);
      expect((await call("query", path, { k: "hi \ufffd" })).value).toEqual(["hi \ufffd"]);
    }
  });

  test("a live query asking for it sees new matches", async () => {
    const k = `live ${cut}`;
    const got = await overSocket([JSON.stringify({ type: "sub", id: 1, path: "t:byIndex", args: { k } }), JSON.stringify({ type: "call", requestId: 1, kind: "mutation", path: "t:add", args: { k } })]);
    const updates = got.flatMap((m) => (m.type === "transition" ? m.updates : [m])).filter((m) => m.type === "update");
    expect(updates.at(-1).value).toEqual(["live hi \ufffd"]);
  });

  test("whole emoji, keys and text that only looks like an escape are left alone", async () => {
    const x = { "👋": "👩‍👩‍👧", path: "C:\\ud800\\", [cut]: [cut] };
    await call("mutation", "t:addLoose", { x });
    expect((await call("query", "t:loose", {})).value).toEqual({ "👋": "👩‍👩‍👧", path: "C:\\ud800\\", "hi \ufffd": ["hi \ufffd"] });
  });
});

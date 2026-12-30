// usePaginatedQuery against a real server: what loadMore costs, and what the reader sees meanwhile.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { OnebaseClient, usePaginatedQuery } from "../src/client/react";
import { defineSchema, defineTable, mutation, paginationOptsValidator, query } from "../src/server";
import { v } from "../src/values";
import { renderHook, type Rendered } from "./render-hook";

const SIZE = 10;
const schema = defineSchema({ notes: defineTable({ room: v.string(), n: v.number(), text: v.string() }).index("by_room", ["room", "n"]) });
const inRoom = (ctx: any, room: string) => ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", room));
const modules = {
  notes: {
    page: query({
      args: { room: v.string(), paginationOpts: paginationOptsValidator },
      handler: async (ctx, { room, paginationOpts }) => {
        if (room === "broken" && paginationOpts.cursor) throw new Error("This page is broken");
        return await inRoom(ctx, room).paginate(paginationOpts);
      },
    }),
    all: query({ args: { room: v.string() }, handler: async (ctx, { room }) => (await inRoom(ctx, room).collect()).map((d: any) => d.n) }),
    add: mutation({
      args: { room: v.string(), ns: v.array(v.number()) },
      handler: async (ctx, { room, ns }) => {
        for (const n of ns) await ctx.db.insert("notes", { room, n, text: "x".repeat(200) });
      },
    }),
    remove: mutation({
      args: { room: v.string(), n: v.number() },
      handler: async (ctx, { room, n }) => {
        const doc = await ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", room).eq("n", n)).first();
        if (doc) await ctx.db.delete(doc._id);
      },
    }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let url: string;
let client: OnebaseClient;
/** What went over the WebSocket: subscriptions opened and closed, and the size of what came back. */
const sent = { sub: 0, unsub: 0, bytes: 0 };
let socket: WebSocket | undefined;

class CountingSocket extends WebSocket {
  constructor(address: string) {
    super(address);
    socket = this;
    this.addEventListener("message", (e) => (sent.bytes += String(e.data).length));
  }
  override send(data: string) {
    const { type } = JSON.parse(data);
    if (type === "sub" || type === "unsub") sent[type as "sub" | "unsub"]++;
    super.send(data);
  }
}

const newClient = () => new OnebaseClient(url, { webSocketConstructor: CountingSocket as any, authStorage: null });
const add = (room: string, ns: number[]) => app.runtime.runMutation("notes:add", { room, ns });
const all = async (room: string) => (await app.runtime.runQuery("notes:all", { room })).value as number[];

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-paginated-"));
  app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
  url = `http://127.0.0.1:${app.server.port}`;
  await add("long", Array.from({ length: 30 * SIZE }, (_, i) => i));
  await add("other", Array.from({ length: 3 * SIZE }, (_, i) => 10_000 + i));
  await add("broken", Array.from({ length: 3 * SIZE }, (_, i) => i));
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  client = newClient();
});
afterEach(() => client.close());

type List = ReturnType<typeof usePaginatedQuery>;
const open: Rendered<List>[] = [];
const paginated = (args: { room: string } | "skip") => () => usePaginatedQuery("notes:page", args, { initialNumItems: SIZE });
function mount(args: { room: string } | "skip", strict = false) {
  const list = renderHook(paginated(args), { context: () => client, strict });
  open.push(list);
  return list;
}
afterEach(() => open.splice(0).forEach((l) => l.unmount()));

const ns = (value: List | undefined) => (value?.results as any[] | undefined)?.map((d) => d.n as number) ?? [];
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
async function until(what: () => unknown) {
  for (const end = Date.now() + 5000; !what(); await Bun.sleep(1)) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
}
async function loadMore(list: Rendered<List>, count = SIZE) {
  await until(() => list.current.status === "CanLoadMore");
  const from = list.renders.length;
  list.current.loadMore(count);
  await until(() => list.renders.length > from && list.current.status !== "LoadingMore");
}
/** Subscriptions the client still holds. */
const held = () => (client as any).subs.size as number;

describe("usePaginatedQuery", () => {
  test("loadMore asks for the new page and the one before it, however many are loaded", async () => {
    const list = mount({ room: "long" });
    const costs: { sub: number; unsub: number; bytes: number }[] = [];
    for (let page = 2; page <= 20; page++) {
      await until(() => list.current.status === "CanLoadMore");
      const before = { ...sent };
      await loadMore(list);
      await client.query("notes:all", { room: "nobody" }); // answered after everything asked before it
      costs.push({ sub: sent.sub - before.sub, unsub: sent.unsub - before.unsub, bytes: sent.bytes - before.bytes });
      expect(ns(list.current)).toEqual(range(0, page * SIZE));
    }
    for (const cost of costs) {
      expect(cost).toMatchObject({ sub: 2, unsub: 1 });
      expect(cost.bytes).toBeLessThan(costs[0]!.bytes * 1.2);
    }
    expect(held()).toBe(20);
    list.unmount();
    expect(held()).toBe(0);
  });

  test("every loaded page stays live, and rows added or removed at the page edges show once", async () => {
    await add("edges", range(0, 4 * SIZE).map((i) => i * 10));
    const list = mount({ room: "edges" });
    await loadMore(list);
    await until(() => list.current.status === "CanLoadMore");
    // During this loadMore: a new row right after the last one shown, one right before it, and the last one goes.
    const last = ns(list.current).at(-1)!;
    list.current.loadMore(SIZE);
    await Promise.all([add("edges", [last + 1, last - 1, 5]), app.runtime.runMutation("notes:remove", { room: "edges", n: last })]);
    await until(() => list.current.status === "CanLoadMore" && ns(list.current).includes(5));
    const table = await all("edges");
    await until(() => Bun.deepEquals(ns(list.current), table.slice(0, ns(list.current).length)));
    expect(ns(list.current)).toContain(last + 1);
    expect(ns(list.current)).toContain(last - 1);
    // Pages that kept their subscription still hear about changes.
    await add("edges", [1]);
    await until(() => ns(list.current)[1] === 1);
    for (const r of list.renders) expect(new Set(ns(r.value)).size).toBe(ns(r.value).length);
  });

  test("other args while pages load: the rows of the old ones never come back", async () => {
    const list = mount({ room: "long" });
    await loadMore(list);
    await until(() => list.current.status === "CanLoadMore");
    list.current.loadMore(SIZE);
    list.rerender(paginated({ room: "other" }));
    const from = list.renders.length; // the render with the new args still has the old rows, before its effects run
    await until(() => list.current.status === "CanLoadMore");
    await loadMore(list);
    expect(ns(list.current)).toEqual(range(10_000, 2 * SIZE));
    for (const r of list.renders.slice(from)) expect(ns(r.value).filter((n) => n < 10_000)).toEqual([]);
    expect(held()).toBe(2);

    list.rerender(paginated("skip"));
    await until(() => list.current.status === "LoadingFirstPage");
    expect(ns(list.current)).toEqual([]);
    expect(held()).toBe(0);
  });

  test("another client gets every loaded page, and the first one keeps none", async () => {
    const list = mount({ room: "long" });
    await loadMore(list);
    const [first, second] = [client, newClient()];
    client = second;
    list.rerender();
    expect([(first as any).subs.size, (second as any).subs.size]).toEqual([0, 2]);
    first.close();
    await add("long", [0.5]);
    await until(() => ns(list.current).includes(0.5));
    await app.runtime.runMutation("notes:remove", { room: "long", n: 0.5 });
    await until(() => !ns(list.current).includes(0.5));
  });

  test("strict mode's double effects leave one subscription for each page", async () => {
    const list = mount({ room: "long" }, true);
    await loadMore(list);
    await loadMore(list);
    expect(ns(list.current)).toEqual(range(0, 3 * SIZE));
    expect(held()).toBe(3);
    list.unmount();
    expect(held()).toBe(0);
  });

  test("loadMore called twice at once loads one page", async () => {
    const list = mount({ room: "long" });
    await until(() => list.current.status === "CanLoadMore");
    const { loadMore: more } = list.current;
    more(SIZE);
    more(SIZE);
    await until(() => ns(list.current).length > SIZE);
    expect(ns(list.current)).toEqual(range(0, 2 * SIZE));
    expect(held()).toBe(2);
  });

  test("a page that fails throws, and leaves nothing subscribed", async () => {
    const list = mount({ room: "broken" });
    await until(() => list.current.status === "CanLoadMore");
    list.current.loadMore(SIZE);
    await until(() => list.renders.at(-1)!.error);
    expect(() => list.current).toThrow("Server Error in notes:page");
    expect(held()).toBe(0);
  });

  test("a connection lost during loadMore: every page is there and live after reconnecting", async () => {
    await add("drop", range(0, 5 * SIZE));
    const list = mount({ room: "drop" });
    await loadMore(list);
    await loadMore(list);
    await until(() => list.current.status === "CanLoadMore");
    list.current.loadMore(SIZE);
    socket!.close();
    await add("drop", [0.5]); // missed while disconnected
    await until(() => list.current.status === "CanLoadMore" && ns(list.current).includes(0.5));
    await until(() => ns(list.current).length === 4 * SIZE + 1);
    expect(ns(list.current)).toEqual((await all("drop")).slice(0, 4 * SIZE + 1));
    await add("drop", [1.5]);
    await until(() => ns(list.current).includes(1.5));
  });

  test("random loads, writes, args and disconnects: always the table's rows, none twice", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const rooms = ["r1", "r2"];
    for (const [i, room] of rooms.entries()) await add(room, range(0, 40).map((n) => i * 100_000 + n * 100));
    let room = rooms[0]!;
    const list = mount({ room }, true);
    const settled = async () => {
      await until(() => !list.current.isLoading && client.connectionState === "open");
      const table = await all(room);
      await until(() => {
        const shown = ns(list.current);
        const end = list.current.status === "Exhausted" ? table.length : table.filter((n) => n <= (shown.at(-1) ?? -1)).length;
        return Bun.deepEquals(shown, table.slice(0, end));
      });
      expect(held()).toBeGreaterThan(0);
    };
    await settled();
    for (let step = 0; step < 150; step++) {
      const p = random(100);
      const offset = rooms.indexOf(room) * 100_000;
      if (p < 40) list.current.loadMore(1 + random(8));
      else if (p < 60) void add(room, [offset + random(4000) + 0.5]);
      else if (p < 80) {
        const table = await all(room);
        void app.runtime.runMutation("notes:remove", { room, n: table[random(table.length)]! });
      } else if (p < 86) {
        room = rooms[random(2)]!;
        list.rerender(paginated({ room }));
        await Bun.sleep(0);
      } else if (p < 90) socket!.close();
      else await settled();
      if (random(2)) await Bun.sleep(random(3));
    }
    await settled();
    for (const r of list.renders) expect(new Set(ns(r.value)).size).toBe(ns(r.value).length);
  }, 30_000);
});

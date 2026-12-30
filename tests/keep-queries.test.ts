// Queries stay live for a moment after the last component using them is gone: what coming back to a
// screen costs, what is never kept, and that nobody sees another user's results.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { password } from "../src/auth";
import { OnebaseClient, usePaginatedQuery, useQuery, type ClientOptions } from "../src/client/react";
import { authTables, defineSchema, defineTable, mutation, paginationOptsValidator, query } from "../src/server";
import { v } from "../src/values";
import { renderHook, type Rendered } from "./render-hook";

const schema = defineSchema({ ...authTables, notes: defineTable({ room: v.string(), text: v.string() }).index("by_room", ["room"]) });
const inRoom = (ctx: any, room: string) => ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", room));
const modules = {
  notes: {
    list: query({
      args: { room: v.string() },
      handler: async (ctx, { room }) => {
        const texts = (await inRoom(ctx, room).collect()).map((d: any) => d.text as string);
        if (texts.includes("broken")) throw new Error("Broken");
        return texts;
      },
    }),
    page: query({ args: { room: v.string(), paginationOpts: paginationOptsValidator }, handler: (ctx, a) => inRoom(ctx, a.room).paginate(a.paginationOpts) }),
    mine: query({
      args: {},
      handler: async (ctx) => {
        const who = (await ctx.auth.getUserIdentity())?.subject;
        if (!who) throw new Error("Sign in first");
        return { who, texts: (await inRoom(ctx, who).collect()).map((d: any) => d.text as string) };
      },
    }),
    add: mutation({ args: { room: v.string(), text: v.string() }, handler: (ctx, note) => ctx.db.insert("notes", note) }),
    clear: mutation({
      args: { room: v.string() },
      handler: async (ctx, { room }) => {
        for (const d of await inRoom(ctx, room).collect()) await ctx.db.delete(d._id);
      },
    }),
    refuse: mutation({
      args: {},
      handler: async () => {
        throw new Error("No");
      },
    }),
  },
};

let app: Awaited<ReturnType<typeof startApp>>;
let dataDir: string;
let url: string;
/** Tokens the app accepts, and whose they are. */
const tokens = new Map<string, string>();
/** Messages sent to the server, oldest first. */
let sent: any[] = [];
let sockets: WebSocket[] = [];
let clients: OnebaseClient[] = [];
let open: Rendered<any>[] = [];

class SpySocket extends WebSocket {
  constructor(address: string) {
    super(address);
    sockets.push(this);
  }
  override send(data: string) {
    sent.push(JSON.parse(data));
    super.send(data);
  }
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "onebase-keep-"));
  app = await startApp({
    schema,
    modules,
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    dev: false,
    quiet: true,
    sessionRecheckMs: 50,
    auth: { methods: [password()], authenticate: (token) => (tokens.has(token) ? { subject: tokens.get(token)!, tokenIdentifier: token } : null) },
  });
  url = `http://127.0.0.1:${app.server.port}`;
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

let client: OnebaseClient;
const newClient = (opts: ClientOptions = {}) => {
  const c = new OnebaseClient(url, { webSocketConstructor: SpySocket as any, authStorage: null, ...opts });
  clients.push(c);
  return c;
};
beforeEach(() => {
  sent = [];
  sockets = [];
  tokens.clear();
  tokens.set("ann-1", "ann").set("ann-2", "ann").set("bob-1", "bob");
  client = newClient();
});
afterEach(() => {
  open.splice(0).forEach((r) => r.unmount());
  clients.splice(0).forEach((c) => c.close());
});

function show<T>(hook: () => T, opts: { strict?: boolean; on?: OnebaseClient } = {}): Rendered<T> {
  const r = renderHook(hook, { context: () => opts.on ?? client, strict: opts.strict });
  open.push(r);
  return r;
}
const list = (room: string | null) => () => useQuery("notes:list", room === null ? "skip" : { room }) as string[] | undefined;
const mine = () => useQuery("notes:mine", {}) as { who: string; texts: string[] } | undefined;
const page = (room: string) => () => usePaginatedQuery("notes:page", { room }, { initialNumItems: 2 });

async function until(what: () => unknown) {
  for (const end = Date.now() + 5000; !what(); await Bun.sleep(1)) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
}
const subsOf = (c: OnebaseClient) => [...(c as any).subs.values()] as { path: string; args: any; since: number }[];
/** Lets time pass for what is open: a query open for less than half a second isn't kept. */
const stay = (c = client) => subsOf(c).forEach((s) => (s.since -= 2000));
const kept = (c = client) => (c as any).kept.size as number;
const count = (type: string) => sent.filter((m) => m.type === type).length;
/** Shows a query until its result is there and a while longer. */
async function visit<T>(hook: () => T, on?: OnebaseClient): Promise<Rendered<T>> {
  const r = show(hook, { on });
  await until(() => r.current !== undefined && (r.current as any).status !== "LoadingFirstPage");
  stay(on);
  return r;
}
const add = (room: string, ...texts: string[]) => Promise.all(texts.map((text) => app.runtime.runMutation("notes:add", { room, text })));
/** Everything sent before this has been handled by the server, and its answers have arrived. */
const settled = (c = client) => c.query("notes:list", { room: "nobody" });

describe("going back to a screen", () => {
  test("shows what is there now in its first render, without asking the server again", async () => {
    await add("back", "one");
    (await visit(list("back"))).unmount();
    await add("back", "two");
    await until(() => (client.localQueryResult("notes:list", { room: "back" }) as any)?.value.length === 2);
    const again = show(list("back"));
    expect(again.renders).toEqual([{ value: ["one", "two"] }]);
    await add("back", "three");
    await until(() => again.current?.length === 3);
    expect([count("sub"), count("unsub")]).toEqual([1, 0]);
  });

  test("a paginated list has its first page back without asking again", async () => {
    await add("pages", "a", "b", "c");
    (await visit(page("pages"))).unmount();
    expect(kept()).toBe(1);
    const again = show(page("pages"));
    await Bun.sleep(5);
    expect(again.renders.map((r) => [r.value!.results.length, r.value!.status])).toEqual(again.renders.map(() => [2, "CanLoadMore"]));
    expect([count("sub"), count("unsub")]).toEqual([1, 0]);
  });

  test("ends when the time is over, unless the query is in use again", async () => {
    client = newClient({ keepQueriesMs: 40 });
    const first = await visit(list("time"));
    const other = await visit(list("used"));
    first.unmount();
    other.unmount();
    const back = show(list("used"));
    expect([kept(), count("unsub")]).toEqual([1, 0]);
    await until(() => kept() === 0);
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["used"]);
    expect(count("unsub")).toBe(1);
    await add("used", "still live");
    await until(() => back.current?.length === 1);
    expect(client.localQueryResult("notes:list", { room: "time" })).toBeNull();
  });

  test("kept twice, it ends once: when the later time is over", async () => {
    client = newClient({ keepQueriesMs: 60 });
    const first = await visit(list("twice"));
    first.unmount();
    const second = await visit(list("twice"));
    second.rerender(list(null));
    const third = await visit(list("twice"));
    third.unmount();
    second.rerender(list("else")); // ends what the second one kept, which the third one keeps again
    expect(subsOf(client).map((s) => s.args.room).sort()).toEqual(["else", "twice"]);
    await until(() => kept() === 0);
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["else"]);
  });

  test("keepQueriesMs: 0 ends it at once, and so does close()", async () => {
    const off = newClient({ keepQueriesMs: 0 });
    (await visit(list("off"), off)).unmount();
    expect([subsOf(off).length, count("unsub")]).toEqual([0, 1]);

    const a = await visit(list("closed"));
    (await visit(list("closed too"))).unmount();
    client.close();
    expect(kept()).toBe(0);
    a.unmount();
    expect([kept(), subsOf(client).length]).toEqual([0, 0]);
  });

  test("onUpdate, subscribe and watch still end at once", async () => {
    for (const start of ["onUpdate", "subscribe", "watch"] as const) {
      let got = 0;
      const stop = client[start]("notes:list" as any, { room: start }, () => got++);
      await until(() => got);
      stay();
      stop();
      expect([start, subsOf(client).length, kept()]).toEqual([start, 0, 0]);
    }
    expect(count("unsub")).toBe(3);
  });

  test("strict mode's double effects keep it too", async () => {
    const first = show(list("strict"), { strict: true });
    await until(() => first.current);
    expect(kept()).toBe(0);
    stay();
    first.unmount();
    const before = [count("sub"), count("unsub")];
    expect(show(list("strict"), { strict: true }).renders).toEqual([{ value: [] }]);
    await settled();
    expect([count("sub"), count("unsub")]).toEqual(before);
    expect(subsOf(client)).toHaveLength(1);
  });

  test("two clients on one page keep their own", async () => {
    const second = newClient();
    const r = await visit(list("shared"));
    (await visit(list("shared"), second)).unmount();
    expect([kept(client), kept(second)]).toEqual([0, 1]);
    r.unmount();
    second.setAuth(null);
    expect([kept(client), kept(second)]).toEqual([1, 0]);
  });

  test("a component that changes clients keeps nothing on the old one", async () => {
    const r = await visit(list("moves"));
    const [old, next] = [client, newClient()];
    client = next;
    r.rerender();
    expect([subsOf(old).length, subsOf(next).length]).toEqual([0, 1]);
  });
});

describe("what isn't kept", () => {
  test("a query whose args changed ends at once, and one that is skipped is kept", async () => {
    const r = await visit(list("a"));
    for (const room of ["b", "c", "d"]) {
      r.rerender(list(room));
      expect(subsOf(client).map((s) => s.args.room)).toEqual([room]);
      await until(() => r.current);
      stay();
    }
    r.rerender(list(null));
    expect(kept()).toBe(1);
    r.rerender(list("d"));
    expect(r.current).toEqual([]);
    r.rerender(list(null));
    r.rerender(list("e"));
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["e"]);
  });

  test("pages that loadMore replaced, a longer list, and a list with other args", async () => {
    await add("long", "a", "b", "c", "d", "e");
    const r = await visit(page("long"));
    r.current.loadMore(2);
    await until(() => r.current.results.length === 4);
    expect([subsOf(client).length, kept()]).toEqual([2, 0]);
    stay();
    r.unmount();
    expect(subsOf(client)).toHaveLength(0);

    const other = await visit(page("long"));
    other.rerender(page("back"));
    await until(() => other.current.status !== "LoadingFirstPage");
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["back"]);
  });

  test("one that is in use again: when its args change or a page is replaced, it ends at once", async () => {
    (await visit(list("again"))).unmount();
    const [a, b] = [await visit(list("again")), await visit(list("again"))];
    a.unmount();
    expect(kept()).toBe(0); // the other one still uses it
    b.rerender(list("b"));
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["b"]);

    b.unmount();
    await add("again", "a", "b", "c", "d", "e");
    (await visit(page("again"))).unmount();
    const r = await visit(page("again"));
    r.current.loadMore(2);
    await until(() => r.current.results.length === 4);
    expect(subsOf(client).map((s) => s.args.paginationOpts?.endCursor !== undefined)).toEqual([true, false]);
  });

  test("one that was open only briefly, or is still loading", async () => {
    for (const term of ["s", "se", "sea", "sear"]) {
      const r = show(list(term)); // a new component each time, as with key={term}
      await until(() => r.current);
      r.unmount();
    }
    const loading = show(list("loading"));
    stay();
    loading.unmount();
    expect(subsOf(client)).toHaveLength(0);
  });

  test("more than 20, or more than a megabyte: the oldest end first", async () => {
    const rs = [];
    for (let i = 0; i < 23; i++) rs.push(await visit(list(`many ${i}`)));
    rs.forEach((r) => r.unmount());
    expect(subsOf(client).map((s) => s.args.room)).toEqual(Array.from({ length: 20 }, (_, i) => `many ${i + 3}`));

    client = newClient();
    for (const room of ["big 1", "big 2", "big 3"]) await add(room, "x".repeat(400_000));
    await add("huge", ...Array(11).fill("x".repeat(100_000)));
    for (const room of ["big 1", "big 2", "big 3", "huge"]) (await visit(list(room))).unmount();
    expect(subsOf(client).map((s) => s.args.room)).toEqual(["big 2", "big 3"]);
  });

  test("one that keeps changing", async () => {
    (await visit(list("busy"))).unmount();
    for (let i = 1; i <= 2; i++) {
      await add("busy", String(i));
      await until(() => (client.localQueryResult("notes:list", { room: "busy" }) as any)?.value.length === i);
    }
    expect(kept()).toBe(1);
    await add("busy", "3");
    await until(() => kept() === 0);
    expect(subsOf(client)).toHaveLength(0);
  });

  test("one that fails meanwhile: coming back asks again instead of showing the old error", async () => {
    (await visit(list("fails"))).unmount();
    await add("fails", "broken");
    await until(() => kept() === 0);
    expect(client.localQueryResult("notes:list", { room: "fails" })).toBeNull();
    await app.runtime.runMutation("notes:clear", { room: "fails" });
    const again = show(list("fails"));
    await until(() => again.current);
    expect(again.renders).toEqual([{ value: undefined }, { value: [] }]);
  });

  test("anything, once the connection drops", async () => {
    const shown = await visit(list("shown"));
    (await visit(list("left"))).unmount();
    sent = [];
    sockets.at(-1)!.close();
    await until(() => client.connectionState !== "open");
    expect(kept()).toBe(0);
    const whileAway = await (async () => {
      const r = show(list("away"));
      r.unmount();
      return subsOf(client).map((s) => s.args.room);
    })();
    expect(whileAway).toEqual(["shown"]);
    await until(() => client.connectionState === "open");
    await settled();
    expect(sent.filter((m) => m.type === "sub").map((m) => m.args.room)).toEqual(["shown"]);
    // And from here on it works as before.
    stay();
    shown.unmount();
    expect(kept()).toBe(1);
  });
});

test("optimistic updates reach a kept query, and are taken back if the mutation fails", async () => {
  await add("likes", "real");
  (await visit(list("likes"))).unmount();
  const optimisticUpdate = (store: any) => store.setQuery("notes:list", { room: "likes" }, [...(store.getQuery("notes:list", { room: "likes" }) ?? []), "hoped"]);
  const failing = client.mutation("notes:refuse", {}, { optimisticUpdate }).catch((e) => e.message);
  const back = show(list("likes"));
  expect(back.renders).toEqual([{ value: ["real", "hoped"] }]);
  expect(await failing).toContain("Server Error");
  await until(() => back.current?.length === 1);
  back.unmount();
  const done = client.mutation("notes:add", { room: "likes", text: "hoped" }, { optimisticUpdate });
  expect(show(list("likes")).current).toEqual(["real", "hoped"]);
  await done;
  expect((client.localQueryResult("notes:list", { room: "likes" }) as any).value).toEqual(["real", "hoped"]);
});

describe("who may see it", () => {
  const signedIn = async (token: string) => {
    client.setAuth(token);
    await until(() => client.authState.isAuthenticated && !client.authState.isLoading);
  };
  const leftAs = async (token: string) => {
    await signedIn(token);
    (await visit(mine)).unmount();
    expect(kept()).toBe(1);
  };
  const local = () => client.localQueryResult("notes:mine", {});
  /** What a component that opens now is shown until the server has answered it. */
  const seen = async () => {
    const r = show(mine);
    await until(() => r.renders.length > 1 || r.renders[0]!.value || r.renders[0]!.error);
    return r.renders.map((x) => x.value?.who ?? (x.error ? "error" : "loading"));
  };

  beforeAll(() => add("ann", "ann's secret"));

  test("signing out, as another user, or with another token of the same one: gone at once", async () => {
    await leftAs("ann-1");
    client.setAuth(null);
    expect([kept(), local()]).toEqual([0, null]);
    expect(await seen()).toEqual(["loading", "error"]);

    await leftAs("ann-1");
    client.setAuth("bob-1");
    expect([kept(), local()]).toEqual([0, null]);
    expect(await seen()).toEqual(["loading", "bob"]);

    open.splice(0).forEach((r) => r.unmount());
    await leftAs("ann-1");
    client.setAuth("ann-2");
    expect([kept(), local()]).toEqual([0, null]);
  });

  test("the same user after a reconnect: what the server says is unchanged is kept again", async () => {
    tokens.set("zoe-1", "zoe");
    await add("zoe", "x".repeat(5000)); // long enough for the server to name the result instead of sending it again
    await signedIn("zoe-1");
    const r = await visit(mine);
    const before = client.localQueryResult("notes:mine", {});
    sockets.at(-1)!.close();
    await until(() => client.connectionState !== "open");
    await until(() => client.connectionState === "open");
    await settled();
    expect(client.localQueryResult("notes:mine", {})).toBe(before);
    stay();
    r.unmount();
    expect(kept()).toBe(1);
  });

  test("a token that takes its time", async () => {
    await leftAs("ann-1");
    client.setAuth(async () => {
      await Bun.sleep(20);
      return "bob-1";
    });
    expect([kept(), local()]).toEqual([0, null]);
    expect(await seen()).toEqual(["loading", "bob"]);
  });

  test("built-in sign-in and signOut()", async () => {
    await client.signIn("password", { flow: "signUp", email: "cat@example.com", password: "correct horse" });
    const first = await visit(mine);
    const cat = first.current!.who;
    first.unmount();
    expect(kept()).toBe(1);
    const out = client.signOut();
    expect([kept(), local()]).toEqual([0, null]);
    await out;
    expect(await seen()).toEqual(["loading", "error"]);
    await client.signIn("password", { flow: "signUp", email: "dan@example.com", password: "correct horse" });
    const [, dan] = await seen();
    expect(dan).not.toBe(cat);
  });

  test("a session ended on the server, or a token that stopped checking out", async () => {
    await client.signIn("password", { flow: "signUp", email: "eve@example.com", password: "correct horse" });
    const first = await visit(mine);
    const eve = first.current!.who;
    first.unmount();
    expect(kept()).toBe(1);
    await app.runtime.withWriter((tx) => tx.run("UPDATE _auth_sessions SET expires = ? WHERE user_id = ?", [Date.now() - 1, eve]));
    await until(() => !client.authState.isAuthenticated);
    expect([kept(), local()]).toEqual([0, null]);

    await leftAs("ann-1");
    tokens.delete("ann-1");
    await until(() => !client.authState.isAuthenticated);
    expect([kept(), local()]).toEqual([0, null]);
    expect(await seen()).toEqual(["loading", "error"]);
  });

  test("the user behind a token changes: a kept query is run again like any other", async () => {
    await leftAs("ann-1");
    tokens.set("ann-1", "bob");
    await until(() => (local() as any)?.value.who === "bob");
    expect(await seen()).toEqual(["bob"]);
  });

  /** A client on a server that answers when told to, and only what it's told to. */
  async function scripted() {
    let socket: any;
    class FakeSocket {
      readyState = 1;
      constructor() {
        socket = this;
      }
      send() {}
      close() {}
    }
    client = newClient({ webSocketConstructor: FakeSocket as any });
    const receive = (msg: unknown) => socket.onmessage({ data: JSON.stringify(msg) });
    const result = (who: string) => receive({ type: "update", id: (subsOf(client)[0] as any).id, ok: true, value: { who, texts: [] } });
    const answer = (subject: string) => receive({ type: "auth", ok: true, identity: { subject } });
    const refuse = (ended: boolean) => receive({ type: "auth", ok: false, ended, error: "No" });
    /** Opens the query, gets a result for it, and leaves. */
    const leave = (who: string) => {
      const r = show(mine);
      result(who);
      stay();
      r.unmount();
    };
    client.setAuth("ann-1");
    socket.onopen({});
    await Bun.sleep(0);
    answer("ann");
    return { socket, result, answer, refuse, leave };
  }

  test("a component that closes while another user signs in leaves nothing behind", async () => {
    const { result, answer, leave } = await scripted();
    let token = Promise.withResolvers<string>();
    const steps: [string, () => unknown][] = [
      ["before the token is there", () => {}],
      ["after it's sent", async () => (token.resolve("bob-1"), await Bun.sleep(0))],
      ["after a late result", () => result("ann")],
      ["after the answer", () => answer("bob")],
    ];
    for (const [i, [when]] of steps.entries()) {
      const r = show(mine);
      result("ann");
      stay();
      token = Promise.withResolvers();
      client.setAuth(() => token.promise);
      for (const [, step] of steps.slice(0, i + 1)) await step();
      r.unmount();
      expect([when, kept(), local()]).toEqual([when, 0, null]);
      token.resolve("bob-1");
      await Bun.sleep(0);
      if (i < steps.length - 1) answer("bob");
    }
    leave("bob");
    expect(kept()).toBe(1); // his own results are
  });

  test("gone when the server says so, not only once it has run the query again", async () => {
    const { refuse, leave } = await scripted();
    leave("ann");
    expect(kept()).toBe(1);
    refuse(true);
    expect([kept(), local()]).toEqual([0, null]);
  });

  test("gone when the client signs in again on its own, and on a connection that is closing", async () => {
    const { socket, refuse, answer, leave } = await scripted();
    (client as any).useSession("session"); // built-in auth: tries again if the server couldn't check the session
    await Bun.sleep(0);
    refuse(false);
    leave("nobody");
    expect(kept()).toBe(1);
    await until(() => kept() === 0);
    await Bun.sleep(0);
    answer("ann");

    leave("ann");
    expect(kept()).toBe(1);
    socket.readyState = 2;
    client.setAuth("bob-1");
    expect([kept(), local()]).toEqual([0, null]);
  });
});

test("whatever happens, a component sees its first result only as the server has it now, for who is asking", async () => {
  const errors = console.error;
  console.error = () => {}; // the server's log of queries refused while signed out
  let shownAtOnce = 0;
  try {
    for (let seed = 1; seed <= 20; seed++) {
      let state = seed;
      const int = (n: number) => ((state = (state * 1103515245 + 12345) % 2 ** 31), Math.floor((state / 2 ** 31) * n));
      const rooms = ["ann", "bob"];
      client = newClient();
      let who: string | null = null;
      const shown = new Map<number, Rendered<any>>();
      const hooks: (() => any)[] = [mine, list("ann"), list("bob"), page("ann"), page("bob")];
      const truth = async (hook: number) => {
        if (hook === 0) return who && { who, texts: (await app.runtime.runQuery("notes:list", { room: who })).value };
        const texts = (await app.runtime.runQuery("notes:list", { room: rooms[(hook - 1) % 2] })).value as string[];
        return hook < 3 ? texts : texts.slice(0, 2);
      };
      const plain = (hook: number, value: any) => (hook < 3 ? value : value.results.map((d: any) => d.text));
      for (let step = 0; step < 40; step++) {
        const what = int(12);
        const hook = int(hooks.length);
        if (what < 6) {
          if (shown.has(hook)) {
            shown.get(hook)!.unmount();
            shown.delete(hook);
          } else if (hook > 0 || who) {
            const now = show(hooks[hook]!);
            shown.set(hook, now);
            const first = now.renders[0]!.value as any;
            if (first && (hook < 3 || first.status !== "LoadingFirstPage")) {
              shownAtOnce++;
              expect([seed, step, plain(hook, first)]).toEqual([seed, step, await truth(hook)]);
            }
          }
        } else if (what < 9) await add(rooms[int(2)]!, `${seed}.${step}`);
        else if (what === 9) {
          shown.get(0)?.unmount(); // mounted ones show the last user's until the server answers, as ever
          shown.delete(0);
          who = [null, "ann", "bob"][int(3)]!;
          client.setAuth(who && `${who}-1`);
          if (int(2)) continue;
        } else if (what === 10 && int(4) === 0) sockets.at(-1)!.close(); // seldom: connecting again takes 100 ms
        else stay();
        await until(() => client.connectionState === "open");
        await settled();
        await Bun.sleep(0);
      }
      await settled();
      await until(() => [...shown.values()].every((r) => r.current && r.current.status !== "LoadingFirstPage"));
      for (const [hook, r] of shown) expect([seed, plain(hook, r.current)]).toEqual([seed, await truth(hook)]);
      expect(subsOf(client).length).toBe(new Set([...shown.keys()]).size + kept());
      client.close();
      open.splice(0);
    }
  } finally {
    console.error = errors;
  }
  expect(shownAtOnce).toBeGreaterThan(20);
});

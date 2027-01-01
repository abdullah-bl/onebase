// What a connection hears about who it is: signing in, a new token before the last one runs out, tokens that turn out to be void, and
// being signed out from elsewhere. Every message of every connection has to be the same as onebase's. Takes a good minute, as that's how
// often both servers check the tokens of open connections.
// bun compare/signin.ts, with BLOOD_APP a bundle of compare/signin.
import { start, type Server } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 3800);
let bad = 0;
const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  if (!good || !process.env.QUIET) console.log(good ? "ok  " : "BAD ", ...what);
};
const both = [await start("onebase", port, undefined, "signin"), await start("blood", port + 1)] as const;
// The same connections, but with few calls a minute.
const strict = [await start("onebase", port + 2, undefined, "signin", undefined, { ONEBASE_RATE_LIMIT: "4/10m" }), await start("blood", port + 3, undefined, undefined, undefined, { ONEBASE_RATE_LIMIT: "4/10m" })] as const;

let n = 0;
const token = (name: string, { role = "user", lasts = 600_000, slow = 0 } = {}) => `${name}.${role}.${Date.now() + lasts}.${slow}.${n++}`;
const post = async (s: Server, path: string, body: unknown, bearer?: string) =>
  (await fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(bearer && { Authorization: `Bearer ${bearer}` }) }, body: JSON.stringify(body) })).json() as Promise<any>;
const down = (s: Server, on: boolean) => post(s, "/api/run", { path: "who:down", args: { on } });

/** A connection, and every message it got. */
async function open(s: Server) {
  const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/sync`), got: any[] = [];
  ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const send = (message: object) => ws.send(JSON.stringify(message));
  const until = async (ok: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await Bun.sleep(5);
  };
  const auths = () => got.filter((m) => m.type === "auth").length;
  let asked = 0;
  return {
    got, until, auths,
    /** Sends a token, and waits for the answer. */
    async auth(token: string | null, renew?: boolean) {
      const before = auths();
      send({ type: "auth", token, ...(renew && { renew }) });
      await until(() => auths() > before);
    },
    async live(id = 1) {
      const before = got.length;
      send({ type: "sub", id, path: "who:live", args: {} });
      await until(() => got.length > before);
    },
    /** Whom a mutation takes it for. Whatever was still on its way has then arrived, too. */
    async me() {
      const requestId = ++asked;
      send({ type: "call", requestId, kind: "mutation", path: "who:me", args: {} });
      await until(() => got.some((m) => m.requestId === requestId || m.results?.some((r: any) => r.requestId === requestId)));
      await Bun.sleep(300);
    },
    close: () => ws.close(),
  };
}
type Client = Awaited<ReturnType<typeof open>>;

/**
 * Who the connection is, and its live results, in the order they came. Then the answers to its calls: whether one comes before, after or
 * in one message with results that change at that moment is a matter of timing.
 */
const inOrder = (got: any[]) => {
  const all = got.flatMap((m) => (m.type === "transition" ? [...m.updates, ...m.results] : [m]));
  return [...all.filter((m) => m.type !== "result"), ...all.filter((m) => m.type === "result")];
};
const normal = (text: string) => text.replace(/\b[a-z0-9]{20}\b/g, "ID").replace(/in \d+ seconds?/g, "in N seconds");
async function same(name: string, play: (c: Client, s: Server, i: number) => Promise<unknown>, servers: readonly [Server, Server] = both) {
  const [want, got] = await Promise.all(servers.map(async (s, i) => {
    const c = await open(s);
    const more = await play(c, s, i);
    c.close();
    return [...inOrder(c.got), ...(more === undefined ? [] : [more])].map((m) => normal(JSON.stringify(m)));
  }));
  const fine = want!.join("\n") === got!.join("\n");
  say(fine, name, fine ? `(${want!.length} messages)` : `\n     onebase\n       ${want!.join("\n       ")}\n     blood\n       ${got!.join("\n       ")}`);
}

const signUp = async (s: Server, email: string): Promise<string> => (await post(s, "/api/auth/signin", { provider: "password", params: { flow: "signUp", email, password: "correct horse battery" } })).token;

// ---------- Those that need the minute's check, and can go on beside the others ----------

const slowOnes = [
  same("a token that runs out: told so without having asked, and signed out", async (c) => {
    await c.auth(token("ann", { lasts: 5000 }));
    await c.live();
    await c.until(() => c.auths() > 1, 75_000);
    await c.me();
  }),
  same("renewed in time: the last token's end goes unnoticed", async (c) => {
    await c.auth(token("bea", { lasts: 5000 }));
    await c.live();
    await c.auth(token("bea"), true);
    await Bun.sleep(66_000);
    await c.me();
  }),
  same("signed out while the last token is being checked: it stays that way", async (c) => {
    // The Blood server first checks it again within five seconds, and onebase after a minute. That takes six and a half.
    await c.auth(token("cy", { slow: 6500 }));
    await c.live();
    await Bun.sleep(5600);
    await c.auth(null);
    await Bun.sleep(7000);
    await c.me();
  }),
];

// ---------- The others ----------

await same("a new token that says the same: nothing is run or sent again", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(token("ann"), true);
  await c.me();
});
await same("the same without `renew`: the queries are sent again", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(token("ann"));
  await c.me();
});
await same("it says something else about the user", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(token("ann", { role: "admin" }), true);
  await c.me();
});
await same("it's another user's", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(token("bea"), true);
  await c.me();
});
await same("it's void: signed out", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(token("ann", { lasts: -1 }), true);
  await c.me();
});
await same("it's a session that has ended: signed out", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth("ob_s_ended", true);
  await c.me();
});
await same("`renew` from somebody who isn't signed in", async (c) => {
  await c.auth(token("ann"), true);
  await c.live();
  await c.auth(null, true);
  await c.auth("ob_s_ended", true);
  await c.me();
});
await same("signed out with `renew`", async (c) => {
  await c.auth(token("ann"));
  await c.live();
  await c.auth(null, true);
  await c.me();
});
await same("a session of onebase's own, renewed and ended elsewhere", async (c, s) => {
  const mine = await signUp(s, "eve@example.com");
  await c.auth(mine);
  await c.live();
  await c.auth(mine, true);
  await c.me();
  await post(s, "/api/auth/signout", {}, mine);
  await c.until(() => c.auths() > 2);
  await c.me();
});
await same("too many messages: whoever renews stays signed in", async (c) => {
  await c.auth(token("ann"));
  for (let i = 0; i < 5; i++) await c.auth(token("ann"), true);
  await c.auth(token("bea"));
}, strict);
await Promise.all(slowOnes);
// Last, as nobody else can sign in meanwhile.
await same("the provider can't be reached: the last token still counts, until one without `renew` comes", async (c, s) => {
  await c.auth(token("ann"));
  await c.live();
  await down(s, true);
  await c.auth(token("ann"), true);
  await c.me();
  await c.auth(token("bea"), true);
  await c.me();
  await c.auth(token("ann"));
  await c.me();
  await c.auth(token("ann"), true);
  await down(s, false);
  await c.auth(token("ann"), true);
  await c.me();
});

await Promise.all([...both, ...strict].map((s) => s.stop()));
console.log(bad ? `${bad} differ.` : "Every connection heard the same from both servers.");
process.exit(bad ? 1 : 0);

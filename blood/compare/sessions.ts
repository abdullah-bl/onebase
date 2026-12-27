// Who is calling over HTTP when the database is Postgres: the same sessions, in every state they can be in, on both servers, and sessions
// that end at another server. COMPARE_DB as in servers.ts, with empty databases, and BLOOD_APP a bundle of compare/writes.
import { SQL } from "bun";
import { connect } from "node:net";
import { start, type Server } from "./servers";

const port = Number(process.env.COMPARE_PORT ?? 3800);
let bad = 0;
const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  if (!good || !process.env.QUIET) console.log(good ? "ok  " : "BAD ", ...what);
};

const both = [await start("onebase", port, undefined, "writes"), await start("blood", port + 1)] as const;
const blood = both[1];
const sql = both.map((s) => new SQL(process.env.COMPARE_DB!.replace("WHICH", s.name), { max: 1 }));
const post = (s: Server, path: string, body: unknown, token?: string, headers: Record<string, string> = {}) =>
  fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
/** There may only be so many of these a minute. */
async function signIn(s: Server, email: string, flow = "signIn"): Promise<string> {
  const said: any = await (await post(s, "/api/auth/signin", { provider: "password", params: { flow, email, password: "correct horse battery" } })).json();
  if (!said.token) throw new Error(`Couldn't sign in: ${JSON.stringify(said)}`);
  return said.token;
}
/** What differs from one server or run to the next. */
const normal = (text: string) => text.replace(/"_creationTime":[\d.]+/g, '"_creationTime":0').replace(/\b[a-z0-9]{20}\b/g, "ID").replace(/ob_s_\w+/g, "TOKEN");
const me = (s: Server, token?: string) => post(s, "/api/run", { path: "ways:me", args: {} }, token);

async function same(name: string, ask: (s: Server, i: number) => Promise<unknown>) {
  const [want, got] = await Promise.all(both.map(async (s, i) => normal(JSON.stringify(await ask(s, i)))));
  say(want === got, name, want === got ? want!.slice(0, 110) : `\n     onebase ${want!.slice(0, 600)}\n     blood   ${got!.slice(0, 600)}`);
}
const answer = async (res: Response) => [res.status, res.headers.get("content-type"), await res.text()];

const tokens = await Promise.all(both.map((s) => signIn(s, "eve@example.com", "signUp")));

// ---------- Every kind of request ----------

const large = "x".repeat(70_000);
const requests: [string, unknown][] = [
  ["/api/run", { path: "ways:me", args: {} }], ["/api/query", { path: "ways:me", args: {} }], ["/api/mutation", { path: "ways:me", args: {} }], ["/api/action", { path: "ways:me", args: {} }],
  ["/api/query", { path: "ways:me" }], ["/api/query", { path: "ways:me", args: null }], ["/api/query", { path: "ways:me", args: [] }], ["/api/query", { path: "ways:me", args: { x: 1 } }], ["/api/query", { path: "ways.me", args: {} }], ["/api/query", { path: "ways", args: {} }],
  ["/api/query", { path: "ways:nope", args: {} }], ["/api/query", { path: "", args: {} }], ["/api/query", { args: {} }], ["/api/query", {}], ["/api/query", ""], ["/api/query", "{"], ["/api/query", "[]"], ["/api/query", "null"],
  ["/api/query", { path: "ways:text", args: { x: "a" } }], ["/api/query", { path: "ways:text", args: { x: 5 } }], ["/api/query", { path: "ways:text", args: { x: large } }], ["/api/query", { path: "ways:text", args: { x: "é \u2028 🩸 \" \\" } }],
  ["/api/query", { path: "ways:returns", args: { x: 5 } }], ["/api/query", { path: "ways:inner", args: {} }], ["/api/query", { path: "ways:ask", args: { way: "nope" } }],
  ["/api/query", { path: "ways:change", args: { way: "whoIs" } }], ["/api/mutation", { path: "ways:change", args: { way: "whoIs" } }], ["/api/run", { path: "ways:viaAction", args: { way: "whoIs" } }],
  ["/api/query", { path: "ways:meThere", args: {} }], ["/api/query?x=1", { path: "ways:me", args: {} }],
];
for (const [path, body] of requests)
  for (const [whose, end] of [["", ""], [", with a wrong token", "x"]]) await same(`${path} ${JSON.stringify(body).slice(0, 60)}${whose}`, async (s, i) => answer(await post(s, path, body, `${tokens[i]}${end}`)));

// ---------- One after another over a connection ----------

/** The statuses and bodies of `n` answers to what's sent in one go, or in `parts`. */
function talk(s: Server, text: string, n: number, parts = 1) {
  return new Promise<string[]>((done, fail) => {
    const socket = connect(Number(new URL(s.url).port), "127.0.0.1");
    let all: Buffer = Buffer.alloc(0);
    const answers: string[] = [];
    const end = () => (clearTimeout(timer), socket.destroy(), done(answers));
    const timer = setTimeout(() => (answers.push("nothing more"), end()), 5000);
    socket.on("data", (data: Buffer) => {
      all = Buffer.concat([all, data]);
      for (;;) {
        const at = all.indexOf("\r\n\r\n");
        if (at < 0) return;
        const head = all.subarray(0, at).toString();
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (all.length < at + 4 + length) return;
        answers.push(`${head.split(" ")[1]} ${all.subarray(at + 4, at + 4 + length)}`);
        all = all.subarray(at + 4 + length);
        if (answers.length === n) return end();
      }
    });
    socket.on("error", fail);
    socket.on("close", end);
    void (async () => {
      const size = Math.ceil(text.length / parts);
      for (let i = 0; i < text.length; i += size) {
        socket.write(text.slice(i, i + size));
        if (parts > 1) await Bun.sleep(3);
      }
    })();
  });
}
const raw = (path: string, token: string | undefined, more = "", args: unknown = {}) => {
  const body = JSON.stringify({ path, args });
  return `POST /api/run HTTP/1.1\r\nHost: localhost\r\n${token ? `Authorization: Bearer ${token}\r\n` : ""}${more}Content-Length: ${body.length}\r\n\r\n${body}`;
};
for (const parts of [1, 7, 40]) {
  await same(`six requests in ${parts} parts`, (s, i) => {
    const t = tokens[i]!;
    return talk(s, [raw("ways:me", t), raw("ways:me", undefined), raw("ways:me", `${t}x`), raw("ways:text", t, "", { x: "last" }), raw("ways:change", t, "", { way: "whoIs" }), raw("ways:me", t)].join(""), 6, parts);
  });
  await same(`none of them good, in ${parts} parts`, (s, i) => talk(s, Array.from({ length: 8 }, (_, k) => raw(k % 3 ? "ways:me" : "ways:text", `${tokens[i]}${k}`, "", k % 3 ? {} : { x: `${k}` })).join(""), 8, parts));
}
await same("the last one", (s, i) => talk(s, raw("ways:me", tokens[i], "Connection: close\r\n"), 2));
await same("the last one, with a wrong token", (s, i) => talk(s, raw("ways:me", `${tokens[i]}x`, "Connection: close\r\n"), 2));

// ---------- Sessions in every state ----------

const DAY = 86_400_000;
const hash = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
/** How a session is stored, with how long ago it was used and until when it holds in hours, or null. */
const stored = async (i: number, token: string) => {
  const [row] = await sql[i]!`SELECT expires, last_used FROM _auth_sessions WHERE token_hash = ${hash(token)}`;
  return row ? [Math.round((Date.now() - Number(row.last_used)) / 3_600_000), Math.round((Number(row.expires) - Date.now()) / 3_600_000)] : null;
};
const states: Record<string, (i: number, token: string) => Promise<unknown>> = {
  "is as it was": async () => {},
  "was last used 23 hours ago": (i, t) => sql[i]!`UPDATE _auth_sessions SET last_used = ${Date.now() - DAY + 3_600_000} WHERE token_hash = ${hash(t)}`,
  "was last used two days ago": (i, t) => sql[i]!`UPDATE _auth_sessions SET last_used = ${Date.now() - 2 * DAY} WHERE token_hash = ${hash(t)}`,
  "holds another minute": (i, t) => sql[i]!`UPDATE _auth_sessions SET expires = ${Date.now() + 60_000} WHERE token_hash = ${hash(t)}`,
  "is over": (i, t) => sql[i]!`UPDATE _auth_sessions SET expires = ${Date.now() - 1000} WHERE token_hash = ${hash(t)}`,
  "is gone": (i, t) => sql[i]!`DELETE FROM _auth_sessions WHERE token_hash = ${hash(t)}`,
};
for (const [state, make] of Object.entries(states)) {
  await same(`a session that ${state}`, async (s, i) => {
    const token = await signIn(s, "eve@example.com");
    await make(i, token);
    const answers = [];
    for (let k = 0; k < 3; k++) answers.push(await answer(await me(s, token)), await stored(i, token));
    return answers;
  });
}
await same("a user who is gone", async (s, i) => {
  const token = await signIn(s, "adam@example.com", "signUp");
  const before = await answer(await me(s, token));
  await sql[i]!`DELETE FROM documents WHERE id = (SELECT user_id FROM _auth_sessions WHERE token_hash = ${hash(token)})`;
  return [before, await answer(await me(s, token)), await answer(await me(s, token)), await stored(i, token)];
});
await same("a user whose name is changed in the database", async (s, i) => {
  const names = [];
  for (const name of ["Ada", "é 🩸 \" \\"]) {
    await sql[i]!.unsafe("UPDATE documents SET doc = (doc::jsonb || jsonb_build_object('name', $1::text))::json WHERE id = (SELECT user_id FROM _auth_sessions WHERE token_hash = $2)", [name, hash(tokens[i]!)]).catch(() => sql[i]!.unsafe("UPDATE documents SET doc = doc || jsonb_build_object('name', $1::text) WHERE id = (SELECT user_id FROM _auth_sessions WHERE token_hash = $2)", [name, hash(tokens[i]!)]));
    names.push(await answer(await me(s, tokens[i])));
  }
  return names;
});

// ---------- A query that takes too long, though the database answers ----------

// The second name is one that Blood's server leaves to onebase's own code, and the third an action that runs one. Some at a time: a server
// that has just started has few connections for them.
for (const kinds of [["queries:forever", "queries.ts:forever"], ["+queries:forever", "+queries.ts:forever", "queries:askForever", "+queries:askForever"]]) {
  await Promise.all(
    kinds.map((kind) =>
      same(kind.replace("+", "signed in, "), async (s, i) => {
        const from = performance.now();
        const said = await answer(await post(s, "/api/run", { path: kind.replace("+", ""), args: {} }, kind[0] === "+" ? tokens[i] : undefined));
        const s10 = (performance.now() - from) / 1000;
        return [said, s10 > 9 && s10 < 13 ? "in time" : `after ${s10} s`];
      }),
    ),
  );
}

// ---------- Signing out at another server ----------

{
  const other = await start("blood", port + 2);
  let late = 0;
  let early = 0;
  let reads = 0;
  const refused = new Set<string>();
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      for (let k = 0; k < 5; k++) {
        const token = await signIn(blood, "eve@example.com");
        let on = true;
        const status = async () => (reads++, (await me(blood, token)).status);
        const reading = Promise.all(Array.from({ length: 3 }, async () => { while (on) await status(); }));
        if ((await status()) !== 200) early++;
        const out = await post(other, "/api/auth/signout", {}, token);
        if (!out.ok) refused.add(`${out.status} ${await out.text()}`);
        for (let j = 0; j < 4; j++) if ((await status()) === 200) late++;
        on = false;
        await reading;
      }
    }),
  );
  say(!late && !early && !refused.size, `50 sessions ended at another server, while each is used: ${early} refused before, ${late} still good after it, in ${reads} reads`, ...refused);
  await other.stop();
}

for (const s of sql) await s.end();
await Promise.all(both.map((s) => s.stop()));
console.log(bad ? `${bad} wrong` : "all fine");
process.exit(bad ? 1 : 0);

// Requests as bytes: bodies in chunks, however they're cut, connections that end after one, and IPv6. The same ones to both servers.
// bun compare/http.ts, with BLOOD_APP a bundle of compare/platform.
import { connect } from "node:net";
process.env.COMPARE_HOST = "::";
const { SERVERS, start } = await import("./servers");
type Server = Awaited<ReturnType<typeof start>>;

/** Sends the pieces one after another, and returns what comes back until it's quiet or over: the status and body of each answer. */
function raw(s: Server, pieces: (string | Uint8Array)[], { host = "127.0.0.1", answers = 1, pause = 3 } = {}): Promise<{ status: number; body: string }[] | string> {
  return new Promise((resolve) => {
    const got: Buffer[] = [];
    const socket = connect(Number(new URL(s.url).port), host);
    const parse = () => {
      let rest = Buffer.concat(got).toString("latin1");
      const all: { status: number; body: string }[] = [];
      for (;;) {
        const end = rest.indexOf("\r\n\r\n");
        if (end < 0) return all;
        const head = rest.slice(0, end), status = Number(head.slice(9, 12));
        if (status === 100) { rest = rest.slice(end + 4); continue; }
        if (/transfer-encoding: chunked/i.test(head)) {
          // onebase answers in chunks when it doesn't know the length yet.
          let body = "", at = end + 4;
          for (;;) {
            const line = rest.indexOf("\r\n", at), size = parseInt(rest.slice(at, line), 16);
            if (line < 0 || rest.length < line + 4 + size) return all;
            body += rest.slice(line + 2, line + 2 + size);
            at = line + 4 + size;
            if (!size) break;
          }
          all.push({ status, body });
          rest = rest.slice(at);
          continue;
        }
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (rest.length < end + 4 + length) return all;
        all.push({ status, body: rest.slice(end + 4, end + 4 + length) });
        rest = rest.slice(end + 4 + length);
      }
    };
    const over = () => { clearTimeout(timer); socket.destroy(); resolve(parse()); };
    const timer = setTimeout(over, 8000);
    socket.on("data", (d) => { got.push(Buffer.from(d)); if (parse().length >= answers) over(); });
    socket.on("close", over);
    socket.on("error", () => {});
    socket.on("connect", async () => {
      socket.setNoDelay(true);
      for (const p of pieces) { if (socket.destroyed) return; socket.write(p); if (pause) await Bun.sleep(pause); }
    });
  });
}

const call = JSON.stringify({ path: "notes:all", args: {} });
const head = (method: string, path: string, more = "") => `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n${more}Transfer-Encoding: chunked\r\n\r\n`;
const chunk = (text: string, ext = "") => `${text.length.toString(16)}${ext}\r\n${text}\r\n`;
const chunks = (text: string, size: number) => { let out = ""; for (let i = 0; i < text.length; i += size) out += chunk(text.slice(i, i + size)); return out + "0\r\n\r\n"; };
const each = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

async function ask(s: Server) {
  const said: [string, unknown][] = [];
  const say = async (what: string, answer: Promise<unknown>) => void said.push([what, await answer]);
  const echo = "0123456789abcdef\r\n0\r\n\r\n".repeat(400);
  await say("a call in one chunk", raw(s, [head("POST", "/api/run") + chunks(call, 1000)]));
  await say("a call, a byte a chunk", raw(s, [head("POST", "/api/run") + chunks(call, 1)]));
  await say("a call, a byte at a time", raw(s, each(head("POST", "/api/run") + chunks(call, 7), 1), { pause: 1 }));
  for (const size of [1, 2, 16, 255, 4096]) await say(`an echo in chunks of ${size}`, raw(s, [head("PUT", "/echo") + chunks(echo, size)]));
  for (const size of [1000, 1001, 1002, 1003]) await say(`an echo in packets of ${size}`, raw(s, each(head("PUT", "/echo") + chunks(echo, 300), size), { pause: 1 }));
  await say("an empty body", raw(s, [head("PUT", "/echo") + "0\r\n\r\n"]));
  await say("large digits and zeros in front", raw(s, [head("PUT", "/echo") + `00A\r\n0123456789\r\n0\r\n\r\n`]));
  await say("two requests at once", raw(s, [head("PUT", "/echo") + chunks("first", 2) + head("PUT", "/echo") + chunks("second", 3)], { answers: 2 }));
  await say("one with its length after it", raw(s, [head("PUT", "/echo") + chunks("first", 2) + "PUT /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: 6\r\n\r\nsecond"], { answers: 2 }));
  await say("a client that waits for a go", raw(s, [head("PUT", "/echo", "Expect: 100-continue\r\n"), chunks("then this", 4)], { pause: 50 }));
  await say("curl's kind of upload", (async () => {
    const parts = async function* () { for (let i = 0; i < 40; i++) yield new Uint8Array(250_000).fill(i); };
    const res = await fetch(`${s.url}/echo`, { method: "PUT", body: parts() as any, headers: { "Content-Type": "application/octet-stream" } });
    return [res.status, Bun.hash(await res.arrayBuffer()).toString()];
  })());
  // Whoever asks for that waits for the end of the connection, not for the length.
  for (const [what, line, body] of [["the health", "GET /api/health", ""], ["a call", "POST /api/run", call], ["a route", "PUT /echo", "text"]] as const) {
    const from = Date.now();
    const got = await raw(s, [`${line} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`], { answers: 2 });
    await say(`${what}, and then the end`, Promise.resolve([Array.isArray(got) && got.map((g) => (what === "the health" ? g.status : g)), Date.now() - from < 3000]));
  }
  // IPv6, and IPv4 to the same socket.
  await say("over IPv6", raw(s, [`POST /api/run HTTP/1.1\r\nHost: [::1]\r\nContent-Type: application/json\r\nContent-Length: ${call.length}\r\n\r\n${call}`], { host: "::1" }));
  await say("the health over IPv6", fetch(`${s.url.replace("127.0.0.1", "[::1]")}/api/health`).then((r) => r.status));
  return said;
}

/** What the server must refuse, however onebase words it: a proxy in front could take it for something else. Both must go on after it. */
async function refuse(s: Server) {
  const bad: string[] = [];
  const after = [head("PUT", "/echo") + chunks("fine", 4)];
  for (const [what, text] of Object.entries({
    "a size that's none": head("PUT", "/echo") + "xyz\r\nabc\r\n0\r\n\r\n",
    "a negative size": head("PUT", "/echo") + "-1\r\nabc\r\n0\r\n\r\n",
    "a size too large for a number": head("PUT", "/echo") + "fffffffffffffffff\r\nabc\r\n0\r\n\r\n",
    "a chunk longer than it says": head("PUT", "/echo") + "2\r\nabcdef\r\n0\r\n\r\n",
    "a line without its return": head("PUT", "/echo") + "3\nabc\n0\n\n",
    "both kinds of length": head("PUT", "/echo", "Content-Length: 3\r\n") + chunks("abcdef", 6),
    "another coding": head("PUT", "/echo").replace("chunked", "gzip, chunked") + chunks("abc", 3),
    "too large for a call": head("POST", "/api/run") + "200000\r\n",
    "an endless size": head("PUT", "/echo") + "1;" + "x".repeat(5000),
    "endless trailers": head("PUT", "/echo") + "0\r\n" + "X-A: b\r\n".repeat(4000),
  })) {
    // Whatever follows it on the connection isn't answered, and the connection ends.
    const from = Date.now();
    const got = await raw(s, [text + "GET /api/health HTTP/1.1\r\nHost: localhost\r\n\r\n"], { answers: 2 });
    if (typeof got === "string" || got.length !== 1 || got[0]!.status < 400 || Date.now() - from > 5000) bad.push(`${what}: ${JSON.stringify(got).slice(0, 200)}`);
    const next = await raw(s, after);
    if (JSON.stringify(next) !== JSON.stringify([{ status: 200, body: "fine" }])) bad.push(`after ${what}: ${JSON.stringify(next).slice(0, 200)}`);
  }
  return bad;
}

const all: Record<string, [string, unknown][]> = {};
let failed = 0;
for (const which of SERVERS) {
  const s = await start(which, Number(process.env.COMPARE_PORT ?? 5470) + SERVERS.indexOf(which), undefined, "platform");
  all[which] = await ask(s);
  if (which === "blood") for (const line of await refuse(s)) { failed++; console.log(`BAD  ${line}`); }
  await s.stop();
}
for (const which of SERVERS.slice(1)) {
  let differ = 0;
  all[which]!.forEach(([what, said], i) => {
    const theirs = all[SERVERS[0]!]![i]![1];
    if (JSON.stringify(said) === JSON.stringify(theirs)) return;
    differ++;
    console.log(`DIFF ${what}\n  ${SERVERS[0]}: ${JSON.stringify(theirs).slice(0, 300)}\n  ${which}: ${JSON.stringify(said).slice(0, 300)}`);
  });
  console.log(`${which}: ${all[which]!.length} answers compared with ${SERVERS[0]}'s, ${differ} differ; ${failed} wrongly taken or lost`);
  failed += differ;
}
process.exit(failed ? 1 : 0);

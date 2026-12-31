// Registering an MCP client and starting an approval need no account and store a row, so they're
// limited: how big a request and a row can be, how many there can be, and how long they're kept.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/app";
import { password } from "../src/auth";
import { sha256 } from "../src/engine/auth";
import type { Driver } from "../src/engine/driver";
import { RateLimiter } from "../src/engine/http";
import { McpService } from "../src/engine/mcp";
import type { Runtime } from "../src/engine/runtime";
import { defineMcp, tool } from "../src/mcp";
import { authTables, defineSchema } from "../src/server";
import { DRIVERS, openRuntime, until } from "./helpers";

const schema = defineSchema({ ...authTables });
const modules = {
  mcp: {
    default: defineMcp({ name: "Notes", consentUrl: "/connect", deviceUrl: "/device" }),
    ping: tool({ description: "Answers.", handler: async () => "pong" }),
  },
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const callback = "https://agent.example/callback";

describe("limits without an account", () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let dataDir: string;
  let base: string;

  // A server for each test: the limits are kept in memory.
  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "onebase-mcp-reg-"));
    app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, trustProxy: true, auth: { methods: [password()] } });
    base = `http://127.0.0.1:${app.server.port}`;
  });
  afterEach(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const register = async (body: unknown, ip = "203.0.113.1") => {
    const res = await fetch(`${base}/api/mcp/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const stored = async () => (await app.runtime.withReader((tx) => tx.all("SELECT data FROM _mcp_clients"))).map((r) => r.data as string);

  test("what real agents send still registers", async () => {
    const agents = [
      { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], scope: "claudeai" },
      { client_name: "Claude Code (notes)", redirect_uris: ["http://localhost:54212/callback"] },
      { client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] },
      { client_name: "Cursor", client_uri: "https://cursor.com", redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"] },
      {
        client_name: "Visual Studio Code",
        client_uri: "https://code.visualstudio.com",
        redirect_uris: ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://localhost/", "http://127.0.0.1/", "http://localhost:33418/", "http://127.0.0.1:33418/"],
        application_type: "native",
      },
    ];
    const metadata = { grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
    for (const agent of agents) {
      const res = await register({ ...metadata, ...agent });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ client_name: agent.client_name, redirect_uris: agent.redirect_uris });
    }
    expect(await stored()).toHaveLength(agents.length);
  });

  test("the redirect URIs together have to be short", async () => {
    const uris = (n: number, length: number) => Array.from({ length: n }, (_, i) => `https://agent.example/${i}/`.padEnd(length, "x"));
    expect((await register({ redirect_uris: uris(10, 150) })).status).toBe(201);
    const long = await register({ redirect_uris: uris(10, 1000) });
    expect(long.status).toBe(400);
    expect(long.body.error).toBe("invalid_redirect_uri");
    // Counted as stored: a control character takes one byte in the URI and six in JSON, an emoji four.
    expect((await register({ redirect_uris: ["https://agent.example/" + "\u0001".repeat(400)] })).status).toBe(400);
    expect((await register({ redirect_uris: ["https://agent.example/" + "😀".repeat(600)] })).status).toBe(400);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(Buffer.byteLength(rows[0]!)).toBeLessThanOrEqual(2048);
  });

  test("a big request is refused, with or without its length up front", async () => {
    const big = JSON.stringify({ redirect_uris: [callback], software_statement: "x".repeat(20_000) });
    const refused = await register(big);
    expect(refused.status).toBe(413);
    expect(refused.body).toEqual({ error: "invalid_client_metadata", error_description: "A registration can be at most 16 KB." });

    const chunked = (text: string) =>
      new ReadableStream({
        start(c) {
          for (let i = 0; i < text.length; i += 4096) c.enqueue(new TextEncoder().encode(text.slice(i, i + 4096)));
          c.close();
        },
      });
    expect((await register(chunked(big))).status).toBe(413);
    expect(await stored()).toHaveLength(0);
    // Extra metadata within the limit is accepted, in pieces too, and not kept.
    const ok = JSON.stringify({ redirect_uris: [callback], software_statement: "x".repeat(10_000) });
    expect((await register(ok)).status).toBe(201);
    expect((await register(chunked(ok))).status).toBe(201);
    expect((await stored()).every((data) => data.length < 200)).toBe(true);
  });

  test("one address can register 60 an hour, whatever it puts in X-Forwarded-For before the proxy", async () => {
    const body = { redirect_uris: [callback] };
    const statuses = await Promise.all(Array.from({ length: 65 }, (_, i) => register(body, `198.51.100.${i}, 203.0.113.1`).then((r) => r.status)));
    expect(statuses.filter((s) => s === 201)).toHaveLength(60);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    const refused = await register(body);
    expect(refused.body.error).toBe("rate_limited");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await stored()).toHaveLength(60);
    // Another address isn't affected, and neither is the rest of the OAuth flow.
    expect((await register(body, "203.0.113.2")).status).toBe(201);
    const token = await fetch(`${base}/api/mcp/oauth/token`, { method: "POST", headers: { "X-Forwarded-For": "203.0.113.1" }, body: new URLSearchParams({ grant_type: "refresh_token" }) });
    expect(token.status).toBe(400);
  });

  test("all addresses together can register 600 an hour, and refused ones don't use that up", async () => {
    const body = { redirect_uris: [callback] };
    const flood = async (ip: string, n: number) => (await Promise.all(Array.from({ length: n }, () => register(body, ip)))).filter((r) => r.status === 201).length;
    expect(await flood("203.0.113.1", 200)).toBe(60);
    let total = 60;
    for (let i = 2; i <= 12; i++) total += await flood(`203.0.113.${i}`, 60);
    // One comes free every six seconds while this runs.
    expect(total).toBeGreaterThanOrEqual(600);
    expect(total).toBeLessThan(620);
    expect(await stored()).toHaveLength(total);
  });

  const verifier = "v".repeat(43);
  const start = async (clientId: string, ip: string, params: Record<string, string> = {}) => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: callback, code_challenge: sha256(verifier), code_challenge_method: "S256", ...params });
    const res = await fetch(`${base}/api/mcp/oauth/authorize?${q}`, { headers: { "X-Forwarded-For": ip }, redirect: "manual" });
    return { status: res.status, headers: res.headers, location: res.headers.get("Location"), text: await res.text() };
  };
  const requests = async () => (await app.runtime.withReader((tx) => tx.all("SELECT data FROM _auth_codes WHERE kind = 'mcp_request'"))).map((r) => r.data as string);

  test("an approval request can't store a long state, and an ordinary one comes back whole", async () => {
    const id = (await register({ redirect_uris: [callback] })).body.client_id as string;
    const signIn = await fetch(`${base}/api/auth/signin`, { method: "POST", body: JSON.stringify({ provider: "password", params: { flow: "signUp", email: "ada@example.com", password: "correct horse" } }) });
    const { token } = (await signIn.json()) as any;

    const state = "s".repeat(3000); // far more than agents send
    const started = await start(id, "203.0.113.1", { state });
    expect(new URL(started.location!).pathname).toBe("/connect");
    const answer = await fetch(`${base}/api/mcp/authorize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ request: new URL(started.location!).searchParams.get("request"), approve: true }),
    });
    expect(new URL(((await answer.json()) as any).redirect).searchParams.get("state")).toBe(state);

    // Too long goes back to the agent as an error. Counted as stored: a newline is two bytes in JSON.
    for (const long of ["s".repeat(4000), "\n".repeat(2000), "😀".repeat(1000)]) {
      const back = new URL((await start(id, "203.0.113.1", { state: long })).location!);
      expect(back.origin + back.pathname).toBe(callback);
      expect(back.searchParams.get("error")).toBe("invalid_request");
    }
    expect(await requests()).toHaveLength(0);
  });

  test("a loopback redirect can't carry the bytes instead", async () => {
    const id = (await register({ redirect_uris: ["http://127.0.0.1/cb"] })).body.client_id as string;
    await start(id, "203.0.113.1", { redirect_uri: `http://${"u".repeat(5000)}@127.0.0.1:5000/cb` });
    await start(id, "203.0.113.1", { redirect_uri: `http://127.0.0.1:5000/cb#${"u".repeat(5000)}` });
    expect(await requests()).toHaveLength(0);
  });

  test("one address can start 60 approvals in ten minutes", async () => {
    const id = (await register({ redirect_uris: [callback] })).body.client_id as string;
    const statuses = await Promise.all(Array.from({ length: 65 }, () => start(id, "203.0.113.1").then((r) => r.status)));
    expect(statuses.filter((s) => s === 302)).toHaveLength(60);
    const refused = await start(id, "203.0.113.1");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Content-Type")).toContain("text/html"); // a person sees it
    expect(refused.text).toContain("Too many attempts to connect an agent.");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await requests()).toHaveLength(60);
    // Registering has its own limit, and others aren't affected.
    expect((await register({ redirect_uris: [callback] })).status).toBe(201);
    expect((await start(id, "203.0.113.2")).status).toBe(302);
  });

  test("all addresses together can start 3,000 in ten minutes", async () => {
    const id = (await register({ redirect_uris: [callback] })).body.client_id as string;
    let total = 0;
    for (let i = 1; i <= 52; i++) total += (await Promise.all(Array.from({ length: 60 }, () => start(id, `198.51.100.${i}`)))).filter((r) => r.status === 302).length;
    // Five come free every second while this runs.
    expect(total).toBeGreaterThanOrEqual(3000);
    expect(total).toBeLessThan(3110);
    expect(await requests()).toHaveLength(total);
  }, 30_000);
});

test("--rate-limit counts approval requests too", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "onebase-mcp-reg-"));
  const app = await startApp({ schema, modules, dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true, rateLimit: { max: 3, windowMs: 60_000 }, auth: { methods: [password()] } });
  try {
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`http://127.0.0.1:${app.server.port}/api/mcp/oauth/authorize`)).status);
    expect(statuses).toEqual([400, 400, 400, 429]);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("RateLimiter.peek says how long the wait is without taking a token", () => {
  const limiter = new RateLimiter({ max: 2, windowMs: 1000 });
  const now = Date.now();
  for (let i = 0; i < 5; i++) expect(limiter.peek("a", now)).toBe(0);
  expect(limiter.take("a", now)).toBe(0);
  expect(limiter.peek("a", now)).toBe(0);
  expect(limiter.take("a", now)).toBe(0);
  expect(limiter.peek("a", now)).toBe(500);
  expect(limiter.peek("a", now + 500)).toBe(0);
});

describe.each(DRIVERS)("how long a registration is kept ($name)", ({ make }) => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;
  let session: string;
  const chance = McpService.cleanupChance;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-mcp-reg-"));
    ({ driver, runtime } = await openRuntime(() => make(dir), { schema, modules, auth: { methods: [password()] } }));
    const res = await runtime.auth!.handle(
      new Request("http://localhost/api/auth/signin", { method: "POST", body: JSON.stringify({ provider: "password", params: { flow: "signUp", email: "ada@example.com", password: "correct horse" } }) }),
      new URL("http://localhost/api/auth/signin"),
      null,
      "127.0.0.1",
    );
    session = ((await res!.json()) as any).token;
  });
  beforeEach(() => void (McpService.cleanupChance = 0));
  afterAll(async () => {
    McpService.cleanupChance = chance;
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, "http://localhost");
    const res = (await runtime.mcp!.handle(new Request(url, init), url, () => null, () => null))!;
    const text = await res.text();
    return { status: res.status, location: res.headers.get("Location"), body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  const post = (path: string, body: object) => call(path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, body: JSON.stringify(body) });
  const register = async (name = "Agent") => (await post("/api/mcp/oauth/register", { client_name: name, redirect_uris: [callback] })).body.client_id as string;
  const age = (id: string, ms: number) => runtime.withWriter((tx) => tx.run("UPDATE _mcp_clients SET created = ? WHERE id = ?", [Date.now() - ms, id]));
  const exists = async (id: string) => Boolean(await runtime.withReader((tx) => tx.get("SELECT id FROM _mcp_clients WHERE id = ?", [id])));
  /** A registration that also tidies up, as one in twenty does. */
  const purge = async () => {
    McpService.cleanupChance = 1;
    await register();
    McpService.cleanupChance = 0;
  };

  const verifier = "v".repeat(43);
  const start = (id: string) =>
    call(`/api/mcp/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: callback, code_challenge: sha256(verifier), code_challenge_method: "S256" })}`);
  const approve = async (location: string) => {
    const answer = await post("/api/mcp/authorize", { request: new URL(location).searchParams.get("request"), approve: true });
    return new URL(answer.body.redirect).searchParams.get("code")!;
  };
  const redeem = (id: string, code: string) => post("/api/mcp/oauth/token", { grant_type: "authorization_code", client_id: id, code, code_verifier: verifier });
  const connect = async (id: string) => {
    const tokens = await redeem(id, await approve((await start(id)).location!));
    expect(tokens.status).toBe(200);
    return tokens.body as { access_token: string; refresh_token: string };
  };

  test("unanswered approval requests go once they expire, without anyone signing in", async () => {
    const id = await register();
    const old = new URL((await start(id)).location!).searchParams.get("request")!;
    await runtime.withWriter((tx) => tx.run("UPDATE _auth_codes SET expires = ? WHERE code_hash = ?", [Date.now() - 1000, sha256(old)]));
    const pending = new URL((await start(id)).location!).searchParams.get("request")!;
    McpService.cleanupChance = 1;
    await start(id);
    const has = async (request: string) => Boolean(await runtime.withReader((tx) => tx.get("SELECT kind FROM _auth_codes WHERE code_hash = ?", [sha256(request)])));
    await until(async () => !(await has(old))); // in the background
    expect(await has(pending)).toBe(true);
  });

  test("one nobody approved goes after a day, by registrations alone", async () => {
    const old = await register();
    const recent = await register();
    await age(old, DAY + 2 * HOUR);
    await age(recent, DAY - HOUR);
    await purge();
    expect(await exists(old)).toBe(false);
    expect(await exists(recent)).toBe(true);
  });

  test("a name can't make it look approved", async () => {
    const id = await register('x","approved":true,"y":"');
    await age(id, DAY + 2 * HOUR);
    await purge();
    expect(await exists(id)).toBe(false);
  });

  test("an approval that starts in the last minute of the day can finish", async () => {
    const id = await register();
    await age(id, DAY - 60_000);
    const started = await start(id);
    expect(started.status).toBe(302);
    // The slowest it can be: ten minutes to answer, then five to redeem the code.
    await age(id, DAY + 9 * 60_000);
    await purge();
    const code = await approve(started.location!);
    await age(id, DAY + 14 * 60_000);
    await purge();
    expect(await exists(id)).toBe(true);
    expect((await redeem(id, code)).status).toBe(200);
    // Approved now, so it outlives the day.
    await age(id, 3 * DAY);
    await purge();
    expect((await start(id)).status).toBe(302);
  });

  test("after a day, an approval can't start: the row could go halfway", async () => {
    const id = await register();
    await age(id, DAY + 60_000);
    await purge();
    expect(await exists(id)).toBe(true);
    expect((await start(id)).status).toBe(400);
    expect((await post("/api/mcp/oauth/device", { client_id: id })).status).toBe(401);
  });

  test("an approved one stays when its connection ends, so the agent can connect again", async () => {
    const id = await register();
    const { refresh_token } = await connect(id);
    await age(id, 10 * DAY);
    await post("/api/mcp/oauth/revoke", { token: refresh_token });
    await purge();
    await connect(id);
    // Connected, it stays however old it is.
    await age(id, 400 * DAY);
    await purge();
    expect(await exists(id)).toBe(true);
  });

  test("an approved one isn't purged while it's being approved again", async () => {
    const id = await register();
    const { refresh_token } = await connect(id);
    await age(id, 400 * DAY);
    const { location } = await start(id);
    await post("/api/mcp/oauth/revoke", { token: refresh_token }); // the old connection ends meanwhile
    await purge();
    expect((await redeem(id, await approve(location!))).status).toBe(200);
    expect(await exists(id)).toBe(true);
  });

  test("an approved one without a connection goes after refreshTokenDays, as before", async () => {
    const id = await register();
    const { refresh_token } = await connect(id);
    await post("/api/mcp/oauth/revoke", { token: refresh_token });
    await age(id, 31 * DAY);
    await purge();
    expect(await exists(id)).toBe(false);
  });

  test("clients connected before approvals were marked keep working", async () => {
    const id = await register();
    await connect(id);
    await runtime.withWriter((tx) => tx.run("UPDATE _mcp_clients SET data = ? WHERE id = ?", [JSON.stringify({ name: "Agent", redirectUris: [callback] }), id]));
    await age(id, 20 * DAY);
    await purge();
    await connect(id);
  });

  test("pairing with a device code approves the client too", async () => {
    const id = await register();
    const codes = (await post("/api/mcp/oauth/device", { client_id: id })).body;
    const url = new URL("http://localhost/api/auth/device/approve");
    await runtime.device.handle(new Request(url, { method: "POST", headers: { Authorization: `Bearer ${session}` }, body: JSON.stringify({ code: codes.user_code, approve: true }) }), url);
    await age(id, DAY + 9 * 60_000);
    await purge();
    const tokens = await post("/api/mcp/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: codes.device_code, client_id: id });
    expect(tokens.status).toBe(200);
    await post("/api/mcp/oauth/revoke", { token: tokens.body.access_token });
    await runtime.withWriter((tx) => tx.run("DELETE FROM _mcp_connections WHERE client_id = ?", [id]));
    await age(id, 3 * DAY);
    await purge();
    expect(await exists(id)).toBe(true);
  });
});

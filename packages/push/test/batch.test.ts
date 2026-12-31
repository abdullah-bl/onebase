// Sending to many: one sign-in for all, a bounded number at once, and the same report as one by one.
// Google and Apple are local fakes: no request leaves the machine.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as http2 from "node:http2";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { defineComponents } from "onebase/components";
import { http2Fetch } from "../src/http2";
import { push, type PushConfig, type SendReport } from "../src/index";
import { call, callMutation, openRuntime, type TestApp } from "../../../tests/components-harness";

const pem = (der: ArrayBuffer) => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(der).toString("base64")}\n-----END PRIVATE KEY-----`;
const newKey = async (kind: "RSA" | "EC") => {
  const algorithm = kind === "RSA" ? { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" } : { name: "ECDSA", namedCurve: "P-256" };
  return pem(await crypto.subtle.exportKey("pkcs8", ((await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair).privateKey));
};

type Answer = { status: number; message?: string; headers?: Record<string, string> };

/** What the providers saw, and how they answer. */
const seen = { signIns: 0, sends: [] as string[], open: 0, peak: 0, bearers: new Set<string>(), appleTokens: new Set<string>(), applePeak: 0 };
let google: (token: string, bearer: string) => Answer | Promise<Answer>;
let signIn: () => Answer;
let apple: (token: string, provider: string) => { status: number; reason?: string };

const realFetch = globalThis.fetch;
const realConnect = http2.connect;
const builtin = createRequire(import.meta.url)("node:http2") as { connect: unknown };
let appleServer: http2.Http2Server;
let rsa = "";
let ec = "";

beforeAll(async () => {
  [rsa, ec] = await Promise.all([newKey("RSA"), newKey("EC")]);
  // As Apple does: one stream per connection until the first push was answered.
  appleServer = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
  let open = 0;
  const raised = new WeakSet<object>();
  appleServer.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
    seen.applePeak = Math.max(seen.applePeak, ++open);
    const provider = String(headers.authorization);
    seen.appleTokens.add(provider);
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () =>
      setTimeout(() => {
        open--;
        const { status, reason } = apple(String(headers[":path"]).split("/").pop()!, provider);
        stream.respond({ ":status": status });
        stream.end(reason ? JSON.stringify({ reason }) : "");
        if (stream.session && !raised.has(stream.session)) stream.session.settings({ maxConcurrentStreams: 100 });
        if (stream.session) raised.add(stream.session);
      }, 2),
    );
  });
  await new Promise<void>((resolve) => appleServer.listen(0, "127.0.0.1", resolve));
  builtin.connect = () => realConnect(`http://127.0.0.1:${(appleServer.address() as AddressInfo).port}`);
  syncBuiltinESMExports();
  globalThis.fetch = (async (input: unknown, init: RequestInit) => {
    const url = String(input);
    await Bun.sleep(1);
    if (url === "https://oauth2.googleapis.com/token") {
      const n = ++seen.signIns;
      const { status, message } = signIn();
      return Response.json(status === 200 ? { access_token: `t${n}` } : { error_description: message }, { status });
    }
    if (!url.startsWith("https://fcm.googleapis.com/")) throw new Error(`unexpected request to ${url}`);
    const token = JSON.parse(String(init.body)).message.token as string;
    const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
    seen.sends.push(token);
    seen.bearers.add(bearer);
    seen.peak = Math.max(seen.peak, ++seen.open);
    try {
      await Bun.sleep(2);
      const { status, message, headers } = await google(token, bearer);
      return Response.json(status === 200 ? { name: "x" } : { error: { message } }, { status, headers });
    } finally {
      seen.open--;
    }
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  builtin.connect = realConnect;
  syncBuiltinESMExports();
  appleServer.close();
});

let app: TestApp;
const fcm = (key = rsa) => ({ credentials: { project_id: "p", client_email: "a@b", private_key: key } });
const apns = () => ({ keyId: "K", teamId: "T", privateKey: ec, topic: "app" });
const open = async (mounts: Record<string, PushConfig>) => {
  const components = Object.fromEntries(Object.entries(mounts).map(([name, config]) => [name, push({ ...config, expose: ["register", "listDevices", "sendToUsers"] })]));
  // On the main thread, where the fakes are.
  app = await openRuntime({ actionWorkers: 0, components: defineComponents(components) });
};
const device = (i: number | string) => `device-${i}-`.padEnd(40, "x");
const register = (token: string, subject: string, platform = "android", mount = "push") => callMutation(app, `${mount}:register`, { token, subject, platform });
const send = (subjects: string[], mount = "push") =>
  app.runtime.runAction(`components/${mount}:sendToUsers`, { subjects, payload: { title: "Hi" } }) as Promise<SendReport>;
const people = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `u${from + i}`);

beforeEach(() => {
  Object.assign(seen, { signIns: 0, sends: [], open: 0, peak: 0, bearers: new Set(), appleTokens: new Set(), applePeak: 0 });
  google = () => ({ status: 200 });
  signIn = () => ({ status: 200 });
  apple = () => ({ status: 200 });
});
afterEach(async () => {
  setSystemTime();
  await app?.close();
});

describe("sending to many people", () => {
  test("signs in once, sends at most 50 at once, and keeps the token for the next call", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(100)) await register(device(u), u);
    expect(await send(people(100))).toEqual({ sent: 100, failures: [] });
    expect(seen).toMatchObject({ signIns: 1, peak: 50 });
    expect(new Set(seen.sends).size).toBe(100);
    await send(people(100));
    expect(seen).toMatchObject({ signIns: 1, peak: 50 });
  });

  test("several calls share the 50, and each always has one send going", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(200)) await register(device(u), u);
    const reports = await Promise.all(Array.from({ length: 10 }, (_, i) => send(people(20, i * 20))));
    expect(reports.every((r) => r.sent === 20)).toBe(true);
    expect(seen.signIns).toBe(1);
    expect(seen.peak).toBeGreaterThan(20);
    expect(seen.peak).toBeLessThanOrEqual(59);
  });

  test("Apple gets one provider token, and no more streams than it allows", async () => {
    await open({ push: { apns: apns() } });
    for (const u of people(100)) await register(device(u), u, "ios");
    expect(await send(people(100))).toEqual({ sent: 100, failures: [] });
    expect(await send(people(100))).toEqual({ sent: 100, failures: [] });
    expect(seen.appleTokens.size).toBe(1);
    expect(seen.applePeak).toBeGreaterThan(5);
  });

  test("the report is the one sending one by one would give", async () => {
    let state = 7;
    const random = (n: number) => (state = (state * 48271) % 2147483647) % n;
    await open({ push: { fcm: fcm(), apns: apns() } });
    const plan = new Map<string, { status: number; reason: string }>();
    const devices: { subject: string; token: string }[] = [];
    for (const subject of people(60)) {
      for (let d = random(4); d > 0; d--) {
        const token = device(`${subject}-${d}`);
        const ios = random(2) === 0;
        plan.set(token, [200, 200, 200, 400, 404, 410, 500].map((status) => ({ status, reason: `R${status}` }))[random(7)]!);
        devices.push({ subject, token });
        await register(token, subject, ios ? "ios" : random(2) ? "android" : "web");
      }
    }
    google = async (token) => (await Bun.sleep(random(8)), { status: plan.get(token)!.status, message: plan.get(token)!.reason });
    apple = (token) => plan.get(token)!;
    const failures = devices.filter((d) => plan.get(d.token)!.status !== 200).map((d) => ({ token: d.token, reason: plan.get(d.token)!.reason }));
    expect(failures.length).toBeGreaterThan(10);
    // Named twice, a person still gets one.
    expect(await send([...people(60), "u1", "u2"])).toEqual({ sent: devices.length - failures.length, failures });
    // Exactly the dead ones are forgotten.
    const alive = devices.filter((d) => ![404, 410].includes(plan.get(d.token)!.status)).map((d) => d.token);
    const kept = await Promise.all(people(60).map(async (subject) => (await call(app, "push:listDevices", { subject })).value as { token: string }[]));
    expect(kept.flat().map((d) => d.token)).toEqual(alive);
  });
});

describe("a send that goes wrong", () => {
  test("a lost connection neither stops nor hides the others", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(5)) await register(device(u), u);
    google = (token) => {
      if (token === device("u1")) throw new Error("connection reset");
      return { status: 200 };
    };
    expect(await send(people(5))).toEqual({ sent: 4, failures: [{ token: device("u1"), reason: "connection reset" }] });
  });

  test("when nothing went out, the error is thrown, as with one device", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(3)) await register(device(u), u);
    signIn = () => ({ status: 400, message: "Invalid JWT" });
    await expect(send(people(3))).rejects.toThrow("fcm auth failed: Invalid JWT");
    expect(seen).toMatchObject({ signIns: 1, sends: [] });
    signIn = () => ({ status: 200 });
    expect((await send(people(3))).sent).toBe(3);
  });

  test("an access token refused in the middle is replaced once, and nobody is left out", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(100)) await register(device(u), u);
    await send(["u0"]);
    setSystemTime(new Date(Date.now() + 5 * 60_000));
    let sends = 0;
    google = (_token, bearer) => (bearer === "t1" && ++sends > 20 ? { status: 401, message: "Expired" } : { status: 200 });
    expect(await send(people(100))).toEqual({ sent: 100, failures: [] });
    expect([...seen.bearers]).toEqual(["t1", "t2"]);
  });

  test("a new access token that is refused too doesn't cause a sign-in per send", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(100)) await register(device(u), u);
    google = () => ({ status: 401, message: "No" });
    const report = await send(people(100));
    expect(report.sent).toBe(0);
    expect(report.failures).toHaveLength(100);
    expect(seen).toMatchObject({ signIns: 1 });
    expect(seen.sends).toHaveLength(100);
  });

  test("a provider token Apple calls expired is replaced once", async () => {
    await open({ push: { apns: apns() } });
    for (const u of people(20)) await register(device(u), u, "ios");
    await send(["u0"]);
    const [first] = seen.appleTokens;
    setSystemTime(new Date(Date.now() + 5 * 60_000));
    apple = (_token, provider) => (provider === first ? { status: 403, reason: "ExpiredProviderToken" } : { status: 200 });
    expect(await send(people(20))).toEqual({ sent: 20, failures: [] });
    expect(seen.appleTokens.size).toBe(2);
    apple = () => ({ status: 403, reason: "ExpiredProviderToken" });
    expect((await send(people(20))).sent).toBe(0);
    expect(seen.appleTokens.size).toBe(2);
  });
});

describe("FCM says it's too fast", () => {
  test("the refused ones go again after Retry-After, one after another, with the rest", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(100)) await register(device(u), u);
    let refusedAt = 0;
    let resumedAt = 0;
    let peakAfter = 0;
    google = () => {
      if (!refusedAt || performance.now() - refusedAt < 800) {
        refusedAt ||= performance.now();
        return { status: 429, message: "Quota exceeded", headers: { "retry-after": "1" } };
      }
      resumedAt ||= performance.now();
      peakAfter = Math.max(peakAfter, seen.open);
      return { status: 200 };
    };
    expect(await send(people(100))).toEqual({ sent: 100, failures: [] });
    expect(peakAfter).toBe(1);
    expect(resumedAt - refusedAt).toBeGreaterThan(800);
    expect(seen.sends.length).toBeLessThanOrEqual(150);
  });

  test("calls share a quota: they wait on their own, go one at a time together, and lose nobody", async () => {
    await open({ push: { fcm: fcm(), apns: apns() } });
    for (const u of people(90)) await register(device(u), u);
    for (const u of people(5)) await register(device(`${u}-phone`), u, "ios");
    let left = 20; // sends let through before the first refusal, then 100 a second
    let at = performance.now();
    const refusals: number[] = [];
    let openAfter = 0;
    let apples = 0;
    google = () => {
      const now = performance.now();
      left = Math.min(20, left + (now - at) / 10);
      at = now;
      if (left < 1) return refusals.push(now), { status: 429, message: "Quota exceeded" };
      left--;
      if (refusals.length && now - refusals.at(-1)! > 500) openAfter = Math.max(openAfter, seen.open);
      return { status: 200 };
    };
    apple = () => (apples++, { status: 200 });
    const calls = [send(people(30)), send(people(30, 30)), send(people(30, 60))];
    await Bun.sleep(500);
    expect(apples).toBe(5); // Google's pause doesn't hold up Apple's.
    const reports = await Promise.all(calls);
    expect(refusals.length).toBeGreaterThan(5);
    expect(reports).toEqual([35, 30, 30].map((sent) => ({ sent, failures: [] })));
    expect(openAfter).toBe(1);
    // Refused in the first wave at most; after the pause only one by one.
    expect(seen.sends.length).toBeLessThan(200);
  });

  test("a wait that's too long is reported at once, and the devices are kept", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(60)) await register(device(u), u);
    google = () => ({ status: 429, message: "Quota exceeded", headers: { "retry-after": "60" } });
    const started = performance.now();
    const report = await send(people(60));
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(report.sent).toBe(0);
    expect(report.failures.map((f) => f.token)).toEqual(people(60).map(device));
    expect(seen.sends).toHaveLength(60);
    google = () => ({ status: 200 });
    expect((await send(people(60))).sent).toBe(60);
  });

  test("what is refused until the waits are used up is reported, too", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(60)) await register(device(u), u);
    google = () => ({ status: 429, message: "Quota exceeded", headers: { "retry-after": "8" } });
    const started = performance.now();
    const report = await send(people(60)); // 8 seconds, and 8 more would be over 15
    expect(performance.now() - started).toBeLessThan(12_000);
    expect(report.failures.map((f) => f.token)).toEqual(people(60).map(device));
    expect(seen.sends.length).toBeLessThanOrEqual(111);
  }, 20_000);

  test("one phone that got too many slows nobody down", async () => {
    await open({ push: { fcm: fcm() } });
    for (const u of people(60)) await register(device(u), u);
    google = (token) => (token === device("u0") ? { status: 429, message: "Device message rate exceeded" } : { status: 200 });
    const started = performance.now();
    expect(await send(people(60))).toEqual({ sent: 59, failures: [{ token: device("u0"), reason: "Device message rate exceeded" }] });
    expect(performance.now() - started).toBeLessThan(900);
    expect(seen.sends).toHaveLength(60);
  });
});

describe("clients", () => {
  test("two mounts sign in on their own, and a changed key signs in anew", async () => {
    const config = fcm();
    await open({ push: { fcm: config }, other: { fcm: fcm() } });
    await register(device("a"), "u0");
    await register(device("b"), "u0", "android", "other");
    await send(["u0"]);
    await send(["u0"], "other");
    await send(["u0"]);
    expect(seen).toMatchObject({ signIns: 2, bearers: new Set(["t1", "t2"]) });
    config.credentials.private_key = await newKey("RSA");
    await send(["u0"]);
    await send(["u0"], "other");
    expect(seen.signIns).toBe(3);
  });

  test("requests wait for a server that takes one at a time", async () => {
    const server = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
    server.on("stream", (stream: http2.ServerHttp2Stream) => {
      stream.resume();
      stream.on("end", () => (stream.respond({ ":status": 200 }), stream.end("ok")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const connect = builtin.connect;
    builtin.connect = realConnect;
    syncBuiltinESMExports();
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
      const answers = await Promise.all(Array.from({ length: 30 }, () => http2Fetch(url, { method: "POST", body: "{}" })));
      expect(answers.every((r) => r.status === 200)).toBe(true);
    } finally {
      builtin.connect = connect;
      syncBuiltinESMExports();
      server.close();
    }
  });
});

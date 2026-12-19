// Webhook signature verification and payload reduction, plus the REST client's
// request shape and error parsing against a fake fetch.

import { describe, expect, test } from "bun:test";
import { SndrError, SndrWebhookError, createSndrClient, normalizeAddress, parseSndrSignature, signSndrWebhook, toSndrEvent, verifySndrWebhook } from "../src/index";

const SECRET = "whsec_test";
const NOW = 1_800_000_000_000;
const T = String(NOW / 1000);
const body = JSON.stringify({ id: "evt_1", type: "email.delivered", created_at: "2026-01-15T10:30:04Z", data: { email_id: "em_1", to: ["a@x.com"] } });

async function headersFor(raw: string, t = T, secret = SECRET) {
  return { "X-Sndr-Signature": `t=${t},v1=${await signSndrWebhook(secret, t, raw)}` };
}

describe("webhook signatures", () => {
  test("accepts a correctly signed, fresh delivery", async () => {
    const payload = await verifySndrWebhook(body, await headersFor(body), SECRET, { now: NOW });
    expect(payload).toMatchObject({ id: "evt_1", type: "email.delivered" });
    await expect(verifySndrWebhook(body, new Headers(await headersFor(body)), SECRET, { now: NOW })).resolves.toBeTruthy();
  });

  test("rejects a wrong secret, a tampered body and a missing header", async () => {
    await expect(verifySndrWebhook(body, await headersFor(body, T, "other"), SECRET, { now: NOW })).rejects.toThrow("bad signature");
    await expect(verifySndrWebhook(body.replace("em_1", "em_2"), await headersFor(body), SECRET, { now: NOW })).rejects.toThrow("bad signature");
    await expect(verifySndrWebhook(body, {}, SECRET, { now: NOW })).rejects.toThrow(SndrWebhookError);
    await expect(verifySndrWebhook(body, { "x-sndr-signature": "v1=abc" }, SECRET, { now: NOW })).rejects.toThrow("malformed");
  });

  test("rejects deliveries outside the tolerance window", async () => {
    const h = await headersFor(body);
    await expect(verifySndrWebhook(body, h, SECRET, { now: NOW + 301_000 })).rejects.toThrow("outside tolerance");
    await expect(verifySndrWebhook(body, h, SECRET, { now: NOW + 301_000, toleranceSeconds: 600 })).resolves.toBeTruthy();
  });

  test("during a rotation, accepts v1s and either configured secret", async () => {
    const oldSig = await signSndrWebhook("old", T, body);
    const newSig = await signSndrWebhook("new", T, body);
    const header = { "x-sndr-signature": `t=${T},v1=${oldSig},v1s=${newSig}` };
    await expect(verifySndrWebhook(body, header, "new", { now: NOW })).resolves.toBeTruthy();
    await expect(verifySndrWebhook(body, header, "old", { now: NOW })).resolves.toBeTruthy();
    await expect(verifySndrWebhook(body, { "x-sndr-signature": `t=${T},v1=${newSig}` }, ["old", "new"], { now: NOW })).resolves.toBeTruthy();
    await expect(verifySndrWebhook(body, header, "neither", { now: NOW })).rejects.toThrow("bad signature");
  });

  test("rejects bodies that aren't SNDR events", async () => {
    const raw = JSON.stringify({ hello: "world" });
    await expect(verifySndrWebhook(raw, await headersFor(raw), SECRET, { now: NOW })).rejects.toThrow("not a SNDR event");
  });

  test("parses signature headers", () => {
    expect(parseSndrSignature("t=1, v1=AB, v1s=cd, v0=zz")).toEqual({ t: "1", signatures: ["ab", "cd"] });
  });
});

describe("toSndrEvent", () => {
  test("pulls the email id, recipients and time; keeps extra data", () => {
    expect(
      toSndrEvent({ id: "evt_2", type: "email.bounced", created_at: "2026-01-15T10:30:04Z", data: { email_id: "em_1", to: ["a@x.com"], smtp_error: "550 no such user" } }),
    ).toEqual({ id: "evt_2", type: "email.bounced", emailId: "em_1", to: ["a@x.com"], occurredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4), data: { smtp_error: "550 no such user" } });
    expect(toSndrEvent({ id: "evt_3", type: "email.delivered" })).toMatchObject({ emailId: null, to: [], occurredAtMs: null, data: {} });
  });

  test("normalizeAddress strips names and case", () => {
    expect(normalizeAddress("Ada <ADA@X.com>")).toBe("ada@x.com");
    expect(normalizeAddress(" Bob@x.com ")).toBe("bob@x.com");
  });
});

describe("client", () => {
  test("sends with a bearer key and an idempotency key", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = createSndrClient({
      apiKey: "sndr_live_test",
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return Response.json({ id: "em_1", status: "queued", from: "a@app.com", to: ["b@x.com"], created_at: "2026-01-01T00:00:00Z" }, { status: 202 });
      }) as unknown as typeof fetch,
    });
    const email = await client.send({ from: "a@app.com", to: ["b@x.com"], subject: "Hi", text: "Hi" }, { idempotencyKey: "k1" });
    expect(email.id).toBe("em_1");
    expect(calls[0]!.url).toBe("https://api.sndr.sh/v1/send");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sndr_live_test");
    expect(headers["idempotency-key"]).toBe("k1");
    await client.listEmails({ limit: 10, cursor: "c1" });
    expect(calls[1]!.url).toBe("https://api.sndr.sh/v1/emails?limit=10&cursor=c1");
    await client.getEmail("em_1");
    expect(calls[2]!.url).toBe("https://api.sndr.sh/v1/emails/em_1");
  });

  test("parses SNDR errors", async () => {
    const client = createSndrClient({
      apiKey: "k",
      fetchImpl: (async () =>
        Response.json({ error: { code: "rate_limited", message: "Slow down", request_id: "req_1", retry_after_seconds: 3 } }, { status: 429 })) as unknown as typeof fetch,
    });
    const err = (await client.getEmail("em_1").catch((e) => e)) as SndrError;
    expect(err).toBeInstanceOf(SndrError);
    expect(err).toMatchObject({ message: "Slow down", status: 429, code: "rate_limited", requestId: "req_1", retryAfterSeconds: 3, retryable: true });
  });
});

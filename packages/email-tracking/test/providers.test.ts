// Each provider's webhook adapter: signature checks, freshness, and how its
// events map onto the shared event types.

import { describe, expect, test } from "bun:test";
import {
  WebhookVerificationError,
  derToRawSignature,
  postmarkWebhook,
  rawToDerSignature,
  resendWebhook,
  sendgridWebhook,
  signResendWebhook,
  signSndrWebhook,
  sndrWebhook,
  toBase64,
} from "../src/index";

const NOW = 1_800_000_000_000;
const T = String(NOW / 1000);
const enc = (s: string) => new TextEncoder().encode(s);

describe("resend", () => {
  const secret = `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(24)))}`;
  const adapter = resendWebhook({ secret });
  const body = (payload: object) => JSON.stringify(payload);
  const headers = async (raw: string, id = "msg_1", t = T, s = secret) =>
    new Headers({ "svix-id": id, "svix-timestamp": t, "svix-signature": `v1,${await signResendWebhook(s, id, t, raw)}` });

  test("verifies Svix signatures and maps the event", async () => {
    const raw = body({ type: "email.delivered", created_at: "2026-01-15T10:30:04.000Z", data: { email_id: "re_1", to: ["Ada@X.com"] } });
    expect(await adapter.verify(enc(raw), await headers(raw), { now: NOW })).toEqual([
      { id: "msg_1", provider: "resend", type: "delivered", emailId: "re_1", recipients: ["ada@x.com"], occurredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4), providerType: "email.delivered", detail: null },
    ]);
  });

  test("accepts any of several signatures; rejects bad, stale or missing ones", async () => {
    const raw = body({ type: "email.sent", data: { email_id: "re_1", to: ["a@x.com"] } });
    const good = await signResendWebhook(secret, "msg_1", T, raw);
    const several = new Headers({ "svix-id": "msg_1", "svix-timestamp": T, "svix-signature": `v1,bogus v1,${good}` });
    expect(await adapter.verify(enc(raw), several, { now: NOW })).toHaveLength(1);
    const other = `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(24)))}`;
    await expect(adapter.verify(enc(raw), await headers(raw, "msg_1", T, other), { now: NOW })).rejects.toThrow("bad signature");
    await expect(adapter.verify(enc(raw.replace("re_1", "re_2")), await headers(raw), { now: NOW })).rejects.toThrow("bad signature");
    await expect(adapter.verify(enc(raw), await headers(raw), { now: NOW + 301_000 })).rejects.toThrow("outside tolerance");
    await expect(adapter.verify(enc(raw), new Headers(), { now: NOW })).rejects.toThrow(WebhookVerificationError);
  });

  test("a transient bounce is a delay; a permanent one a bounce; unknown types are skipped", async () => {
    const soft = body({ type: "email.bounced", data: { email_id: "re_1", to: ["a@x.com"], bounce: { type: "Transient", message: "mailbox full" } } });
    expect((await adapter.verify(enc(soft), await headers(soft), { now: NOW }))[0]).toMatchObject({ type: "delayed", detail: { bounce: { type: "Transient" } } });
    const hard = body({ type: "email.bounced", data: { email_id: "re_1", to: ["a@x.com"], bounce: { type: "Permanent" } } });
    expect((await adapter.verify(enc(hard), await headers(hard), { now: NOW }))[0]!.type).toBe("bounced");
    const other = body({ type: "contact.created", data: {} });
    expect(await adapter.verify(enc(other), await headers(other), { now: NOW })).toEqual([]);
  });
});

describe("sndr", () => {
  const raw = JSON.stringify({ id: "evt_1", type: "email.bounced", created_at: "2026-01-15T10:30:04Z", data: { email_id: "em_1", to: ["a@x.com"], smtp_error: "550" } });

  test("verifies, maps and keeps extra data", async () => {
    const h = new Headers({ "x-sndr-signature": `t=${T},v1=${await signSndrWebhook("s1", T, raw)}` });
    expect(await sndrWebhook({ secret: "s1" }).verify(enc(raw), h, { now: NOW })).toEqual([
      { id: "evt_1", provider: "sndr", type: "bounced", emailId: "em_1", recipients: ["a@x.com"], occurredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4), providerType: "email.bounced", detail: { smtp_error: "550" } },
    ]);
  });

  test("during a rotation, accepts v1s and either secret", async () => {
    const h = new Headers({ "x-sndr-signature": `t=${T},v1=${await signSndrWebhook("old", T, raw)},v1s=${await signSndrWebhook("new", T, raw)}` });
    await expect(sndrWebhook({ secret: "new" }).verify(enc(raw), h, { now: NOW })).resolves.toHaveLength(1);
    await expect(sndrWebhook({ secret: ["old", "new"] }).verify(enc(raw), h, { now: NOW })).resolves.toHaveLength(1);
    await expect(sndrWebhook({ secret: "neither" }).verify(enc(raw), h, { now: NOW })).rejects.toThrow("bad signature");
  });
});

describe("sendgrid", async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = toBase64(await crypto.subtle.exportKey("spki", pair.publicKey));
  const adapter = sendgridWebhook({ publicKey });
  const sign = async (raw: string, t = T) => {
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, enc(t + raw)));
    return new Headers({ "x-twilio-email-event-webhook-signature": toBase64(rawToDerSignature(sig)), "x-twilio-email-event-webhook-timestamp": t });
  };

  test("verifies the ECDSA signature and maps a batch", async () => {
    const at = NOW / 1000;
    const raw = JSON.stringify([
      { email: "a@x.com", event: "processed", sg_event_id: "e1", sg_message_id: "msg123.filter0001.1.0", timestamp: at },
      { email: "a@x.com", event: "delivered", sg_event_id: "e2", sg_message_id: "msg123.filter0001.1.0", timestamp: at, response: "250 OK" },
      { email: "b@x.com", event: "bounce", type: "bounce", sg_event_id: "e3", sg_message_id: "msg123.x", timestamp: at, reason: "550 no such user" },
      { email: "c@x.com", event: "bounce", type: "blocked", sg_event_id: "e4", sg_message_id: "msg123.x", timestamp: at },
      { email: "d@x.com", event: "spamreport", sg_event_id: "e5", sg_message_id: "msg123.x", timestamp: at },
      { email: "e@x.com", event: "group_resubscribe", sg_event_id: "e6", sg_message_id: "msg123.x", timestamp: at },
    ]);
    const events = await adapter.verify(enc(raw), await sign(raw), { now: NOW });
    expect(events.map((e) => [e.id, e.type, e.emailId, e.recipients[0]])).toEqual([
      ["e1", "sent", "msg123", "a@x.com"],
      ["e2", "delivered", "msg123", "a@x.com"],
      ["e3", "bounced", "msg123", "b@x.com"],
      ["e4", "failed", "msg123", "c@x.com"],
      ["e5", "complained", "msg123", "d@x.com"],
    ]);
    expect(events[2]!.detail).toMatchObject({ reason: "550 no such user", bounceType: "bounce" });
    expect(events[0]!.occurredAtMs).toBe(NOW);
  });

  test("rejects a tampered body, a stale timestamp and a missing signature", async () => {
    const raw = JSON.stringify([{ email: "a@x.com", event: "delivered", sg_event_id: "e1", sg_message_id: "m.1", timestamp: NOW / 1000 }]);
    const h = await sign(raw);
    await expect(adapter.verify(enc(raw.replace("a@x", "b@x")), h, { now: NOW })).rejects.toThrow("bad signature");
    await expect(adapter.verify(enc(raw), h, { now: NOW + 301_000 })).rejects.toThrow("outside tolerance");
    await expect(adapter.verify(enc(raw), new Headers(), { now: NOW })).rejects.toThrow("missing");
  });

  test("DER and raw signatures round-trip", () => {
    for (let i = 0; i < 20; i++) {
      const raw = crypto.getRandomValues(new Uint8Array(64));
      if (i === 0) raw.fill(0, 0, 3);
      if (i === 1) raw[32] = 0xff;
      expect(derToRawSignature(rawToDerSignature(raw))).toEqual(raw);
    }
  });
});

describe("postmark", () => {
  const adapter = postmarkWebhook({ username: "hook", password: "s3cret" });
  const auth = new Headers({ authorization: `Basic ${btoa("hook:s3cret")}` });
  const verify = (payload: object, h = auth) => adapter.verify(enc(JSON.stringify(payload)), h);

  test("checks basic auth", async () => {
    await expect(verify({ RecordType: "Delivery" }, new Headers())).rejects.toThrow("bad credentials");
    await expect(verify({ RecordType: "Delivery" }, new Headers({ authorization: `Basic ${btoa("hook:wrong")}` }))).rejects.toThrow("bad credentials");
  });

  test("maps record types, and only hard bounces are bounces", async () => {
    expect(await verify({ RecordType: "Delivery", MessageID: "pm-1", Recipient: "a@x.com", DeliveredAt: "2026-01-15T10:30:04Z", Details: "250 OK" })).toEqual([
      { id: "Delivery:pm-1:a@x.com:2026-01-15T10:30:04Z", provider: "postmark", type: "delivered", emailId: "pm-1", recipients: ["a@x.com"], occurredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4), providerType: "Delivery", detail: { details: "250 OK" } },
    ]);
    expect((await verify({ RecordType: "Bounce", ID: 42, Type: "HardBounce", MessageID: "pm-1", Email: "a@x.com", BouncedAt: "2026-01-15T10:30:04Z" }))[0]).toMatchObject({ id: "Bounce:42", type: "bounced", detail: { bounceType: "HardBounce" } });
    expect((await verify({ RecordType: "Bounce", ID: 43, Type: "SoftBounce", MessageID: "pm-1", Email: "a@x.com" }))[0]!.type).toBe("delayed");
    expect((await verify({ RecordType: "SpamComplaint", ID: 44, MessageID: "pm-1", Email: "a@x.com" }))[0]!.type).toBe("complained");
    expect((await verify({ RecordType: "SubscriptionChange", MessageID: "pm-1", Recipient: "a@x.com", SuppressSending: true, ChangedAt: "2026-01-15T10:30:04Z" }))[0]!.type).toBe("unsubscribed");
    expect(await verify({ RecordType: "SubscriptionChange", MessageID: "pm-1", Recipient: "a@x.com", SuppressSending: false })).toEqual([]);
  });
});

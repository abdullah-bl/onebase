// SendGrid Event Webhook. https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/event
//
// SendGrid POSTs a JSON array of events. With "Signed Event Webhook" turned on,
// each delivery carries:
//   X-Twilio-Email-Event-Webhook-Timestamp: <unix seconds>
//   X-Twilio-Email-Event-Webhook-Signature: <base64 DER ECDSA P-256 / SHA-256 signature>
// over "<timestamp><raw body>", verifiable with the webhook's public key (base64
// DER SubjectPublicKeyInfo, shown in the dashboard). WebCrypto wants the raw
// r‖s form of the signature, so the DER one is unpacked first.
//
// Each event has sg_event_id (unique), and sg_message_id, which starts with the
// X-Message-Id the send returned ("<x-message-id>.filter…"); that prefix is the email id.

import {
  WebhookVerificationError,
  addresses,
  checkFreshness,
  compact,
  concat,
  encoder,
  fromBase64,
  obj,
  parseJson,
  parseTime,
  str,
  type TrackedEvent,
  type TrackedEventType,
  type WebhookAdapter,
} from "../events";

/** DER `SEQUENCE { INTEGER r, INTEGER s }` → 64-byte r‖s for P-256. */
export function derToRawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const fail = () => {
    throw new WebhookVerificationError("malformed signature");
  };
  let at = 0;
  if (der[at++] !== 0x30) fail();
  let length = der[at++]!;
  if (length & 0x80) at += length & 0x7f;
  const out = new Uint8Array(64);
  for (let part = 0; part < 2; part++) {
    if (der[at++] !== 0x02) fail();
    length = der[at++]!;
    let value = der.subarray(at, at + length);
    at += length;
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) fail();
    out.set(value, part * 32 + (32 - value.length));
  }
  return out;
}

/** 64-byte r‖s → DER, as SendGrid sends it. Exported for tests and fakes. */
export function rawToDerSignature(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v = bytes.subarray(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(raw.subarray(0, 32)), int(raw.subarray(32, 64)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

const TYPES: Record<string, TrackedEventType> = {
  processed: "sent",
  deferred: "delayed",
  delivered: "delivered",
  dropped: "failed",
  spamreport: "complained",
  unsubscribe: "unsubscribed",
  group_unsubscribe: "unsubscribed",
  open: "opened",
  click: "clicked",
};

function toEvent(raw: unknown): TrackedEvent | null {
  const e = obj(raw);
  const providerType = str(e.event);
  if (!providerType) return null;
  // "bounce" covers both permanent bounces and temporary blocks; `type` tells them apart.
  const type: TrackedEventType | undefined = providerType === "bounce" ? (str(e.type) === "blocked" ? "failed" : "bounced") : TYPES[providerType];
  if (!type) return null;
  const messageId = str(e.sg_message_id);
  const recipients = addresses(e.email);
  const occurredAtMs = parseTime(e.timestamp);
  return {
    id: str(e.sg_event_id) ?? `${providerType}:${messageId ?? "?"}:${recipients[0] ?? "?"}:${occurredAtMs ?? "?"}`,
    provider: "sendgrid",
    type,
    emailId: messageId ? messageId.split(".")[0]! : null,
    recipients,
    occurredAtMs,
    providerType,
    detail: compact({ reason: e.reason, response: e.response, status: e.status, bounceType: e.type, attempt: e.attempt, url: e.url }),
  };
}

export function sendgridWebhook(options: { publicKey: string }): WebhookAdapter {
  let key: Promise<CryptoKey> | null = null;
  const publicKey = () =>
    (key ??= crypto.subtle.importKey("spki", fromBase64(options.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]));
  return {
    provider: "sendgrid",
    async verify(rawBody, headers, opts = {}) {
      const signature = headers.get("x-twilio-email-event-webhook-signature");
      const timestamp = headers.get("x-twilio-email-event-webhook-timestamp");
      if (!signature || !timestamp) throw new WebhookVerificationError("missing X-Twilio-Email-Event-Webhook-Signature or -Timestamp");
      checkFreshness(timestamp, opts);
      let der: Uint8Array;
      try {
        der = fromBase64(signature);
      } catch {
        throw new WebhookVerificationError("malformed signature");
      }
      const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await publicKey(), derToRawSignature(der), concat(encoder.encode(timestamp), rawBody));
      if (!ok) throw new WebhookVerificationError("bad signature");

      const payload = parseJson(rawBody);
      if (!Array.isArray(payload)) throw new WebhookVerificationError("not a SendGrid event batch");
      return payload.map(toEvent).filter((e): e is TrackedEvent => e !== null);
    },
  };
}

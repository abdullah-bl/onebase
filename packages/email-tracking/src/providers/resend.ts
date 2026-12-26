// Resend webhooks. https://resend.com/docs/dashboard/webhooks/introduction
//
// Resend delivers through Svix. Each delivery carries:
//   svix-id, svix-timestamp (unix seconds),
//   svix-signature: "v1,<base64 HMAC-SHA256>" (space-separated when there are several)
// signed over "<svix-id>.<svix-timestamp>.<raw body>" with the endpoint's secret
// ("whsec_<base64 key>": the key is the base64-decoded part after the prefix).
// svix-id stays the same across retries, so it's the event id.
//
// Payload: { type: "email.delivered", created_at, data: { email_id, to: [...], bounce?: {...} } }

import {
  WebhookVerificationError,
  addresses,
  checkFreshness,
  compact,
  concat,
  constantTimeEqual,
  encoder,
  fromBase64,
  hmacSha256,
  obj,
  parseJson,
  parseTime,
  str,
  toBase64,
  type TrackedEvent,
  type TrackedEventType,
  type WebhookAdapter,
} from "../events";

const keyOf = (secret: string): Uint8Array<ArrayBuffer> => fromBase64(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret);

/** Base64 HMAC of "<id>.<timestamp>.<body>": what Resend (Svix) puts after "v1,". */
export async function signResendWebhook(secret: string, id: string, timestamp: string, body: string | Uint8Array): Promise<string> {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  return toBase64(await hmacSha256(keyOf(secret), concat(encoder.encode(`${id}.${timestamp}.`), bytes)));
}

const TYPES: Record<string, TrackedEventType> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "delayed",
  "email.bounced": "bounced",
  "email.failed": "failed",
  "email.complained": "complained",
  "email.opened": "opened",
  "email.clicked": "clicked",
};

export function resendWebhook(options: { secret: string }): WebhookAdapter {
  return {
    provider: "resend",
    async verify(rawBody, headers, opts = {}) {
      const id = headers.get("svix-id");
      const timestamp = headers.get("svix-timestamp");
      const signature = headers.get("svix-signature");
      if (!id || !timestamp || !signature) throw new WebhookVerificationError("missing svix-id, svix-timestamp or svix-signature");
      checkFreshness(timestamp, opts);
      const expected = await signResendWebhook(options.secret, id, timestamp, rawBody);
      const candidates = signature
        .split(" ")
        .map((part) => part.split(","))
        .filter(([version, sig]) => version === "v1" && sig)
        .map(([, sig]) => sig!);
      if (!candidates.some((sig) => constantTimeEqual(sig, expected))) throw new WebhookVerificationError("bad signature");

      const payload = obj(parseJson(rawBody));
      const providerType = str(payload.type);
      if (!providerType) throw new WebhookVerificationError("not a Resend event");
      let type = TYPES[providerType];
      if (!type) return [];
      const data = obj(payload.data);
      const bounce = obj(data.bounce);
      // Resend reports soft bounces as email.bounced with bounce.type "Transient".
      if (type === "bounced" && str(bounce.type) && str(bounce.type) !== "Permanent") type = "delayed";
      const event: TrackedEvent = {
        id,
        provider: "resend",
        type,
        emailId: str(data.email_id),
        recipients: addresses(data.to),
        occurredAtMs: parseTime(payload.created_at),
        providerType,
        detail: compact({ bounce: Object.keys(bounce).length ? bounce : undefined, click: data.click, failed: data.failed }),
      };
      return [event];
    },
  };
}

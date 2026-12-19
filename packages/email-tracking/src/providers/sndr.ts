// SNDR (sndr.sh) webhooks. https://www.sndr.sh/docs/webhooks
//
//   X-Sndr-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256("<t>.<raw body>")>
// While a replacement secret is staged, SNDR signs with both; the second arrives
// as `v1s`. Any configured secret may match any signature, so a receiver can
// accept the old and the new secret during a rotation.
//
// Payload: { id: "evt_…", type: "email.delivered", created_at, data: { email_id, to: [...] } }

import {
  WebhookVerificationError,
  addresses,
  checkFreshness,
  compact,
  concat,
  constantTimeEqual,
  encoder,
  hmacSha256,
  obj,
  parseJson,
  parseTime,
  str,
  toHex,
  type TrackedEventType,
  type WebhookAdapter,
} from "../events";

/** Hex HMAC of "<t>.<body>": what SNDR puts in `v1`. */
export async function signSndrWebhook(secret: string, timestamp: string, body: string | Uint8Array): Promise<string> {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  return toHex(await hmacSha256(secret, concat(encoder.encode(`${timestamp}.`), bytes)));
}

const TYPES: Record<string, TrackedEventType> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.bounced": "bounced",
  "email.failed": "failed",
  "email.complained": "complained",
  "email.unsubscribed": "unsubscribed",
};

export function sndrWebhook(options: { secret: string | string[] }): WebhookAdapter {
  const secrets = (Array.isArray(options.secret) ? options.secret : [options.secret]).filter((s) => typeof s === "string" && s.length > 0);
  return {
    provider: "sndr",
    async verify(rawBody, headers, opts = {}) {
      const header = headers.get("x-sndr-signature");
      if (!header) throw new WebhookVerificationError("missing X-Sndr-Signature");
      let t = "";
      const signatures: string[] = [];
      for (const part of header.split(",")) {
        const at = part.indexOf("=");
        if (at < 0) continue;
        const key = part.slice(0, at).trim();
        const value = part.slice(at + 1).trim();
        if (key === "t") t = value;
        else if ((key === "v1" || key === "v1s") && value) signatures.push(value.toLowerCase());
      }
      if (!t || signatures.length === 0) throw new WebhookVerificationError("malformed X-Sndr-Signature");
      checkFreshness(t, opts);
      let ok = false;
      for (const secret of secrets) {
        const expected = await signSndrWebhook(secret, t, rawBody);
        if (signatures.some((sig) => constantTimeEqual(sig, expected))) ok = true;
      }
      if (!ok) throw new WebhookVerificationError("bad signature");

      const payload = obj(parseJson(rawBody));
      const id = str(payload.id);
      const providerType = str(payload.type);
      if (!id || !providerType) throw new WebhookVerificationError("not a SNDR event");
      const type = TYPES[providerType];
      if (!type) return [];
      const { email_id, to, ...rest } = obj(payload.data);
      return [
        {
          id,
          provider: "sndr",
          type,
          emailId: str(email_id),
          recipients: addresses(to),
          occurredAtMs: parseTime(payload.created_at),
          providerType,
          detail: compact(rest),
        },
      ];
    },
  };
}

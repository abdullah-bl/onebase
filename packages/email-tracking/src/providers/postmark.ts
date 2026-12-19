// Postmark webhooks. https://postmarkapp.com/developer/webhooks/webhooks-overview
//
// Postmark doesn't sign deliveries. It recommends HTTP basic auth: put the
// credentials in the webhook URL (https://user:pass@your-app/…) and check the
// Authorization header here, in constant time.
//
// One event per delivery, told apart by RecordType: Delivery, Bounce,
// SpamComplaint, Open, Click, SubscriptionChange. MessageID is the id the send
// returned. There's no event id, so one is built from the record's content.

import {
  WebhookVerificationError,
  addresses,
  compact,
  constantTimeEqual,
  obj,
  parseJson,
  parseTime,
  str,
  type TrackedEventType,
  type WebhookAdapter,
} from "../events";

/** Bounce types that mean the address is gone; the rest are temporary or informational. */
const HARD_BOUNCES = ["HardBounce", "BadEmailAddress", "ManuallyDeactivated", "Unsubscribe"];

export function postmarkWebhook(options: { username: string; password: string }): WebhookAdapter {
  const expected = `Basic ${btoa(`${options.username}:${options.password}`)}`;
  return {
    provider: "postmark",
    async verify(rawBody, headers) {
      const auth = headers.get("authorization");
      if (!auth || !constantTimeEqual(auth, expected)) throw new WebhookVerificationError("bad credentials");

      const p = obj(parseJson(rawBody));
      const record = str(p.RecordType);
      if (!record) throw new WebhookVerificationError("not a Postmark event");

      let type: TrackedEventType | null = null;
      let at: unknown;
      let recipient: unknown = p.Recipient;
      if (record === "Delivery") {
        type = "delivered";
        at = p.DeliveredAt;
      } else if (record === "Bounce") {
        const bounceType = str(p.Type) ?? "";
        type = HARD_BOUNCES.includes(bounceType) ? "bounced" : bounceType === "SpamComplaint" ? "complained" : "delayed";
        at = p.BouncedAt;
        recipient = p.Email;
      } else if (record === "SpamComplaint") {
        type = "complained";
        at = p.BouncedAt;
        recipient = p.Email;
      } else if (record === "Open") {
        type = "opened";
        at = p.ReceivedAt;
      } else if (record === "Click") {
        type = "clicked";
        at = p.ReceivedAt;
      } else if (record === "SubscriptionChange" && p.SuppressSending === true) {
        type = "unsubscribed";
        at = p.ChangedAt;
      }
      if (!type) return [];

      const emailId = str(p.MessageID);
      const recipients = addresses(recipient);
      const occurredAtMs = parseTime(at);
      const id = p.ID !== undefined && p.ID !== null ? `${record}:${p.ID}` : `${record}:${emailId ?? "?"}:${recipients[0] ?? "?"}:${str(at) ?? "?"}`;
      return [
        {
          id,
          provider: "postmark",
          type,
          emailId,
          recipients,
          occurredAtMs,
          providerType: record,
          detail: compact({
            bounceType: record === "Bounce" ? p.Type : undefined,
            description: p.Description,
            details: p.Details,
            suppressionReason: p.SuppressionReason,
            link: p.OriginalLink,
          }),
        },
      ];
    },
  };
}

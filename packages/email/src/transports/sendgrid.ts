// SendGrid over its v3 HTTP API. https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send
//
// POST /v3/mail/send with a bearer key. Addresses are objects ({ email, name? }),
// recipients go in `personalizations`, and bodies in `content` (text/plain first).
// Success is 202 with no body; the message id comes back in X-Message-Id.

import type { EmailMessage, SendResult, Transport, TransportOptions } from "../types";

/** "Ada <ada@x.com>" → { email: "ada@x.com", name: "Ada" }; a bare address has no name. */
export function parseAddress(address: string): { email: string; name?: string } {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(address);
  if (!match) return { email: address.trim() };
  const name = match[1]!.trim();
  return name ? { email: match[2]!.trim(), name } : { email: match[2]!.trim() };
}

export function createSendGrid(options: { apiKey: string; baseUrl?: string } & TransportOptions): Transport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? "https://api.sendgrid.com").replace(/\/+$/, "");
  return {
    name: "sendgrid",
    async send(message: EmailMessage): Promise<SendResult> {
      const to = (Array.isArray(message.to) ? message.to : [message.to]).map(parseAddress);
      const content = [
        ...(message.text ? [{ type: "text/plain", value: message.text }] : []),
        ...(message.html ? [{ type: "text/html", value: message.html }] : []),
      ];
      const response = await fetchImpl(`${baseUrl}/v3/mail/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          personalizations: [{ to }],
          from: parseAddress(message.from),
          subject: message.subject,
          ...(content.length ? { content } : {}),
          ...(message.replyTo ? { reply_to: parseAddress(message.replyTo) } : {}),
          ...(message.headers ? { headers: message.headers } : {}),
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { errors?: { message?: string }[] } | null;
        const detail = body?.errors?.map((e) => e.message).filter(Boolean).join("; ");
        throw new Error(`sendgrid: ${detail || `HTTP ${response.status}`}`);
      }
      return { id: response.headers.get("x-message-id") ?? undefined };
    },
  };
}

// SNDR (sndr.sh) over its HTTP API. https://www.sndr.sh/docs/api/emails/send-email
//
// POST /v1/send with a bearer key (scope `send`). `to` is always an array; the
// API answers 202 with the queued email's id. Errors come back as
// { error: { code, message, request_id } }.

import type { EmailMessage, SendResult, Transport, TransportOptions } from "../types";

export function createSndr(options: { apiKey: string; baseUrl?: string } & TransportOptions): Transport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? "https://api.sndr.sh/v1").replace(/\/+$/, "");
  return {
    name: "sndr",
    async send(message: EmailMessage): Promise<SendResult> {
      const response = await fetchImpl(`${baseUrl}/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: message.from,
          to: Array.isArray(message.to) ? message.to : [message.to],
          subject: message.subject,
          ...(message.text ? { text: message.text } : {}),
          ...(message.html ? { html: message.html } : {}),
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          ...(message.headers ? { headers: message.headers } : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as { id?: string; error?: { code?: string; message?: string } } | null;
      if (!response.ok) {
        const code = body?.error?.code ? ` (${body.error.code})` : "";
        throw new Error(`sndr: ${body?.error?.message ?? `HTTP ${response.status}`}${code}`);
      }
      return { id: body?.id };
    },
  };
}

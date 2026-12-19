// SNDR webhook verification and parsing. https://www.sndr.sh/docs/webhooks
//
// Each delivery is a signed JSON POST:
//   X-Sndr-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256("<t>.<raw body>")>
// While a replacement secret is staged, SNDR signs with both: the second
// signature arrives as `v1s`. We accept any configured secret against any
// signature, compare in constant time, and reject timestamps outside a
// tolerance window (SNDR says 5 minutes) so captured deliveries can't be replayed.
//
// Payload: { id: "evt_…", type: "email.delivered", created_at, data: { email_id, to } }.
// Deliveries are retried, so the same `id` can arrive more than once.

export type SndrEventType = "email.delivered" | "email.bounced" | "email.failed" | "email.unsubscribed" | (string & {});

export type SndrWebhookPayload = {
  id: string;
  type: SndrEventType;
  created_at?: string;
  data?: { email_id?: string; to?: string[]; [key: string]: unknown } | null;
  [key: string]: unknown;
};

/** A verified delivery, reduced to what the component acts on. */
export type SndrEvent = {
  id: string;
  type: SndrEventType;
  emailId: string | null;
  to: string[];
  occurredAtMs: number | null;
  /** Anything SNDR adds beyond email_id and to, such as an SMTP error on a bounce. */
  data: Record<string, unknown>;
};

export class SndrWebhookError extends Error {
  override readonly name = "SndrWebhookError";
}

export type VerifySndrWebhookOptions = {
  /** Seconds a delivery may be old (or ahead) before it's rejected. Default 300. */
  toleranceSeconds?: number;
  /** Test override for the clock, in ms. */
  now?: number;
};

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Parses `t=…,v1=…[,v1s=…]`. Every v1 and v1s value is a candidate signature. */
export function parseSndrSignature(header: string): { t: string; signatures: string[] } {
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
  return { t, signatures };
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>`: what SNDR puts in `v1`. */
export async function signSndrWebhook(secret: string, timestamp: string, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bodyBytes = typeof body === "string" ? encoder.encode(body) : body;
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + bodyBytes.length);
  message.set(prefix, 0);
  message.set(bodyBytes, prefix.length);
  return toHex(await crypto.subtle.sign("HMAC", key, message));
}

/**
 * Verifies a delivery's signature and freshness and returns the parsed payload.
 * `secret` may be a list, so a receiver can accept the old and new secret during a rotation.
 * Throws SndrWebhookError on anything that doesn't check out.
 */
export async function verifySndrWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | null | undefined>,
  secret: string | string[],
  opts: VerifySndrWebhookOptions = {},
): Promise<SndrWebhookPayload> {
  const header =
    headers instanceof Headers
      ? headers.get("x-sndr-signature")
      : (Object.entries(headers).find(([k]) => k.toLowerCase() === "x-sndr-signature")?.[1] ?? null);
  if (!header) throw new SndrWebhookError("missing X-Sndr-Signature");
  const { t, signatures } = parseSndrSignature(header);
  if (!/^\d+$/.test(t) || signatures.length === 0) throw new SndrWebhookError("malformed X-Sndr-Signature");

  const tolerance = (opts.toleranceSeconds ?? 300) * 1000;
  if (Math.abs((opts.now ?? Date.now()) - Number(t) * 1000) > tolerance) throw new SndrWebhookError("signature timestamp outside tolerance");

  const secrets = (Array.isArray(secret) ? secret : [secret]).filter((s) => typeof s === "string" && s.length > 0);
  if (secrets.length === 0) throw new SndrWebhookError("no webhook secret configured");
  let ok = false;
  for (const s of secrets) {
    const expected = await signSndrWebhook(s, t, rawBody);
    if (signatures.some((sig) => constantTimeEqual(sig, expected))) ok = true;
  }
  if (!ok) throw new SndrWebhookError("bad signature");

  let payload: unknown;
  try {
    payload = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody));
  } catch {
    throw new SndrWebhookError("body is not JSON");
  }
  const p = payload as Partial<SndrWebhookPayload> | null;
  if (!p || typeof p !== "object" || typeof p.id !== "string" || typeof p.type !== "string") throw new SndrWebhookError("not a SNDR event");
  return p as SndrWebhookPayload;
}

/** Reduces a verified payload to a SndrEvent. */
export function toSndrEvent(payload: SndrWebhookPayload): SndrEvent {
  const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
  const to = Array.isArray(data.to) ? data.to.filter((a): a is string => typeof a === "string") : typeof data.to === "string" ? [data.to] : [];
  const created = typeof payload.created_at === "string" ? Date.parse(payload.created_at) : NaN;
  const { email_id, to: _to, ...rest } = data;
  return {
    id: payload.id,
    type: payload.type,
    emailId: typeof email_id === "string" && email_id ? email_id : null,
    to,
    occurredAtMs: Number.isFinite(created) ? created : null,
    data: rest,
  };
}

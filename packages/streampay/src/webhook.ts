// StreamPay webhook verification and parsing.
//
// StreamPay signs each delivery with the webhook's secret key:
//   X-Webhook-Signature: t=<unix timestamp>,v1=<hex HMAC-SHA256("<t>.<raw body>")>
// We recompute the HMAC over the raw bytes, compare in constant time, and reject
// timestamps outside a tolerance window so captured deliveries can't be replayed
// later. The docs don't say whether `t` is seconds or milliseconds; both are accepted.

export type StreamPayWebhookPayload = {
  event_type: string;
  entity_type?: string | null;
  entity_id?: string | null;
  entity_url?: string | null;
  status?: string | null;
  previous_status?: string | null;
  data?: Record<string, unknown> | null;
  timestamp?: string | null;
  event_idempotency_id?: string | null;
  event_occurred_at?: string | null;
  event_sorting_order?: number | null;
  [key: string]: unknown;
};

/** A verified delivery, reduced to what the component acts on. The raw payload stays attached. */
export type StreamPayEvent = {
  /** StreamPay's idempotency id; deliveries are at-least-once. */
  id: string;
  type: string;
  entityType: "payment" | "invoice" | "subscription" | "payment_link" | "other";
  entityId: string | null;
  status: string | null;
  previousStatus: string | null;
  /** Higher = later, per entity; null on notices. */
  sortOrder: number | null;
  occurredAtMs: number | null;
  paymentId: string | null;
  invoiceId: string | null;
  paymentLinkId: string | null;
  subscriptionId: string | null;
  metadata: Record<string, unknown>;
  payload: StreamPayWebhookPayload;
};

export class StreamPayWebhookError extends Error {
  override readonly name = "StreamPayWebhookError";
}

export type VerifyWebhookOptions = {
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

/** Parses `t=…,v1=…` (and tolerates extra or repeated parts; any matching v1 passes). */
export function parseSignatureHeader(header: string): { t: string; v1: string[] } {
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key === "t") t = value;
    else if (key === "v1") v1.push(value.toLowerCase());
  }
  return { t, v1 };
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>`: what StreamPay puts in `v1`. */
export async function signStreamPayWebhook(secret: string, timestamp: string, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bodyBytes = typeof body === "string" ? encoder.encode(body) : body;
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + bodyBytes.length);
  message.set(prefix, 0);
  message.set(bodyBytes, prefix.length);
  return toHex(await crypto.subtle.sign("HMAC", key, message));
}

function timestampMs(t: string): number | null {
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  // Seconds today are ~1.7e9; milliseconds ~1.7e12.
  return n > 1e11 ? n : n * 1000;
}

/**
 * Verifies a delivery's signature and freshness and returns the parsed payload.
 * Throws StreamPayWebhookError on anything that doesn't check out.
 */
export async function verifyStreamPayWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | null | undefined>,
  secret: string,
  opts: VerifyWebhookOptions = {},
): Promise<StreamPayWebhookPayload> {
  const get = (name: string) =>
    headers instanceof Headers ? headers.get(name) : (Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1] ?? null);
  const header = get("x-webhook-signature");
  if (!header) throw new StreamPayWebhookError("missing X-Webhook-Signature");
  const { t, v1 } = parseSignatureHeader(header);
  if (!t || v1.length === 0) throw new StreamPayWebhookError("malformed X-Webhook-Signature");

  const headerTimestamp = get("x-webhook-timestamp");
  if (headerTimestamp && headerTimestamp.trim() !== t) throw new StreamPayWebhookError("timestamp headers disagree");

  const at = timestampMs(t);
  if (at === null) throw new StreamPayWebhookError("bad signature timestamp");
  const tolerance = (opts.toleranceSeconds ?? 300) * 1000;
  if (Math.abs((opts.now ?? Date.now()) - at) > tolerance) throw new StreamPayWebhookError("signature timestamp outside tolerance");

  const expected = await signStreamPayWebhook(secret, t, rawBody);
  if (!v1.some((sig) => constantTimeEqual(sig, expected))) throw new StreamPayWebhookError("bad signature");

  let payload: unknown;
  try {
    payload = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody));
  } catch {
    throw new StreamPayWebhookError("body is not JSON");
  }
  if (!payload || typeof payload !== "object" || typeof (payload as { event_type?: unknown }).event_type !== "string") {
    throw new StreamPayWebhookError("not a StreamPay event");
  }
  return payload as StreamPayWebhookPayload;
}

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const idOf = (value: unknown): string | null => (value && typeof value === "object" ? str((value as { id?: unknown }).id) : null);

function entityTypeOf(payload: StreamPayWebhookPayload): StreamPayEvent["entityType"] {
  const raw = (str(payload.entity_type) ?? "").toUpperCase();
  const type = payload.event_type.toUpperCase();
  if (raw === "PAYMENT_LINK" || type.startsWith("PAYMENT_LINK_")) return "payment_link";
  if (raw === "PAYMENT" || (!raw && type.startsWith("PAYMENT_"))) return "payment";
  if (raw === "INVOICE" || (!raw && type.startsWith("INVOICE_"))) return "invoice";
  if (raw === "SUBSCRIPTION" || (!raw && type.startsWith("SUBSCRIPTION_"))) return "subscription";
  return "other";
}

function parseTime(value: unknown): number | null {
  const s = str(value);
  if (!s) return null;
  // StreamPay sends UTC without a zone ("2025-07-22T14:40:31.485576").
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** Reduces a verified payload to a StreamPayEvent. */
export function toStreamPayEvent(payload: StreamPayWebhookPayload): StreamPayEvent {
  const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
  const entityType = entityTypeOf(payload);
  const entityId = str(payload.entity_id);
  const own = (kind: StreamPayEvent["entityType"]) => (entityType === kind ? entityId : null);
  const invoice = data.invoice as Record<string, unknown> | undefined;
  const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata) ? (data.metadata as Record<string, unknown>) : {};
  const occurredAtMs = parseTime(payload.event_occurred_at) ?? parseTime(payload.timestamp);
  const id =
    str(payload.event_idempotency_id) ??
    // No idempotency id: fall back to something stable for this delivery's content.
    `${payload.event_type}:${entityId ?? "?"}:${payload.event_sorting_order ?? str(payload.event_occurred_at) ?? str(payload.timestamp) ?? "?"}`;
  return {
    id,
    type: payload.event_type,
    entityType,
    entityId,
    status: str(payload.status),
    previousStatus: str(payload.previous_status),
    sortOrder: typeof payload.event_sorting_order === "number" && Number.isFinite(payload.event_sorting_order) ? payload.event_sorting_order : null,
    occurredAtMs,
    paymentId: idOf(data.payment) ?? str(data.payment_id) ?? own("payment"),
    invoiceId: idOf(invoice) ?? str(data.invoice_id) ?? own("invoice"),
    paymentLinkId: idOf(data.payment_link) ?? str(data.payment_link_id) ?? str(invoice?.payment_link_id) ?? own("payment_link"),
    subscriptionId: idOf(data.subscription) ?? str(data.subscription_id) ?? str(invoice?.subscription_id) ?? own("subscription"),
    metadata,
    payload,
  };
}

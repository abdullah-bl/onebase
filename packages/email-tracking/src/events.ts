// The provider-neutral event every webhook adapter produces, plus the small
// crypto and parsing helpers the adapters share.

/** What happened to an email, the same whichever provider sent it. */
export type TrackedEventType =
  /** The provider accepted the email for delivery. */
  | "sent"
  /** A temporary failure; the provider will keep trying. */
  | "delayed"
  /** The receiving server accepted the email. */
  | "delivered"
  /** A permanent failure: the address doesn't exist or refuses mail. */
  | "bounced"
  /** The provider couldn't send it at all (rejected, dropped, blocked). */
  | "failed"
  /** The recipient marked it as spam. */
  | "complained"
  /** The recipient unsubscribed. */
  | "unsubscribed"
  | "opened"
  | "clicked";

export type TrackedEvent = {
  /** Unique per provider; webhook redeliveries repeat it. */
  id: string;
  /** "resend", "sndr", "sendgrid" or "postmark", matching the transport's name. */
  provider: string;
  type: TrackedEventType;
  /** The provider's id for the email: the `id` its transport's `send` returned. */
  emailId: string | null;
  /** The recipients the event is about, lowercased. */
  recipients: string[];
  occurredAtMs: number | null;
  /** The provider's own event name, e.g. "email.bounced" or "spamreport". */
  providerType: string;
  /** Provider details worth keeping: bounce reason, SMTP response, … */
  detail: Record<string, unknown> | null;
};

export class WebhookVerificationError extends Error {
  override readonly name = "WebhookVerificationError";
}

/** Verifies one delivery and turns it into events. Some providers batch, so it's a list. */
export type WebhookAdapter = {
  provider: string;
  verify(rawBody: Uint8Array, headers: Headers, opts?: { now?: number; toleranceSeconds?: number }): Promise<TrackedEvent[]>;
};

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const toHex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const toBase64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value.trim()), (c) => c.charCodeAt(0));

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256(key: Uint8Array<ArrayBuffer> | string, message: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const raw = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, message);
}

/** Rejects a signed timestamp (unix seconds) outside the tolerance window. */
export function checkFreshness(timestampSeconds: string, opts: { now?: number; toleranceSeconds?: number } = {}): void {
  if (!/^\d+$/.test(timestampSeconds)) throw new WebhookVerificationError("bad signature timestamp");
  const tolerance = (opts.toleranceSeconds ?? 300) * 1000;
  if (Math.abs((opts.now ?? Date.now()) - Number(timestampSeconds) * 1000) > tolerance) throw new WebhookVerificationError("signature timestamp outside tolerance");
}

export function parseJson(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(rawBody));
  } catch {
    throw new WebhookVerificationError("body is not JSON");
  }
}

export const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

export const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** Lowercased bare address: "Ada <ADA@x.com>" → "ada@x.com". */
export const normalizeAddress = (address: string): string => {
  const angle = /<([^>]+)>/.exec(address);
  return (angle ? angle[1]! : address).trim().toLowerCase();
};

export const addresses = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .filter((a): a is string => typeof a === "string" && a.length > 0)
    .map(normalizeAddress);

export const parseTime = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e11 ? value : value * 1000;
  const s = str(value);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
};

/** Drops undefined and null values; returns null when nothing is left. */
export const compact = (fields: Record<string, unknown>): Record<string, unknown> | null => {
  const out = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  return Object.keys(out).length > 0 ? out : null;
};

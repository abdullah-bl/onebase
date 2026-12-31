// Provider-neutral email tracking as a onebase component. Send through any
// @onebase/email transport (or record sends made elsewhere), point the provider's
// webhooks at the component, and it keeps each email's delivery status current
// as a live query. Bounces, spam complaints and unsubscribes go on a suppression
// list that later sends skip. Switching provider means switching the transport
// and its webhook settings; tables and app code stay the same.
//
//   // onebase/components.ts
//   export default defineComponents({
//     email: emailTracking({
//       transport: createResend({ apiKey: process.env.RESEND_API_KEY! }),
//       webhooks: { resend: { secret: process.env.RESEND_WEBHOOK_SECRET! } },
//     }),
//   });
//
// Each configured provider gets `POST /<mount name>/webhook/<provider>`.
//
// Webhooks are at-least-once and unordered, so applyEvents:
//   * records every (provider, event id) once — redeliveries are duplicates;
//   * only moves an email's status forward (sent → delayed → delivered → bounced/failed),
//     so a late "delivered" never hides a bounce;
//   * creates the email's row if a webhook arrives for an email it hasn't recorded.

import { componentServer, defineComponent, splitMountOptions, type ComponentFn, type Mount, type MountOptions } from "onebase/components";
import { OneBaseError, defineSchema, defineTable, type DataModelFromSchema } from "onebase/server";
import { v } from "onebase/values";
import { WebhookVerificationError, normalizeAddress, type TrackedEvent, type TrackedEventType, type WebhookAdapter } from "./events";
import { postmarkWebhook } from "./providers/postmark";
import { resendWebhook } from "./providers/resend";
import { sendgridWebhook } from "./providers/sendgrid";
import { sndrWebhook } from "./providers/sndr";

export * from "./events";
export { resendWebhook, signResendWebhook } from "./providers/resend";
export { sndrWebhook, signSndrWebhook } from "./providers/sndr";
export { sendgridWebhook, derToRawSignature, rawToDerSignature } from "./providers/sendgrid";
export { postmarkWebhook } from "./providers/postmark";

/** The shape of an @onebase/email message; repeated here so this package needs no dependency on it. */
export type EmailMessage = {
  from: string;
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  headers?: Record<string, string>;
};

/** Any @onebase/email transport: createResend, createSndr, createSendGrid, createPostmark, createSmtp, or your own. */
export type Transport = { name: string; send(message: EmailMessage): Promise<{ id?: string }> };

export type WebhookSettings = {
  /** The endpoint's signing secret ("whsec_…"). */
  resend?: { secret: string };
  /** The endpoint's signing secret. Pass [old, new] during a rotation. */
  sndr?: { secret: string | string[] };
  /** The Signed Event Webhook's public key (base64), from Mail Settings → Event Webhook. */
  sendgrid?: { publicKey: string };
  /** The basic-auth credentials you put in the webhook URL. */
  postmark?: { username: string; password: string };
};

export type EmailTrackingConfig = {
  /** Used by `send`. Optional when the app only records sends made elsewhere. */
  transport?: Transport;
  /** Which providers' webhooks to accept. Each gets `POST /<mount>/webhook/<provider>`. */
  webhooks?: WebhookSettings;
  /** Extra adapters for providers this package doesn't cover; served at `/webhook/<adapter.provider>`. */
  adapters?: WebhookAdapter[];
  /** Seconds a signed delivery stays valid. Default 300. */
  webhookToleranceSeconds?: number;
  /** Skip suppressed recipients before sending. Default true. */
  respectSuppressions?: boolean;
  /** Which events put the recipient on the suppression list. Default bounced, complained and unsubscribed. */
  suppressOn?: TrackedEventType[];
};

const schema = defineSchema({
  emails: defineTable({
    provider: v.string(),
    emailId: v.string(),
    /** The app user the email was for, when the sender said so. */
    subject: v.optional(v.string()),
    to: v.array(v.string()),
    from: v.optional(v.string()),
    /** The email's subject line. */
    title: v.optional(v.string()),
    status: v.string(),
    metadata: v.optional(v.any()),
    detail: v.optional(v.any()),
    deliveredAtMs: v.optional(v.number()),
    bouncedAtMs: v.optional(v.number()),
    failedAtMs: v.optional(v.number()),
    complainedAtMs: v.optional(v.number()),
    unsubscribedAtMs: v.optional(v.number()),
    openedAtMs: v.optional(v.number()),
    clickedAtMs: v.optional(v.number()),
    createdAtMs: v.number(),
    updatedAtMs: v.number(),
  })
    .index("by_email", ["provider", "emailId"])
    .index("by_subject", ["subject"]),
  suppressions: defineTable({
    address: v.string(),
    /** "bounced", "complained", "unsubscribed" or "manual". */
    reason: v.string(),
    provider: v.optional(v.string()),
    emailId: v.optional(v.string()),
    createdAtMs: v.number(),
  }).index("by_address", ["address"]),
  webhook_events: defineTable({
    key: v.string(),
    type: v.string(),
    recordedAtMs: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_recorded", ["recordedAtMs"]),
});

const { action, internalMutation, internalQuery, mutation, query, httpAction } = componentServer<DataModelFromSchema<typeof schema>, EmailTrackingConfig>();

const findEmail = (ctx: any, provider: string, emailId: string) =>
  ctx.db
    .query("emails")
    .withIndex("by_email", (q: any) => q.eq("provider", provider).eq("emailId", emailId))
    .unique();
const findSuppression = (ctx: any, address: string) =>
  ctx.db
    .query("suppressions")
    .withIndex("by_address", (q: any) => q.eq("address", normalizeAddress(address)))
    .first();

/** Delivery statuses move only up this ladder. */
const STATUS_RANK: Record<string, number> = { sent: 1, delayed: 1.5, delivered: 2, bounced: 3, failed: 3 };
const rank = (status: string | undefined) => (status === undefined ? 0 : (STATUS_RANK[status] ?? 1));
const advance = (current: string | undefined, next: string) => (rank(next) > rank(current) ? next : (current ?? next));

/** Statuses after which nothing more will happen to the email. */
export const FINAL_STATUSES = ["delivered", "bounced", "failed"];

/** Event type → the field that records when it first happened. */
const AT_FIELD: Partial<Record<TrackedEventType, string>> = {
  delivered: "deliveredAtMs",
  bounced: "bouncedAtMs",
  failed: "failedAtMs",
  complained: "complainedAtMs",
  unsubscribed: "unsubscribedAtMs",
  opened: "openedAtMs",
  clicked: "clickedAtMs",
};

const DEFAULT_SUPPRESS_ON: TrackedEventType[] = ["bounced", "complained", "unsubscribed"];

async function suppress(ctx: any, address: string, reason: string, source: { provider?: string; emailId?: string } = {}) {
  const normalized = normalizeAddress(address);
  if (!normalized || (await findSuppression(ctx, normalized))) return;
  await ctx.db.insert("suppressions", { address: normalized, reason, provider: source.provider, emailId: source.emailId, createdAtMs: Date.now() });
}

// ---- Webhook events ----

/** Verified, normalized events, each applied exactly once. */
const applyEvents = internalMutation({
  args: { events: v.array(v.any()) },
  handler: async (ctx, { events }) => {
    const config = ctx.config as EmailTrackingConfig;
    const suppressOn = config.suppressOn ?? DEFAULT_SUPPRESS_ON;
    let applied = 0;
    let duplicates = 0;
    for (const raw of events) {
      const event = raw as TrackedEvent;
      if (typeof event?.id !== "string" || typeof event?.provider !== "string" || typeof event?.type !== "string") throw new OneBaseError("invalid tracked event");
      const key = `${event.provider}:${event.id}`;
      if (await ctx.db.query("webhook_events").withIndex("by_key", (q: any) => q.eq("key", key)).unique()) {
        duplicates++;
        continue;
      }
      await ctx.db.insert("webhook_events", { key, type: event.type, recordedAtMs: Date.now() });
      applied++;

      const now = Date.now();
      const at = event.occurredAtMs ?? now;
      if (event.emailId) {
        const current = await findEmail(ctx, event.provider, event.emailId);
        const patch: Record<string, unknown> = { updatedAtMs: now };
        if (event.type in STATUS_RANK) patch.status = advance(current?.status, event.type);
        const atField = AT_FIELD[event.type];
        if (atField && current?.[atField] === undefined) patch[atField] = at;
        if (event.detail && (event.type === "bounced" || event.type === "failed" || event.type === "delayed" || event.type === "complained")) patch.detail = event.detail;
        if (current) await ctx.db.patch(current._id, patch);
        else await ctx.db.insert("emails", { provider: event.provider, emailId: event.emailId, to: event.recipients, status: "sent", createdAtMs: at, ...patch } as any);
      }

      if (suppressOn.includes(event.type)) {
        let recipients = event.recipients;
        if (recipients.length === 0 && event.emailId) recipients = ((await findEmail(ctx, event.provider, event.emailId))?.to as string[] | undefined) ?? [];
        for (const address of recipients) await suppress(ctx, address, event.type, { provider: event.provider, emailId: event.emailId ?? undefined });
      }
    }
    return { applied, duplicates };
  },
});

// ---- Sending ----

const suppressedAmong = internalQuery({
  args: { addresses: v.array(v.string()) },
  handler: async (ctx, { addresses }) => {
    const out: string[] = [];
    for (const address of addresses) if (await findSuppression(ctx, address)) out.push(address);
    return out;
  },
});

const recordArgs = {
  provider: v.string(),
  emailId: v.string(),
  to: v.union(v.string(), v.array(v.string())),
  subject: v.optional(v.string()),
  from: v.optional(v.string()),
  title: v.optional(v.string()),
  metadata: v.optional(v.any()),
};

async function writeSent(ctx: any, args: { provider: string; emailId: string; to: string | string[]; subject?: string; from?: string; title?: string; metadata?: unknown }) {
  const now = Date.now();
  const to = (Array.isArray(args.to) ? args.to : [args.to]).map(normalizeAddress);
  const current = await findEmail(ctx, args.provider, args.emailId);
  if (current) {
    // A webhook got here first: fill in what it didn't know, keep its status.
    await ctx.db.patch(current._id, {
      subject: current.subject ?? args.subject,
      from: current.from ?? args.from,
      title: current.title ?? args.title,
      metadata: current.metadata ?? args.metadata,
      to: current.to?.length ? current.to : to,
      updatedAtMs: now,
    });
  } else {
    await ctx.db.insert("emails", { provider: args.provider, emailId: args.emailId, subject: args.subject, to, from: args.from, title: args.title, metadata: args.metadata, status: "sent", createdAtMs: now, updatedAtMs: now });
  }
  return null;
}

const recordInternal = internalMutation({ args: recordArgs, handler: writeSent });

/**
 * Records an email the app sent itself (not through `send`), so webhooks for it are
 * tracked against `subject`. `emailId` is the id the provider returned.
 */
const recordSent = mutation({ args: recordArgs, handler: writeSent });

/**
 * Sends through the configured transport and records the email. `subject` is the
 * app user it's for; `message` is an @onebase/email message. Suppressed recipients
 * are dropped first; when nobody is left, nothing is sent and `emailId` is null.
 */
const send = action({
  args: {
    subject: v.optional(v.string()),
    message: v.object({
      from: v.string(),
      to: v.union(v.string(), v.array(v.string())),
      subject: v.string(),
      text: v.optional(v.string()),
      html: v.optional(v.string()),
      replyTo: v.optional(v.string()),
      headers: v.optional(v.record(v.string(), v.string())),
    }),
    metadata: v.optional(v.any()),
  },
  handler: async (ctx, { subject, message, metadata }) => {
    const config = ctx.config as EmailTrackingConfig;
    const transport = config.transport;
    if (!transport) throw new OneBaseError("emailTracking has no transport; pass one when mounting, or send yourself and call recordSent.");
    if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) throw new OneBaseError("metadata must be an object.");

    let to = Array.isArray(message.to) ? message.to : [message.to];
    let suppressed: string[] = [];
    if (config.respectSuppressions !== false) {
      suppressed = (await ctx.runQuery(suppressedAmong, { addresses: to })) as string[];
      if (suppressed.length > 0) to = to.filter((a) => !suppressed.includes(a));
    }
    if (to.length === 0) return { provider: transport.name, emailId: null, status: "suppressed", suppressed };

    let result: { id?: string };
    try {
      result = await transport.send({ ...message, to });
    } catch (err) {
      throw new OneBaseError(err instanceof Error ? err.message : `${transport.name}: send failed`);
    }
    // A transport that returns no id (some SMTP servers) can't be matched by webhooks; keep a local one.
    const emailId = result.id ?? `local_${crypto.randomUUID()}`;
    await ctx.runMutation(recordInternal, { provider: transport.name, emailId, to, subject, from: message.from, title: message.subject, metadata });
    return { provider: transport.name, emailId, status: "sent", suppressed };
  },
});

// ---- Suppressions ----

/** Suppresses an address yourself, so `send` skips it. */
const addSuppression = mutation({
  args: { address: v.string(), reason: v.optional(v.string()) },
  handler: async (ctx, { address, reason }) => {
    await suppress(ctx, address, reason ?? "manual");
    return null;
  },
});

/**
 * Removes an address from this component's list. Providers keep their own lists
 * too: an address one of them suppressed stays blocked there until removed in its dashboard.
 */
const removeSuppression = mutation({
  args: { address: v.string() },
  handler: async (ctx, { address }) => {
    const rows = await ctx.db
      .query("suppressions")
      .withIndex("by_address", (q: any) => q.eq("address", normalizeAddress(address)))
      .collect();
    for (const row of rows) await ctx.db.delete(row._id);
    return { removed: rows.length };
  },
});

const isSuppressed = query({
  args: { address: v.string() },
  handler: async (ctx, { address }) => {
    const row = await findSuppression(ctx, address);
    return row ? { address: row.address as string, reason: row.reason as string, provider: (row.provider as string | undefined) ?? null, createdAtMs: row.createdAtMs as number } : null;
  },
});

// ---- Views ----

function viewEmail(row: any): EmailView | null {
  if (!row) return null;
  return {
    provider: row.provider,
    emailId: row.emailId,
    subject: row.subject ?? null,
    to: row.to ?? [],
    from: row.from ?? null,
    title: row.title ?? null,
    status: row.status,
    final: FINAL_STATUSES.includes(row.status),
    metadata: row.metadata ?? null,
    detail: row.detail ?? null,
    deliveredAtMs: row.deliveredAtMs ?? null,
    bouncedAtMs: row.bouncedAtMs ?? null,
    failedAtMs: row.failedAtMs ?? null,
    complainedAtMs: row.complainedAtMs ?? null,
    unsubscribedAtMs: row.unsubscribedAtMs ?? null,
    openedAtMs: row.openedAtMs ?? null,
    clickedAtMs: row.clickedAtMs ?? null,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  };
}

const LIST_LIMIT = 100;

/** One email; a live query, so a page can watch it go from sent to delivered. */
const getEmail = query({
  args: { provider: v.string(), emailId: v.string() },
  handler: async (ctx, { provider, emailId }) => viewEmail(await findEmail(ctx, provider, emailId)),
});

/** The latest emails for `subject`, newest first. */
const listEmails = query({
  args: { subject: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { subject, limit }) => {
    const rows = await ctx.db
      .query("emails")
      .withIndex("by_subject", (q: any) => q.eq("subject", subject))
      .order("desc")
      .take(Math.min(Math.max(limit ?? LIST_LIMIT, 1), LIST_LIMIT));
    return rows.map(viewEmail);
  },
});

/** Retention: forgets processed webhook ids recorded before `beforeMs` (at most `limit` per call). */
const pruneEvents = mutation({
  args: { beforeMs: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, { beforeMs, limit }) => {
    const rows = await ctx.db
      .query("webhook_events")
      .withIndex("by_recorded", (q: any) => q.lt("recordedAtMs", beforeMs))
      .take(Math.min(Math.max(limit ?? 500, 1), 1000));
    await Promise.all(rows.map((row: any) => ctx.db.delete(row._id)));
    return { deleted: rows.length };
  },
});

// ---- Webhooks ----

/** The adapters a config turns on: built-in ones from `webhooks`, then any custom ones. */
export function adaptersFor(config: EmailTrackingConfig): WebhookAdapter[] {
  const w = config.webhooks ?? {};
  return [
    ...(w.resend ? [resendWebhook(w.resend)] : []),
    ...(w.sndr ? [sndrWebhook(w.sndr)] : []),
    ...(w.sendgrid ? [sendgridWebhook(w.sendgrid)] : []),
    ...(w.postmark ? [postmarkWebhook(w.postmark)] : []),
    ...(config.adapters ?? []),
  ];
}

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * One provider's webhook. A bad or stale signature is 401; anything verified is
 * 200 (including events we don't track) so the provider stops retrying; a
 * database failure is 500 so it retries.
 */
const webhookFor = (adapter: WebhookAdapter) =>
  httpAction(async (ctx, request) => {
    const config = ctx.config as EmailTrackingConfig;
    const body = new Uint8Array(await request.arrayBuffer());
    let events: TrackedEvent[];
    try {
      events = await adapter.verify(body, request.headers, { toleranceSeconds: config.webhookToleranceSeconds });
    } catch (err) {
      return json({ error: err instanceof WebhookVerificationError ? err.message : "verification failed" }, 401);
    }
    if (events.length === 0) return json({ ok: true, applied: 0, duplicates: 0 }, 200);
    try {
      const result = await ctx.runMutation(applyEvents, { events });
      return json({ ok: true, ...(result as object) }, 200);
    } catch {
      return json({ error: "could not store the events" }, 500);
    }
  });

export const definition = defineComponent({
  name: "email-tracking",
  schema,
  functions: {
    applyEvents,
    suppressedAmong,
    recordInternal,
    recordSent,
    send,
    addSuppression,
    removeSuppression,
    isSuppressed,
    getEmail,
    listEmails,
    pruneEvents,
  },
  checkConfig: (config: EmailTrackingConfig) => {
    const t = config?.transport;
    if (t !== undefined && (typeof t?.name !== "string" || typeof t?.send !== "function")) throw new Error("emailTracking({ transport }) must be an @onebase/email transport.");
    const w = config?.webhooks ?? {};
    const need = (ok: boolean, what: string) => {
      if (!ok) throw new Error(`emailTracking({ webhooks: { ${what} } }) is required.`);
    };
    if (w.resend) need(typeof w.resend.secret === "string" && w.resend.secret.length > 0, "resend: { secret }");
    if (w.sndr) {
      const secrets = Array.isArray(w.sndr.secret) ? w.sndr.secret : [w.sndr.secret];
      need(secrets.length > 0 && secrets.every((s) => typeof s === "string" && s.length > 0), "sndr: { secret }");
    }
    if (w.sendgrid) need(typeof w.sendgrid.publicKey === "string" && w.sendgrid.publicKey.length > 0, "sendgrid: { publicKey }");
    if (w.postmark) need(typeof w.postmark.username === "string" && !!w.postmark.username && typeof w.postmark.password === "string" && !!w.postmark.password, "postmark: { username, password }");
    const names = adaptersFor(config ?? {}).map((a) => a.provider);
    for (const name of names) {
      if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`emailTracking: adapter provider "${name}" must be lowercase letters, digits or dashes.`);
      if (names.indexOf(name) !== names.lastIndexOf(name)) throw new Error(`emailTracking: two webhook adapters for "${name}".`);
    }
  },
  http: (config: EmailTrackingConfig) => adaptersFor(config).map((adapter) => ({ path: `/webhook/${adapter.provider}`, method: "POST" as const, handler: webhookFor(adapter) })),
});

// ---- Types for the app ----

export type EmailView = {
  provider: string;
  emailId: string;
  /** The app user the email was for, or null. */
  subject: string | null;
  to: string[];
  from: string | null;
  /** The email's subject line. */
  title: string | null;
  /** sent, delayed, delivered, bounced or failed. */
  status: string;
  /** Whether the status is final (delivered, bounced or failed). */
  final: boolean;
  metadata: Record<string, unknown> | null;
  /** The provider's details from the latest bounce, failure, delay or complaint. */
  detail: Record<string, unknown> | null;
  deliveredAtMs: number | null;
  bouncedAtMs: number | null;
  failedAtMs: number | null;
  complainedAtMs: number | null;
  unsubscribedAtMs: number | null;
  openedAtMs: number | null;
  clickedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
};

export type SendArgs = { subject?: string; message: EmailMessage; metadata?: Record<string, unknown> };
export type SendResult = { provider: string; emailId: string | null; status: "sent" | "suppressed"; suppressed: string[] };
export type RecordSentArgs = { provider: string; emailId: string; to: string | string[]; subject?: string; from?: string; title?: string; metadata?: Record<string, unknown> };
export type SuppressionView = { address: string; reason: string; provider: string | null; createdAtMs: number };

export type EmailTrackingApi = {
  send: ComponentFn<"action", (args: SendArgs) => Promise<SendResult>>;
  recordSent: ComponentFn<"mutation", (args: RecordSentArgs) => Promise<null>>;
  getEmail: ComponentFn<"query", (args: { provider: string; emailId: string }) => Promise<EmailView | null>>;
  listEmails: ComponentFn<"query", (args: { subject: string; limit?: number }) => Promise<EmailView[]>>;
  isSuppressed: ComponentFn<"query", (args: { address: string }) => Promise<SuppressionView | null>>;
  addSuppression: ComponentFn<"mutation", (args: { address: string; reason?: string }) => Promise<null>>;
  removeSuppression: ComponentFn<"mutation", (args: { address: string }) => Promise<{ removed: number }>>;
  pruneEvents: ComponentFn<"mutation", (args: { beforeMs: number; limit?: number }) => Promise<{ deleted: number }>>;
};

/** Mounts email tracking: `emailTracking({ transport, webhooks: { resend: { secret } } })`. */
export function emailTracking<const E extends keyof EmailTrackingApi = never>(opts: EmailTrackingConfig & MountOptions<E>): Mount<EmailTrackingApi, E> {
  const { config, options } = splitMountOptions(opts);
  return definition.mount(config, options) as unknown as Mount<EmailTrackingApi, E>;
}

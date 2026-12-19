// SNDR (sndr.sh) as a onebase component. The app sends through the component,
// which records every email (optionally against the user it was for), and SNDR's
// signed webhooks keep each email's delivery status current as a live query.
// Bounces and unsubscribes go on a suppression list, which later sends skip.
//
//   // onebase/components.ts
//   export default defineComponents({
//     sndr: sndr({
//       apiKey: process.env.SNDR_API_KEY!,
//       webhookSecret: process.env.SNDR_WEBHOOK_SECRET!,
//       from: "My App <no-reply@example.com>",
//     }),
//   });
//
// Register `https://<your-app>/sndr/webhook` (the path is `/<mount name>/webhook`)
// under Webhooks in the SNDR dashboard, for the email.* events.
//
// Webhooks are at-least-once and may arrive out of order, so applyEvent:
//   * records every event id once — redeliveries are duplicates;
//   * only moves an email's status forward (queued → sent → delivered → bounced/failed),
//     so a late "delivered" never hides a bounce;
//   * creates the email's row if the webhook beats the send's own write.

import { componentServer, defineComponent, splitMountOptions, type ComponentFn, type Mount, type MountOptions } from "onebase/components";
import { OneBaseError, defineSchema, defineTable, type DataModelFromSchema } from "onebase/server";
import { v } from "onebase/values";
import { SndrError, createSndrClient, type SendEmailInput, type SndrClientConfig, type SndrEmail } from "./client";
import { SndrWebhookError, toSndrEvent, verifySndrWebhook, type SndrEvent } from "./webhook";

export * from "./client";
export * from "./webhook";

export type SndrConfig = SndrClientConfig & {
  /**
   * The webhook endpoint's signing secret. Pass a list during a rotation (old and
   * new) so deliveries signed with either are accepted.
   */
  webhookSecret: string | string[];
  /** Seconds a webhook signature stays valid. Default 300. */
  webhookToleranceSeconds?: number;
  /** Default sender for messages that don't set `from`. */
  from?: string;
  /** Skip suppressed recipients before sending. Default true. */
  respectSuppressions?: boolean;
};

const schema = defineSchema({
  emails: defineTable({
    emailId: v.string(),
    /** The app user the email was for, when the sender said so. */
    subject: v.optional(v.string()),
    from: v.optional(v.string()),
    to: v.array(v.string()),
    /** The email's subject line. */
    title: v.optional(v.string()),
    templateId: v.optional(v.string()),
    status: v.string(),
    metadata: v.optional(v.any()),
    error: v.optional(v.any()),
    deliveredAtMs: v.optional(v.number()),
    bouncedAtMs: v.optional(v.number()),
    failedAtMs: v.optional(v.number()),
    unsubscribedAtMs: v.optional(v.number()),
    createdAtMs: v.number(),
    updatedAtMs: v.number(),
  })
    .index("by_email", ["emailId"])
    .index("by_subject", ["subject"]),
  suppressions: defineTable({
    address: v.string(),
    /** "bounced", "unsubscribed" or "manual". */
    reason: v.string(),
    emailId: v.optional(v.string()),
    createdAtMs: v.number(),
  }).index("by_address", ["address"]),
  webhook_events: defineTable({
    id: v.string(),
    type: v.string(),
    recordedAtMs: v.number(),
  })
    .index("by_id", ["id"])
    .index("by_recorded", ["recordedAtMs"]),
});

const { action, internalMutation, internalQuery, mutation, query, httpAction } = componentServer<DataModelFromSchema<typeof schema>, SndrConfig>();

const byIndex = (ctx: any, table: string, index: string, field: string, value: string) =>
  ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, value));

const findEmail = (ctx: any, emailId: string) => byIndex(ctx, "emails", "by_email", "emailId", emailId).unique();
const findSuppression = (ctx: any, address: string) => byIndex(ctx, "suppressions", "by_address", "address", normalizeAddress(address)).first();

/** Lowercased bare address: "Ada <ADA@x.com>" → "ada@x.com". */
export const normalizeAddress = (address: string): string => {
  const angle = /<([^>]+)>/.exec(address);
  return (angle ? angle[1]! : address).trim().toLowerCase();
};

/** How far along an email is. Statuses only move up; unknown ones count as in flight. */
const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, bounced: 3, failed: 3 };
const rank = (status: string | undefined) => (status === undefined ? -1 : (STATUS_RANK[status] ?? 1));
const advance = (current: string | undefined, next: string | undefined) => (next !== undefined && rank(next) > rank(current) ? next : current);

/** Final statuses: nothing more will happen to the email. */
export const FINAL_STATUSES = ["delivered", "bounced", "failed"];

const STATUS_BY_EVENT: Record<string, string> = {
  "email.delivered": "delivered",
  "email.bounced": "bounced",
  "email.failed": "failed",
};

const parseTime = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

async function suppress(ctx: any, address: string, reason: string, emailId?: string) {
  const normalized = normalizeAddress(address);
  if (!normalized) return;
  const existing = await findSuppression(ctx, normalized);
  if (existing) return;
  await ctx.db.insert("suppressions", { address: normalized, reason, emailId, createdAtMs: Date.now() });
}

// ---- Webhook events ----

/** One webhook event, applied exactly once. */
const applyEvent = internalMutation({
  args: { event: v.any() },
  handler: async (ctx, { event: raw }): Promise<Record<string, unknown>> => {
    const event = raw as SndrEvent;
    if (typeof event?.id !== "string" || typeof event?.type !== "string") throw new OneBaseError("invalid SNDR event");

    const seen = await ctx.db.query("webhook_events").withIndex("by_id", (q: any) => q.eq("id", event.id)).unique();
    if (seen) return { duplicate: true, eventId: event.id };
    await ctx.db.insert("webhook_events", { id: event.id, type: event.type, recordedAtMs: Date.now() });

    if (!event.type.startsWith("email.") || !event.emailId) return { ignored: true, reason: "nothing to apply" };

    const now = Date.now();
    const at = event.occurredAtMs ?? now;
    const current = await findEmail(ctx, event.emailId);
    const patch: Record<string, unknown> = { updatedAtMs: now };
    const nextStatus = STATUS_BY_EVENT[event.type];
    const status = advance(current?.status, nextStatus) ?? "queued";
    patch.status = status;
    if (event.type === "email.delivered") patch.deliveredAtMs = current?.deliveredAtMs ?? at;
    if (event.type === "email.bounced") patch.bouncedAtMs = current?.bouncedAtMs ?? at;
    if (event.type === "email.failed") patch.failedAtMs = current?.failedAtMs ?? at;
    if (event.type === "email.unsubscribed") patch.unsubscribedAtMs = current?.unsubscribedAtMs ?? at;
    if ((event.type === "email.bounced" || event.type === "email.failed") && Object.keys(event.data).length > 0) patch.error = event.data;

    if (current) await ctx.db.patch(current._id, patch);
    else await ctx.db.insert("emails", { emailId: event.emailId, to: event.to, createdAtMs: at, ...patch } as any);

    // SNDR puts bounced and unsubscribed addresses on its own suppression list; mirror them.
    if (event.type === "email.bounced" || event.type === "email.unsubscribed") {
      const reason = event.type === "email.bounced" ? "bounced" : "unsubscribed";
      for (const address of event.to.length > 0 ? event.to : ((current?.to as string[] | undefined) ?? [])) await suppress(ctx, address, reason, event.emailId);
    }
    return { applied: event.type, emailId: event.emailId, status };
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

const recordEmail = internalMutation({
  args: { email: v.any(), subject: v.optional(v.string()), metadata: v.optional(v.any()), templateId: v.optional(v.string()) },
  handler: async (ctx, { email: raw, subject, metadata, templateId }) => {
    const email = raw as SndrEmail;
    const now = Date.now();
    const current = await findEmail(ctx, email.id);
    const fields = {
      emailId: email.id,
      subject: current?.subject ?? subject,
      from: typeof email.from === "string" ? email.from : current?.from,
      to: Array.isArray(email.to) && email.to.length > 0 ? email.to : ((current?.to as string[] | undefined) ?? []),
      title: typeof email.subject === "string" ? email.subject : current?.title,
      templateId: current?.templateId ?? (typeof email.template_id === "string" ? email.template_id : templateId),
      // A webhook may have landed first; never move its status back.
      status: advance(current?.status, typeof email.status === "string" ? email.status.toLowerCase() : "queued") ?? "queued",
      metadata: current?.metadata ?? metadata,
      deliveredAtMs: current?.deliveredAtMs ?? parseTime(email.delivered_at),
      error: email.error ?? current?.error,
      updatedAtMs: now,
    };
    if (current) await ctx.db.patch(current._id, fields);
    else await ctx.db.insert("emails", { ...fields, createdAtMs: parseTime(email.created_at) ?? now });
    return null;
  },
});

const addresses = v.union(v.string(), v.array(v.string()));
const list = (value: string | string[] | undefined): string[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

const MAX_RECIPIENTS = 1000;

/**
 * Sends an email through SNDR and records it. `subject` is the app user it's for
 * (so `listEmails` can find it); the message itself is SNDR's shape, with `to` as
 * one address or a list. Suppressed recipients are dropped first; when nobody is
 * left, nothing is sent and `emailId` is null.
 */
const send = action({
  args: {
    subject: v.optional(v.string()),
    message: v.object({
      from: v.optional(v.string()),
      to: addresses,
      cc: v.optional(addresses),
      bcc: v.optional(addresses),
      subject: v.optional(v.string()),
      html: v.optional(v.string()),
      text: v.optional(v.string()),
      replyTo: v.optional(v.string()),
      templateId: v.optional(v.string()),
      variables: v.optional(v.any()),
      headers: v.optional(v.record(v.string(), v.string())),
      tags: v.optional(v.array(v.object({ name: v.string(), value: v.string() }))),
      attachments: v.optional(v.array(v.object({ filename: v.string(), content: v.string(), contentType: v.optional(v.string()) }))),
    }),
    metadata: v.optional(v.any()),
    /** A repeat with the same key within 24 hours returns the first send instead of sending again. */
    idempotencyKey: v.optional(v.string()),
  },
  handler: async (ctx, { subject, message, metadata, idempotencyKey }) => {
    const config = ctx.config as SndrConfig;
    const from = message.from ?? config.from;
    if (!from) throw new OneBaseError("message.from is required (or set `from` when mounting sndr).");
    if (!message.subject && !message.templateId) throw new OneBaseError("message.subject is required unless templateId supplies it.");
    if (!message.html && !message.text && !message.templateId) throw new OneBaseError("message needs html, text or a templateId.");
    if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) throw new OneBaseError("metadata must be an object.");

    let to = list(message.to);
    let cc = list(message.cc);
    let bcc = list(message.bcc);
    if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new OneBaseError(`An email can have at most ${MAX_RECIPIENTS} recipients in all.`);

    let suppressed: string[] = [];
    if (config.respectSuppressions !== false) {
      suppressed = (await ctx.runQuery(suppressedAmong, { addresses: [...to, ...cc, ...bcc] })) as string[];
      if (suppressed.length > 0) {
        const skip = new Set(suppressed);
        to = to.filter((a) => !skip.has(a));
        cc = cc.filter((a) => !skip.has(a));
        bcc = bcc.filter((a) => !skip.has(a));
      }
    }
    if (to.length === 0) return { emailId: null, status: "suppressed", suppressed };

    const input: SendEmailInput = {
      from,
      to,
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(message.subject ? { subject: message.subject } : {}),
      ...(message.html ? { html: message.html } : {}),
      ...(message.text ? { text: message.text } : {}),
      ...(message.replyTo ? { reply_to: message.replyTo } : {}),
      ...(message.templateId ? { template_id: message.templateId } : {}),
      ...(message.variables ? { variables: message.variables } : {}),
      ...(message.headers ? { headers: message.headers } : {}),
      ...(message.tags ? { tags: message.tags } : {}),
      ...(message.attachments
        ? { attachments: message.attachments.map((a) => ({ filename: a.filename, content: a.content, ...(a.contentType ? { content_type: a.contentType } : {}) })) }
        : {}),
    };

    let email: SndrEmail;
    try {
      email = await createSndrClient(config).send(input, { idempotencyKey });
    } catch (err) {
      throw toOneBaseError(err);
    }
    await ctx.runMutation(recordEmail, { email: { ...email, to: email.to ?? to, subject: email.subject ?? message.subject }, subject, metadata, templateId: message.templateId });
    return { emailId: email.id, status: typeof email.status === "string" ? email.status : "queued", suppressed };
  },
});

/** Re-reads an email from SNDR, for when a webhook was missed. */
const refreshEmail = action({
  args: { emailId: v.string() },
  handler: async (ctx, { emailId }) => {
    let email: SndrEmail;
    try {
      email = await createSndrClient(ctx.config as SndrConfig).getEmail(emailId);
    } catch (err) {
      throw toOneBaseError(err);
    }
    await ctx.runMutation(recordEmail, { email });
    return viewEmail(await ctx.runQuery(emailRow, { emailId }));
  },
});

const emailRow = internalQuery({
  args: { emailId: v.string() },
  handler: async (ctx, { emailId }) => findEmail(ctx, emailId),
});

function toOneBaseError(err: unknown): OneBaseError {
  if (err instanceof SndrError) return new OneBaseError(`SNDR: ${err.message}${err.code ? ` (${err.code})` : ""}`);
  return new OneBaseError("Could not reach SNDR.");
}

// ---- Suppressions ----

/** Adds an address to the suppression list, so `send` skips it. */
const addSuppression = mutation({
  args: { address: v.string(), reason: v.optional(v.string()) },
  handler: async (ctx, { address, reason }) => {
    await suppress(ctx, address, reason ?? "manual");
    return null;
  },
});

/**
 * Removes an address from this component's list. SNDR keeps its own list too: an
 * address it suppressed stays blocked there until removed in the SNDR dashboard.
 */
const removeSuppression = mutation({
  args: { address: v.string() },
  handler: async (ctx, { address }) => {
    const rows = await byIndex(ctx, "suppressions", "by_address", "address", normalizeAddress(address)).collect();
    for (const row of rows) await ctx.db.delete(row._id);
    return { removed: rows.length };
  },
});

const isSuppressed = query({
  args: { address: v.string() },
  handler: async (ctx, { address }) => {
    const row = await findSuppression(ctx, address);
    return row ? { address: row.address as string, reason: row.reason as string, createdAtMs: row.createdAtMs as number } : null;
  },
});

// ---- Views ----

function viewEmail(row: any): EmailView | null {
  if (!row) return null;
  return {
    emailId: row.emailId,
    subject: row.subject ?? null,
    from: row.from ?? null,
    to: row.to ?? [],
    title: row.title ?? null,
    templateId: row.templateId ?? null,
    status: row.status,
    final: FINAL_STATUSES.includes(row.status),
    metadata: row.metadata ?? null,
    error: row.error ?? null,
    deliveredAtMs: row.deliveredAtMs ?? null,
    bouncedAtMs: row.bouncedAtMs ?? null,
    failedAtMs: row.failedAtMs ?? null,
    unsubscribedAtMs: row.unsubscribedAtMs ?? null,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  };
}

const LIST_LIMIT = 100;

/** One email; a live query, so a page can watch it go from queued to delivered. */
const getEmail = query({
  args: { emailId: v.string() },
  handler: async (ctx, { emailId }) => viewEmail(await findEmail(ctx, emailId)),
});

/** The latest emails sent for `subject`, newest first. */
const listEmails = query({
  args: { subject: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { subject, limit }) => {
    const rows = await byIndex(ctx, "emails", "by_subject", "subject", subject).order("desc").take(Math.min(Math.max(limit ?? LIST_LIMIT, 1), LIST_LIMIT));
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
    for (const row of rows) await ctx.db.delete(row._id);
    return { deleted: rows.length };
  },
});

// ---- Webhook ----

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * SNDR webhooks. A bad or stale signature is 401; anything verified is 200
 * (including events we don't act on) so SNDR stops retrying; a database failure
 * is 500 so SNDR retries.
 */
const webhook = httpAction(async (ctx, request) => {
  const config = ctx.config as SndrConfig;
  const body = new Uint8Array(await request.arrayBuffer());
  let event: SndrEvent;
  try {
    event = toSndrEvent(await verifySndrWebhook(body, request.headers, config.webhookSecret, { toleranceSeconds: config.webhookToleranceSeconds }));
  } catch (err) {
    return json({ error: err instanceof SndrWebhookError ? err.message : "verification failed" }, 401);
  }
  try {
    const applied = await ctx.runMutation(applyEvent, { event });
    return json({ ok: true, ...(applied as object) }, 200);
  } catch {
    return json({ error: "could not store the event" }, 500);
  }
});

export const definition = defineComponent({
  name: "sndr",
  schema,
  functions: {
    applyEvent,
    suppressedAmong,
    recordEmail,
    emailRow,
    send,
    refreshEmail,
    addSuppression,
    removeSuppression,
    isSuppressed,
    getEmail,
    listEmails,
    pruneEvents,
  },
  checkConfig: (config: SndrConfig) => {
    if (typeof config?.apiKey !== "string" || config.apiKey.length === 0) throw new Error("sndr({ apiKey }) is required.");
    const secrets = Array.isArray(config.webhookSecret) ? config.webhookSecret : [config.webhookSecret];
    if (secrets.length === 0 || secrets.some((s) => typeof s !== "string" || s.length === 0)) throw new Error("sndr({ webhookSecret }) is required.");
  },
  http: () => [{ path: "/webhook", method: "POST", handler: webhook }],
});

// ---- Types for the app ----

export type EmailView = {
  emailId: string;
  /** The app user the email was for, or null. */
  subject: string | null;
  from: string | null;
  to: string[];
  /** The email's subject line. */
  title: string | null;
  templateId: string | null;
  /** queued, sent, delivered, bounced, failed, or another SNDR status. */
  status: string;
  /** Whether the status is final (delivered, bounced or failed). */
  final: boolean;
  metadata: Record<string, unknown> | null;
  error: unknown;
  deliveredAtMs: number | null;
  bouncedAtMs: number | null;
  failedAtMs: number | null;
  unsubscribedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
};

export type SendMessage = {
  /** Defaults to the mount's `from`. */
  from?: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  html?: string;
  text?: string;
  replyTo?: string;
  templateId?: string;
  variables?: Record<string, unknown>;
  headers?: Record<string, string>;
  tags?: { name: string; value: string }[];
  /** `content` is standard base64. */
  attachments?: { filename: string; content: string; contentType?: string }[];
};

export type SendArgs = { subject?: string; message: SendMessage; metadata?: Record<string, unknown>; idempotencyKey?: string };

export type SendResult = { emailId: string | null; status: string; suppressed: string[] };

export type SuppressionView = { address: string; reason: string; createdAtMs: number };

export type SndrApi = {
  send: ComponentFn<"action", (args: SendArgs) => Promise<SendResult>>;
  refreshEmail: ComponentFn<"action", (args: { emailId: string }) => Promise<EmailView | null>>;
  getEmail: ComponentFn<"query", (args: { emailId: string }) => Promise<EmailView | null>>;
  listEmails: ComponentFn<"query", (args: { subject: string; limit?: number }) => Promise<EmailView[]>>;
  isSuppressed: ComponentFn<"query", (args: { address: string }) => Promise<SuppressionView | null>>;
  addSuppression: ComponentFn<"mutation", (args: { address: string; reason?: string }) => Promise<null>>;
  removeSuppression: ComponentFn<"mutation", (args: { address: string }) => Promise<{ removed: number }>>;
  pruneEvents: ComponentFn<"mutation", (args: { beforeMs: number; limit?: number }) => Promise<{ deleted: number }>>;
};

/** Mounts SNDR: `sndr({ apiKey, webhookSecret, from? })`. */
export function sndr<const E extends keyof SndrApi = never>(opts: SndrConfig & MountOptions<E>): Mount<SndrApi, E> {
  const { config, options } = splitMountOptions(opts);
  return definition.mount(config, options) as unknown as Mount<SndrApi, E>;
}

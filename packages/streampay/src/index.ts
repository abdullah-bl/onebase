// StreamPay (streampay.sa) as a onebase component. The app creates a checkout (a
// StreamPay payment link tagged with the paying subject), sends the payer to its
// URL, and StreamPay's signed webhooks keep the component's tables current:
// checkouts, payments and subscriptions per subject, as live queries.
//
//   // onebase/components.ts
//   export default defineComponents({
//     streampay: streampay({
//       apiKey: process.env.STREAMPAY_API_KEY!,
//       apiSecret: process.env.STREAMPAY_API_SECRET!,
//       webhookSecret: process.env.STREAMPAY_WEBHOOK_SECRET!,
//     }),
//   });
//
// Register `https://<your-app>/streampay/webhook` under Settings → Webhooks in the
// StreamPay dashboard.
//
// Webhooks are at-least-once and unordered, so applyEvent:
//   * records every event id once — replays are duplicates;
//   * keeps the status with the highest `event_sorting_order` per entity, so a
//     late delivery never undoes a newer one;
//   * finds the subject from the checkout's metadata, or from rows it already knows
//     (a renewal payment carries the subscription id, not our metadata).

import { componentServer, defineComponent, splitMountOptions, type ComponentFn, type Mount, type MountOptions } from "onebase/components";
import { OneBaseError, defineSchema, defineTable, type DataModelFromSchema } from "onebase/server";
import { v } from "onebase/values";
import { StreamPayError, createStreamPayClient, type Currency, type Payment, type RefundReason, type StreamPayClientConfig, type Subscription } from "./client";
import { StreamPayWebhookError, toStreamPayEvent, verifyStreamPayWebhook, type StreamPayEvent } from "./webhook";

export * from "./client";
export * from "./webhook";

export type StreamPayConfig = StreamPayClientConfig & {
  /** The webhook's secret key from the StreamPay dashboard. */
  webhookSecret: string;
  /** Seconds a webhook signature stays valid. Default 300. */
  webhookToleranceSeconds?: number;
  /** Default redirect URLs for checkouts that don't set their own. */
  successUrl?: string;
  failureUrl?: string;
};

/** Keys the component puts in each payment link's custom_metadata. */
export const SUBJECT_KEY = "onebase_subject";
export const CHECKOUT_KEY = "onebase_checkout";

const schema = defineSchema({
  customers: defineTable({
    subject: v.string(),
    consumerId: v.string(),
    createdAtMs: v.number(),
  })
    .index("by_subject", ["subject"])
    .index("by_consumer", ["consumerId"]),
  checkouts: defineTable({
    checkoutId: v.string(),
    subject: v.string(),
    paymentLinkId: v.string(),
    url: v.string(),
    status: v.string(),
    amount: v.optional(v.string()),
    currency: v.optional(v.string()),
    metadata: v.optional(v.any()),
    invoiceId: v.optional(v.string()),
    paymentId: v.optional(v.string()),
    subscriptionId: v.optional(v.string()),
    paidAtMs: v.optional(v.number()),
    lastAttemptFailedAtMs: v.optional(v.number()),
    createdAtMs: v.number(),
    updatedAtMs: v.number(),
  })
    .index("by_checkout", ["checkoutId"])
    .index("by_link", ["paymentLinkId"])
    .index("by_subject", ["subject"]),
  payments: defineTable({
    paymentId: v.string(),
    subject: v.optional(v.string()),
    paymentLinkId: v.optional(v.string()),
    invoiceId: v.optional(v.string()),
    subscriptionId: v.optional(v.string()),
    status: v.string(),
    amount: v.optional(v.string()),
    currency: v.optional(v.string()),
    amountRefunded: v.optional(v.string()),
    sortOrder: v.optional(v.number()),
    updatedAtMs: v.number(),
  })
    .index("by_payment", ["paymentId"])
    .index("by_subject", ["subject"])
    .index("by_subscription", ["subscriptionId"]),
  subscriptions: defineTable({
    subscriptionId: v.string(),
    subject: v.optional(v.string()),
    paymentLinkId: v.optional(v.string()),
    status: v.string(),
    cancelAtPeriodEnd: v.boolean(),
    currentPeriodEndMs: v.optional(v.number()),
    sortOrder: v.optional(v.number()),
    updatedAtMs: v.number(),
  })
    .index("by_subscription", ["subscriptionId"])
    .index("by_subject", ["subject"]),
  webhook_events: defineTable({
    id: v.string(),
    type: v.string(),
    recordedAtMs: v.number(),
  })
    .index("by_id", ["id"])
    .index("by_recorded", ["recordedAtMs"]),
});

const { action, internalMutation, internalQuery, mutation, query, httpAction } = componentServer<DataModelFromSchema<typeof schema>, StreamPayConfig>();

const clientFor = (config: StreamPayConfig) => createStreamPayClient(config);

const byIndex = (ctx: any, table: string, index: string, field: string, value: string) =>
  ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, value));

const findCheckout = (ctx: any, checkoutId: string) => byIndex(ctx, "checkouts", "by_checkout", "checkoutId", checkoutId).unique();
const findCheckoutByLink = (ctx: any, linkId: string) => byIndex(ctx, "checkouts", "by_link", "paymentLinkId", linkId).first();
const findPayment = (ctx: any, paymentId: string) => byIndex(ctx, "payments", "by_payment", "paymentId", paymentId).unique();
const findSubscription = (ctx: any, subscriptionId: string) => byIndex(ctx, "subscriptions", "by_subscription", "subscriptionId", subscriptionId).unique();

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const lower = (value: string | null | undefined) => (value ? value.toLowerCase() : undefined);

/**
 * StreamPay sends times as ISO strings, often without a zone ("2026-12-02T10:00:00"). Those are
 * UTC, but `Date.parse` reads a zoneless date-time as local time, so the server's time zone would
 * shift every period end. Read zoneless values as UTC; keep an explicit `Z` or offset as given.
 */
export const parseStreamPayTime = (value: unknown): number | undefined => {
  const raw = str(value)?.trim();
  if (!raw) return undefined;
  const hasTime = /T|\s\d{2}:/.test(raw);
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(raw);
  const iso = hasTime && !hasZone ? `${raw.replace(" ", "T")}Z` : raw;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

/** What a payment event says about the payment's status when the payload has none. */
const PAYMENT_STATUS_BY_TYPE: Record<string, string> = {
  PAYMENT_SUCCEEDED: "succeeded",
  PAYMENT_MARKED_AS_PAID: "succeeded",
  PAYMENT_FAILED: "failed",
  PAYMENT_CANCELED: "canceled",
  PAYMENT_EXPIRED: "expired",
  PAYMENT_REFUNDED: "refunded",
  PAYMENT_PARTIALLY_REFUNDED: "partially_refunded",
};

const SUBSCRIPTION_STATUS_BY_TYPE: Record<string, string> = {
  SUBSCRIPTION_CREATED: "inactive",
  SUBSCRIPTION_ACTIVATED: "active",
  SUBSCRIPTION_CYCLE_RENEWED_SUCCESSFULLY: "active",
  SUBSCRIPTION_INACTIVATED: "inactive",
  SUBSCRIPTION_CANCELED: "canceled",
  SUBSCRIPTION_FROZEN: "frozen",
  SUBSCRIPTION_FREEZE_NOW: "frozen",
  SUBSCRIPTION_UNFREEZE_NOW: "active",
};

const PAID_PAYMENT_STATUSES = ["succeeded", "settled"];
/** Subscription statuses that grant access. */
export const ACTIVE_SUBSCRIPTION_STATUSES = ["active", "trialing"];

/** A newer-or-unordered event may change status; an older one may not. */
const isStale = (row: { sortOrder?: number } | null, sortOrder: number | null) =>
  row !== null && sortOrder !== null && row.sortOrder !== undefined && sortOrder < row.sortOrder;

async function resolveSubject(ctx: any, event: StreamPayEvent): Promise<string | undefined> {
  const fromMetadata = str(event.metadata[SUBJECT_KEY]);
  if (fromMetadata) return fromMetadata;
  if (event.paymentLinkId) {
    const checkout = await findCheckoutByLink(ctx, event.paymentLinkId);
    if (checkout) return checkout.subject as string;
  }
  const checkoutRef = str(event.metadata[CHECKOUT_KEY]);
  if (checkoutRef) {
    const checkout = await findCheckout(ctx, checkoutRef);
    if (checkout) return checkout.subject as string;
  }
  if (event.subscriptionId) {
    const sub = await findSubscription(ctx, event.subscriptionId);
    if (sub?.subject) return sub.subject as string;
    const payments = await byIndex(ctx, "payments", "by_subscription", "subscriptionId", event.subscriptionId).collect();
    const owned = payments.find((p: any) => p.subject);
    if (owned) return owned.subject as string;
  }
  if (event.paymentId) {
    const payment = await findPayment(ctx, event.paymentId);
    if (payment?.subject) return payment.subject as string;
  }
  return undefined;
}

async function markCheckoutPaid(ctx: any, checkout: any, fields: { paymentId?: string; invoiceId?: string; subscriptionId?: string }) {
  await ctx.db.patch(checkout._id, {
    status: "paid",
    paidAtMs: checkout.paidAtMs ?? Date.now(),
    paymentId: fields.paymentId ?? checkout.paymentId,
    invoiceId: fields.invoiceId ?? checkout.invoiceId,
    subscriptionId: fields.subscriptionId ?? checkout.subscriptionId,
    updatedAtMs: Date.now(),
  });
}

/** One webhook event, applied exactly once, in StreamPay's order. */
const applyEvent = internalMutation({
  args: { event: v.any() },
  handler: async (ctx, { event: raw }): Promise<Record<string, unknown>> => {
    const event = raw as StreamPayEvent;
    if (typeof event?.id !== "string" || typeof event?.type !== "string") throw new OneBaseError("invalid StreamPay event");

    const seen = await ctx.db.query("webhook_events").withIndex("by_id", (q: any) => q.eq("id", event.id)).unique();
    if (seen) return { duplicate: true, eventId: event.id };
    await ctx.db.insert("webhook_events", { id: event.id, type: event.type, recordedAtMs: Date.now() });

    const subject = await resolveSubject(ctx, event);
    const now = Date.now();
    const checkout = event.paymentLinkId
      ? await findCheckoutByLink(ctx, event.paymentLinkId)
      : str(event.metadata[CHECKOUT_KEY])
        ? await findCheckout(ctx, str(event.metadata[CHECKOUT_KEY])!)
        : null;

    if (event.type === "PAYMENT_LINK_PAY_ATTEMPT_FAILED") {
      // No payment exists for a failed link attempt; the payer can retry the link.
      if (checkout && checkout.status === "pending") await ctx.db.patch(checkout._id, { lastAttemptFailedAtMs: now, updatedAtMs: now });
      return { applied: "checkout_attempt_failed" };
    }

    if (event.entityType === "payment" && event.paymentId) {
      const current = await findPayment(ctx, event.paymentId);
      const stale = isStale(current, event.sortOrder);
      const status = stale ? (current!.status as string) : (lower(event.status) ?? PAYMENT_STATUS_BY_TYPE[event.type] ?? current?.status ?? "pending");
      const data = (event.payload.data ?? {}) as Record<string, unknown>;
      const patch = {
        paymentId: event.paymentId,
        subject: current?.subject ?? subject,
        paymentLinkId: current?.paymentLinkId ?? event.paymentLinkId ?? undefined,
        invoiceId: current?.invoiceId ?? event.invoiceId ?? undefined,
        subscriptionId: current?.subscriptionId ?? event.subscriptionId ?? undefined,
        status,
        amount: str(data.amount) ?? current?.amount,
        currency: str(data.currency) ?? current?.currency,
        amountRefunded: str(data.total_amount_refunded) ?? current?.amountRefunded,
        sortOrder: stale ? current!.sortOrder : (event.sortOrder ?? current?.sortOrder),
        updatedAtMs: now,
      };
      if (current) await ctx.db.patch(current._id, patch);
      else await ctx.db.insert("payments", patch);

      if (checkout && !stale) {
        if (PAID_PAYMENT_STATUSES.includes(status) && checkout.status === "pending") {
          await markCheckoutPaid(ctx, checkout, { paymentId: event.paymentId, invoiceId: event.invoiceId ?? undefined, subscriptionId: event.subscriptionId ?? undefined });
        } else if (status === "refunded" && checkout.paymentId === event.paymentId) {
          await ctx.db.patch(checkout._id, { status: "refunded", updatedAtMs: now });
        }
      }
      // A payment can be the first we hear of a subscription's owner.
      if (subject && event.subscriptionId) {
        const sub = await findSubscription(ctx, event.subscriptionId);
        if (sub && !sub.subject) await ctx.db.patch(sub._id, { subject });
      }
      return stale ? { ignored: true, reason: "stale event" } : { applied: "payment", status };
    }

    if (event.entityType === "subscription" && event.subscriptionId) {
      const current = await findSubscription(ctx, event.subscriptionId);
      const patch: Record<string, unknown> = {
        subscriptionId: event.subscriptionId,
        subject: current?.subject ?? subject,
        paymentLinkId: current?.paymentLinkId ?? event.paymentLinkId ?? undefined,
        updatedAtMs: now,
      };
      const stale = isStale(current, event.sortOrder);
      if (!stale) {
        const status = lower(event.status) ?? SUBSCRIPTION_STATUS_BY_TYPE[event.type];
        if (status) patch.status = status;
        if (event.sortOrder !== null) patch.sortOrder = event.sortOrder;
        if (event.type === "SUBSCRIPTION_CANCEL_AT_PERIOD_END") patch.cancelAtPeriodEnd = true;
        else if (event.type === "SUBSCRIPTION_ACTIVATED") patch.cancelAtPeriodEnd = false;
      }
      const data = (event.payload.data ?? {}) as Record<string, unknown>;
      const subData = (data.subscription ?? {}) as Record<string, unknown>;
      const periodEnd = parseStreamPayTime(subData.current_period_end);
      if (periodEnd !== undefined) patch.currentPeriodEndMs = periodEnd;
      if (typeof subData.cancel_at_period_end === "boolean" && !stale) patch.cancelAtPeriodEnd = subData.cancel_at_period_end;

      if (current) await ctx.db.patch(current._id, patch);
      else await ctx.db.insert("subscriptions", { status: "inactive", cancelAtPeriodEnd: false, ...patch } as any);

      if (checkout && !checkout.subscriptionId) await ctx.db.patch(checkout._id, { subscriptionId: event.subscriptionId, updatedAtMs: now });
      return stale ? { ignored: true, reason: "stale event" } : { applied: "subscription", status: patch.status ?? current?.status };
    }

    if (event.entityType === "invoice" && event.type === "INVOICE_COMPLETED" && checkout?.status === "pending") {
      await markCheckoutPaid(ctx, checkout, { invoiceId: event.invoiceId ?? undefined, paymentId: event.paymentId ?? undefined, subscriptionId: event.subscriptionId ?? undefined });
      return { applied: "checkout_paid" };
    }

    return { ignored: true, reason: "nothing to apply" };
  },
});

// ---- Checkouts ----

const customerFor = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const row = await byIndex(ctx, "customers", "by_subject", "subject", subject).first();
    return row ? (row.consumerId as string) : null;
  },
});

const rememberCustomer = internalMutation({
  args: { subject: v.string(), consumerId: v.string() },
  handler: async (ctx, { subject, consumerId }) => {
    const row = await byIndex(ctx, "customers", "by_subject", "subject", subject).first();
    if (row) await ctx.db.patch(row._id, { consumerId });
    else await ctx.db.insert("customers", { subject, consumerId, createdAtMs: Date.now() });
    return null;
  },
});

const recordCheckout = internalMutation({
  args: {
    checkoutId: v.string(),
    subject: v.string(),
    paymentLinkId: v.string(),
    url: v.string(),
    amount: v.optional(v.string()),
    currency: v.optional(v.string()),
    metadata: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.insert("checkouts", { ...args, status: "pending", createdAtMs: now, updatedAtMs: now });
    return null;
  },
});

const MAX_ITEMS = 50;

/**
 * Creates a StreamPay payment link for `subject` and returns its checkout URL.
 * Products must exist in StreamPay; pass their ids. With `customer`, a StreamPay
 * consumer is created once per subject and the checkout skips the details form.
 */
const createCheckout = action({
  args: {
    subject: v.string(),
    items: v.array(v.object({ productId: v.string(), quantity: v.optional(v.number()) })),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    currency: v.optional(v.string()),
    successUrl: v.optional(v.string()),
    failureUrl: v.optional(v.string()),
    customer: v.optional(v.object({ name: v.string(), email: v.optional(v.string()), phone: v.optional(v.string()) })),
    metadata: v.optional(v.any()),
    validUntil: v.optional(v.string()),
    trialPeriodDays: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (!args.subject) throw new OneBaseError("subject is required.");
    if (args.items.length === 0 || args.items.length > MAX_ITEMS) throw new OneBaseError(`A checkout needs 1 to ${MAX_ITEMS} items.`);
    if (args.metadata !== undefined && (typeof args.metadata !== "object" || args.metadata === null || Array.isArray(args.metadata))) {
      throw new OneBaseError("metadata must be an object.");
    }
    const config = ctx.config as StreamPayConfig;
    const client = clientFor(config);

    let consumerId = (await ctx.runQuery(customerFor, { subject: args.subject })) as string | null;
    if (!consumerId && args.customer) {
      try {
        const consumer = await client.createConsumer({
          name: args.customer.name,
          email: args.customer.email,
          phone_number: args.customer.phone,
          external_id: args.subject,
        });
        consumerId = consumer.id;
        await ctx.runMutation(rememberCustomer, { subject: args.subject, consumerId });
      } catch (err) {
        // A consumer with that phone/email already exists: the checkout form collects details instead.
        if (!(err instanceof StreamPayError && err.code === "DUPLICATE_CONSUMER")) throw toOneBaseError(err);
      }
    }

    const checkoutId = crypto.randomUUID();
    const metadata = { ...((args.metadata as Record<string, unknown>) ?? {}), [SUBJECT_KEY]: args.subject, [CHECKOUT_KEY]: checkoutId };
    let link;
    try {
      link = await client.createPaymentLink({
        name: args.name ?? "Checkout",
        description: args.description,
        items: args.items.map((item) => ({ product_id: item.productId, quantity: item.quantity ?? 1 })),
        currency: args.currency as Currency | undefined,
        max_number_of_payments: 1,
        valid_until: args.validUntil,
        trial_period_days: args.trialPeriodDays,
        success_redirect_url: args.successUrl ?? config.successUrl,
        failure_redirect_url: args.failureUrl ?? config.failureUrl,
        organization_consumer_id: consumerId ?? undefined,
        custom_metadata: metadata,
      });
    } catch (err) {
      throw toOneBaseError(err);
    }
    await ctx.runMutation(recordCheckout, {
      checkoutId,
      subject: args.subject,
      paymentLinkId: link.id,
      url: link.url,
      amount: str(link.amount),
      currency: str(link.currency),
      metadata: args.metadata,
    });
    return { checkoutId, url: link.url, paymentLinkId: link.id, amount: str(link.amount) ?? null, currency: str(link.currency) ?? null };
  },
});

const checkoutRow = internalQuery({
  args: { checkoutId: v.string() },
  handler: async (ctx, { checkoutId }) => findCheckout(ctx, checkoutId),
});

const confirmPaid = internalMutation({
  args: { checkoutId: v.string(), invoiceId: v.string(), subscriptionId: v.optional(v.string()) },
  handler: async (ctx, { checkoutId, invoiceId, subscriptionId }) => {
    const checkout = await findCheckout(ctx, checkoutId);
    if (checkout && checkout.status === "pending") await markCheckoutPaid(ctx, checkout, { invoiceId, subscriptionId });
    return null;
  },
});

/**
 * Confirms a checkout from the success redirect, before the webhook arrives:
 * pass the `invoice_id` StreamPay added to the success URL. The invoice is fetched
 * from StreamPay and must belong to this checkout's link and be COMPLETED; the
 * redirect's query string alone is never trusted.
 */
const confirmCheckout = action({
  args: { checkoutId: v.string(), invoiceId: v.string() },
  handler: async (ctx, { checkoutId, invoiceId }) => {
    const checkout = (await ctx.runQuery(checkoutRow, { checkoutId })) as any;
    if (!checkout) throw new OneBaseError("No such checkout.");
    if (checkout.status !== "pending") return viewCheckout(checkout);
    let invoice;
    try {
      invoice = await clientFor(ctx.config as StreamPayConfig).getInvoice(invoiceId);
    } catch (err) {
      throw toOneBaseError(err);
    }
    if (invoice.payment_link_id && invoice.payment_link_id !== checkout.paymentLinkId) throw new OneBaseError("That invoice belongs to another checkout.");
    if (!invoice.payment_link_id) throw new OneBaseError("That invoice did not come from a checkout.");
    if (invoice.status === "COMPLETED") {
      await ctx.runMutation(confirmPaid, { checkoutId, invoiceId, subscriptionId: str(invoice.subscription_id) });
    }
    return viewCheckout(await ctx.runQuery(checkoutRow, { checkoutId }));
  },
});

// ---- Refunds and cancellations ----

const recordPayment = internalMutation({
  args: { payment: v.any() },
  handler: async (ctx, { payment }) => {
    const p = payment as Payment;
    const current = await findPayment(ctx, p.id);
    const patch = {
      paymentId: p.id,
      status: lower(p.current_status) ?? current?.status ?? "pending",
      amount: str(p.amount) ?? current?.amount,
      currency: str(p.currency) ?? current?.currency,
      amountRefunded: str(p.amount_refunded) ?? current?.amountRefunded,
      updatedAtMs: Date.now(),
    };
    if (current) await ctx.db.patch(current._id, patch);
    else await ctx.db.insert("payments", patch);
    return null;
  },
});

const recordSubscription = internalMutation({
  args: { subscription: v.any() },
  handler: async (ctx, { subscription }) => {
    const s = subscription as Subscription;
    const current = await findSubscription(ctx, s.id);
    const periodEnd = parseStreamPayTime(s.current_period_end);
    const patch = {
      subscriptionId: s.id,
      status: lower(s.status) ?? current?.status ?? "inactive",
      cancelAtPeriodEnd: typeof s.cancel_at_period_end === "boolean" ? s.cancel_at_period_end : (current?.cancelAtPeriodEnd ?? false),
      currentPeriodEndMs: periodEnd ?? current?.currentPeriodEndMs,
      updatedAtMs: Date.now(),
    };
    if (current) await ctx.db.patch(current._id, patch);
    else await ctx.db.insert("subscriptions", patch);
    return null;
  },
});

const REFUND_REASONS = ["REQUESTED_BY_CUSTOMER", "DUPLICATE", "FRAUDULENT", "OTHER"];

/** Refunds a payment, in full or `amount` of it (a decimal string, e.g. "50.00"). */
const refundPayment = action({
  args: { paymentId: v.string(), reason: v.string(), amount: v.optional(v.string()), note: v.optional(v.string()) },
  handler: async (ctx, { paymentId, reason, amount, note }) => {
    if (!REFUND_REASONS.includes(reason)) throw new OneBaseError(`reason must be one of ${REFUND_REASONS.join(", ")}.`);
    let payment: Payment;
    try {
      payment = await clientFor(ctx.config as StreamPayConfig).refundPayment(paymentId, {
        refund_reason: reason as RefundReason,
        amount: amount ?? undefined,
        refund_note: note,
      });
    } catch (err) {
      throw toOneBaseError(err);
    }
    await ctx.runMutation(recordPayment, { payment });
    return { paymentId: payment.id, status: lower(payment.current_status) ?? null, amountRefunded: str(payment.amount_refunded) ?? null };
  },
});

/**
 * Cancels a subscription. An active one cancels at the end of its period; one that
 * hasn't started cancels now.
 */
const cancelSubscription = action({
  args: { subscriptionId: v.string(), cancelRelatedInvoices: v.optional(v.boolean()) },
  handler: async (ctx, { subscriptionId, cancelRelatedInvoices }) => {
    let subscription: Subscription;
    try {
      subscription = await clientFor(ctx.config as StreamPayConfig).cancelSubscription(subscriptionId, { cancel_related_invoices: cancelRelatedInvoices ?? false });
    } catch (err) {
      throw toOneBaseError(err);
    }
    await ctx.runMutation(recordSubscription, { subscription });
    return { subscriptionId: subscription.id, status: lower(subscription.status) ?? null, cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false };
  },
});

function toOneBaseError(err: unknown): OneBaseError {
  if (err instanceof StreamPayError) return new OneBaseError(`StreamPay: ${err.message}${err.code ? ` (${err.code})` : ""}`);
  return new OneBaseError("Could not reach StreamPay.");
}

// ---- Views ----

function viewCheckout(row: any): CheckoutView | null {
  if (!row) return null;
  return {
    checkoutId: row.checkoutId,
    subject: row.subject,
    paymentLinkId: row.paymentLinkId,
    url: row.url,
    status: row.status,
    amount: row.amount ?? null,
    currency: row.currency ?? null,
    metadata: row.metadata ?? null,
    invoiceId: row.invoiceId ?? null,
    paymentId: row.paymentId ?? null,
    subscriptionId: row.subscriptionId ?? null,
    paidAtMs: row.paidAtMs ?? null,
    lastAttemptFailedAtMs: row.lastAttemptFailedAtMs ?? null,
    createdAtMs: row.createdAtMs,
  };
}

const viewPayment = (row: any): PaymentView => ({
  paymentId: row.paymentId,
  subject: row.subject ?? null,
  paymentLinkId: row.paymentLinkId ?? null,
  invoiceId: row.invoiceId ?? null,
  subscriptionId: row.subscriptionId ?? null,
  status: row.status,
  amount: row.amount ?? null,
  currency: row.currency ?? null,
  amountRefunded: row.amountRefunded ?? null,
  updatedAtMs: row.updatedAtMs,
});

const viewSubscription = (row: any): SubscriptionView => ({
  subscriptionId: row.subscriptionId,
  subject: row.subject ?? null,
  status: row.status,
  active: ACTIVE_SUBSCRIPTION_STATUSES.includes(row.status),
  cancelAtPeriodEnd: row.cancelAtPeriodEnd,
  currentPeriodEndMs: row.currentPeriodEndMs ?? null,
  updatedAtMs: row.updatedAtMs,
});

const LIST_LIMIT = 100;

/** One checkout; a live query, so a page can wait on it turning "paid". */
const getCheckout = query({
  args: { checkoutId: v.string() },
  handler: async (ctx, { checkoutId }) => viewCheckout(await findCheckout(ctx, checkoutId)),
});

const listCheckouts = query({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const rows = await byIndex(ctx, "checkouts", "by_subject", "subject", subject).order("desc").take(LIST_LIMIT);
    return rows.map(viewCheckout);
  },
});

const listPayments = query({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const rows = await byIndex(ctx, "payments", "by_subject", "subject", subject).order("desc").take(LIST_LIMIT);
    return rows.map(viewPayment);
  },
});

const listSubscriptions = query({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const rows = await byIndex(ctx, "subscriptions", "by_subject", "subject", subject).order("desc").take(LIST_LIMIT);
    return rows.map(viewSubscription);
  },
});

/** The subject's subscription that grants access (active or trialing), or its latest one, or null. */
const getSubscription = query({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const rows = await byIndex(ctx, "subscriptions", "by_subject", "subject", subject).order("desc").take(LIST_LIMIT);
    const best = rows.find((row: any) => ACTIVE_SUBSCRIPTION_STATUSES.includes(row.status)) ?? rows[0];
    return best ? viewSubscription(best) : null;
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

// ---- Webhook ----

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * StreamPay webhooks. A bad or stale signature is 401; anything verified is 200
 * (including events we don't act on) so StreamPay stops retrying; a database
 * failure is 500 so StreamPay retries.
 */
const webhook = httpAction(async (ctx, request) => {
  const config = ctx.config as StreamPayConfig;
  const body = new Uint8Array(await request.arrayBuffer());
  let event: StreamPayEvent;
  try {
    const payload = await verifyStreamPayWebhook(body, request.headers, config.webhookSecret, { toleranceSeconds: config.webhookToleranceSeconds });
    event = toStreamPayEvent(payload);
  } catch (err) {
    return json({ error: err instanceof StreamPayWebhookError ? err.message : "verification failed" }, 401);
  }
  try {
    const applied = await ctx.runMutation(applyEvent, { event });
    return json({ ok: true, ...(applied as object) }, 200);
  } catch {
    return json({ error: "could not store the event" }, 500);
  }
});

export const definition = defineComponent({
  name: "streampay",
  schema,
  functions: {
    applyEvent,
    customerFor,
    rememberCustomer,
    recordCheckout,
    checkoutRow,
    confirmPaid,
    recordPayment,
    recordSubscription,
    createCheckout,
    confirmCheckout,
    refundPayment,
    cancelSubscription,
    getCheckout,
    listCheckouts,
    listPayments,
    listSubscriptions,
    getSubscription,
    pruneEvents,
  },
  checkConfig: (config: StreamPayConfig) => {
    for (const key of ["apiKey", "apiSecret", "webhookSecret"] as const) {
      if (typeof config?.[key] !== "string" || config[key].length === 0) throw new Error(`streampay({ ${key} }) is required.`);
    }
  },
  http: () => [{ path: "/webhook", method: "POST", handler: webhook }],
});

// ---- Types for the app ----

export type CheckoutStatus = "pending" | "paid" | "refunded";

export type CheckoutView = {
  checkoutId: string;
  subject: string;
  paymentLinkId: string;
  url: string;
  status: CheckoutStatus | string;
  amount: string | null;
  currency: string | null;
  metadata: Record<string, unknown> | null;
  invoiceId: string | null;
  paymentId: string | null;
  subscriptionId: string | null;
  paidAtMs: number | null;
  lastAttemptFailedAtMs: number | null;
  createdAtMs: number;
};

export type PaymentView = {
  paymentId: string;
  subject: string | null;
  paymentLinkId: string | null;
  invoiceId: string | null;
  subscriptionId: string | null;
  /** StreamPay's payment status, lowercased: succeeded, failed, refunded, partially_refunded, … */
  status: string;
  amount: string | null;
  currency: string | null;
  amountRefunded: string | null;
  updatedAtMs: number;
};

export type SubscriptionView = {
  subscriptionId: string;
  subject: string | null;
  /** StreamPay's subscription status, lowercased: active, trialing, inactive, canceled, frozen, expired, … */
  status: string;
  /** Whether the status grants access (active or trialing). */
  active: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEndMs: number | null;
  updatedAtMs: number;
};

export type CreateCheckoutArgs = {
  subject: string;
  items: { productId: string; quantity?: number }[];
  name?: string;
  description?: string;
  currency?: Currency;
  successUrl?: string;
  failureUrl?: string;
  customer?: { name: string; email?: string; phone?: string };
  metadata?: Record<string, unknown>;
  validUntil?: string;
  trialPeriodDays?: number;
};

export type CreateCheckoutResult = { checkoutId: string; url: string; paymentLinkId: string; amount: string | null; currency: string | null };

export type StreamPayApi = {
  createCheckout: ComponentFn<"action", (args: CreateCheckoutArgs) => Promise<CreateCheckoutResult>>;
  confirmCheckout: ComponentFn<"action", (args: { checkoutId: string; invoiceId: string }) => Promise<CheckoutView | null>>;
  refundPayment: ComponentFn<
    "action",
    (args: { paymentId: string; reason: RefundReason; amount?: string; note?: string }) => Promise<{ paymentId: string; status: string | null; amountRefunded: string | null }>
  >;
  cancelSubscription: ComponentFn<
    "action",
    (args: { subscriptionId: string; cancelRelatedInvoices?: boolean }) => Promise<{ subscriptionId: string; status: string | null; cancelAtPeriodEnd: boolean }>
  >;
  getCheckout: ComponentFn<"query", (args: { checkoutId: string }) => Promise<CheckoutView | null>>;
  listCheckouts: ComponentFn<"query", (args: { subject: string }) => Promise<CheckoutView[]>>;
  listPayments: ComponentFn<"query", (args: { subject: string }) => Promise<PaymentView[]>>;
  listSubscriptions: ComponentFn<"query", (args: { subject: string }) => Promise<SubscriptionView[]>>;
  getSubscription: ComponentFn<"query", (args: { subject: string }) => Promise<SubscriptionView | null>>;
  pruneEvents: ComponentFn<"mutation", (args: { beforeMs: number; limit?: number }) => Promise<{ deleted: number }>>;
};

/** Mounts StreamPay: `streampay({ apiKey, apiSecret, webhookSecret })`. */
export function streampay<const E extends keyof StreamPayApi = never>(opts: StreamPayConfig & MountOptions<E>): Mount<StreamPayApi, E> {
  const { config, options } = splitMountOptions(opts);
  return definition.mount(config, options) as unknown as Mount<StreamPayApi, E>;
}

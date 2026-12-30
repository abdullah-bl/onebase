// A small StreamPay REST client: fetch only, no SDK. Covers what the component
// needs (consumers, payment links, invoices, payments, refunds, subscriptions)
// and is exported for apps that want to call the API directly.
//
// Auth: every request carries `x-api-key: base64("<api key>:<api secret>")`.
// Amounts are decimal strings in the currency's major unit ("2500.00" SAR);
// responses also carry `*_in_smallest_unit` integers.

export const STREAMPAY_BASE_URL = "https://stream-app-service.streampay.sa/api/v2";

export type StreamPayClientConfig = {
  apiKey: string;
  apiSecret: string;
  /** Defaults to the production API. */
  baseUrl?: string;
  /** Sent as `x-branch-id`; without it the key's default branch is used. */
  branchId?: string;
  /** Test override. */
  fetchImpl?: typeof fetch;
};

export type Currency = "SAR" | "USD" | "EUR" | "GBP" | "AED" | "BHD" | "KWD" | "OMR" | "QAR";
export type Amount = string | number;

export type CreateConsumerInput = {
  name: string;
  /** E.164, e.g. +966501234567. */
  phone_number?: string;
  email?: string;
  external_id?: string;
  preferred_language?: string;
  communication_methods?: ("WHATSAPP" | "EMAIL" | "SMS")[];
  [key: string]: unknown;
};

export type Consumer = { id: string; name: string; email?: string | null; phone_number?: string | null; external_id?: string | null; [key: string]: unknown };

export type CreatePaymentLinkInput = {
  name: string;
  items: { product_id: string; quantity?: number; [key: string]: unknown }[];
  description?: string;
  currency?: Currency;
  coupons?: string[];
  /** null or 0 = unlimited. */
  max_number_of_payments?: number | null;
  valid_until?: string;
  confirmation_message?: string;
  payment_methods?: Partial<Record<"visa" | "mastercard" | "amex" | "bank_transfer" | "installment" | "bnpl", boolean>> | null;
  trial_period_days?: number;
  success_redirect_url?: string;
  failure_redirect_url?: string;
  /** Skips the checkout's customer details form. */
  organization_consumer_id?: string;
  /** Echoed back on the link and in webhooks as `data.metadata`. */
  custom_metadata?: Record<string, unknown>;
  contact_information_type?: "PHONE" | "EMAIL";
  [key: string]: unknown;
};

export type PaymentLink = {
  id: string;
  name: string;
  /** The checkout URL to send the payer to. */
  url: string;
  status: "INACTIVE" | "ACTIVE" | "COMPLETED" | string;
  amount: string;
  amount_in_smallest_unit?: number;
  currency: string;
  organization_consumer_id?: string | null;
  custom_metadata?: Record<string, unknown> | null;
  [key: string]: unknown;
};

export type Invoice = {
  id: string;
  status: "DRAFT" | "CREATED" | "SENT" | "ACCEPTED" | "REJECTED" | "COMPLETED" | "CANCELED" | "EXPIRED" | string;
  total_amount?: string;
  total_amount_in_smallest_unit?: number;
  currency?: string;
  subscription_id?: string | null;
  payment_link_id?: string | null;
  [key: string]: unknown;
};

export type PaymentStatus =
  | "PENDING"
  | "PROCESSING"
  | "FAILED_INITIATION"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELED"
  | "UNDER_REVIEW"
  | "EXPIRED"
  | "SETTLED"
  | "REFUNDED"
  | "PARTIALLY_REFUNDED";

export type Payment = {
  id: string;
  amount: string;
  amount_in_smallest_unit?: number;
  currency: string;
  current_status: PaymentStatus | string;
  payment_method?: string | null;
  payed_at?: string | null;
  refunded_at?: string | null;
  amount_refunded?: string;
  [key: string]: unknown;
};

export type RefundReason = "REQUESTED_BY_CUSTOMER" | "DUPLICATE" | "FRAUDULENT" | "OTHER";

export type RefundInput = {
  refund_reason: RefundReason;
  /** Omit to refund the whole remaining balance. */
  amount?: Amount | null;
  refund_note?: string;
  payment_is_part_of_related_set?: boolean;
};

export type SubscriptionStatus = "INACTIVE" | "ACTIVE" | "EXPIRED" | "CANCELED" | "FROZEN" | "TRIALING" | "TRIAL_PENDING";

export type Subscription = {
  id: string;
  status: SubscriptionStatus | string;
  cancel_at_period_end?: boolean;
  current_period_end?: string | null;
  [key: string]: unknown;
};

export type Page<T> = {
  data: T[];
  pagination: { total_count: number; max_page: number; current_page: number; limit: number; has_next_page: boolean; has_previous_page: boolean };
};

export type ListQuery = Record<string, string | number | boolean | (string | number)[] | undefined>;

/** A failed StreamPay call. `code` is StreamPay's error code (`DUPLICATE_CONSUMER`, …) when it sent one. */
export class StreamPayError extends Error {
  override readonly name = "StreamPayError";
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}

/** `base64("<key>:<secret>")`, the `x-api-key` header value. */
export function streamPayApiKeyHeader(apiKey: string, apiSecret: string): string {
  return Buffer.from(`${apiKey}:${apiSecret}`, "utf8").toString("base64");
}

function errorFrom(status: number, body: unknown): StreamPayError {
  const b = body as { error?: { code?: unknown; message?: unknown }; detail?: unknown; message?: unknown } | null;
  if (b?.error && typeof b.error === "object") {
    const code = typeof b.error.code === "string" ? b.error.code : null;
    const message = typeof b.error.message === "string" ? b.error.message : `StreamPay error ${status}`;
    return new StreamPayError(status, code, message, body);
  }
  if (Array.isArray(b?.detail)) {
    const msgs = (b.detail as { msg?: unknown; loc?: unknown }[]).map((d) =>
      [Array.isArray(d.loc) ? d.loc.join(".") : null, typeof d.msg === "string" ? d.msg : null].filter(Boolean).join(": "),
    );
    return new StreamPayError(status, "VALIDATION_ERROR", msgs.join("; ") || `StreamPay validation error ${status}`, body);
  }
  const message = typeof b?.detail === "string" ? b.detail : typeof b?.message === "string" ? b.message : `StreamPay error ${status}`;
  return new StreamPayError(status, null, message, body);
}

function queryString(query: ListQuery | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    // Array filters repeat the key: statuses=PENDING&statuses=FAILED.
    if (Array.isArray(value)) for (const item of value) params.append(key, String(item));
    else params.append(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

export type StreamPayClient = ReturnType<typeof createStreamPayClient>;

export function createStreamPayClient(config: StreamPayClientConfig) {
  const baseUrl = (config.baseUrl ?? STREAMPAY_BASE_URL).replace(/\/+$/, "");
  const doFetch = config.fetchImpl ?? fetch;
  const key = streamPayApiKeyHeader(config.apiKey, config.apiSecret);

  async function request<T>(method: string, path: string, body?: unknown, query?: ListQuery): Promise<T> {
    const headers: Record<string, string> = { "x-api-key": key, accept: "application/json" };
    if (config.branchId) headers["x-branch-id"] = config.branchId;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await doFetch(`${baseUrl}${path}${queryString(query)}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) throw errorFrom(res.status, parsed);
    return parsed as T;
  }

  const id = (value: string) => encodeURIComponent(value);

  return {
    request,
    createConsumer: (input: CreateConsumerInput) => request<Consumer>("POST", "/consumers", input),
    getConsumer: (consumerId: string) => request<Consumer>("GET", `/consumers/${id(consumerId)}`),
    listConsumers: (query?: ListQuery) => request<Page<Consumer>>("GET", "/consumers", undefined, query),

    createPaymentLink: (input: CreatePaymentLinkInput) => request<PaymentLink>("POST", "/payment_links", input),
    getPaymentLink: (paymentLinkId: string) => request<PaymentLink>("GET", `/payment_links/${id(paymentLinkId)}`),
    listPaymentLinks: (query?: ListQuery) => request<Page<PaymentLink>>("GET", "/payment_links", undefined, query),

    getInvoice: (invoiceId: string) => request<Invoice>("GET", `/invoices/${id(invoiceId)}`),
    cancelInvoice: (invoiceId: string) => request<Invoice>("POST", `/invoices/${id(invoiceId)}/cancel`, {}),

    getPayment: (paymentId: string) => request<Payment>("GET", `/payments/${id(paymentId)}`),
    listPayments: (query?: ListQuery) => request<Page<Payment>>("GET", "/payments", undefined, query),
    refundPayment: (paymentId: string, input: RefundInput) => request<Payment>("POST", `/payments/${id(paymentId)}/refund`, input),

    getSubscription: (subscriptionId: string) => request<Subscription>("GET", `/subscriptions/${id(subscriptionId)}`),
    listSubscriptions: (query?: ListQuery) => request<Page<Subscription>>("GET", "/subscriptions", undefined, query),
    cancelSubscription: (subscriptionId: string, opts: { cancel_related_invoices?: boolean } = {}) =>
      request<Subscription>("POST", `/subscriptions/${id(subscriptionId)}/cancel`, opts),
  };
}

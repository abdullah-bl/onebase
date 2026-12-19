// A small SNDR (sndr.sh) REST client: fetch only, no SDK. Covers what the
// component needs (send, read emails, read suppressions) and is exported for
// apps that want to call the API directly.
//
// Auth: `Authorization: Bearer <sndr_live_… key>`. Keys carry scopes: `send` for
// sending and every write, `read` for every GET.
// Errors: `{ error: { code, message, request_id, field?, fields?, retry_after_seconds? } }`.
// Docs: https://www.sndr.sh/docs/api-reference

export const SNDR_BASE_URL = "https://api.sndr.sh/v1";

export type SndrClientConfig = {
  /** An API key from the SNDR dashboard (`sndr_live_…`). */
  apiKey: string;
  /** Defaults to https://api.sndr.sh/v1. */
  baseUrl?: string;
  /** Test override. */
  fetchImpl?: typeof fetch;
};

export type SndrAttachment = {
  filename: string;
  /** Standard base64 of the file's bytes (not a URL or data URI). */
  content: string;
  /** Defaults to application/octet-stream. */
  content_type?: string;
};

export type SendEmailInput = {
  /** "Name <address>" or an address on a verified domain. */
  from: string;
  /** 1 to 1000 plain addresses. */
  to: string[];
  cc?: string[];
  bcc?: string[];
  /** Required unless the template supplies it. */
  subject?: string;
  html?: string;
  text?: string;
  reply_to?: string;
  /** "tpl_…": its subject, html and text fill any fields left empty. */
  template_id?: string;
  /** Values for {{ name }} placeholders, nested with {{ user.name }}. */
  variables?: Record<string, unknown>;
  /** Extra headers. From, To, Subject, Reply-To and List-Unsubscribe are ignored. */
  headers?: Record<string, string>;
  tags?: { name: string; value: string }[];
  /** Up to 10, 10 MiB decoded in all. */
  attachments?: SndrAttachment[];
};

/** Known statuses; SNDR may add more, so treat unknown strings as in flight. */
export type SndrEmailStatus = "queued" | "sent" | "delivered" | "bounced" | "failed" | (string & {});

export type SndrEmail = {
  id: string;
  organization_id?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject?: string;
  status: SndrEmailStatus;
  domain_id?: string;
  template_id?: string | null;
  created_at: string;
  delivered_at?: string | null;
  delivery_route?: string | null;
  /** Set on failed or bounced messages. */
  error?: unknown;
  [key: string]: unknown;
};

export type Page<T> = { data: T[]; next_cursor: string | null; has_more: boolean; count: number; limit: number };

export type ListEmailsInput = { limit?: number; cursor?: string; route?: "tem" | "legacy" | "mta" | "unknown" };

export type SndrSuppression = { id?: string; email?: string; address?: string; reason?: string; created_at?: string; [key: string]: unknown };

export class SndrError extends Error {
  override readonly name = "SndrError";
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly requestId: string | null,
    readonly retryAfterSeconds: number | null,
    readonly fields: Record<string, unknown> | null,
  ) {
    super(message);
  }

  /** 429 and 5xx are worth retrying with backoff; other 4xx are not until the request changes. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export type SndrClient = {
  /** Queues an email. With `idempotencyKey`, a repeat within 24 hours returns the first response. */
  send(input: SendEmailInput, opts?: { idempotencyKey?: string }): Promise<SndrEmail>;
  getEmail(id: string): Promise<SndrEmail>;
  listEmails(input?: ListEmailsInput): Promise<Page<SndrEmail>>;
  listSuppressions(input?: { limit?: number; cursor?: string }): Promise<Page<SndrSuppression>>;
};

export function createSndrClient(config: SndrClientConfig): SndrClient {
  const fetchImpl = config.fetchImpl ?? fetch;
  const baseUrl = (config.baseUrl ?? SNDR_BASE_URL).replace(/\/+$/, "");

  async function request<T>(method: string, path: string, opts: { body?: unknown; query?: Record<string, unknown>; headers?: Record<string, string> } = {}): Promise<T> {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(opts.query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { authorization: `Bearer ${config.apiKey}`, accept: "application/json", ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(url.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const parsed = (await response.json().catch(() => null)) as any;
    if (!response.ok) {
      const error = parsed?.error ?? {};
      const retryHeader = Number(response.headers.get("retry-after"));
      throw new SndrError(
        typeof error.message === "string" ? error.message : `HTTP ${response.status}`,
        response.status,
        typeof error.code === "string" ? error.code : null,
        typeof error.request_id === "string" ? error.request_id : null,
        typeof error.retry_after_seconds === "number" ? error.retry_after_seconds : Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null,
        error.fields && typeof error.fields === "object" ? error.fields : null,
      );
    }
    return parsed as T;
  }

  return {
    send: (input, opts = {}) =>
      request<SndrEmail>("POST", "/send", { body: input, headers: opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : undefined }),
    getEmail: (id) => request<SndrEmail>("GET", `/emails/${encodeURIComponent(id)}`),
    listEmails: (input = {}) => request<Page<SndrEmail>>("GET", "/emails", { query: input }),
    listSuppressions: (input = {}) => request<Page<SndrSuppression>>("GET", "/suppressions", { query: input }),
  };
}

# @onebase/sndr

Send email through [SNDR](https://www.sndr.sh) and track what happens to it. The component sends each email, records it (optionally against the user it was for), and SNDR's signed webhooks keep every email's status current: queued, delivered, bounced or failed, all readable as live queries. Bounced and unsubscribed addresses go on a suppression list, and later sends skip them. It uses only `fetch` and WebCrypto, with no SDK.

To send without tracking, use the `createSndr` transport from [`@onebase/email`](../email) instead. It needs no mount.

## Install

```bash
bun add @onebase/sndr
```

Until the package is on npm, depend on a checkout of this repository instead: `bun add @onebase/sndr@file:../onebase-components/packages/sndr`.

## Set it up

1. In the SNDR dashboard, add and verify your sending domain, then create an API key with the `send` and `read` scopes.
2. Under **Webhooks**, add `https://<your-app>/sndr/webhook` (the path is `/<mount name>/webhook`), select the `email.*` events, and copy the signing secret. SNDR shows it only once.
3. Mount the component:

```ts
// onebase/components.ts
import { defineComponents } from "onebase/components";
import { sndr } from "@onebase/sndr";

export default defineComponents({
  sndr: sndr({
    apiKey: process.env.SNDR_API_KEY!,
    webhookSecret: process.env.SNDR_WEBHOOK_SECRET!,
    from: "My App <no-reply@example.com>",
  }),
});
```

| Option | |
| --- | --- |
| `apiKey` | A `sndr_live_…` key, sent as `Authorization: Bearer`. |
| `webhookSecret` | The endpoint's signing secret, used to verify `X-Sndr-Signature`. During a rotation, pass `[old, new]`. |
| `webhookToleranceSeconds` | How old a signed delivery may be before it is rejected. Default 300. |
| `from` | Default sender for messages that don't set one. |
| `respectSuppressions` | Skip suppressed recipients before sending. Default `true`. |
| `baseUrl` | Defaults to `https://api.sndr.sh/v1`. |

## Use it

Wrap the component's functions in your own, so the subject always comes from the signed-in user and never from the client:

```ts
// onebase/mail.ts
import { action, query, getAuthUserId } from "onebase/server";
import { v } from "onebase/values";

export const sendReceipt = action({
  args: { orderId: v.string(), email: v.string() },
  handler: async (ctx, { orderId, email }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Sign in first.");
    return ctx.components.sndr.send({
      subject: userId,
      message: { to: email, templateId: "tpl_receipt", variables: { orderId } },
      metadata: { orderId },
      idempotencyKey: `receipt:${orderId}`,
    });
  },
});

export const myEmails = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    return userId ? ctx.components.sndr.listEmails({ subject: userId }) : [];
  },
});
```

`subject` on `send` is the app user. The email's own subject line goes in `message.subject`, and views return it as `title`.

## Functions

| Function | Kind | |
| --- | --- | --- |
| `send({ subject?, message, metadata?, idempotencyKey? })` | action | Sends and records an email. `message` is `{ from?, to, cc?, bcc?, subject?, html?, text?, replyTo?, templateId?, variables?, headers?, tags?, attachments? }`, where `to`, `cc` and `bcc` take one address or a list. Returns `{ emailId, status, suppressed }`. When every `to` address is suppressed, nothing is sent and `emailId` is `null`. |
| `refreshEmail({ emailId })` | action | Re-reads an email from SNDR, for when a webhook was missed. |
| `getEmail({ emailId })` | query | One email, as a live query. |
| `listEmails({ subject, limit? })` | query | A user's latest emails, newest first (at most 100). |
| `isSuppressed({ address })` | query | `{ address, reason, createdAtMs }` or `null`. |
| `addSuppression({ address, reason? })` | mutation | Suppress an address yourself. The reason defaults to `manual`. |
| `removeSuppression({ address })` | mutation | Removes the address from this component's list. SNDR keeps its own list, so an address it suppressed stays blocked there until you remove it in the SNDR dashboard. |
| `pruneEvents({ beforeMs, limit? })` | mutation | Forgets processed webhook ids older than `beforeMs`. Call it from a cron to keep the table small. |

An email view is `{ emailId, subject, from, to, title, templateId, status, final, metadata, error, deliveredAtMs, bouncedAtMs, failedAtMs, unsubscribedAtMs, createdAtMs, updatedAtMs }`.

## How webhooks are applied

- Every event id is recorded once. SNDR retries deliveries, so a repeat is answered as a duplicate and changes nothing.
- An email's status only moves forward: queued, then sent, then delivered, then bounced or failed. A late `email.delivered` never hides a bounce.
- `email.bounced` and `email.unsubscribed` add each recipient to the suppression list. `email.unsubscribed` sets `unsubscribedAtMs` and leaves the delivery status alone.
- An event for an email the component hasn't recorded yet creates its row. The send's own write then fills in the rest without moving the status back.
- A bad or stale signature gets 401. Anything verified gets 200, including events the component doesn't act on. A database failure gets 500, so SNDR retries.

Status is tracked per email, not per recipient. For per-recipient tracking, send one email per recipient.

## Without the component

The client and webhook helpers are exported on their own:

```ts
import { createSndrClient, verifySndrWebhook, toSndrEvent } from "@onebase/sndr";

const client = createSndrClient({ apiKey: process.env.SNDR_API_KEY! });
const email = await client.send({ from: "a@example.com", to: ["b@example.net"], subject: "Hi", text: "Hi" }, { idempotencyKey: "hi-1" });

const payload = await verifySndrWebhook(rawBody, request.headers, process.env.SNDR_WEBHOOK_SECRET!);
const event = toSndrEvent(payload); // { id, type, emailId, to, occurredAtMs, data }
```

API failures throw `SndrError` with `status`, `code`, `requestId`, `retryAfterSeconds`, `fields` and `retryable` (true for 429 and 5xx).

# @onebase/email-tracking

Track what happens to the emails your app sends, whichever provider sends them. Point Resend, SNDR, SendGrid or Postmark webhooks at this component and it keeps each email's status current: sent, delayed, delivered, bounced or failed, plus when it was opened, clicked, marked as spam or unsubscribed from. All of it is readable as live queries. Bounces, spam complaints and unsubscribes go on a suppression list, and later sends skip those addresses.

It works with any [`@onebase/email`](../email) transport. To switch provider, change the transport and its webhook settings; the tables and your app code stay the same. It uses only `fetch` and WebCrypto.

You don't need this to send email. Each provider's dashboard shows every email's history. Mount it when the app has to act on what happens: show "delivered" or "bounced" in your UI, stop emailing dead addresses, or ask a user to fix their email.

## Install

```bash
bun add @onebase/email-tracking @onebase/email
```

Until the packages are on npm, clone [onebase](https://github.com/abdullah-bl/onebase) next to your app and add them from that checkout instead: `bun add @onebase/email@file:../onebase/packages/email @onebase/email-tracking@file:../onebase/packages/email-tracking`.

## Set it up

```ts
// onebase/components.ts
import { defineComponents } from "onebase/components";
import { createResend } from "@onebase/email";
import { emailTracking } from "@onebase/email-tracking";

export default defineComponents({
  email: emailTracking({
    transport: createResend({ apiKey: process.env.RESEND_API_KEY! }),
    webhooks: { resend: { secret: process.env.RESEND_WEBHOOK_SECRET! } },
  }),
});
```

Each provider in `webhooks` gets a route at `POST /<mount name>/webhook/<provider>`. With the mount above, that's `https://<your-app>/email/webhook/resend`. Register it in the provider's dashboard:

| Provider | Where | `webhooks` entry |
| --- | --- | --- |
| Resend | **Webhooks → Add endpoint**, then select the `email.*` events. Copy the signing secret (`whsec_…`). | `resend: { secret }` |
| SNDR | **Webhooks**, then select the `email.*` events. The secret is shown once. During a rotation, pass `[old, new]`. | `sndr: { secret }` |
| SendGrid | **Settings → Mail Settings → Event Webhook**. Turn on **Signed Event Webhook** and copy the public key. | `sendgrid: { publicKey }` |
| Postmark | **Server → Webhooks**. Postmark doesn't sign webhooks, so put basic-auth credentials in the URL: `https://user:pass@<your-app>/email/webhook/postmark`. | `postmark: { username, password }` |

You can turn on several at once, for example while you move from one provider to another.

| Option | |
| --- | --- |
| `transport` | Any `@onebase/email` transport. `send` uses it, and its `name` (`resend`, `sndr`, `sendgrid`, `postmark`) ties sends to webhooks. Leave it out if you only record sends made elsewhere. |
| `webhooks` | Which providers' webhooks to accept, as in the table above. |
| `adapters` | Webhook adapters of your own, for providers this package doesn't cover. Each one is served at `/webhook/<adapter.provider>`. |
| `webhookToleranceSeconds` | How old a signed delivery may be before it's rejected. Default 300. |
| `respectSuppressions` | Skip suppressed recipients before sending. Default `true`. |
| `suppressOn` | Which events suppress the recipient. Default `["bounced", "complained", "unsubscribed"]`. |

## Use it

Wrap the component's functions in your own, so the subject always comes from the signed-in user:

```ts
// onebase/mail.ts
import { action, query, getAuthUserId } from "onebase/server";
import { v } from "onebase/values";

export const sendWelcome = action({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Sign in first.");
    return ctx.components.email.send({
      subject: userId,
      message: { from: "My App <no-reply@example.com>", to: email, subject: "Welcome", text: "Thanks for signing up." },
      metadata: { kind: "welcome" },
    });
  },
});

export const myEmails = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    return userId ? ctx.components.email.listEmails({ subject: userId }) : [];
  },
});
```

`subject` is the app user. The email's own subject line goes in `message.subject`, and views return it as `title`.

If you send some other way, for example with a provider's own SDK, call `recordSent({ provider, emailId, to, subject?, title? })` with the id the provider returned. Webhooks for that email are then tracked too.

## Functions

| Function | Kind | |
| --- | --- | --- |
| `send({ subject?, message, metadata? })` | action | Sends through the transport and records the email. `message` is an `@onebase/email` message. Returns `{ provider, emailId, status, suppressed }`. When every recipient is suppressed, nothing is sent and `emailId` is `null`. |
| `recordSent({ provider, emailId, to, subject?, from?, title?, metadata? })` | mutation | Records an email sent outside `send`. |
| `getEmail({ provider, emailId })` | query | One email, as a live query. |
| `listEmails({ subject, limit? })` | query | A user's latest emails, newest first (at most 100). |
| `isSuppressed({ address })` | query | `{ address, reason, provider, createdAtMs }` or `null`. |
| `addSuppression({ address, reason? })` | mutation | Suppress an address yourself. The reason defaults to `manual`. |
| `removeSuppression({ address })` | mutation | Removes the address from this component's list. Providers keep their own lists, so an address a provider suppressed stays blocked there until you remove it in its dashboard. |
| `pruneEvents({ beforeMs, limit? })` | mutation | Forgets processed webhook ids older than `beforeMs`. Call it from a cron to keep the table small. |

An email view is `{ provider, emailId, subject, to, from, title, status, final, metadata, detail, deliveredAtMs, bouncedAtMs, failedAtMs, complainedAtMs, unsubscribedAtMs, openedAtMs, clickedAtMs, createdAtMs, updatedAtMs }`. `detail` holds the provider's own explanation from the latest bounce, failure, delay or complaint, such as the SMTP response.

## How provider events map

| Shared type | Resend | SNDR | SendGrid | Postmark |
| --- | --- | --- | --- | --- |
| `sent` | `email.sent` | `email.sent` | `processed` | — |
| `delayed` | `email.delivery_delayed`, transient `email.bounced` | — | `deferred` | soft `Bounce` types |
| `delivered` | `email.delivered` | `email.delivered` | `delivered` | `Delivery` |
| `bounced` | permanent `email.bounced` | `email.bounced` | `bounce` | `Bounce` with `HardBounce`, `BadEmailAddress`, `ManuallyDeactivated` |
| `failed` | `email.failed` | `email.failed` | `dropped`, `bounce` of type `blocked` | — |
| `complained` | `email.complained` | `email.complained` | `spamreport` | `SpamComplaint` |
| `unsubscribed` | — | `email.unsubscribed` | `unsubscribe`, `group_unsubscribe` | `SubscriptionChange` with `SuppressSending` |
| `opened`, `clicked` | `email.opened`, `email.clicked` | — | `open`, `click` | `Open`, `Click` |

Events the component doesn't track are accepted with a 200 and ignored.

## How webhooks are applied

- Each provider's event id is recorded once, so a redelivery changes nothing. Postmark sends no event id, so one is built from the record's content.
- An email's status only moves forward: sent, delayed, delivered, then bounced or failed. A late `delivered` never hides a bounce.
- Opens, clicks, complaints and unsubscribes set their own timestamps and leave the status alone.
- A webhook for an email the component hasn't recorded creates its row. A later `send` or `recordSent` fills in the rest without moving the status back.
- A bad or stale signature gets 401. A verified delivery gets 200. A database failure gets 500, so the provider retries.

Status is tracked per email, not per recipient. For per-recipient tracking, send one email per recipient.

## Your own provider

An adapter is `{ provider, verify(rawBody, headers, opts) }`, where `verify` throws `WebhookVerificationError` on a bad delivery and otherwise returns `TrackedEvent[]`. Set `provider` to the same value as your transport's `name`, so sends and webhooks line up. The built-in adapters (`resendWebhook`, `sndrWebhook`, `sendgridWebhook`, `postmarkWebhook`) are exported too, if you'd rather verify webhooks in your own HTTP actions.

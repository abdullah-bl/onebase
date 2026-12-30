# @onebase/streampay

Take payments through [StreamPay](https://streampay.sa) (Saudi Arabia: mada, Visa, Mastercard, Apple Pay, BNPL). Your backend creates a checkout and sends the payer to StreamPay's hosted page. StreamPay's signed webhooks then keep the component's tables up to date: checkouts, payments and subscriptions per user, all readable as live queries. Refunds and cancellations go through the component too. It uses only `fetch` and WebCrypto, with no SDK.

## Install

```bash
bun add @onebase/streampay
```

Until the package is on npm, clone [onebase](https://github.com/abdullah-bl/onebase) next to your app and add it from that checkout instead: `bun add @onebase/streampay@file:../onebase/packages/streampay`.

## Set it up

1. In the StreamPay dashboard, create an API key under **Settings → API Keys**. The secret is shown only once.
2. Under **Settings → Webhooks**, register `https://<your-app>/streampay/webhook` (the path is `/<mount name>/webhook`). Select the payment, invoice and subscription events and copy the webhook's secret key.
3. Mount the component:

```ts
// onebase/components.ts
import { defineComponents } from "onebase/components";
import { streampay } from "@onebase/streampay";

export default defineComponents({
  streampay: streampay({
    apiKey: process.env.STREAMPAY_API_KEY!,
    apiSecret: process.env.STREAMPAY_API_SECRET!,
    webhookSecret: process.env.STREAMPAY_WEBHOOK_SECRET!,
    successUrl: "https://example.com/billing/success",
    failureUrl: "https://example.com/billing/failed",
  }),
});
```

| Option | |
| --- | --- |
| `apiKey`, `apiSecret` | API credentials. They are sent as `x-api-key: base64("key:secret")`. |
| `webhookSecret` | The webhook's secret key, used to verify `X-Webhook-Signature`. |
| `webhookToleranceSeconds` | How old a signed delivery may be before it is rejected. Default 300. |
| `successUrl`, `failureUrl` | Default redirect URLs for checkouts that don't set their own. |
| `branchId` | Sent as `x-branch-id`. Without it, the key's default branch is used. |
| `baseUrl` | Defaults to `https://stream-app-service.streampay.sa/api/v2`. |

Products and prices live in StreamPay. Create them in the dashboard or through the API, then pass their ids to `createCheckout`.

## Use it

Wrap the component's functions in your own, so the subject always comes from the signed-in user and never from the client:

```ts
// onebase/billing.ts
import { action, query, getAuthUserId } from "onebase/server";
import { v } from "onebase/values";

export const checkout = action({
  args: { productId: v.string() },
  handler: async (ctx, { productId }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Sign in first.");
    const { checkoutId, url } = await ctx.components.streampay.createCheckout({
      subject: userId,
      items: [{ productId }],
      successUrl: `https://example.com/billing/success`,
    });
    return { checkoutId, url }; // send the browser to url
  },
});

export const mySubscription = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    return userId ? ctx.components.streampay.getSubscription({ subject: userId }) : null;
  },
});
```

After paying, StreamPay redirects to `successUrl?invoice_id=…&payment_link_id=…&status=paid`. The query string is not proof of payment. Either wait for the webhook by watching `getCheckout({ checkoutId })` until its status is `"paid"`, or call `confirmCheckout({ checkoutId, invoiceId })`. That call fetches the invoice from StreamPay and marks the checkout paid only if the invoice belongs to the checkout's payment link and is `COMPLETED`.

## Functions

| Function | |
| --- | --- |
| `createCheckout({ subject, items, name?, description?, currency?, successUrl?, failureUrl?, customer?, metadata?, validUntil?, trialPeriodDays? })` | Action. Creates a single-use payment link tagged with `subject` and returns `{ checkoutId, url, paymentLinkId, amount, currency }`. With `customer: { name, email?, phone? }`, it creates a StreamPay consumer once per subject, and the checkout page skips its details form. |
| `confirmCheckout({ checkoutId, invoiceId })` | Action. Verifies the redirect's invoice with StreamPay, as described above. |
| `refundPayment({ paymentId, reason, amount?, note? })` | Action. `reason` is `REQUESTED_BY_CUSTOMER`, `DUPLICATE`, `FRAUDULENT` or `OTHER`. Without `amount` it refunds the remaining balance. Amounts are decimal strings, such as `"50.00"`. |
| `cancelSubscription({ subscriptionId, cancelRelatedInvoices? })` | Action. An active subscription cancels at the end of its period. One that hasn't started cancels at once. |
| `getCheckout({ checkoutId })` | Query. Status is `pending`, `paid` or `refunded`. `lastAttemptFailedAtMs` is set when a payment attempt on the link failed; the payer can retry. |
| `listCheckouts({ subject })`, `listPayments({ subject })`, `listSubscriptions({ subject })` | Queries, newest first, at most 100 each. |
| `getSubscription({ subject })` | Query. Returns the subject's active or trialing subscription, otherwise its latest one, otherwise null. `active` says whether the subscription grants access. |
| `pruneEvents({ beforeMs, limit? })` | Mutation. Forgets processed webhook ids older than `beforeMs`. |

Statuses are StreamPay's own, lowercased. For payments: `succeeded`, `failed`, `refunded`, `partially_refunded` and the rest. For subscriptions: `active`, `trialing`, `inactive`, `canceled`, `frozen`, `expired` and the rest.

## How webhooks are applied

- **Verification.** Each delivery's `X-Webhook-Signature` (`t=…,v1=…`) must be the HMAC-SHA256 of `t.<raw body>` under your webhook secret, and `t` must fall within the tolerance window. Failures return 401. Verified events return 200, even ones the component doesn't act on. A storage failure returns 500 so that StreamPay retries.
- **Exactly once.** Event ids (`event_idempotency_id`) are recorded, so a retried delivery is a no-op.
- **Ordering.** Deliveries can arrive out of order. A status change older than the last one applied (`event_sorting_order`) is ignored.
- **Ownership.** Every checkout stores `onebase_subject` and `onebase_checkout` in the link's `custom_metadata`. Events that don't carry that metadata, such as a subscription renewal, are matched to their owner through the payment link, the subscription or the payment the component already knows.

## Using the API directly

The REST client and the webhook verifier are exported for anything the component doesn't cover:

```ts
import { createStreamPayClient, verifyStreamPayWebhook } from "@onebase/streampay";

const client = createStreamPayClient({ apiKey, apiSecret });
const page = await client.listPayments({ statuses: ["SUCCEEDED"], limit: 50 });
await client.request("POST", "/products", { name: "Pro", type: "RECURRING", recurring_interval: "MONTH", prices: [{ currency: "SAR", amount: "49.00" }] });
```

Failed calls throw `StreamPayError` with `status`, StreamPay's `code` (such as `DUPLICATE_CONSUMER` or `PAYMENT_REFUNDED_ALREADY`) and `body`.

## Testing

Use the sandbox key from your StreamPay dashboard. Test cards accept any name, any future expiry and any CVC: Visa `4111111111111111`, mada `4201320111111010`, Mastercard `5421080101000000`. Visa `4123120001090000` fails with insufficient funds.

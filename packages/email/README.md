# @onebase/email

Email transports for OneBase apps: Resend, Postmark, SendGrid, [SNDR](https://www.sndr.sh) and SMTP behind one `send` call, plus a ready-made `sendCode` for [password auth](https://abdullah-bl.github.io/onebase/docs/auth.html). This is a library rather than a component: sending email needs no tables and no scheduler, so there's nothing to mount.

## Install

```bash
bun add @onebase/email
```

Until the package is on npm, clone [onebase](https://github.com/abdullah-bl/onebase) next to your app and add it from that checkout instead: `bun add @onebase/email@file:../onebase/packages/email`. For SMTP, also `bun add nodemailer`; The HTTP transports (Resend, Postmark, SendGrid, SNDR) need nothing else.

## Pick a transport

```ts
import { createResend, createPostmark, createSendGrid, createSndr, createSmtp } from "@onebase/email";

const resend = createResend({ apiKey: process.env.RESEND_API_KEY! });
const postmark = createPostmark({ serverToken: process.env.POSTMARK_TOKEN! });
const sendgrid = createSendGrid({ apiKey: process.env.SENDGRID_API_KEY! });
const sndr = createSndr({ apiKey: process.env.SNDR_API_KEY! });
const smtp = createSmtp({ host: "smtp.example.com", port: 465, auth: { user: "app", pass: process.env.SMTP_PASSWORD! } });

await resend.send({
  from: "My App <no-reply@example.com>",
  to: "ada@example.com",
  subject: "Welcome",
  text: "Thanks for signing up.",
  html: "<p>Thanks for signing up.</p>",
});
```

Every transport has the same shape, `{ name, send(message) }`, so you can choose one by environment and pass it around. A message is `{ from, to, subject, text?, html?, replyTo?, headers? }`, where `to` is one address or a list. `send` returns `{ id }` from the provider and throws when the provider refuses the message.

Sending calls a remote API, so call `send` from an action, a scheduled action or an HTTP action, not from a query or mutation.

| Transport | Options |
|---|---|
| `createResend` | `apiKey`, `baseUrl?` |
| `createPostmark` | `serverToken`, `baseUrl?` |
| `createSendGrid` | `apiKey`, `baseUrl?` (default `https://api.sendgrid.com`; use `https://api.eu.sendgrid.com` for EU accounts) |
| `createSndr` | `apiKey` (a `sndr_live_…` key with the `send` scope), `baseUrl?` (default `https://api.sndr.sh/v1`) |
| `createSmtp` | `host`, `port?`, `secure?` (default: true on port 465), `auth: { user, pass }`, `from?` to override every message's sender |

## Swap providers

Your code only ever sees a `Transport`, so changing provider is a config change, not a code change. Pick the transport in one place:

```ts
// onebase/mailer.ts
import { createPostmark, createResend, createSendGrid, createSndr, type Transport } from "@onebase/email";

export function mailer(): Transport {
  switch (process.env.EMAIL_PROVIDER) {
    case "sndr":
      return createSndr({ apiKey: process.env.SNDR_API_KEY! });
    case "sendgrid":
      return createSendGrid({ apiKey: process.env.SENDGRID_API_KEY! });
    case "postmark":
      return createPostmark({ serverToken: process.env.POSTMARK_TOKEN! });
    default:
      return createResend({ apiKey: process.env.RESEND_API_KEY! });
  }
}
```

Everything else (`createSendCode`, the notifications email channel, your own actions) takes that `Transport` and never names a provider. A provider this package doesn't cover is an object with `name` and `send`.

## Codes for password auth

`createSendCode` builds the `sendCode` function that onebase's `password()` method calls to email a verification or password-reset code:

```ts
// onebase/auth.config.ts
import { password } from "onebase/auth";
import { createResend, createSendCode } from "@onebase/email";

export default {
  methods: [
    password({
      verifyEmail: true,
      sendCode: createSendCode({
        transport: createResend({ apiKey: process.env.RESEND_API_KEY! }),
        from: "My App <no-reply@example.com>",
      }),
    }),
  ],
};
```

`sendCode` runs on the server, where `fetch` is allowed, so it calls the transport directly. The default templates say "Confirm your email" and "Reset your password" and mention that the code expires in 15 minutes. Replace either with `templates`:

```ts
createSendCode({
  transport,
  from: "My App <no-reply@example.com>",
  templates: {
    reset: { subject: "Your reset code", text: "Use {{ code }} to reset the password for {{ email }}." },
  },
});
```

Templates can use `{{ code }}`, `{{ email }}` and `{{ purpose }}` (`verify` or `reset`). `DEFAULT_TEMPLATES` and `render(template, vars)` are exported too.

## Notes

- `nodemailer` is loaded only when an SMTP message is sent, and the error says to install it if it's missing.
- `createResend`, `createPostmark`, `createSendGrid` and `createSndr` take a `fetchImpl` option, which tests use to send without a network.
- To track delivery (delivered, bounced, spam complaints, unsubscribes) with any of these transports, mount [`@onebase/email-tracking`](../email-tracking).
- [`@onebase/notifications`](../notifications) uses these transports for its email channel.

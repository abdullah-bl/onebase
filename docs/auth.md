---
title: Auth
description: Built-in sign-in with passwords and OAuth, sessions, external providers like Clerk and Auth0, and your own tokens.
---

# Auth

There are three ways to know who's calling, and you can combine them:

- **Built-in sign-in:** email and password, emailed one-time codes, Sign in with Apple (native), plus OAuth (GitHub, Google, any OpenID Connect or OAuth 2.0 provider). onebase stores the users and runs the sessions.
- **External providers:** Clerk, Auth0, WorkOS or any OIDC issuer signs people in; onebase verifies their tokens.
- **Your own tokens:** API keys or anything else, checked by an `authenticate(token, ctx)` function that can read the database.

## Built-in sign-in

### Set up

Add the users table to your schema. `authTables` has the fields sign-in uses:

```ts
// onebase/schema.ts
import { authTables, defineSchema, defineTable } from "onebase/server";

export default defineSchema({
  ...authTables,
  notes: defineTable({ owner: v.id("users"), text: v.string() }).index("by_owner", ["owner"]),
});
```

Then list the sign-in methods:

```ts
// onebase/auth.config.ts
import { github, google, password } from "onebase/auth";

export default {
  methods: [password(), github(), google()],
};
```

`github()` reads its credentials from `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET`, and `google()` from `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`. You can also pass `{ clientId, clientSecret }`.

### Sign in from the client

```tsx
import { useState } from "react";
import { Authenticated, Unauthenticated, useAuthActions } from "onebase/react";

function SignIn() {
  const { signIn } = useAuthActions();
  const [flow, setFlow] = useState<"signIn" | "signUp">("signIn");
  const [error, setError] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        signIn("password", { flow, email: form.get("email"), password: form.get("password") }).catch((err) => setError(err.message));
      }}
    >
      <input name="email" type="email" placeholder="Email" />
      <input name="password" type="password" placeholder="Password" />
      <button type="submit">{flow === "signIn" ? "Sign in" : "Sign up"}</button>
      <button type="button" onClick={() => setFlow(flow === "signIn" ? "signUp" : "signIn")}>
        {flow === "signIn" ? "Need an account? Sign up" : "Have an account? Sign in"}
      </button>
      <button type="button" onClick={() => void signIn("github")}>Sign in with GitHub</button>
      {error && <p>{error}</p>}
    </form>
  );
}

function App() {
  return (
    <>
      <Authenticated><Notes /></Authenticated>
      <Unauthenticated><SignIn /></Unauthenticated>
    </>
  );
}
```

| | |
|---|---|
| `signIn("password", { flow: "signUp", email, password, name? })` | creates the account and signs in |
| `signIn("password", { flow: "signIn", email, password })` | signs in; rejects with "Invalid email or password." |
| `signIn("github")` | goes to GitHub and back to this page (or `{ redirectTo }`), then finishes signing in |
| `signIn("password", { flow: "reset", email })` | emails a code to choose a new password (see [below](#password-reset-and-email-verification)) |
| `signOut()` | ends the session |
| `useOnebaseAuth()` | `{ isLoading, isAuthenticated, error }` (also exported as `useConvexAuth`) |
| `<Authenticated>`, `<Unauthenticated>`, `<AuthLoading>` | render their children only in that state |

Signing up an address that already has an account never says so. With the right password it signs in (the same reply a new account gets); with a wrong one it fails exactly like sign-in. With `verifyEmail`, a code is emailed either way, and confirming it signs into the existing account. If that account was never confirmed (so anyone could have created it), confirming also sets the password to the one chosen in this sign-up and ends any earlier sessions. Without `verifyEmail`, the only remaining difference is that sign-up of an *unregistered* address succeeds — turn on `verifyEmail` if that distinction matters to you.

Without React, the same methods are on the client: `client.signIn(...)`, `client.signOut()`, `client.authState` and `client.onAuthChange(listener)`.

The session token is kept in `localStorage`, so a reload stays signed in. To keep it somewhere else, pass `new OnebaseClient(url, { authStorage })` with any object that has `getItem`, `setItem` and `removeItem`, or `null` to keep it in memory.

`signIn` resolves `{ signingIn: true }` once signed in, and `{ signingIn: false }` when the next step happens elsewhere: an emailed code to enter, or an OAuth provider's page.

### Password reset and email verification

Give `password()` a `sendCode` function that emails a one-time code, using any email API:

```ts
// onebase/auth.config.ts
import { password } from "onebase/auth";

export default {
  methods: [
    password({
      verifyEmail: true, // optional: new accounts confirm their email before they can sign in
      sendCode: async ({ email, code, purpose }) => {
        const subject = purpose === "reset" ? "Reset your password" : purpose === "email-change" ? "Confirm your new email" : "Confirm your email";
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: "My App <no-reply@example.com>", to: email, subject, text: `Your code is ${code}. It expires in 15 minutes.` }),
        });
        if (!res.ok) throw new Error(`Resend returned ${res.status}`);
      },
    }),
  ],
};
```

`sendCode` runs on the server. Its second argument has `runQuery`, `runMutation` and `runAction`, so it can also call an internal action that sends the email: `sendCode: (message, ctx) => ctx.runAction(internal.emails.sendCode, message)`.

To skip writing the request yourself, the [`@onebase/email`](https://github.com/abdullah-bl/onebase/tree/main/packages/email) package has `createSendCode`, which sends the code over Resend, Postmark, SendGrid, SNDR or SMTP with default templates.

**Resetting a password** takes two calls:

```ts
await signIn("password", { flow: "reset", email }); // emails a code
await signIn("password", { flow: "reset-verification", email, code, newPassword }); // signs in
```

A reset ends every other session of that user, and marks the email as verified (they read the code in that inbox).

**With `verifyEmail: true`,** signing up (and signing in to an account that hasn't confirmed yet) emails a code and resolves `{ signingIn: false }`. The user is signed in once they enter it:

```ts
const { signingIn } = await signIn("password", { flow: "signUp", email, password });
if (!signingIn) showCodeInput(); // then:
await signIn("password", { flow: "email-verification", email, code, password });
```

Send the password again with the code. Anyone can sign an address up and get a code mailed to it, carrying the password they chose; asking for it again means only the person who chose the password can confirm it, so nobody else can pick the password the owner's confirmation sets. A wrong password leaves the code usable.

Confirmed emails are stored in `users.emailVerificationTime`, which also lets an OAuth sign-in with the same verified email join that user.

| | |
|---|---|
| Codes | 8 digits, valid for 15 minutes, work once; a new code replaces the previous one |
| Wrong codes | 10 per email per network per hour, then that email is blocked from that network for the rest of the hour |
| Wrong passwords | 10 per email per network per hour, then sign-in for that email is blocked from that network |
| Codes sent | 5 per email per hour, so nobody can flood an inbox |
| Unknown emails | a reset request answers `{ codeSent: true }` either way, so it doesn't reveal which emails have accounts |

Wrong passwords and wrong codes are counted per email *and* per network (the client IP; for IPv6, the /64), so guessing at someone's address from elsewhere can't lock them out. They're also capped at 100 an hour per email across every network, so many addresses don't buy unlimited guesses; a password reset clears that count. Everyone signing in through one proxy or office NAT shares that network's count; pass `--trust-proxy` behind a reverse proxy so real client IPs are used (and `--proxy-hops <n>` if more than one proxy appends to `X-Forwarded-For`).

Reset and verification codes are limited to 5 an hour per address and network, and 20 an hour per address overall (sign-in codes: [below](#email-code)). Over the limit the request still answers `{ codeSent: true }` but nothing is sent, and the code already sent stays valid: refusing would let anyone keep a chosen address from signing in or resetting by asking for codes for it.

### Use the user in functions

```ts
import { getAuthUserId } from "onebase/server";

export const myNotes = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx); // Id<"users"> | null
    if (!userId) return [];
    return await ctx.db.query("notes").withIndex("by_owner", (q) => q.eq("owner", userId)).collect();
  },
});
```

`ctx.auth.getUserIdentity()` works too. Its `subject` is the user's id, and it has `email`, `name` and `pictureUrl` from the user document.

Users are ordinary documents, so you can read them, add fields and show them in the dashboard. Deleting a user (`ctx.db.delete(userId)` or in the dashboard) also ends their sign-ins: sessions are removed and open connections closed, and the linked Apple, email and OAuth accounts, agent connections, and the sign-in codes and rate-limit counts that hold their email address are deleted too. To add your own fields, define `users` yourself instead of spreading `authTables`. Keep `name`, `email`, `image` and `emailVerificationTime`, and make new fields optional or fill them at sign-up with `password({ profile: (params) => ({ plan: "free" }) })`. Profile hooks get what the client sent, minus secrets (`password`, `newPassword`, `code`, `idToken`, `nonce`); treat the rest as user input, and don't copy fields like `role` from it. The server checks at startup that the users table accepts new users.

Don't let your own mutations change `email` or `emailVerificationTime`. An OAuth sign-in joins the user whose verified email matches, so a user who could set their email to someone else's would get that person's account. To let users change their email, use `ctx.auth.sendEmailChangeCode` and `ctx.auth.changeEmail` (below): the address changes only once a code sent to it comes back. (`profile` can't set `emailVerificationTime`.)

### Passwords and sessions from your functions

These calls on `ctx.auth` let your own code manage passwords, email addresses and sessions. onebase doesn't know about roles: each call does what it's asked for any user, so check who is calling first.

| | |
|---|---|
| `await ctx.auth.setPassword(userId, newPassword)` | actions only. Sets the user's password and ends their other sessions |
| `await ctx.auth.verifyPassword(userId, password)` | actions only. `true` or `false` |
| `await ctx.auth.endSessions(userId)` | mutations and actions. Signs the user out everywhere, at once |
| `await ctx.auth.sendEmailChangeCode(userId, newEmail)` | actions only. Emails a code to the new address |
| `await ctx.auth.changeEmail(userId, newEmail, code)` | actions only. With that code, moves the user's sign-in to the new address |

Hashing a password takes a moment and memory, which is why the first two are for actions; in a mutation they throw.

**Changing your own password** checks the current one first:

```ts
export const changePassword = action({
  args: { current: v.string(), next: v.string() },
  handler: async (ctx, { current, next }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new OneBaseError("Sign in first.");
    if (!(await ctx.auth.verifyPassword(userId, current))) throw new OneBaseError("That isn't your current password.");
    await ctx.auth.setPassword(userId, next);
  },
});
```

The session the password was changed from stays signed in. Every other session of that user ends, and so do their [MCP connections and API keys](./mcp.md#connected-agents-and-api-keys), as after a password reset. When someone else sets the password (an admin's reset, a scheduled job), all of the user's sessions end.

**An admin's reset** is the same call after your own check:

```ts
export const resetPassword = action({
  args: { userId: v.id("users"), temporary: v.string() },
  handler: async (ctx, { userId, temporary }) => {
    if (!(await ctx.runQuery(internal.members.isAdmin, {}))) throw new OneBaseError("Admins only.");
    await ctx.auth.setPassword(userId, temporary);
  },
});
```

`setPassword` applies `minLength` and clears the user's failed sign-in counts, so someone locked out by wrong guesses can sign in with the new password. A user who has no password yet (your code inserted them, or they sign in with Google) gets one for the address in `users.email`; it throws if they have no email or another user already signs in with it. It doesn't mark the email verified.

`verifyPassword` counts wrong answers per user: after 10 in an hour it throws "Too many wrong passwords. Try again in N minutes." instead of answering, so a stolen session can't be used to guess the password behind it. A right answer or a new password starts the count again. This count is separate from sign-in's.

**Changing your own email** takes two steps, so the address only changes once its inbox has answered. The code goes out through `sendCode` with `purpose: "email-change"`, from `password()`'s, or `emailCode()`'s when there's no password sign-in, so give that purpose its own wording:

```ts
export const askEmailChange = action({
  args: { password: v.string(), email: v.string() },
  handler: async (ctx, { password, email }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new OneBaseError("Sign in first.");
    // Whoever holds an open session shouldn't be able to take the account: ask for the password too.
    if (!(await ctx.auth.verifyPassword(userId, password))) throw new OneBaseError("That isn't your password.");
    await ctx.auth.sendEmailChangeCode(userId, email);
  },
});

export const confirmEmailChange = action({
  args: { email: v.string(), code: v.string() },
  handler: async (ctx, { email, code }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new OneBaseError("Sign in first.");
    await ctx.auth.changeEmail(userId, email, code);
  },
});
```

`changeEmail` moves the user's password and email-code sign-ins to the new address and sets `users.email` to it, verified. Their sessions stay signed in, and codes already sent to the old address (a reset, say) stop working. A user has one pending change: asking again cancels the earlier code. A code works only for the user and address it was sent for, and lasts 15 minutes; after 10 wrong codes in an hour the user has to wait. Sending is limited too.

`sendEmailChangeCode` doesn't say whether another account has the address, so it can't be used to find out who has an account. `changeEmail` does, with "Another account already signs in with ...", once the code shows the person reads that inbox. Tell the old address that the email changed, from your own action, if you want the owner to hear about a change they didn't make.

**Disabling an account** should also sign it out. In a mutation, `endSessions` commits with the mutation's other writes:

```ts
export const disable = mutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    // ...check the caller is an admin
    await ctx.db.patch(userId, { disabled: true });
    await ctx.auth.endSessions(userId); // open connections are signed out at once, on every server instance
  },
});
```

The user can still sign in again afterwards, so refuse disabled users in your functions too. (Deleting the user ends their sign-ins for good.)

These calls need built-in sign-in, and the two password calls need `password()` in `methods`. Components don't get them.

### Closing sign-up

```ts
password({ signUp: false })
```

The server then refuses `flow: "signUp"` with a 403 ("Sign-up is closed. Ask an administrator for an account."), whatever the page shows. Accounts come from your own code: insert the user with their `email` in a mutation, then call `ctx.auth.setPassword(userId, temporaryPassword)` in an action. Sign-in, password reset and other sign-in methods work as before; an OAuth or email-code method in `methods` still creates a user on first sign-in. `GET /api/auth/methods` reports `signUp: false` on the password method, so a sign-in page can hide its sign-up form.

### OAuth

1. Register an OAuth app with the provider. Its callback URL is `<your public URL>/api/auth/callback/<method>`, e.g. `https://api.example.com/api/auth/callback/github`.
2. Start the server with that public URL: `--url https://api.example.com` (or `$ONEBASE_URL`).
3. If your frontend runs on another origin, start the server with `--cors <that origin>`. Browsers only let the origins listed there (plus your own site and `localhost`) read a sign-in answer. It also makes the origin a place sign-in can return to, which `redirects` can do too:

```ts
export default {
  methods: [password(), github()],
  redirects: ["https://app.example.com"], // origins, or URL prefixes like "https://example.com/app/"
};
```

In dev mode, `localhost` is always allowed.

Built-in providers, each reading `AUTH_<NAME>_ID` and `AUTH_<NAME>_SECRET` unless you pass `{ clientId, clientSecret }`:

| Method | Notes |
| --- | --- |
| `github()` | Uses the verified primary email. |
| `google()` | |
| `microsoft({ tenant })` | `tenant` defaults to `AUTH_MICROSOFT_TENANT` or `"common"`; use your tenant id to allow only your organization. |
| `discord()` | |
| `facebook()` | |
| `twitter()` | X. It doesn't share the email. |
| `gitlab({ issuer })` | gitlab.com, or your own with `issuer` (or `AUTH_GITLAB_ISSUER`). |
| `linkedin()` | |
| `slack()` | Sign in with Slack. |
| `apple({ web })` | See [Sign in with Apple](#sign-in-with-apple). |

Microsoft and Facebook don't say whether an email is verified, so their sign-ins never join an existing user by email.

For any other provider, use `oidc()` if it publishes an OpenID Connect discovery document, or `oauth()`:

```ts
import { oauth, oidc } from "onebase/auth";

oidc({ id: "okta", issuer: "https://dev-123.okta.com", clientId, clientSecret }),
oauth({
  id: "strava",
  clientId,
  clientSecret,
  authorizationUrl: "https://www.strava.com/oauth/authorize",
  tokenUrl: "https://www.strava.com/oauth/token",
  scopes: ["read"],
  scopeSeparator: ",", // the default is a space
  pkce: false, // the default sends a PKCE challenge
  // tokenAuth: "basic", // send the client id and secret as HTTP Basic auth instead of in the body
  profile: async ({ access_token }) => {
    const me = await fetch("https://www.strava.com/api/v3/athlete", { headers: { Authorization: `Bearer ${access_token}` } }).then((r) => r.json());
    return { id: String(me.id), name: `${me.firstname} ${me.lastname}`, image: me.profile };
  },
}),
```

`clientSecret` can also be a function that returns the secret, for providers that want a freshly signed one. `profile` gets a second argument, `{ params }`, with whatever else the provider sent to the callback. The callback accepts both a GET and a form POST (`response_mode=form_post`), and token endpoints may answer in JSON or form encoding.

**Linking accounts:** an OAuth sign-in with a new account joins an existing user only when both the provider and that user have verified the email address. Otherwise it creates a new user. This stops someone from signing up with another person's email and later sharing their account. Each address has at most one verified user: confirming a password sign-up (with its emailed code) for an address another user already verified adds the password to that user instead of creating a second one, and a password reset doesn't mark a duplicate as verified.

### Sign in with Apple

For apps on iPhone, iPad and Mac, the Apple sign-in sheet gives the app an identity token. Send it to onebase and get a normal session back:

```ts
// onebase/auth.config.ts
import { apple } from "onebase/auth";

export default { methods: [apple({ clientId: "com.example.myapp" })] }; // or set AUTH_APPLE_ID
```

In the app, start the request with `nonce = sha256(rawNonce)` (hex), then send what Apple returned:

```ts
await client.signIn("apple", { idToken, nonce: rawNonce, name: "Sam Lee" });
```

or `POST /api/auth/signin` with `{ provider: "apple", params: { idToken, nonce, name } }`, which answers `{ token, userId }`. onebase checks Apple's signature (keys come from `https://appleid.apple.com/auth/keys`), the issuer, the expiry, that the token was issued for one of your `clientId`s, and that it matches the nonce. A token works once. No secret is needed.

- **Accounts:** the user is found by Apple's account id, so it still works if the email changes or is hidden. A first sign-in joins the existing user with the same verified email, if there is one (see Linking accounts below).
- **Name:** Apple gives the name to the app only on the first sign-in and never in the token, so send it as `name`. It is used only when the account is created.
- **New users:** `apple({ profile: (info) => ({ ... }) })` adds fields to a new user's document, like `password({ profile })`. `info` has `email`, `emailVerified`, `name` and the `params` the client sent. It can't set `email` or `emailVerificationTime`.
- **Sessions:** sessions last as long as for any other method, and `signOut` ends them. Apple's token itself expires in minutes, so it is only used for the sign-in.

**On the web**, `client.signIn("apple")` with no `idToken` redirects to Apple like any OAuth provider. Create a Services ID and a Sign in with Apple key (.p8) in your Apple developer account, register `<your public URL>/api/auth/callback/apple` as the return URL, and add `web`:

```ts
apple({
  clientId: "com.example.myapp", // the iPhone app's bundle id, if you have one
  web: { servicesId: "com.example.web", teamId: "ABCDE12345", keyId: "XYZ987WVU6", privateKey: process.env.APPLE_P8 },
}),
```

or set `AUTH_APPLE_SERVICES_ID`, `AUTH_APPLE_TEAM_ID`, `AUTH_APPLE_KEY_ID` and `AUTH_APPLE_PRIVATE_KEY` (the .p8 contents; `\n` written out is fine). onebase signs the client secret Apple wants with that key, and reads the name Apple sends on the first sign-in. Apple only accepts https return URLs on a real domain, so test it on a deployed server. The app and the website sign in to the same account.

### Email code

Sign in with a code emailed to the address, no password. The first sign-in creates the account:

```ts
import { emailCode } from "onebase/auth";

export default {
  methods: [
    emailCode({
      codeLength: 6, // 8 by default
      sendCode: async ({ email, code }, ctx) => { await ctx.runAction(internal.mail.sendCode, { email, code }); },
    }),
  ],
};
```

```ts
await client.signIn("email", { flow: "start", email });                    // emails the code
await client.signIn("email", { flow: "verify", email, code, name: "Sam" }); // signs in
```

Codes last 15 minutes and work once. Each request gets its own code and a `challenge`, and the code only works together with it, so a stranger asking for codes for an address or guessing at it can't use up the owner's. The browser client keeps the challenge and sends it back by itself; keep the client (don't reload the page) between the two calls. Other clients [send it themselves](#http-api).

A code stops working after 5 wrong guesses, and a network after 10 an hour for one address. At most 5 codes an hour are sent per address and network, and 20 per address overall, not counting networks that signed in to it with a code in the last 90 days; past that the request is refused with a 429. A client that sends no `challenge` gets the newest code for the address, and shares its limit on wrong guesses (30 an hour with 6 digits, 100 with 8). The address counts as verified, so it signs into an existing account with the same verified email. Like `apple()`, it takes `profile` for the new user's fields.

### Device sign-in

A TV, a CLI or anything else without a good way to type a password can sign in through another device where the user is already signed in (RFC 8628). The device shows a short code such as `WDJB-MJHT`, and the user approves it on a page in your app. Turn it on with that page's address:

```ts
// onebase/auth.config.ts
export default {
  methods: [password()],
  deviceUrl: "/device", // opened as /device?code=WDJB-MJHT
};
```

On the device:

```ts
const client = new OnebaseClient("https://api.example.com");
await client.signInWithDevice({
  name: "Living room TV",
  onCode: ({ userCode, verificationUriComplete }) => console.log(`Go to ${verificationUriComplete} and check the code is ${userCode}`),
});
// Signed in: the client has a normal session, like after signIn().
```

On the approval page, as the signed-in user:

```js
const code = new URL(location.href).searchParams.get("code"); // or a field the user types it into
const request = await client.device.request(code); // { kind: "session" | "mcp", name, scopes }
await client.device.approve({ code, approve: true });
```

- **Codes:** a user code is 8 letters from 19 consonants, with nothing that looks alike, and it ignores case, spaces and dashes. It lasts 10 minutes and works once.
- **Wrong entries:** each user gets 10 wrong codes an hour before the lookup is locked.
- **Polling:** the device polls every 5 seconds. Polling sooner returns `slow_down` and adds 5 seconds to the wait.
- **What to show:** make the user check that the code on the page matches the one on their device, and show the `name` as a claim, not a fact. The most likely attack is someone sending a user their own code to approve.
- **Built-in accounts only:** approving a device needs a built-in account, because the device gets a built-in session. MCP agents (`kind: "mcp"`) can be approved by any signed-in user.
- **MCP:** the same page approves AI agents that pair this way. See [MCP](./mcp.md#agents-without-a-browser).

| Endpoint | |
|---|---|
| `POST /api/auth/device/start` `{ name? }` | `{ deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }` |
| `POST /api/auth/device/poll` `{ deviceCode }` | `{ status: "pending" \| "slow_down" \| "denied" \| "expired" }`, then `{ status: "approved", token, userId }` |
| `GET /api/auth/device/request?code=` (signed in) | what's asking |
| `POST /api/auth/device/approve` `{ code, approve, scopes? }` (signed in) | `{ ok: true }` |

### Sessions and security

- **Sessions** last 30 days from their last use (`sessionDays` in `auth.config.ts`). Signing out ends the session at once, including for open WebSocket connections on every server instance. Open connections also re-check their identity about once a minute, so a session that expires (or whose user is deleted) signs its connection out without waiting for a reconnect. `POST /api/auth/signout` with `{ "everywhere": true }` ends all of a user's sessions, and their [MCP connections and API keys](./mcp.md#connected-agents-and-api-keys). So does a password reset, and [`ctx.auth.endSessions(userId)`](#passwords-and-sessions-from-your-functions) from your own functions.
- **Passwords** are hashed with argon2id and must be at least 8 characters (`password({ minLength })`). After 10 failed attempts for an email from one network in an hour, sign-in for that email is blocked from that network for the rest of the hour; after 100 from all networks together, it's blocked everywhere until the hour is up or the password is reset. `--rate-limit` also applies to sign-in requests.
- **Tokens and codes** are stored only as SHA-256 hashes. OAuth uses PKCE, and the one-time code the provider's redirect brings back only works with a verifier kept by the browser that started the sign-in.
- **Stored separately:** password hashes, OAuth links, sessions and email codes are in system tables that functions and the dashboard can't read.

### HTTP API

For clients other than the JS one:

| Endpoint | |
|---|---|
| `POST /api/auth/signin` `{ provider: "password", params: { flow, email, password } }` | `{ token, userId }`, or `{ codeSent: true }` when a code was emailed |
| `POST /api/auth/signin` `{ provider: "password", params: { flow: "reset", email } }` | `{ codeSent: true }`; then `flow: "reset-verification"` with `email, code, newPassword` |
| `POST /api/auth/signin` `{ provider: "email", params: { flow: "start", email } }` | `{ codeSent: true, challenge }`; then `flow: "verify"` with `email, code, challenge` |
| `POST /api/auth/signin` `{ provider: "github", redirectTo, challenge }` | `{ redirect }`: send the browser there. `challenge` is the SHA-256 (base64url) of a random verifier you keep |
| `POST /api/auth/signin` `{ code, verifier }` | `{ token, userId }`, for the `onebase_code` the browser comes back with |
| `POST /api/auth/signout` with `Authorization: Bearer <token>` | `{ ok: true }` |
| `GET /api/auth/methods` | the enabled methods, for building a sign-in page |

Then send `Authorization: Bearer <token>` with requests, or `{ type: "auth", token }` over the WebSocket.

## External providers

Create `onebase/auth.config.ts`. The provider format is the same as Convex:

```ts
export default {
  providers: [
    // Clerk, Auth0, WorkOS, Google… any OIDC issuer
    { domain: "https://your-app.clerk.accounts.dev", applicationID: "onebase" },

    // An issuer without OIDC discovery: point at its JWKS
    { type: "customJwt", issuer: "https://auth.example.com", jwks: "https://auth.example.com/.well-known/jwks.json", algorithm: "RS256" },
  ],
};
```

- **Expiry:** tokens must have an `exp` claim. A token without one is refused, since it would work forever if it leaked.
- **`domain`** is the token's issuer (`iss`). Keys are fetched from `<domain>/.well-known/openid-configuration`, cached, and refetched when the provider rotates them.
- **`applicationID`**, if set, must appear in the token's audience (`aud`). In Clerk, create a JWT template with that name. In Auth0, set it as the API audience.
- **Algorithms:** RS256/384/512, PS256, ES256/384 and EdDSA are supported, all verified with WebCrypto.

### Send the token

```ts
client.setAuth(async () => await clerk.session?.getToken({ template: "onebase" }));
```

Queries, mutations and subscriptions started while the token is being fetched wait for it, so they never run as a signed-out user by accident.

The function is called again on every reconnect, and when the token's `exp` comes, so short-lived tokens are fine: return the provider's current one each time. The user stays signed in meanwhile, also if the token ran out while the device slept. They're signed out when the function returns `null`, throws or gives the token that ran out (after an error or the same token it's asked again, less and less often), or when the server refuses the new one too.

Over HTTP, send `Authorization: Bearer <token>`.

### Use the identity

```ts
export const me = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null; // not signed in
    return await ctx.db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
      .unique();
  },
});
```

The identity has:
- `subject`: the user id at the provider.
- `issuer`.
- `tokenIdentifier`: `issuer|subject`, unique across providers.
- The standard claims, in camelCase: `email`, `name`, `givenName`, `pictureUrl`, `emailVerified`, …
- Any custom claims, unchanged.

Tokens are checked for expiry (with 60 seconds of leeway) and audience. When a token is rejected, the reason is clear, e.g. *"Auth token expired at …"* or *"audience … doesn't include applicationID"*.

## Custom tokens

For API keys, tokens from your own system, or anything else, add an `authenticate` function. It's used for every token that isn't a built-in session or from a configured provider. Its `ctx.db` reads the database:

```ts
export default {
  methods: [password()],
  authenticate: async (token, ctx) => {
    const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex"); // store keys hashed
    const key = await ctx.db.query("apiKeys").withIndex("by_hash", (q) => q.eq("hash", hash)).unique();
    return key ? { subject: key.owner, tokenIdentifier: `apikey|${key._id}` } : null;
  },
};
```

Return `null` to treat the caller as signed out. Each `ctx.db` read runs on its own snapshot, so nothing is held open while `authenticate` waits on other work.

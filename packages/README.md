# Component packages

Optional, install-what-you-need components for [OneBase](../README.md). Each is its own npm package, so apps install and mount only what they use. They follow the [component model](../docs/components-authoring.md): own tables, typed configuration, crons, HTTP routes, and client access without codegen.

| Package | What it does |
| --- | --- |
| [`@onebase/teams`](./teams) | Teams with opt-in roles (`owner/admin/member` by default) |
| [`@onebase/app-store`](./app-store) | Apple App Store: JWS verification, Server Notifications V2 webhook, StoreKit 2 transaction sync, subscription state |
| [`@onebase/streampay`](./streampay) | StreamPay (Saudi payments): checkout links, signed webhooks, payment and subscription state, refunds |
| [`@onebase/entitlements`](./entitlements) | Plans, limits, and usage; can be driven by app-store events |
| [`@onebase/push`](./push) | Push notifications: APNs and FCM, device registry, dead-token cleanup |
| [`@onebase/email`](./email) | Email transports (Resend, Postmark, SendGrid, SNDR, SMTP) and an onebase auth `sendCode` helper |
| [`@onebase/email-tracking`](./email-tracking) | Provider-neutral delivery tracking: Resend, SNDR, SendGrid and Postmark webhooks, per-email status, suppression list |
| [`@onebase/notifications`](./notifications) | In-app notification feed with live queries and an optional email channel |
| [`@onebase/static-hosting`](./static-hosting) | Host a built frontend (SPA or static site) from onebase: atomic deploys, upload-only-what-changed, rollback, cache headers and ETags, and an `onebase-static` deploy CLI |

Each package's README covers setup, usage and its functions. The docs site shows the same pages under [Component packages](https://abdullah-bl.github.io/onebase/docs/components.html), in the order of this table.

## Development

The packages are Bun workspaces of this repository, and `onebase` resolves to the source in `src/`. From the repository root, `bun install`, `bun run typecheck` and `bun test` cover them along with onebase itself. To run one package's tests: `bun test packages/teams`.

They ship their TypeScript source, with no build step, as onebase does. They aren't part of the `onebase` npm package or its binary.

## Adding a package

1. Create `packages/<name>/package.json` with `exports: { ".": "./src/index.ts" }`, `files: ["src"]`, and `onebase` in `peerDependencies`. Another package it needs, such as `@onebase/email`, is a peer dependency too: a `workspace:` range can't be installed from a checkout.
2. Model `src/index.ts` on a package here: `defineSchema` for the component's tables, `componentServer<DataModelFromSchema<typeof schema>, Config>()` for the function builders, `defineComponent`, then a mount function that uses `splitMountOptions`.
3. Put tests in `test/` and mount the component with `openRuntime`, `call` and `callMutation` from `../../../tests/components-harness`, which runs a real onebase runtime on SQLite.
4. Add it to the table above and to the one in [docs/components.md](../docs/components.md).

## Publishing

Each package has its own version and is published on its own, with `bun publish` in its directory.

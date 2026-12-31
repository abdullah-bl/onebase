---
title: Client protocol
description: The /api/sync WebSocket and HTTP API contract that every onebase client implements.
---

# Client protocol

One documented wire contract, one SDK per platform. The JS client (`onebase/browser`) and the
[Swift client](https://github.com/abdullah-bl/onebase-swift) both speak it; this page is everything a new
client needs — an Android one, say — to work with any onebase server.

## WebSocket: `/api/sync`

One WebSocket per client carries the auth token, live query subscriptions and function calls.
Message boundaries are frames; each message is one JSON object. Send the auth message before
anything else on every (re)connect: the server runs subscriptions under the identity in effect
when they (re)start.

The server closes idle connections after 120 seconds, so a client pings (WebSocket ping frames
are fine; the server answers them) at least once a minute, reconnects with backoff, and
re-sends its auth token, subscriptions and queued calls in that order.

A client that can't send ping frames, like a browser, can find out whether an open connection
still works with `{ "type": "sub", "id": 0, "path": "" }`: every server answers it with an error
for `id` 0. The answer comes after anything already on its way, which can take a while on a slow network.

A client that reads more slowly than its live queries change doesn't get every result in between:
while messages to it are waiting to be sent, the server keeps only the newest result of each query
and sends it once the client has caught up. When connections hold much of the server's memory (see
[Small servers](./deployment.md#small-servers)), that includes a client that hasn't read the last
results yet. The server finds out with a WebSocket ping, whose payload the pong must repeat;
WebSocket libraries do that by themselves. Results never go backwards, and an answer to a call
never arrives before the updates that came ahead of it.

It closes the connection of a client that stops reading in three cases: more than 16 MB is waiting
to be sent, the client is silent for 120 seconds, or the server is
[short of memory](./deployment.md#small-servers). Then it may also answer a new connection with
`503` and `Retry-After`. Reconnecting as above brings everything up to date.

### Client → server

```json
{ "type": "auth", "token": "ob_s_…" }
```

The session token (or any token your `auth.config.ts` accepts), or `null` to be anonymous. Send
once per connection, before subscriptions and calls.

```json
{ "type": "sub", "id": 1, "path": "notes:list", "args": {} }
```

Subscribe to a query. `id` is a number the client picks; every update for this subscription
carries it. Re-sending with the same `id` replaces the subscription. `path` is
`"<file>:<export>"` of a public query; `args` is the function's arguments object. Two more fields,
`delta` and `have`, are optional: see [Deltas](#deltas-optional).

```json
{ "type": "unsub", "id": 1 }
```

```json
{ "type": "call", "requestId": 7, "kind": "mutation", "path": "notes:add", "args": { "text": "Hi" } }
```

`kind` is `"query"`, `"mutation"` or `"action"`. `requestId` is a number the client picks; the
answer carries it back.

### Server → client

```json
{ "type": "auth", "ok": true, "identity": { "subject": "m17…", "email": "…" } }
```

`identity` is `null` when anonymous. On failure: `{ "type": "auth", "ok": false, "error": "…" }`
with `ended: true` when the token is gone for good (signed out, expired, deleted) — forget it
and show signed-out state. Any other failure may be transient: keep the token and retry on the
next reconnect.

```json
{ "type": "update", "id": 1, "ok": true, "value": [ … ] }
```

A subscription's new result. Errors: `{ "type": "update", "id": 1, "ok": false, "error": "…",
"data": … }` — keep the subscription; it recovers when the problem is fixed (a deploy adds the
missing function, the data matches the schema again).

```json
{ "type": "result", "requestId": 7, "ok": true, "value": "m57…" }
```

The answer to a call. Errors carry `error` (and optional `data`) instead of `value`.

```json
{ "type": "transition", "updates": [ …updates… ], "results": [ …results… ] }
```

A mutation's result and the query updates that include its writes, in one message. Apply the
updates and the result together: that's what lets a client drop an optimistic update at exactly
the moment the real data arrives, with no flicker.

### Deltas (optional)

A client that says nothing about deltas gets every result whole, as above, and needs nothing from
this section. One that can put a result together from the last one asks for it in each `sub`:

```json
{ "type": "sub", "id": 1, "path": "notes:list", "args": {}, "delta": true, "have": "Gz3…" }
```

`have` is optional: the `tag` of the result this client still holds for that query, from before the
connection dropped. An update is then one of these, for `update` messages and those in a
`transition` alike:

```json
{ "type": "update", "id": 1, "ok": true, "tag": "Gz3…", "value": [ … ] }
```

The whole result, and the tag that names it. Without a `tag` (a small result, or a server that
doesn't send deltas) there is nothing to remember. After an error there isn't either.

```json
{ "type": "update", "id": 1, "ok": true, "same": "Gz3…" }
```

The result is the one with this tag, which the client has.

```json
{ "type": "update", "id": 1, "ok": true, "from": "Gz3…", "tag": "p0Q…", "check": 2870177450, "delta": [0, 812, "\"text\":\"Hi\"", 830, 15210] }
```

The new result is the JSON text of the result `from`, edited: going through `delta`, two numbers
stand for the characters of the old text from the first up to (not including) the second, and a
string for itself. Joined together and parsed, that's the new result. Keep its text, under `tag`.

- **The text is the `value` exactly as the server wrote it:** cut it out of the message (it is the
  last field), or keep whatever your JSON writer makes of it only if that is the same text as
  JavaScript's `JSON.stringify`. Characters are UTF-16 code units, as in JavaScript.
- **Never apply a delta to anything but the result `from` names.** If the client doesn't have it, or
  `check` doesn't match, keep showing the last result and send the `sub` again without `delta` and
  `have`: the server answers with everything. It should never happen, so do it for every live
  query, and don't ask for deltas again: onebase's own client doesn't until the page is reloaded.
- **`check`** is 32 bits, unsigned: start with the text's length, and for every character code `c` do
  `h = (h XOR c) * 16777619`, modulo 2^32.
- **Tags are opaque.** Equal tags mean equal results, on every server and after a restart, whoever
  is signed in.

Deltas are for small changes in large results. The server sends one only when the result has at
least 4,096 characters and the message is at most a tenth of it, and never one that starts from a
result sent before the connection's identity changed. Every other result goes whole, and one under
4,096 characters has no `tag`. `ONEBASE_LIVE_DELTAS=off` on the
server sends whole results to every client.

### Semantics a client should keep

- **Identical subscriptions share results.** Two subscriptions to the same (function, args,
  user) get the same values; the server already runs the query once per unique subscription.
- **Calls are at-most-once per send.** If the connection drops before an answer, the call may
  or may not have run; report it, never re-send it silently. Offline queues (below) persist a
  mutation *until it is first sent*, then follow this same rule.
- **Errors from `OneBaseError` are user-facing;** anything else the server may replace with
  `Server Error` outside dev mode.
- **Ordering:** messages are processed in order; a client that sends `auth` → `sub`s → queued
  calls on reconnect sees them applied in that order. That holds while a token is still being
  checked: later messages wait for it, and each auth message gets one answer, in order.

## HTTP

| Endpoint | |
|---|---|
| `POST /api/query`, `/api/mutation`, `/api/action`, `/api/run` | `{ path, args }` → `{ status: "success", value }` or `{ status: "error", errorMessage, errorData }` |
| `GET /api/health` | `{ ok, functions, subscriptions, deployment }`, and `warning` while the disk is too full to store anything new |
| `POST /api/auth/signin`, `/api/auth/signout` | built-in auth: see [Auth](./auth.md#http-api) |
| `GET /api/storage/<id>` | file downloads |

`Authorization: Bearer <token>` authenticates any request except `POST /api/first`. `429` responses carry a
`Retry-After` header — the server's `--rate-limit`.

### First results while connecting (optional)

A page has an HTTP connection to the server before its WebSocket is open, so its first results can
come over that one, a round trip or two earlier:

```
POST /api/first
{ "token": "ob_s_..." | null, "subs": [{ "id": 1, "path": "messages:list", "args": {} }] }
```

The answer is `application/x-ndjson`: the messages the WebSocket would send, one per line, each as
soon as it's ready. First `auth`, then an `update` per query. A token that isn't accepted gets
`{ "type": "auth", "ok": false }` and nothing else. A query that fails has no line.

- At most 100 queries and 64 KB, with a `Content-Length`. The token is in the body and any
  `Content-Type` will do, so browsers send no preflight request.
- Subscribe on the WebSocket as always. To never replace a result by an older one, subscribe to a
  query only after its line has arrived, or ignore the line. A result with a `tag` can be named in
  `have`.
- What the WebSocket says about the token and about errors decides.
- Ask only a server that has said it answers: its `auth` message on the WebSocket has `"first": true`.
  Remember that for the next page. To learn it while signed out, send `auth` with a `null` token.
- With `--rate-limit`, a query counts once, here and on the WebSocket together, if the same address
  subscribes to it as the same user within 15 seconds. Queries whose results can't be reused
  (they read the clock, or the database is Postgres) have no line then, so that they don't run twice.
- The server may refuse at any time, with `429` over the limit and `503` when it's busy: at most 20
  of these at once for one address, 200 in all, and 10 seconds for each. Go on with the WebSocket.

## Offline support (a client convention, not a protocol feature)

The clients implement offline the same way, so apps behave alike on every platform:

1. **Query cache.** Keep the newest N results for subscribed (path, args) pairs, keyed by
   function path and arguments. On a cold start, show the cached result immediately (it's
   stale), then the live value when it arrives. With auth configured, hold a cached result
   back until the server confirms the same user is asking, and clear the cache when the user
   changes: cached data belongs to one user.
2. **Mutation outbox.** Persist mutations made while disconnected, and send them in the order
   they were made once the connection returns — across restarts. An entry is removed when the
   server answers. One lost mid-send is dropped with a warning, never silently re-sent.
3. **Optimistic updates** stay in memory: they cover what happens while the app is running.

An Android client that follows this page will match the JS and Swift clients feature for
feature.

---
title: Dashboard
description: Browse and edit data, run functions, and watch logs, jobs and files at /_admin.
---

# Dashboard

Every onebase server includes a dashboard at **`/_admin`**. It's built into the binary (about 240 KB, its IBM Plex fonts included), updates live, and comes in black and in white. Press **⌘K** (Ctrl+K) anywhere to jump to a page, table or function.

| Page | What you can do |
|---|---|
| **Overview** | What needs attention (failed jobs and crons, failing or slow functions (slow means above the function's [`expectedMs`](./functions.md#time-limits) if it declares one), overdue jobs, tables outside the schema), calls and p95 latency over the last minute, 15 minutes or hour, per-function health, what runs next, table sizes, and the setup, with a rollback button when a deployment is live. Also says when a [newer onebase](#update-notice) is out |
| **Data** | Browse any table, [search it](#finding-data), sort by any field, choose which columns show, add and edit documents or [just one value](#editing-data), delete or export a selection |
| **Schema** | Every table as a card with its fields, types and indexes, and an arrow from each `v.id()` field to the table it points to. Your tables come first, then one area per [component](./components.md), with a dashed line to each app table it follows. Click a field that holds an object to see its fields. Drag to pan, ⌘/Ctrl+scroll or pinch to zoom, or use the minimap; with the diagram focused, the arrow keys pan, `+` and `-` zoom, `F` fits everything and `0` is actual size. Point at a table to follow its links, or click it to keep them highlighted (dotted lines are optional fields). Drag a table by its header to move it: positions are kept in your browser until **Reset layout**. Search for a table or field (Enter goes to it), hide components, or link to one table with `/_admin#/schema/<table>` |
| **Components** | Each mounted [component](./components.md): what it is and how it's mounted, its tables and document counts, its functions and who can call each (only the component, your app, or browsers too), the app tables it follows and whether it has caught up, its cron jobs and HTTP routes, and the configuration it was mounted with |
| **Functions** | Run any function, internal ones included, with JSON arguments (prefilled from its validator), optionally as a signed-in user. Also shows its numbers for the last hour and its latest calls |
| **Logs** | The last 1,000 calls, live: duration, source, errors and each call's `console.log` output. Filter by function, type, source or text |
| **Scheduler** | Pending, failed and finished jobs (run now, cancel, retry) and every cron with its next and last run (run now). Each asks first |
| **Files** | Uploaded files with previews; upload, copy an id, delete |
| **Environment** | Your app's environment variables: add, edit, remove or paste a `.env` file, applied without a redeploy (see [Environment variables on a running server](./deployment.md#environment-variables-on-a-running-server)). Values are hidden until you show them |

## Signing in

The dashboard is protected by an **admin key**:

- **Generated key:** on first start, onebase generates one and saves it to `<data>/admin.key`, readable only by its owner.
- **Your own key:** set `ONEBASE_ADMIN_KEY` instead, at least 16 characters (`openssl rand -base64 24` makes a good one). Do this when you run several instances, so they all accept the same key.
- **In the browser:** the dashboard keeps the key for as long as its tab is open, so a new tab asks for it again.
- **Wrong keys:** after 10 wrong keys in a minute from one address, that address has to wait. The right key always works.
- **In dev:** `onebase dev` prints a link that signs you in directly. The key is in the URL's `#` fragment, which browsers never send to the server.

```
  dashboard  http://localhost:8090/_admin#key=…
```

In production the startup output says where the key is:

```
  dashboard  http://localhost:8090/_admin (admin key: onebase_data/admin.key)
```

The browser keeps the key in the tab's session storage until you sign out (the button at the bottom of the sidebar) or close the tab; a new tab asks for it again. It is never put in local storage, because the dashboard shares its origin with your app, and a script injected into any app page could read it from there. Every API call is checked against it with a constant-time comparison.

Everything under `/_admin` is sent with a strict `Content-Security-Policy` (only the dashboard's own script, `frame-ancestors 'none'`), `X-Frame-Options: DENY` and `Cross-Origin-Opener-Policy: same-origin`, so an app page can't frame the dashboard or open it and script it. For a stronger boundary, keep the dashboard off the app's origin: block `/_admin` at your proxy for the public hostname and reach it on a separate one (or an SSH tunnel), or run with `--no-dashboard` and deploy from CI.

## Finding data

The box above a table takes:
- **Text:** finds documents with that text in any value, whatever the case. Pick a field beside the box to look only there.
- **An id:** a document's whole `_id` finds that document.
- **A filter:** JSON like `{"author": "ali", "done": false}` finds exact matches.

Click a column's name to sort by it, and again to turn the order around. **Columns** chooses which fields show; a table with more than 12 starts with the rest hidden, and the button says how many. The choice lasts as long as the browser tab.

Text search reads the documents one by one, up to 5,000 at a time: past that, **Search further** goes on from there. Sorting by a field sorts the whole table for each page. For either on a large table in your app, use an index or a [search index](./search.md).

A page follows the table as it changes, up to twice a second. One that is slow to read, like a sort of a million documents, refreshes less often, so that an open dashboard takes a tenth of the server's time at most; the line under the table says how often. What you do yourself (sorting, filtering, paging, editing) shows at once, and a tab in the background doesn't refresh at all. On SQLite, sorting or filtering a table with 20,000 documents or more runs on a [query worker](./functions.md#live-queries-on-worker-threads), if there is one, so the app doesn't wait for it.

## Editing data

Click a row to open the document, or move to it with the arrow keys and press Enter. Closing it with unsaved changes asks first.

Edits go through the same path as a mutation:
- **Validation:** they're checked against `schema.ts`, with the same error messages.
- **Transactions:** each edit runs in a transaction.
- **Live queries:** subscribed clients see the change immediately.

**Saving replaces the whole document.** The editor shows the document without `_id` and `_creationTime`.

**Editing one value:** point at a string, number, boolean, id or choice (a union of literals) in the grid and click its pencil to change it in place. Enter or clicking elsewhere saves, Escape cancels. It saves as a patch of that one field, checked against the schema like any other edit. Objects and arrays are edited in the document editor.

Tables that have documents but are no longer in `schema.ts` still show up, marked "not in schema", so you can inspect old data. **Delete all** empties such a table.

[Components](./components.md)' tables are listed under each component's name, and are checked against the component's schema when you edit them. Their functions show up under `components/<name>` on the Functions page, where you can run them.

## Running functions

**Functions** lists every query, mutation and action. The arguments box starts with an example built from the function's `args` validator.

- **As a user:** tick "Run as a signed-in user" and edit the identity. `ctx.auth.getUserIdentity()` will return it.
- **Side effects are real:** mutations and actions really run, so writes, scheduled jobs and outside calls all happen.

## Logs

The runtime records every call: from clients, HTTP, subscription re-runs, the scheduler, crons and the dashboard. For each one it keeps the duration, the result or error, and any `console.*` output from inside the function, even when calls overlap. Records are kept in memory (the last 1,000), so they cost nothing on disk and reset on restart.

A failed call that isn't a fault is marked and shown without red: **refused** when your function threw an [`OneBaseError`](./functions.md#errors), **bad arguments** when a client sent arguments that don't fit the function's validator.

Calls still go to the server's stdout as usual, so your log collector keeps working.

## Metrics

The Overview's numbers come from fixed-size counters, not from the 1,000 records, so they stay accurate on a busy server. They cover the last hour, live in memory, reset on restart, and are per instance.

- **Latency:** percentiles are read from a histogram, so they're accurate to within about 20%. Cached query answers count as calls but not toward latency; the **Cached** column shows their share.
- **Errors:** the error rate counts every failed call. **Needs attention** and the sidebar's count leave out the ones that aren't faults: refused calls, bad arguments from a client, and anything run from the dashboard. A function that gets bad arguments five times or more in the hour is listed as a note, since an out-of-date client is the usual reason. Bad arguments your own functions pass to each other do count.
- **Function rows:** they roll over in 10-minute steps, so "last hour" means the last 50 to 60 minutes.

## Retrying jobs

**Retry** puts a failed job back in the queue, due now. Mutations that failed were rolled back, so running them again is safe. An action may have done part of its work before it failed, and that part happens again.

**Run now** on a cron runs its function once with its arguments. The schedule doesn't change, and neither does the "last run" shown for it.

## Update notice

When a newer onebase release is out, the Overview says so, with a link to its release notes and the commands that upgrade the server: back up, `onebase upgrade`, restart (in Docker: pull the new image and recreate the container). The dashboard never installs anything itself. The server running the binary asks GitHub about once a day; the request carries nothing but a generic `User-Agent: onebase-cli`, and `ONEBASE_UPDATE_CHECK=off` (or `--no-update-check`) turns it off. See [Upgrading onebase](./deployment.md#upgrading-onebase).

## Turning it off

```bash
onebase serve --no-dashboard
```

You can also set `ONEBASE_DASHBOARD=off`. `/_admin` then returns 404.

## Security notes

- **Admin key:** treat it like a database password. Anyone with it can read and change all data and environment variables, and push code with [`onebase deploy`](./deployment.md#onebase-deploy).
- **Exposure:** the dashboard is served on the same port as your API. If you don't want it reachable from the internet, block `/_admin` at your reverse proxy, or run with `--no-dashboard` and keep a separate internal instance with the dashboard on.
- **Its own origin:** with `--admin-host admin.example.com` the dashboard and admin API answer only on that host name. Your app's pages are then a different origin, so a script injected into them can't read the key the dashboard holds. `onebase deploy` has to use that host too.
- **Rotating the key:** delete `admin.key` and restart, or change `ONEBASE_ADMIN_KEY`.

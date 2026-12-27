# Moving onebase to Blood

Steps 1 to 5 work: a real onebase app runs on [the new server](README.md). What each left open comes before step 6.

1. **Run users' TypeScript.** Done, in QuickJS. onebase's own code runs in there. [What it costs](README.md#what-running-typescript-costs): every kind of mutation is [2.1 to 3.2 times as fast](README.md#how-writes-got-faster) as in onebase on one core and 2.9 to 3.7 times on two. Reading one document is [2.1 times as fast](README.md#how-reads-got-faster) on one core and on two, and finding ten by an index 3.4 and 4 times.
   - Calls that use accounts, the scheduler, files' URLs, the clock or other functions are [2.0 to 4.5 times as fast](README.md#how-the-rest-of-ctx-got-faster) on one core and 2.1 to 5.5 times on two, with SQLite.
   - On Postgres, small reads and signed-in calls are [2.3 to 8.5 times as fast](README.md#small-reads) on one core and 3.1 to 9.8 times on two.
   - *Open:* on Postgres, a query that asks for so much that it runs out of time is told that the database didn't answer. onebase names the time limit.
   - *Open:* `js/fast.ts`, `js/acts.ts`, `js/remote.ts`, `engines/call.c` and `hot.blood` repeat about 110 functions and constants of onebase. In the real next version, onebase's own code should take the short way, so that there's one of each.
   - *Open:* `engines/quickjs.patch` needs QuickJS's own test suite (test262) run on it, and `engines/sqlite.patch` SQLite's, or their parts offered to the projects.
   - Actions and HTTP routes are [2.2 to 4.2 times as fast](README.md#how-actions-and-routes-got-faster) as in onebase on two cores and 1.9 to 3.2 times on one.
   - *Open:* functions that compute a lot are six to seven times slower. An app like that is better off with today's onebase.
2. **Contain them.** Done: limits on time and memory for each call, and threads, so a stuck or greedy function doesn't stop the server.
   - An endless mutation [doesn't hold up other writes](README.md#mutations-that-take-long) any more. Nor does [an endless action or HTTP route](README.md#actions-that-take-long).
3. **Do the rest of what onebase's engine does.** Done: scheduler, accounts, components, HTTP routes, variables, `fetch`, timers, checking documents when the schema changes, and `onebase deploy`. Comparisons with onebase decided when each was done, not its own test suite, which starts onebase from inside Bun.
   - The dashboard's logs and counts have queries too.
4. **Fix what the draft did badly.** Done: vector search on its own thread, its index loaded in the background and changed in place, and work turned away when memory runs low.
   - 80,000 and 120,000 busy connections on 512 MB [no longer end the server](limits/README.md#more-busy-connections-than-fit). It answers those there's room for and tells the others to try again.
   - Many large answers at once [don't end it any more](README.md#large-answers), however slowly they're read. Those there's no room for wait, and small requests go on.
   - Of 120,000 live subscribers on 512 MB, it now takes in 84,000 and keeps them. It used to take in too many, and [lost them all](limits/README.md#120000-live-subscribers).
   - Searching hardly slows down writes any more: in the first engine they go before actions.
   - Requests can come [in chunks](compare/http.ts), without a `Content-Length`, and over IPv6.
   - `ONEBASE_MAX_READS`, `ONEBASE_MAX_WRITES`, `ONEBASE_MAX_WRITE_MB` and `ONEBASE_MAX_DOCUMENT_MB` work as in onebase. Errors told people to raise them before, but nothing read them.
5. **Storage.** Done: files in S3-compatible storage, and Postgres. MySQL and libSQL stay with the current version.
   - Reads from Postgres use every core. When they're all different they're [about three times as fast](README.md#postgres) as in onebase on two cores and twice on one.
   - Encrypted connections to Postgres [don't need `libpq`](README.md#which-client-is-used) any more: OpenSSL is under the client in Blood.
   - *Open:* `libpq` is still there for certificates of one's own, several hosts and `PG*` variables, so there are two clients to look after.
   - Files [pass through in pieces](README.md#files), however large they are, and so do large bodies for an app's own HTTP routes.
6. **Move over.** SQLite files already work in both directions, so an app can switch, and switch back.

Pin Blood to one version and upgrade on purpose: it calls itself early pre-alpha and changes without staying compatible. Its cryptography is unaudited, so HTTPS is left to a proxy in front, and passwords and signatures to libraries people trust.

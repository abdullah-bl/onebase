# Moving onebase to Blood

Steps 1 to 5 work: a real onebase app runs on [the new server](README.md). What each left open comes before step 6.

1. **Run users' TypeScript.** Done, in QuickJS. onebase's own code runs in there. [What it costs](README.md#what-running-typescript-costs): every kind of mutation is [2.1 to 3.2 times as fast](README.md#how-writes-got-faster) as in onebase on one core and 2.9 to 3.7 times on two. Reading one document is [2.1 times as fast](README.md#how-reads-got-faster) on one core and on two, and finding ten by an index 3.4 and 4 times.
   - Calls that use accounts, the scheduler, files' URLs, the clock or other functions are [2.0 to 4.5 times as fast](README.md#how-the-rest-of-ctx-got-faster) on one core and 2.1 to 5.5 times on two, with SQLite.
   - [Writes on Postgres](README.md#writes-that-wait-together) are 1.4 to 2 times as many as in onebase 0.4.2 with 120 clients. One client on its own waits about 0.25 ms longer than with onebase. It was 0.37 until [an engine could talk to the database itself](README.md#writes-that-wait-together); the rest is QuickJS, and stays. Mutations that search a range are [asked for early too](README.md#writes-that-wait-together), which made them twice as many with 64 clients: as many as in onebase. So are mutations that [find out first](README.md#values-that-a-mutation-finds-out-first) what to ask for, from the time, from who calls or from another document: 1.2 to 1.7 times as many as in onebase with 64 clients, up from about half. [What nobody can know early](README.md#what-nobody-can-know-early), as a computed key or something for each of a list, is asked for when it's missing, and the mutation waits for it and goes on: as many as in onebase with 64 clients, or up to 1.3 times as many. That goes for a list with a key made of each one's values, too. If that key can't be guessed, as a hash, it's 0.93 times as many, up from 0.64. A mutation that writes in a table and then searches it again, as "find or add" for each of a list, is level with onebase as well, up from a third. The numbers for Postgres below are from before that.
   - On Postgres, small reads and signed-in calls are [2.3 to 8.5 times as fast](README.md#small-reads) on one core and 3.1 to 9.8 times on two.
   - On Postgres, every query ends after 10 seconds and says why, as in onebase. Before, some that asked the database without end were never stopped: two next to each other, signed-in ones that took onebase's own way, and those of actions.
   - What an ordinary call needs is [written twice](README.md#whats-written-twice), in onebase and in the engine, and no longer a third time in `js/fast.ts`. The build stops if one of the 116 repeated functions and constants changes.
   - `js/acts.ts` and `js/remote.ts` also repeat onebase's way around actions, routes and queries on Postgres. That stays: [actions would be less than half as fast without it](README.md#whats-written-twice).
   - `engines/quickjs.patch` [passes QuickJS's own tests and test262](README.md#is-the-patched-quickjs-sound). It also fixes what went wrong in QuickJS after a function ran out of memory: crashes, and built-ins that were gone for good.
   - `engines/sqlite.patch` [passes what SQLite passes of its own tests](README.md#is-the-patched-sqlite-sound). *Open:* the fixes in both patches could be offered to the projects.
   - Actions and HTTP routes are [2.2 to 4.2 times as fast](README.md#how-actions-and-routes-got-faster) as in onebase on two cores and 1.9 to 3.2 times on one.
   - Mutations that actions call are [saved together](README.md#mutations-that-actions-call). Four at the same time are 2.2 times as fast as in onebase on one core and 2.5 times on two, up from 1.4.
   - Numbers, money, dates and sorting [follow the language](README.md#languages-and-regions), with the library that Bun uses. The program grew from 5 to 34 MB for it. [`Temporal`](README.md#dates-and-times-with-temporal) is there too, written in Blood.
   - *Open:* [functions that compute](README.md#functions-that-compute) are 2 to 6 times slower if they work with objects and texts, and 10 to 40 times if they only calculate. Only a compiler would change that. Actions, HTTP routes and queries [run in Bun then](README.md#what-computes-a-lot-runs-in-bun), at about onebase's speed, but only with `onebase serve --blood`. Mutations that compute a lot are still slow, and others wait for them, so an app with many of them is better off with today's onebase.
2. **Contain them.** Done: limits on time and memory for each call, and threads, so a stuck or greedy function doesn't stop the server.
   - An endless mutation [doesn't hold up other writes](README.md#mutations-that-take-long) any more. Nor does [an endless action or HTTP route](README.md#actions-that-take-long).
3. **Do the rest of what onebase's engine does.** Done: scheduler, accounts, components, HTTP routes, variables, `fetch`, timers, checking documents when the schema changes, and `onebase deploy`. Comparisons with onebase decided when each was done, not its own test suite, which starts onebase from inside Bun.
   - The dashboard's logs and counts have queries too.
   - Sign-ins from outside providers [are renewed](compare/signin.ts) before they run out, without anyone noticing, as in onebase since 0.4.2.
   - When a little changes in a large result of a live query, clients get [only what changed](README.md#changes-to-large-results), in the same messages as from onebase.
4. **Fix what the draft did badly.** Done: vector search on its own thread, its index loaded in the background and changed in place, and work turned away when memory runs low.
   - 80,000 and 120,000 busy connections on 512 MB [no longer end the server](limits/README.md#more-busy-connections-than-fit). It answers those there's room for and tells the others to try again.
   - Many large answers at once [don't end it any more](README.md#large-answers), however slowly they're read. Those there's no room for wait, and small requests go on.
   - Of 120,000 live subscribers on 512 MB, it now takes in 84,000 and keeps them. It used to take in too many, and [lost them all](limits/README.md#120000-live-subscribers).
   - Searching hardly slows down writes any more: in the first engine they go before actions.
   - Requests can come [in chunks](compare/http.ts), without a `Content-Length`, and over IPv6.
   - `ONEBASE_MAX_READS`, `ONEBASE_MAX_WRITES`, `ONEBASE_MAX_WRITE_MB` and `ONEBASE_MAX_DOCUMENT_MB` work as in onebase. Errors told people to raise them before, but nothing read them.
5. **Storage.** Done: files in S3-compatible storage, and Postgres. MySQL and libSQL stay with the current version.
   - Reads from Postgres use every core. When they're all different they're [about three times as fast](README.md#postgres) as in onebase on two cores and twice on one.
   - The client for Postgres is Blood's own, and [`libpq` is gone](README.md#how-it-connects). Encryption is OpenSSL's.
   - Several servers can share one Postgres: whatever one has confirmed, [a write at another sees](README.md#postgres). If they fight over the same documents, they [take turns](README.md#writes-that-wait-together), as in onebase.
   - Live queries on Postgres don't show old results any more. The cause was [a mutation that was saved twice](README.md#writes-that-wait-together), when another server got in between.
   - Files [pass through in pieces](README.md#files), however large they are, and so do large bodies for an app's own HTTP routes.
6. **Move over.** SQLite files already work in both directions, so an app can switch, and switch back.
   - [CI](../.github/workflows/blood.yml) builds the server from source on Intel and on ARM and [compares it with onebase](README.md#run-it), on SQLite and on Postgres.
   - [Programs to download](README.md#download-it), for Intel and ARM, come with onebase's releases. They start empty and take an app from `onebase deploy`.
   - [`onebase serve --blood`](README.md#with-onebase-serve) starts this server in place of onebase's own, with the same options, functions folder and data, and `onebase dev --blood` does while you develop.
   - [Stopping it](README.md#stopping-it) lets running calls and jobs end first, for up to ten seconds, as onebase does.
   - [Allowed origins, time limits of one's own](README.md#options) and [backups to S3](README.md#backups) are here too.

Pin Blood to one version and upgrade on purpose: it calls itself early pre-alpha and changes without staying compatible. Its cryptography is unaudited, so HTTPS is left to a proxy in front, and passwords and signatures to libraries people trust.

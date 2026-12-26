# The next version, in Blood

Steps 1 to 5 are done as far as an experiment goes: a real onebase app runs on it. What each left open comes before step 6.

1. **Run users' TypeScript.** Done, in QuickJS. onebase's own code runs in there. [What it costs](README.md#what-running-typescript-costs): sending messages is 1.85 times as fast as onebase on one core and 2.25 times on two, and reads are faster too.
   - *Open:* mutations that only change a document are 1.2 times as fast on two cores and no faster on one. Most of their time is onebase's own JavaScript, running in QuickJS.
   - *Open:* `js/fast.ts` repeats 69 functions of onebase. In the real next version, onebase's own code should take the short way, so that there's one of each.
   - *Open:* `engines/quickjs.patch` needs QuickJS's own test suite (test262) run on it, or its parts offered to the project.
   - *Open:* functions that compute a lot are six to seven times slower. An app like that is better off with today's onebase.
2. **Contain them.** Done: limits on time and memory for each call, and threads, so a stuck or greedy function doesn't stop the server.
   - *Open:* an endless mutation holds up other writes until its 5 seconds are over.
3. **Do the rest of what onebase's engine does.** Done: scheduler, accounts, components, HTTP routes, variables, `fetch`, timers, and checking documents when the schema changes. Comparisons with onebase decided when each was done, not its own test suite, which starts onebase from inside Bun.
   - *Open:* `onebase deploy`, and queries in the dashboard's logs.
4. **Fix what the draft did badly.** Done: vector search on its own thread, its index loaded in the background and changed in place, and work turned away when memory runs low.
   - *Open:* 80,000 busy connections on 512 MB still end the server. At 120,000 live subscribers it stays up but disconnects them all, and why hasn't been found out.
   - *Open:* searching slows down writes, since both use the first engine.
5. **Storage.** Done: files in S3-compatible storage, and Postgres. MySQL and libSQL stay with the current version.
   - *Open:* Postgres uses only one engine. Reads that are all different are only 1.2 times as fast as in onebase when the database is on the same machine.
   - *Open:* files are held in memory whole while they pass through.
6. **Move over.** SQLite files already work in both directions, so an app can switch, and switch back.

Pin Blood to one version and upgrade on purpose: it calls itself early pre-alpha and changes without staying compatible. Its cryptography is unaudited, so HTTPS is left to a proxy in front, and passwords and signatures to libraries people trust.

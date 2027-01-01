# onebase in Blood

onebase's next server, in [Blood](https://github.com/anomalyco/blood). It's a preview: what people install is still the server in [`src/`](../src), and nothing there uses this one. From the release after 0.3.1 on, there are [programs to download](#download-it). [MIGRATION.md](MIGRATION.md) has what's done and what's left before it can take over.

| | |
|---|---|
| [`src/`](src) | The server, and its unit tests |
| [`engines/`](engines) | What's in C: around the JavaScript engine, ICU, OpenSSL and the system |
| [`js/`](js) | What runs in the JavaScript engine, around onebase's own code from [`../src`](../src) |
| [`compare/`](compare) | Tests that make the same calls to this server and to onebase, and the apps they use |
| [`limits/`](limits) | What happens on a small server under too much load |
| [`pack.ts`](pack.ts) | Makes the files to download |

`vendor/` isn't in the repository: see [Run it](#run-it). Files named here without a folder are in `src/`.

It speaks onebase's [client protocol](../docs/client-protocol.md): queries and mutations over HTTP and WebSocket, live queries, and SQLite storage. onebase's own browser client works with it unchanged.

It runs an app's own TypeScript in [QuickJS](https://github.com/quickjs-ng/quickjs), a small JavaScript engine that's compiled in. onebase's own code from `src/engine` runs in there unchanged, apart from [a few functions with a faster version](js/build.ts): `ctx.db`, schemas and argument checks, the scheduler, components, accounts, HTTP routes, files and environment variables. Blood does the network, SQLite, transactions, live queries, vector search and limits.

It runs the real SQLite, compiled in and called through its C interface (`sqlite.blood`), with onebase's own table layout, indexes and ids. onebase and this server can carry on with each other's database files.

Given a `postgres://` URL instead of a file, it keeps the data [in Postgres](#postgres).

## How it's built

- **The event loop** (`server.blood`) has the connections and live queries, and never waits for a function that's slow.
- **The first engine** (`writer.blood`) has a thread of its own and does everything that writes or waits: mutations, jobs, sign-in, and actions and HTTP routes that are quick. Mutations that arrive together are saved together.
- **Checkpoints** (`engines/services.c`), which copy what was written from SQLite's WAL to the database file, have a thread of their own too, so writes needn't wait for the disk. Under constant load the WAL grows to 64 MB, then the first engine waits about 10 ms for the rest and it starts from the front again.
- **More engines** answer queries, on as many cores as there are. Each is started when several queries arrive at once.
- **Slow queries** (`slow.blood`) run again in one of two engines kept for them, so an endless one doesn't hold up anyone else.
- **With Postgres,** queries have engines of their own instead (`reader.blood`), each on a thread: [one per core](#postgres).
- **Vector search** (`background.blood`) has a thread of its own.
- **Pushed code** (`trial.blood`) loads on a thread of its own first: see [Deploys](#deploys).
- **Actions and HTTP routes** (`acting.blood`, `js/workers.ts`) run in engines of their own, unless they're always quick: see [Actions that take long](#actions-that-take-long).
- **Slow mutations** (`rehearsal.blood`) are tried in one of two more engines: see [Mutations that take long](#mutations-that-take-long).

A call may run for 5 seconds without a pause and use 256 MB, less on a small server. After that it gets an error that names the function, and nothing it wrote is saved. [Other times](#options) can be set.

### Mutations that take long

Mutations run one after another, so an endless one would hold up every other write until its 5 seconds are over. Instead:

1. A client's mutation that has computed for 100 ms while others wait is stopped and undone, and the others go on.
2. It runs in an engine on another thread, on a copy of the data that it alone sees and that isn't saved (`engines/private.c`; with Postgres, a transaction that's rolled back).
3. If it ends there, it runs again where all mutations do, and is saved. If it goes over a limit, the client gets that error, and nobody had to wait for it.

The server remembers which functions needed this and tries them first from then on, also when an action, a job or an HTTP route calls them. Next to endless mutations, other writes took up to 116 ms the first time and up to 75 ms after that.

- **A mutation that takes long and does end** still holds up other writes while it's saved, for as long as it computes.
- **The app's code runs twice** then. So what it prints with `console.log` can be in the server's output more than once.
- **With Postgres,** the rows it wrote stay locked until its try is rolled back.
- They wait up to 10 seconds to be tried, 1,024 at most. After that, clients are told to try again.

### Actions that take long

onebase runs actions and HTTP routes on threads, and so does this server, with onebase's own code for it (`action-pool.ts` and `action-thread.ts`). Each thread has an engine of its own, and what they tell each other goes straight from one to the other, without passing through the event loop.

- **How many:** one per core, but at least 2 and at most 8, or `ONEBASE_ACTION_WORKERS`. They start when they're needed. With 0, everything runs in the first engine.
- **Quick ones stay in the first engine.** Going to another engine and back costs more than a short action itself. So a function that has ended 20 times without computing for 50 ms in one go runs in the first engine from then on. If it ever takes that long there, others wait for that one time, and it moves out again. One that has computed for a second stays out until the next deploy.
- **There they take a short way** (`js/acts.ts`), as queries and mutations do, and so does what they call: see [How actions and routes got faster](#how-actions-and-routes-got-faster).
- **Variables outside a function** have a value for each engine, so an action can't count on seeing what another one left there. It's the same with onebase's threads.

Next to endless actions and routes, other writes took up to 31 ms.

### What computes a lot runs in Bun

QuickJS has no compiler, and Bun's engine has one. So an action, route or query that computes for more than 20 ms in one go, three times in a row, runs in Bun from then on, until the next deploy. That's with `onebase serve --blood` only: Bun is in `onebase`, and the program on its own doesn't know where that is.

Actions on January 1, 2027, on two cores with SQLite:

| One at a time, in ms | onebase | Blood, without this | **Blood** |
|---|---|---|---|
| Go through a text letter by letter | 1.9 to 2.0 | 81 | **2.1** |
| Sort, group and add up objects | 10.1 | 23 | **10.5** |
| Compute, then write and read | 2.4 | 82 | **2.7 to 3.0** |

With eight at once it's 1,170, 204 and 697 a second, next to 1,214, 207 and 837 in onebase, and 29, 49 and 27 without this.

Queries on the same day, two cores for each server:

| | onebase | Blood, without this | **Blood** |
|---|---|---|---|
| Go through a text, SQLite | 2.9 ms, 635 a second | 120 ms, 21 a second | **3.2 ms, 805 a second** |
| The same, Postgres | 3.1 ms, 413 a second | 124 ms, 21 a second | **3.6 ms, 661 a second** |
| Read 500 orders, add them up by item and day, SQLite | 29 ms, 58 a second | 43 ms, 43 a second | **27 ms, 68 a second** |
| A live query that goes through a text, from a write to its update, SQLite | 2.6 ms | 123 ms | **3.7 ms** |

The times are for one client, and the numbers a second for eight at once. Small reads next to the live query took 0.2 ms, and 0.1 in onebase.

- **How:** `onebase` starts once more, with its ordinary threads for actions (`src/engine/action-host.ts`). The two processes talk over a socket, a line of JSON for each message (`action-codec.ts`), and `js/heavy.ts` is a thread to the action pool like any other. What an action asks of `ctx` is done here. A message there and back takes about 0.05 ms.
- **Memory:** that process takes 117 MB, and it's only there while it's needed. It starts in about 0.15 seconds, and stops after 30 seconds without work. Together that was 160 MB, next to 245 in onebase. An app without such functions stays at 27 MB, also on a core that's shared with others.
- **If it's killed or crashes,** the actions in it fail as they do when a thread of onebase's stops, and the next one starts it again. If it can't start, they run here, and the log says so.
- **Turn it off** with `ONEBASE_HEAVY=off`, for a server that doesn't have the memory. `ONEBASE_ACTION_WORKERS=0` does so too.
- **Queries** (`src/heavy.blood`) read from the database themselves there, as on onebase's threads for queries: SQLite's file, or Postgres over connections of their own. That's one or two more for each thread, besides `ONEBASE_DB_POOL`, and there are as many threads as cores, at most eight.
  - *Which ones:* QuickJS looks every 10,000 calls and rounds of loops whether it should stop. A query counts as heavy if it took 20 ms and that happened three times. So one that takes long because it reads 8,000 documents stays here, where that's quicker.
  - *Whether it was right:* if a query isn't any faster there after twelve runs, it comes back, until the next deploy. So does one that makes a function handle, which only the first engine can.
  - *Out of time:* one that would be stopped here because it computes for too long gets a second try there, the first time too. An endless one is stopped there as well, after `ONEBASE_QUERY_TIMEOUT`, and nobody else waits for it.
  - *If that process is killed or crashes,* its queries run again in a new one, as they change nothing. The caller doesn't notice. If it happens again within a minute, they run here, and Bun isn't started for the next minute.
  - *If the database's connections are lost,* the engines here run the query and say what that means.
- **Mutations stay here,** however much they compute: other writes wait for them, and what they've read has to stay as it is until they're saved.

JavaScriptCore alone, without the rest of Bun, would take less memory: 46 MB instead of 114 after light work, but 128 instead of 143 after much. It computes about as fast or up to four times slower, in the build that Linux has. It was left out because everything around it would have to be built and looked after here, such as `fetch`, files and `AsyncLocalStorage`, while `onebase serve --blood` has Bun anyway.

## What running TypeScript costs

Requests per second on December 27, 2026, by turns with onebase on the same machine, the median of three or four rounds:

| | onebase, 2 cores | **Blood, 2 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| Send a message | 22,334 | **82,681** | 21,617 | **56,649** |
| Change one field | 47,713 | **138,274** | 46,946 | **98,566** |
| Smallest call | 76,664 | **143,949** | 76,339 | **143,187** |
| Find 10 documents by an index | 28,573 | **113,364** | 27,743 | **95,358** |
| Read one document | 60,180 | **127,620** | 56,255 | **117,773** |
| Read 50 messages, always the same 200 channels | 17,316 | **107,732** | 15,919 | **111,912** |

The last row comes from the [cache](#what-the-cache-does), the three reads above it don't: nothing was kept for those. These calls went through `/api/run`, for which onebase keeps nothing either. The smallest call is a query that does nothing. It's 1.9 times as fast as in onebase, everything else more than twice.

The three reads in the middle were lower here before, partly because of a mistake in measuring: the server was confined to its cores only after it had started, so it had prepared for all cores of the machine. Now it's confined from the start (`compare/servers.ts`). The first two rows and the last were measured the old way. Changing one field came out the same again.

On December 26, updating 500 live clients took 2.5 ms (median) on one core, and 4.2 ms in onebase.

- **QuickJS has no compiler,** so whatever runs in JavaScript takes longer than in onebase. How much depends on what it does: see [functions that compute](#functions-that-compute).
- **Most calls run little of an app's code.** What cost the most was onebase's own code around it, so that's what was cut.
- **Reads use several cores,** where onebase answers simple queries on one. With two, small reads gain little more, since most of their time goes to the network. Writes happen one after another, so they need the first engine to be quick.
- **Memory:** 30 MB idle, where onebase has 49 MB. Without [languages](#languages-and-regions) it was 25. On December 26 it was 24 MB after a few seconds of reads and writes on one core, where onebase has 91. Under load, counting database pages that the system can take back, both peaked at about 140 MB on one core.
- **Size:** one file of 34 MB, 29 of them for [languages and regions](#languages-and-regions). onebase's is 147 MB.

### Functions that compute

How long some took on December 28, 2026, in ms on one core, once they had run often enough for Bun to have compiled them. The first time they're much closer, some even equal:

| | onebase | Blood | |
|---|---|---|---|
| `JSON.parse` and `JSON.stringify`, 3,000 objects | 1.7 | 2.7 | 1.7x |
| Put a text together, or split one | 1.5 to 2.2 | 2.8 to 3.8 | 1.8x |
| Count in an object, 40,000 times | 2.0 | 4.0 | 2.0x |
| Sort 5,000 objects by name | 1.6 | 3.8 | 2.4x |
| Make 10,000 objects | 0.6 | 2.1 | 3.5x |
| Group 8,000 objects | 0.5 | 2.4 | 4.6x |
| `filter`, `map` and `reduce` | 0.3 | 2.1 | 6.2x |
| A regular expression over 3,000 lines | 0.7 | 5.0 | 6.7x |
| A loop with whole numbers, 300,000 times | 0.7 | 6.7 | 10x |
| Going through a text letter by letter | 0.2 | 6.0 | 29x |
| Multiplying matrices | 0.2 | 6.1 | 38x |

What an app does between two calls to the database looks like the upper rows. For the lower ones, QuickJS spends its time on getting from one instruction to the next. Quicker ways for comparing, adding and hashing numbers that aren't whole or are very large were tried in the engine and taken out again: only one loop of twenty got faster, by 17%. More would take a compiler, and so [actions and queries like that run in Bun](#what-computes-a-lot-runs-in-bun).

### How writes got faster

A message sent took 70 µs in the first engine: 43 µs of JavaScript, 22 µs of waiting for the disk and 4 µs in SQLite. Three changes brought it to about 20:

- **A short way for ordinary calls.** onebase takes a call through a dozen functions that wait for each other, and makes everything the function might use. This does the same in one go and makes things when they're asked for. Anything unusual still goes through onebase's code. At first this was JavaScript (`js/fast.ts`). Now [the engine does it](#whats-written-twice).
- **No waiting for the disk.** SQLite moves what was written from its log into the database now and then, which takes several milliseconds. That's now done on a thread of its own (`engines/services.c`). The log takes up to 64 MB for it, and a start after a crash up to half a second.
- **A quicker QuickJS** (`engines/quickjs.patch`). Waiting for a promise, making objects and functions, and reading properties cost less. It takes 10 to 20% off every call. At about 800 changed lines in an engine that isn't memory-safe, it's also the riskiest of the three. [How it was tested](#is-the-patched-quickjs-sound).

Four more changes, all for SQLite, then brought sending from 44,902 to 56,684 a second on two cores and from 36,573 to 44,075 on one:

- **Less to clean up** (`js/fast.ts`). What a mutation leaves behind no longer refers to itself in circles, so it goes away at once and the garbage collector has little to do. That's about 1.5 µs less for each message.
- **No savepoints until one is needed** (`js/driver.ts`). With a savepoint, SQLite copies every page a write changes. Now what the open transaction did is noted. If a mutation fails after writing, the transaction is rolled back and the ones before it are repeated, and the next 1,000 have savepoints again. It helps most where much is written: four documents with their indexes take about a fifth less. An app whose mutations often fail after writing gains nothing from it.
- **Fewer writes to the disk** (`engines/services.c`). The pages of a commit go to SQLite's log in pieces of 128 KB instead of two writes for each page, and are copied to the database less often.
- **Answers while others still run** (`writer.blood`). If the event loop has nothing to do and a core of its own, what's finished is saved after 16 mutations instead of 256, so both threads work at once. As before, nobody gets an answer before the commit.

With [deploys](#deploys) in the server too, it was 54,828 a second on two cores and 42,838 on one, next to 24,632 and 23,953 for onebase: 2.2 and 1.8 times as many.

Then what every write does was [moved to Blood](#whats-in-blood-and-what-isnt). Changes that write little gained least: changing one field was no faster than in onebase on one core. Three things were left, and without them every kind of mutation is more than twice as fast as in onebase, also on one core:

- **Ordinary mutations run without onebase's JavaScript** (`engines/call.c`). About 60 small functions around the app's own took 7.5 of the 12.7 µs that such a change took in the engine. Now the engine takes the message, calls the app's function, does what `ctx.db` is asked for, and writes the answer once it's saved. When anything is out of the ordinary, onebase's own code goes on with the call from there: it has an error, reaches a limit, or waits for something that takes time.
- **Indexes are left alone if nothing in them changes** (`engines/sqlite.patch`). For every change, SQLite read each indexed field from the old document and the new one, took the entry out and put the same one in again. That was a second page to write each time. The engine reads from the database's schema which fields have an index. If a patch has none of those, SQLite is told so. If the schema has changed since, by a deploy here or in another process, that statement fails before it does anything and the usual one is used.
- **SQLite finds pages faster** (`engines/sqlite.patch`). It looked for every page in the index of its log first, even if it had it in memory. Each commit adds an entry for the pages it changes, so for one that all of them change the search took longer and longer, up to 4,096 steps.

Per second, 120 clients, the median of three rounds:

| | onebase, 2 cores | **Blood, 2 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| Insert, two indexes | 20,076 | **72,141** | 19,791 | **57,578** |
| Insert four | 6,302 | **19,134** | 6,309 | **15,013** |
| Find one by an index, change it, note it | 9,548 | **34,910** | 9,256 | **29,892** |
| Read one and change it | 37,323 | **127,357** | 36,189 | **74,386** |
| Change one field | 47,713 | **138,274** | 46,946 | **98,566** |

That's 2.1 to 3.2 times as many on one core and 2.9 to 3.7 on two. In a larger database, 100 clients that each like any of 60,000 messages get 56,300 a second on one core and 96,500 on two. onebase does 23,600 and 22,400. Mutations that use more of `ctx` are [further down](#how-the-rest-of-ctx-got-faster). With Postgres the engine runs them too, [if what they need is there already](#writes-that-wait-together).

When SQLite's log is full, all writes wait until the rest of it is in the database. That took about 20 ms each time and now takes about 6: the other thread copies until little is left and waits for the disk itself, and SQLite uses `fdatasync`.

Three things were tried and taken out again. Copying neighbouring pages in one go made changes a third slower, because Linux then handles the file in larger blocks and writes a whole one for each small change. Reading the log from a mapped file made them 3% faster, but the server's memory seemed to grow by up to 40 MB. A larger page cache made no difference.

Writing without a memory-mapped file was tried too. It made changes another 7 to 9% faster in a small database, but with 350,000 documents both changing and adding them took 5 to 10% longer, so it stayed.

### How reads got faster

On one core, a read of 50 messages went from 5,408 a second to 18,883:

- Rows go from SQLite straight into JavaScript objects, and the answer from objects into text, both in C. That was half the time.
- The compiler is shown an app running first and arranges the engine and SQLite for it (`engines/build.sh`). That took 10 to 20% off every call.
- The short way and the quicker engine help here too.
- `ctx.db.query()` is [in Blood](#whats-in-blood-and-what-isnt). Ten documents by an index took 27.5 µs in the engine and now take about 8.
- **Ordinary queries run without onebase's JavaScript** (`engines/call.c`), like [mutations](#how-writes-got-faster). The engine takes the message, calls the app's function, reads what it asks `ctx.db` for, notes what that was, and writes the answer. If something is out of the ordinary, onebase's own code goes on with it from there.
- **One look at the database for all queries that arrive together** (`src/app.blood`). SQLite locked and unlocked the database for every statement. Now the queries of one round share one state of it, taken after the server has heard of every write that was confirmed before.

What's left of a small read is mostly the network: on one core, Linux takes about 60% of the time to receive the request and send the answer.

### How the rest of ctx got faster

Until December 27, whatever a query or mutation asked for besides `ctx.db` went through JavaScript. For calls between functions and signed-in requests over HTTP, that was no faster than onebase, or up to 2.5 times slower. Calls per second from 120 signed-in clients on SQLite, the median of three rounds of one second, by turns with onebase:

| | onebase, 2 cores | **Blood, 2 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| List one's own documents | 19,362 | **84,442** | 17,749 | **79,178** |
| Read one of them | 47,709 | **98,494** | 45,246 | **95,168** |
| Add one | 15,351 | **61,522** | 15,877 | **48,934** |
| Change one | 26,896 | **100,580** | 22,174 | **78,137** |
| Note the time in one | 29,724 | **98,087** | 25,618 | **90,710** |
| How old is it? | 47,371 | **105,328** | 47,064 | **96,205** |
| Add one, and something for later | 12,259 | **38,490** | 12,270 | **30,069** |
| The URL of its picture | 43,912 | **92,988** | 42,870 | **90,453** |
| A query that calls another | 40,543 | **88,822** | 38,614 | **86,316** |
| A mutation that calls another | 18,198 | **99,258** | 17,673 | **73,286** |
| Read one, over HTTP | 25,892 | **85,293** | 22,245 | **86,034** |
| Change one, over HTTP | 16,889 | **80,978** | 17,083 | **74,112** |

That's 2.0 to 4.5 times as many on one core and 2.1 to 5.5 on two. All but the last two rows are over sockets. Other calls are as fast as before.

- **The engine runs these calls too** (`engines/call.c`): who is calling, the scheduler, files' URLs, the clock, and queries and mutations that a function calls. A mutation that fails inside another undoes only its own writes, as before.
- **Who sends a request is remembered** (`src/people.blood`). onebase looks up the session and the user for every request over HTTP. Here that's done once, and again when the user's document changes, the session ends, other code is deployed, or a minute is over. The server hears of the first three before anybody is told that they're done. Only if another program writes to the SQLite file itself can it take that minute.

With Postgres the caller isn't remembered, and these calls got faster [in another way](#small-reads).

### How actions and routes got faster

Calls per second from 50 clients, each time the median of three to five runs of two seconds, by turns with onebase:

| | onebase, 2 cores | **Blood, 2 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| An action that does nothing | 58,775 | **134,115** | 42,852 | **82,756** |
| An action with a query | 41,427 | **89,793** | 28,713 | **56,901** |
| An action with a mutation | 17,173 | **39,790** | 13,787 | **30,575** |
| A route that returns a text | 21,791 | **90,560** | 16,757 | **54,316** |
| A route with a query | 18,517 | **63,632** | 14,000 | **40,096** |
| A route with a query and an action | 14,945 | **44,547** | 10,613 | **29,160** |

On one core the first two are 1.93 and 1.98 times as fast, the others more than twice. These are quick ones, in the first engine. Before, this server was slower than onebase in all six on two cores: an action that does nothing ran about 43,000 times a second, and the last route 8,700.

- **A short way for them too** (`js/acts.ts`). What `ctx` offers is made when a function asks for it, and a query or mutation it calls takes the same short way as one from a client. Before, each went through onebase's code for calls between functions. Mounted components, and whatever else is out of the ordinary, still do. Since this was measured, [the engine runs those too](#whats-written-twice), which made actions that call something 16 to 17% faster. If several mutations are called at the same time, they wait there for each other, and are [saved together](#mutations-that-actions-call).
- **Requests and answers** (`js/web.ts`, `engines/web.c`). A request's headers stay one text until somebody asks for one, a usual URL is taken apart in C, and the signal that a client has left is made when it's asked for.
- **Answers while others still run** (`writer.blood`). What an action answers used to wait until all that had arrived with it was done, unless something had to be saved. While the first engine worked, the event loop had nothing to do, and the other way round. Now answers are passed on after 16, as with mutations. On two cores that's 20% more from one group of clients, and up to 50% from several.

### What's in Blood and what isn't

QuickJS interprets JavaScript, so what every call does was moved out of it, the most expensive first (`hot.blood`). A call from the engine into Blood takes about a nanosecond. `engines/hot.c` only hands JavaScript's values over. `engines/web.c` does the same work for URLs and headers, in C.

- **Queries by an index:** which index and range are meant, whether they're allowed, the SQL and its prepared statement, reading the rows, and naming what was read, so that live queries hear of changes.
- **Writes:** what a document's indexes say before and after, which live queries that concerns, and what one call may write. Putting the document together and checking it against the schema is C, since it's all about JavaScript's objects.
- **The beginning and end of a call:** its turn, its limits, the answer and the call log, in C (`engines/call.c`), for ordinary queries and mutations on SQLite, whether a client calls them or an action.
- **Everything else those calls ask `ctx` for,** in C as well: accounts, the scheduler, files' URLs, the clock, and other functions.
- **Still JavaScript:** the app's functions, everything about calls that aren't ordinary, undoing one, and saving many together (`js/driver.ts`).
- **Anything unusual** still goes to onebase's own code: text search, filters, pages, hooks, and whatever is wrong with a call, so error messages stay the same.

While comparing, a fault in onebase itself turned up: a live query for `true` doesn't hear of a document that has `1` there, though SQLite finds it. Here it does.

### What's written twice

What an ordinary call needs is written twice: in onebase and, faster, in the engine. The build knows 116 functions and constants that are repeated like that, and stops if one of them changes in onebase.

Some of it was written three times, because `js/fast.ts` had its own `ctx`, its own way to write a document and its own counting for the call log. That's gone. Now it only passes a call on, and what's unusual about one is done with onebase's own `ctx`. For that the engine had to take the calls that still went through those copies:

| Per second, SQLite, 1 core | onebase | Before | **Now** |
|---|---|---|---|
| Read one document, without `args` | 59,612 | 79,218 | **117,835** |
| Insert one, without `args` | 18,486 | 41,621 | **56,193** |
| Go on after a mutation it called has failed | 14,376 | 31,597 | **35,776** |
| An action with a query | 30,758 | 52,002 | **60,618** |
| An action with a mutation | 14,683 | 28,926 | **33,761** |
| An action with four mutations at the same time | 3,972 | 5,355 | **5,626** |

The last row was only 1.4 times as fast as onebase, because of [how they were saved](#mutations-that-actions-call). Everything that already ran in the engine is within 3% of what it was.

- **Some of it was good for onebase too,** and is now part of its own code: checking what can be stored, the letters in an id that name its table, numbering the parameters for Postgres, counting calls, and a commit that nobody is waiting for. The Bun server has them as well. There, checking a small document takes a third to a half less time.
- **Still repeated in JavaScript** is what's around actions and routes (`js/acts.ts`) and around queries on Postgres (`js/remote.ts`). The engine doesn't do these. Both stay, because they pay: without the first, actions and routes do less than half as much per second, and without the second, small reads on Postgres take 1.2 to 1.4 times as long.

### Mutations that actions call

An action often calls several mutations. Each of them was saved on its own: the engine did one thing, saved, and did the next, though what clients send is saved together. Now it does all that's waiting, up to 64 things or until its time is over, and saves once. Nobody hears that a mutation is done before it's saved, as before. In a test of two seconds with 50 clients, 42,600 saves became 2,100, though more mutations ran.

Actions per second on December 28, 2026, 50 clients, SQLite, median of three or four rounds by turns:

| | onebase, 2 cores | Before | **Now** | onebase, 1 core | Before | **Now** |
|---|---|---|---|---|---|---|
| Four mutations at the same time | 4,280 | 6,996 | **10,593** | 3,894 | 5,494 | **8,618** |
| Four mutations, one after another | 3,813 | 8,723 | **12,350** | 3,556 | 6,465 | **8,744** |

That's 2.2 to 3.2 times onebase. An action with one mutation is as fast as before: those were saved together already. If one of several goes over a limit, the others are still saved, and what actions were told is there after `kill -9`.

### What the cache does

With SQLite, a query's result is kept and given to whoever asks for the same next, until a write changes something the query read. onebase does that for `/api/query` and live queries only. Here it's for `/api/run` and calls over a socket too, from the second time something is asked for.

- **It pays when people read the same things.** With one write to 19 reads of one list, two cores served about 95,000 reads a second next to 5,000 writes. onebase managed about 16,000 and 850, from a cold start.
- **It does nothing for reads that are all different.**
- **What it keeps** is up to `ONEBASE_QUERY_CACHE_MB`, 64 MB as in onebase, but at most an eighth of the memory. What wasn't asked for lately goes first.
- **What it doesn't share:** results that depend on who asks, on the time or on a random number, and errors.
- **With Postgres** nothing is kept for later, because other servers may write to the same database.

### Changes to large results

When a little changes in a large result of a live query, clients that ask for it get [only what changed](../docs/client-protocol.md#deltas-optional), as in onebase. Its own client always asks. `delta.blood` finds the changes: first as one edit, and if that's too much, row by row. This is done once for everyone who has the same result.

500 clients watch one list of 200 rows, and one row changes. One core, SQLite, the median of three rounds:

| | onebase | Blood, whole results | Blood, only what changed |
|---|---|---|---|
| Sent to each client | 0.27 KB | 19.8 KB | **0.27 KB** |
| Until all 500 have it | 3.9 ms | 4.5 ms | **3.0 ms** |
| The server's CPU time | 3.5 ms | 4.3 ms | **2.7 ms** |

- **Every message is the same as onebase's,** byte for byte. [`compare/deltas.ts`](compare/deltas.ts) checks that.
- **To compare,** the server keeps the last result a client was sent for as long as it needs it. Together those take at most a quarter of the cache's room, or 16 MB if that's more. Beyond that, clients get the whole result.
- **A client that reconnects** says what it has, and gets nothing but a short confirmation if that's still right.
- **Somebody who signs in as another user** never gets changes to what the last one saw.
- `ONEBASE_LIVE_DELTAS=off` turns it off.

### JavaScriptCore

An earlier version could also use JavaScriptCore, which Bun uses. It computed ten times faster than QuickJS, but needed 76 MB of libraries and several times the memory. It was dropped: these threads and limits need an engine that can be stopped and started cheaply. For [what computes a lot](#what-computes-a-lot-runs-in-bun) that's different.

## Vector search

`vectors.blood` does what onebase does: it keeps a copy of the vectors in memory and compares every one. Both return the same ten documents with the same scores.

It's [several times faster under load](limits/README.md#vector-search), and mostly not because of the language. Searches that arrive together go through the vectors together, so each vector is read from memory once for all of them. onebase could do the same.

The index loads in the background, and a changed document changes only its own vector. With 200 clients searching, other clients' reads took under 5 ms in 99 of 100 cases. Writes went on too: half took under 3 ms, and 99 of 100 under 13 ms. Searches start in the engine that writes, but there, writes go before actions. Under many writes, actions still get half of its time. Before that, half of the writes took more than 47 ms.

## Postgres

onebase's own Postgres driver runs in QuickJS. A client written in Blood talks to the database (`postgres.blood`), on top of the messages and the sign-in of Blood's own `pg` package. An answer comes back in a later round, so the event loop never waits for the database. Vector search needs pgvector, as in onebase. Several servers can share a database, onebase and Blood together too.

Queries run in engines of their own (`reader.blood`), one for each core, but two at least and eight at most, and fewer with little memory. While the database works on one query, its engine goes on with others. They start one after another when queries come in, and again after a deploy; until one is there, queries wait for it. Only if none can start within a second does the first engine answer. All engines share the connections (`engines/postgres.c`), so `ONEBASE_DB_POOL` means the same as in onebase. An engine for queries gets its share of them at most, and one is kept for writes. Before that, one engine could hold them all, and with an endless query in it every write waited until that was stopped: up to 10 seconds with 12 of them, and now 0.2. It costs 2 to 3% of the reads. One more connection listens for what other servers write, and one is open for a moment while an engine starts.

A query goes to the engine that has the fewest. If an engine hasn't looked for messages for 20 ms, because a function computes, others get what it hadn't begun. Next to an endless query, 500 other reads took 23 ms at most, also on one core. With an endless one in every engine, other queries have to wait for the first to be stopped, 5 seconds at most; writes go on.

On December 31, 2026, next to onebase 0.4.2, which saves many Postgres writes together since 0.4.0: reading one document is 1.4 times as fast as in onebase on two cores and reading ten by an index 2.4 times, and [writes 1.4 to 2 times](#writes-that-wait-together). On one core, reading one document is level. The older numbers in this part are from before that.

Reads per second, 40 clients that each read another channel's last 50 messages, with Postgres on the same machine:

| | onebase | Blood, all in the first engine | **Blood** |
|---|---|---|---|
| Two cores | 5,768–6,117 | 12,206–12,630 | **17,553–18,015** |
| One core | 5,547–5,715 | 8,977–9,484 | **11,878–12,827** |

The engines alone brought two cores to about 14,100. The rest comes from the documents: as with SQLite, one stays the text it was in the database until a function looks inside. With two engines the server took 44 MB, before that 24, and onebase about 100.

Everything else, on two cores, and with 1 ms added to the way there and back:

| | onebase | **Blood** | onebase, 1 ms away | **Blood, 1 ms away** |
|---|---|---|---|---|
| Send a message, 1 client | 293–365 | **427–434** | 55–63 | **175–214** |
| Send a message, 40 clients | 334–390 | **5,900–6,144** | 62–65 | **3,260–3,500** |
| Send a message, 200 clients | 381–407 | **8,926–9,470** | 63–64 | **8,037–8,145** |
| Read 50 messages, everyone the same | 9,701–10,054 | **27,367–28,512** | 947–978 | **10,230–10,464** |
| Read 1 message, everyone another | 14,825–16,559 | **19,171–19,544** | 805–984 | **3,381–3,394** |

This was measured before the server had deploys, the hot path and engines for queries. Repeated with them on a busier machine, without the 1 ms, everything was slower, onebase too, and sending was about 1.3 times as fast as onebase with one client, 17 times with 40 and 33 times with 200.

Compared with the same server through `libpq`, which it could still use then, in 10 to 12 rounds that took turns, the client in Blood sends this many more messages:

| | 40 clients | 200 clients |
|---|---|---|
| One core | **8%** | **17%** |
| Two cores | none | **9%** |

Sending took a transaction each, and each waited about 3 ms for the disk, one after another. Three changes, and what limits the first:

- **Writes that arrive together are saved together** (`js/writes.ts`). Each has a savepoint of its own, so one that fails undoes only itself, and nobody gets an answer before all of it is saved. If anything goes wrong with the group, each runs again alone. That's why a single client gains little.
- **Only those that came before its first statement share a transaction.** To Postgres, everything in it happens at that moment. Until December 27 later ones could join too, and missed what another server had saved in between: about 1 in 900 sign-outs under load found no session to end, and answered `ok`. Leaving that out costs 2% with 40 clients, 16% with 120 and 9% with 200, which on one core still add 6,146, 8,700 and 10,166 documents a second. onebase adds 330 to 530.
- **Statements don't wait for each other** (`postgres.blood`, `js/postgres.ts`). What only changes something is sent without waiting for the answer, and a read takes one trip to the database, not three.
- **What one turn of the engine asks leaves in one packet** (`postgres.blood`). Statements nobody waits for aren't confirmed one by one, and a statement's columns are only asked for once.

Identical reads that arrive together run once.

### Writes that wait together

onebase 0.4.0 learned to save many Postgres writes in one transaction, and for a while changing one field was six times slower here. Mutations a second from 120 clients on December 31, 2026, next to onebase 0.4.2, the median of three rounds by turns:

| | One core: onebase | Blood | Two cores: onebase | Blood |
|---|---|---|---|---|
| Insert a document | 12,099 | **18,002** | 12,600 | **17,029** |
| Change one field | 8,047 | **15,143** | 8,400 | **16,366** |
| Find one by an index and change it | 3,700 | **6,923** | 3,500 | **6,963** |
| Insert four documents | 6,441 | **10,073** | 6,447 | **9,534** |

Reads and SQLite are as fast as before. What does it:

- **What the group needs is asked for at once** (`js/held.ts`): the documents of all waiting mutations, by the ids in their arguments, in one trip to the database. What they write is kept here until the end, and sent together.
- **The engine runs a mutation in C, but only as a try** (`attempt` in `engines/call.c`). It reads what's here already and what those before it wrote. If it needs anything else, it [waits for that and goes on](#what-nobody-can-know-early). If it takes longer than 20 ms or does anything unusual, that was all for nothing: it has changed nothing, and runs again by onebase's own code, in its place in the queue.
- **Searches are asked for early too** (`js/searches.ts`): each mutation's, going by what it asked for the last times, and [where the values came from](#values-that-a-mutation-finds-out-first). When one of the group writes a document that belongs in another's result, the result is put right here (`js/windows.ts`). Where the database's order isn't certain, as with texts, it's asked again.

**Searches within bounds** (`gt`, `gte`, `lt`, `lte`) are asked for early like the others since January 1, 2027. Before, a mutation with one always ran by onebase's own code. Whether a document that was just written is within the bounds is decided here for numbers, creation times, and values of different kinds. For two texts only the database knows. If the write changed neither a field of the search nor one it's sorted by, the result stays as it was. Mutations a second that search for one value, then from there on, and change a document, with two cores, the median of three rounds by turns:

| Clients | onebase 0.4.4 | Blood before | Blood |
|---|---|---|---|
| 1 | 379 | 327 | 347 |
| 8 | 1,187 | 933 | 1,361 |
| 64 | 3,994 | 1,964 | 4,023 |

#### Values that a mutation finds out first

Most mutations don't ask only with what they were called with. They look up who calls and then what's theirs, or a task and then its project, or what happened in the last minute. Each of these always ran by onebase's own code, at about half of onebase's speed. Since January 1, 2027, `js/searches.ts` remembers where a value came from:

- the arguments, or anything that's known of who calls, as `tokenIdentifier`;
- a field of a document that was read before, or its id;
- the time, as "a minute ago";
- a text made of these, as `` `${user}|${task}` ``.

What depends on a document is asked for in a second trip, or a third, for all waiting mutations together. A bound made from the time has moved on by a few ms when the mutation runs. So a little more is asked for, and a wider result answers a narrower search (`first` in `js/windows.ts`). Only where values come from is remembered, never an answer: a wrong guess costs some time, and nothing else.

Mutations a second from 64 clients that read this and change one document, with two cores, and how long one client alone waits, in ms. Medians of three rounds by turns:

| | 64 clients: onebase 0.4.4 | Blood before | Blood | One client: onebase 0.4.4 | Blood before | Blood |
|---|---|---|---|---|---|---|
| Who calls, and something of theirs | 4,075 | 1,770 | **6,065** | 2.46 | 3.17 | 2.57 |
| A document, and the one it belongs to | 5,664 | 3,010 | **9,891** | 2.35 | 2.81 | 2.48 |
| A document, and the next one after it | 4,879 | 2,366 | **5,833** | 2.12 | 3.10 | 2.86 |
| A user by name, then what's theirs | 3,777 | 2,055 | **4,629** | 2.40 | 3.15 | 2.70 |
| What happened in the last minute | 3,791 | 1,914 | **5,205** | 2.24 | 2.88 | 2.91 |
| What's due by now | 4,147 | 2,228 | **6,083** | 2.11 | 2.85 | 2.61 |
| By a key made of a text and an id | 3,696 | 1,747 | **5,217** | 2.22 | 2.73 | 2.34 |

With eight clients it's 1.03 to 1.4 times as many as in onebase, but for the user by name, where it's 0.94. What one client waits varies by about 0.3 ms between runs.

#### What nobody can know early

A mutation may compute what it asks for, as a hash, or go through a list and ask for something with each. Until January 1, 2027, the engine gave up at the first thing that wasn't here, and onebase's own code ran the mutation from the start. Then it asked for that one thing and began again, up to four times. Now it waits where it is, and goes on with the answer:

- **It waits like any function that awaits something.** The engine puts it aside with all it has done so far (`wait_for` in `engines/call.c`) and wakes it up when the answer is here (`resume`). That's safe, as mutations run one after another: nobody else writes meanwhile. Only one that's about to change a document that isn't here begins again.
- **A list is asked for at once.** From the second document on, it's mostly clear which field the mutation asks with. So it asks for the rest of the list in the same trip (`restOf` in `js/searches.ts`).
- **Also with something worked out from each.** What it asked with two of the documents shows how that's made: a text with numbers and words of theirs in it, also in small or capital letters, or a number that's always so much more. It counts only if it's right for both. A wrong guess costs a little time and never changes an answer.
- **Mutations that wait find out together.** If a function mostly has to wait, up to 64 of them run side by side only to see what's missing: each up to where it waits, then one trip for all of them, then on to the next thing (`look` in `js/writes.ts`). Nothing of that is kept. Then they run one after the other, each with what those before it wrote. The server learns how often each function waits, so it doesn't do more of this than it needs to.
- **No guessing where it's no use.** If nobody could tell 16 times in a row how a key is made, it's only tried now and then.
- **It finds its own writes.** A mutation may write in a table and then search it, as "find or add" for each of a list does. What it has written isn't in the database yet. So the engine says what that is (`own` in `engines/call.c`), and it's put into a copy of what the search found before (`with` in `js/windows.ts`). If the mutation fails, there's nothing to undo.
- **What's left to onebase's own code:** a write that lands among others sorted by a text, as only the database knows that order; a search that starts while a write of the same mutation is under way; a mutation inside another that fails after it has written; and more than 64 writes.

While they find out together, parts of several calls of a function run by turns. So a variable outside the function may change between two lines of it, as queries and actions always could. What a mutation saves comes from the run after that, which nobody interrupts.

Measured as above, medians of five rounds by turns:

| | 64 clients: onebase 0.4.4 | Blood before | Blood | One client: onebase 0.4.4 | Blood before | Blood |
|---|---|---|---|---|---|---|
| By a key it computed | 4,297 | 3,126 | **5,437** | 2.38 | 2.79 | 2.43 |
| Something for each of six found | 1,627 | 791 | **1,891** | 2.64 | 3.94 | 3.61 |
| The same for five, by a key made of a text and an id | **1,993** | 871 | 1,953 | 2.16 | 3.14 | 2.71 |
| The same for five, by a key made of a number and an id | 1,553 | 897 | **1,867** | 2.96 | 3.98 | 3.46 |
| The same for five, by a key that nobody can guess | **1,795** | 1,150 | 1,675 | 3.08 | 3.83 | 3.69 |
| Find or add one for each of five | 1,513 | 521 | **1,595** | 3.51 | 5.02 | 4.42 |
| Take the first of a list and put it last, twice | 2,725 | 1,196 | **2,878** | 3.55 | 4.56 | 3.89 |

The row with a key that nobody can guess was measured anew, over nine rounds, when a mutation learned to wait. What's "before" there began again up to four times. The two below it are from when it learned to find its own writes, over seven rounds. The other rows stayed as they were, or got a little faster.

**Lists still gain the least.** With a key that nobody can guess, as a hash of an item's text, 64 clients get 0.93 times as many as in onebase. It was 0.64 in the same measurement before. With 24 clients it's about 0.8, and with eight 0.87, up from 0.7. Each of the five takes a trip to the database, and the engine is slower between two trips. A list that writes inside the loop, as "find or add", gets 0.95 times as many with eight and with 24 clients; that was less than half. With eight clients, the other lists are 0.6 to 1.1 times as many as in onebase, and a computed key 1.1 times. The kinds in the table before this one stayed as fast as they were, within about 2%.

A search for none at all, `take(0)`, could be remembered as "there's nothing" and make the next search for the same in that transaction come back empty. `compare/writes.ts` found that while this was made, and it's fixed. The mistake was older, but the comparisons never ran into it before.

#### One client alone

**Few clients gain nothing.** With up to about ten at once both servers are level, from 40 on this one is ahead. One client on its own still waits longer than with onebase, by about 0.25 ms. In ms, with two cores and with one, on January 1, 2027:

| One client | Two cores: onebase 0.4.4 | Blood before | Blood | One core: onebase 0.4.4 | Blood before | Blood |
|---|---|---|---|---|---|---|
| Insert a document | 1.77 | 2.07 | 1.99 | 1.56 | 1.87 | 1.81 |
| Change one field | 2.00 | 2.40 | 2.23 | 1.86 | 2.27 | 2.00 |
| Find one by an index and change it | 1.99 | 2.44 | 2.48 | 1.81 | 2.28 | 2.12 |

One that also searches within bounds took 2.7 ms, and now takes 2.5, next to 2.1 in onebase (two cores, two runs).

Nearly all of that is Postgres writing to its disk, equally long for both. The medians of a run vary by 0.1 to 0.2 ms; over two runs the distance to onebase went from 0.37 ms to 0.25. With `synchronous_commit` off, where the server itself is what counts, this one is faster: 0.10 ms instead of 0.14 for an insert, 0.15 instead of 0.19 for a change.

The connections have a thread of their own, so each trip to the database woke two more threads. Now an engine that was the only one to ask for anything 16 times in a row sends and receives on its own, whenever it has nothing else to do (`rest` in `postgres.blood`). The thread sleeps meanwhile. As soon as another engine asks for something, or a connection has to be opened, it's the thread's job again. What's left is the engine itself: it has no compiler, and after each wait it starts on a core that has gone to sleep.

**Two servers that change the same documents** lose against each other, and then a transaction runs again. After the first time they take turns, as onebase does and with the same lock. So whoever has its turn is alone, and can't lose. That goes on for a few transactions, and for more of them if the servers keep meeting.

Until January 1, 2027, that hardly worked. 600 mutations from 24 clients, each of which finds or adds 6 of 90 shared words (every twelfth does 90), took this long in seconds. Medians and extremes of four rounds by turns, for one server of eleven:

| | Before | Now |
|---|---|---|
| Two Blood servers | 6.7 (4.7 to 8.5) | **2.5** (1.8 to 2.5) |
| Blood and onebase | 6.5 (4.8 to 7.0) | **2.5** (2.3 to 2.5) |
| Two onebase servers | | 2.5 (2.2 to 2.6) |
| One Blood server | 2.2 (1.9 to 3.0) | 2.2 (1.7 to 2.6) |

There were three reasons, and that many mutations share a transaction wasn't one. Two Blood servers lost about one transaction in three, but only two or three mutations had to run again each time.

- **Each waited for the other.** Both had changed a document that the other one wanted next. Postgres only looks for that after a second, and two to six times in a run it had to. That was most of the time lost. Now a transaction that several mutations share waits 50 ms at most for another server's document, and then runs again. One with a single mutation still waits as long as it has to. So a lock that something else holds for long is no reason to refuse a mutation.
- **onebase didn't know that Blood takes turns.** A server says so with a space at the end of each notice to the others (`PG_TAKES_TURNS` in `../src/engine/driver.ts`), and Blood left that out. So onebase took it for an old version, saved each mutation on its own and didn't wait for anybody's turn. Blood lost even when it was its turn, up to 20 times in a row, and waited longer after each. That space alone made the two as fast as they are now.
- **Blood only asked for its turn after three losses,** and forgot about it as soon as something was saved.

It's also why a mutation was now and then refused with "Server Error", by either server: onebase gives up after eight tries when it saves each on its own, and Blood after 20. With the change, none was refused.

One case got slower: mutations that compute for about 70 ms each, all on the same document, from eight clients on two Blood servers. 24 of them take 2.2 s and took 1.7. Most of what's lost there is time in which waiting mutations run only to find out what they'll ask for. That's of no use if they mostly compute, and it costs one server alone even more: 2.8 s.

Something worse went wrong until the same day. What a mutation changes is sent without waiting for the answer. If that lost against another server, and the app caught an error of the mutation that had asked for it, the `ROLLBACK TO` that undid this brought the whole transaction back to life in Postgres. It was saved, but the server had heard of the failure and ran the mutation **again**. So it was saved twice, and live queries missed the first time: they showed an old result. After such a failure, `ROLLBACK TO` isn't sent any more, and nothing can be saved (`send` in `postgres.blood`). It never happened with SQLite, nor in onebase. `compare/twice.ts` has looked for it since January 2, 2027: another program changes the same document there, and takes no turns.

**When the machine paused** for more than 100 ms at a bad moment, a server on Postgres stopped saving mutations until it was started again. That's fixed since January 2, 2027. A mutation that computes for 100 ms while others wait [is stopped](#mutations-that-take-long), and a pause counts as computing. But once the mutation was done, the same turn went on with the server's own work: the next mutation, or saving them all. If it was stopped there, that work was gone. The transaction stayed open, its documents stayed locked, and every mutation after it ended with "The database didn't answer in time" or went over its limit. The ordinary time limit could do the same, after a mutation that had returned and left something running that never ends. Now (`js/writes.ts`):

- **The server's own part of a turn has no limit.** It begins once the app's code has nothing more to do in that turn. Until then the mutation can be stopped and undone.
- **A mutation that's stopped takes its transaction with it,** and the others in it run again. Going back to its savepoint isn't enough: it may have been stopped while the server was noting down what the savepoint holds. In a test that stopped mutations all the time, 3 of 20 rounds counted wrong that way.

With the limit at 2 ms instead of 100, and mutations stopped at random moments too, one server and two took 145,000 calls. Everything a client was told is saved was there once, nothing else was, and no call took over 0.3 s. Before, such a server was stuck after three stops. One server alone is as fast as before for ordinary mutations. Those that only onebase's own code can run cost about 1% more CPU time (20 starts of each version, ±0.5%).

### Small reads

Until December 27, reading one document of somebody signed in was 1.8 times as fast as in onebase over sockets, and slower than onebase over HTTP. Calls per second from 120 clients, the median of three rounds of one second, by turns with onebase. Postgres had other cores of the same machine to itself:

| | onebase, 2 cores | **Blood, 2 cores** | onebase, 1 core | **Blood, 1 core** |
|---|---|---|---|---|
| Read one document | 10,905 | **59,375** | 9,104 | **44,462** |
| Read a list | 8,828 | **70,735** | 7,133 | **42,369** |
| List one's own documents | 8,369 | **81,661** | 8,172 | **69,406** |
| Read one of them | 11,988 | **58,397** | 11,351 | **35,520** |
| The URL of its picture | 9,556 | **44,692** | 9,579 | **25,710** |
| A query that calls another | 11,549 | **41,520** | 11,975 | **27,100** |
| Read one, over HTTP | 4,394 | **40,163** | 4,084 | **24,203** |
| Change one | 241 | **1,132** | 232 | **955** |
| Change one, over HTTP | 296 | **913** | 250 | **1,002** |

That's 2.3 to 8.5 times as many on one core and 3.1 to 9.8 on two. All but two rows are over sockets.

- **Queries have a short way here too** (`js/remote.ts`), like [those on SQLite](#how-reads-got-faster). onebase passes each through its pool, a transaction, a time limit and a guard, which all wait for each other. What they left behind referred to itself in circles, and a third of the engine's time went into looking for such garbage. Now almost none does.
- **Who is calling is looked up where the query runs.** Over HTTP, onebase does that in two transactions before the query begins, and all of it ran in the first engine. Now the token goes to an engine for queries together with the call, and one statement in the query's own transaction finds the session and the user. Nothing is remembered, so signing out holds at once, also at another server. If a session is over, unused for a day (then it's prolonged), or its user is gone, the whole request goes to onebase's own code.

### How it connects

The client is written in Blood, and there's no other: `libpq` isn't needed. It encrypts with the system's OpenSSL 3 (`libssl3` in Debian, Ubuntu and Alpine; `engines/tls.c`), which is loaded when a database first wants encryption.

`sslmode` means what it means to `libpq`, and `sslrootcert` too: a file, `system`, or `~/.postgresql/root.crt` if it's there.

| `sslmode` | Encrypted | Who the server is |
|---|---|---|
| `disable` | no | not checked |
| `allow` | only if the server refuses it otherwise | as below |
| `prefer`, the default | if the server can; without if that fails, also when its certificate is wrong | as below |
| `require` | always | checked only if there's a root certificate |
| `verify-ca` | always | its certificate has to come from somebody you trust |
| `verify-full` | always | and has to be for this host |

Use `verify-full` for a database elsewhere. With less, somebody on the network can claim that the server has no encryption, or be the server. If the file in `sslrootcert` isn't there, `require` connects without a check, as with `libpq`, but says so in the log. One thing is stricter: OpenSSL doesn't take a certificate for `*.internal`, with a single name after the star.

The rest of an address, the variables and the files work as with `libpq` too (`target.blood`):

- **Several servers:** `postgres://user:password@one,two:5433/db` tries them in this order, each for `connect_timeout` seconds (10). Every new connection starts with the first again. With `target_session_attrs=read-write` or `primary`, one that only follows another is passed over. One that refuses the password isn't.
- **A socket on the same machine:** `postgres:///db?host=/var/run/postgresql`. Without a host, that folder or `/tmp`.
- **Variables:** `PGHOST`, `PGPASSWORD`, `PGSSLMODE` and the others for these settings. What the address says wins.
- **Passwords:** from the address, `PGPASSWORD` or `~/.pgpass` (or `passfile`). Letters outside ASCII are normalized first, as Postgres does.
- **A certificate of your own:** `sslcert`, `sslkey` and `sslpassword`, or `~/.postgresql/postgresql.crt` and `.key`. Certificates that no longer count: `sslcrl`, `sslcrldir` or `~/.postgresql/root.crl`.
- **Also** `hostaddr`, `options`, `application_name`, `sslsni`, `ssl_min_protocol_version`, `ssl_max_protocol_version`, `keepalives` and what belongs to it, and `tcp_user_timeout`.

The server doesn't start with a setting it doesn't know, and says which: `service`, `require_auth`, `requirepeer`, `load_balance_hosts=random`, `sslnegotiation=direct`, and signing in with Kerberos, for example. Two things differ from `libpq` on purpose. If a list named in `sslcrl` isn't there, it refuses to connect, where `libpq` connects without a word. And if one of several servers accepts a connection and hangs up, it goes on to the next.

Like `libpq`, it sends an MD5 or a clear password to a server that asks for one, even without encryption. `sslmode=verify-full` keeps others from being that server, and so does `channel_binding=require`.

**The password is tied to the encrypted connection** when the server can do that (channel binding, `SCRAM-SHA-256-PLUS`), as with `libpq`. With `sslmode=require`, somebody in the middle with a certificate of their own is then found out while signing in, even if nobody checks certificates. By default that has two gaps, here and in `libpq`: they can ask for the password in the clear instead, and get it, or let everybody in without one. `channel_binding=require` in the address closes both, and refuses every server that can't do it; `disable` turns it off. Some proxies in front of a database can't. A certificate signed with Ed25519 has nothing to tie the password to, so there it's `disable` or no connection. `verify-full` protects without any of this.

Blood's cryptography is unaudited. Here it only does the sign-in, in [`src/scram.blood`](src/scram.blood) with HMAC and SHA-256, or MD5 if the server asks for that. With SCRAM the server has to prove that it knows the password too. It never encrypts anything, and the certificate's hash comes from OpenSSL.

- **If the database stops answering,** health checks and live results that are already there go on. Everything else gets an error after 30 seconds at most. When it isn't known whether a write was saved, the error says so.
- **If a query takes longer than 10 seconds** on Postgres though the database answers, the error names the time limit, as in onebase. That goes for those that actions and HTTP routes run, too. A server that has just started has one engine for queries, with a few connections: when endless queries hold those, the next ones are told that the database didn't answer in time.
- **Writes have one engine:** see [Mutations that take long](#mutations-that-take-long).
- **Not tested:** a hosted database, connection poolers and long runs. Encryption was only tried with certificates made for it.

## Who may call, and how often

`ONEBASE_RATE_LIMIT`, `ONEBASE_TRUST_PROXY`, `ONEBASE_DASHBOARD` and `ONEBASE_ADMIN_HOST` mean the same as in onebase. The app sees a client's real address, or behind a proxy the one the proxy gives. The dashboard is at `/_admin`.

An HTTP route may answer with a stream. Its parts are sent as they're made, and the app waits while a client is slow to read them. When a client leaves, the request's `signal` says so.

## Deploys

`onebase deploy`, `--dry-run` and `--rollback` work as they do with onebase, with the same CLI: functions, schema, crons, HTTP routes, components, sign-in and the frontend change without a restart. A restart runs what was pushed last, `ONEBASE_DEPLOY=off` turns deploys off, and `/api/health` says which one runs. With Postgres, a deploy to one server reaches the others on the same database, onebase and Blood together too.

A push goes through these steps:

1. **The code loads in an engine of its own,** on its own thread. If it fails, never ends or takes too much memory, the push is refused and the old code goes on.
2. **The first engine loads it too,** checks the documents and saves the deploy in one transaction. Nobody else writes from then until its code is in place, or a write by the old code would be missing from a new index. Mutations that waited run the new code, or are told that it no longer has them.
3. **The event loop swaps its engines** before it passes on any answer from the new code, or says that the deploy is done. Results that were kept are forgotten and live queries run again. A slow query that began with the old code starts over.

What was pushed imports onebase and Node's modules from the server (`js/deploy.ts`), so the server's own bundle has all of them now. That made it about 120 KB larger, an idle server 2 MB larger, and reads that aren't kept up to 4% slower than before.

What differs from onebase:

- **Limits while loading:** 5 seconds without a pause and 48 MB of memory, where onebase has none. Code that never ends stops onebase.
- **Code loads several times,** once for each engine. Whatever it does while it loads happens each time.
- **Node modules** are only those that `js/build.ts` lists. A push that imports another one is refused.
- **The app given at the start** can't use `await` at its top level. Pushed code can.
- When code can't be read at all, the error is QuickJS's and worded differently.

To start with nothing and push the app later, make the bundle from an empty folder. The [programs to download](#download-it) have such a bundle inside.

## Files

Files don't have to fit in memory, neither on their way in nor out.

- **Downloads:** onebase's code decides what to answer, and the event loop sends the file from the disk with `sendfile`. Parts that aren't in memory yet are first read by a thread of their own, so nobody else waits for the disk.
- **Uploads** go to onebase's code in pieces as they arrive, and it checks and hashes them. Other threads write them to the disk. When either falls behind, the server stops reading from that client: at most 512 KB of each upload wait here, less when there are many. `ONEBASE_MAX_UPLOAD` works as in onebase, 1 GB by default.
- **S3-compatible storage** gets them in parts of 5 MB, and eight uploads at a time may collect one. Anything smaller goes in one piece.

Eight files of 60 MB at once, on ten cores, next to a client that writes:

| | onebase | Blood |
|---|---|---|
| Uploads: memory, before → at most | 69 → 109 MB | 27 → 33 MB |
| Uploads: time | 1.0 s | 0.6 s |
| Uploads: how long the other client's writes took, median | 93 ms | 3.5 ms |
| Downloads: memory at most | 109 MB | 33 MB |
| Downloads: time | 0.39 s | 0.36 s |
| 24 uploads of 20 MB into S3 at once: memory at most, two runs | 411 and 282 MB | 176 and 188 MB |

With 2 cores and 512 MB, 300 uploads of 20 MB at once all arrived, and so did 300 downloads, half of them by slow clients. Other clients' writes took 5 and 2 ms (median), and at worst 137 and 390 ms. With a disk that reads 20 MB a second, others waited 1 ms during downloads (median); without the thread for reading it was 195 ms.

A client that stops sending, or doesn't take what it asked for, is let go of after two minutes. What it had sent is removed. If the server itself is killed, the half-sent files are removed after the next start, once nobody has added to them for ten minutes.

Bodies for an app's own HTTP routes pass through in pieces too, if they're larger than 1 MB or don't say how long they are. A route that reads `req.body` bit by bit can take any size up to the limit: eight of 90 MB at once took 77 MB of memory, and 1,900 MB in onebase, which reads them whole first. A route that wants everything at once, with `req.arrayBuffer()` for example, can have 40 MB on a server with 512 MB. Together such bodies may take a sixth of the memory. After that, clients are told to try again.

## Large answers

Many clients that read large results slowly used to fill the memory. An answer was copied for each client and once more into the system's buffers, and when the server noticed, it was too late: with 512 MB it could end, or refused everybody, those with small requests too.

- **One copy for everyone** (`texts.blood`). A result of more than 64 KB isn't copied for each client that gets it. While it's on its way to somebody it also answers whoever asks next, until something it read is written.
- **Little in the system.** It takes at most 256 KB for each client beyond what's already on its way.
- **Large ones wait for room.** On their way they may take half of the memory, without the 64 MB that are kept free: 224 MB of 512. The server remembers which functions lately had large results, and their next calls wait until there's room, while others go on. After 15 seconds they're told to try again. When others wait, a client that has taken nothing for 5 seconds is disconnected.
- **In turns.** Each client gets 256 KB at a time and all of them 8 MB, before small requests have their turn.

Clients that pause after each piece they read, for 4 seconds, with 512 MB:

| | Answered, before → now | Told to try again | Memory at most |
|---|---|---|---|
| 200 clients, the same 5 MB, a pause of 200 ms | 209 → 400 | 3,053 → 0 | 466 → 170 MB |
| 1,000 clients, the same 1 MB, 200 ms | 5,040 → 5,521 | 412 → 0 | 440 → 333 MB |
| 200 clients, 5 MB of their own, 100 ms | 318 → 274 | 0 → 0 | 328 → 222 MB |
| 100 clients, 20 MB of their own, 5 ms, on ten cores | the server ended → 127 | → 0 | 512 → 235 MB |

In the third row clients wait for each other now, which costs some answers and keeps 100 MB free.

To 50 clients that read at once, on two cores, the same 5 MB go out at 6.0 GB/s instead of 1.9, and the same 1 MB at 4.5 instead of 3.5. Next to 200 that read the same 5 MB, a small read takes 4 ms instead of 13 (median). When everyone wants another result, making it takes the time, and that's as fast as before.

2,000 clients that all read the same 5 MB from two cores were all served, with 226 MB at most. When each wanted another 5 MB, half were told to try again.

## Languages and regions

QuickJS has no `Intl`, and its `toLocaleString()` ignored what it was asked for without saying so: 1234567.891 in US dollars came out as `1234567.891`. Now the server has `Intl`, and everything that depends on a language: `toLocaleString()` of numbers and dates, `localeCompare()` and `toLocaleUpperCase()`. They answer as in onebase.

The answers come from [ICU](https://icu.unicode.org) 79.1, the library that Bun uses too, compiled in with its data for all languages. An older one would write many things differently: with ICU 74, one answer in nine wasn't onebase's. `engines/intl.c` only asks ICU. What JavaScript's rules say about options, defaults and errors is in `js/intl.ts`.

Requests per second on December 28, 2026, one core, 50 clients, the median of three rounds by turns. Each is an action that does this once:

| | onebase | **Blood** | |
|---|---|---|---|
| Write 20 prices and 20 dates with `toLocaleString()` | 5,744 | **17,036** | 3.0x |
| The same with two formatters made in each call | 19,127 | **25,624** | 1.3x |
| Sort 100 names with `localeCompare()` | 37,625 | **26,452** | 0.7x |

- **Sorting names is slower,** because QuickJS takes longer to call the function that compares two of them. The comparing itself is done in C.
- **What it costs:** the program is 34 MB instead of 5, most of it data. It's read when it's needed and shared by all engines, so an idle server takes 5 MB more memory. It starts in 120 ms instead of 108. Other calls are as fast as before.

These still differ from onebase:

- **Years before a calendar's first,** in the Islamic and Coptic ones: `669 Before Hijra` in onebase is the year -668 here.
- **Ranges of dates that run backwards** to before 1582. Bun writes the end in the Julian calendar, this server doesn't.
- **Time zones long ago.** Where clocks weren't a whole number of minutes from UTC, as in Riyadh before 1947, `toString()` of a `Date` is up to a minute off. `Intl` has it right.

The Chinese calendar was among them: ICU computes the new moons and puts some of them on the wrong day, which Bun corrects. Now `engines/icu.patch` does too, and every day from 1899 to 2100 has the same date in both servers. Chinese New Year 2027 is on February 6.

## Dates and times with `Temporal`

`Temporal` is JavaScript's newer way to work with dates, times, durations and time zones. Bun has it and QuickJS doesn't, so here it's written in Blood, with all 16 calendars that Bun knows:

- `temporal.blood` does the calculating: days and months, rounding, differences, and reading and writing ISO 8601.
- `engines/temporal.c` connects it with the engine, and asks ICU when a time zone changes its clocks and how long the months of a calendar are.
- `js/temporal.ts` has the classes, and what JavaScript's rules say about options, defaults and errors.

It passes all 6,725 of test262's tests for it. Bun passes 6,724.

A call takes 0.5 to 3 µs. That's slower than in Bun, where most take less than 0.6, and little next to reading a document. With Chinese dates it's faster: 2 µs instead of 60 to add a month. All of it together makes the server start 6 ms later and take 1 MB more memory.

Where the two give different answers, onebase's is a mistake of Bun's:

- **`Duration.total()`** in months or years counts calendars with 13 months as if they had 12: 4,000 days back in the Coptic calendar are -147.9 months there and -142.4 here. Bun's own `until()` says 142 months and 12 days.
- **`Duration.toString()`** with nine digits turns `PT100H90M` into `PT101H30M`. It should only do that when it rounds.
- **The day that Samoa and Kiritimati skipped:** rounding a few seconds next to it gives a day and a few seconds. Here it's an error.

The errors are of the same type, but not always worded the same. And `Temporal.Now` counts in milliseconds, as `Date.now()` does, where Bun's has nanoseconds.

## Stopping it

`SIGTERM` or `SIGINT` (Ctrl-C) stops the server as it stops onebase:

1. No new connections are accepted, and no more scheduled jobs start.
2. Calls and jobs that run have up to 10 seconds to end, and clients get their answers. Those that are connected can still call meanwhile. Uploads finish too, which onebase cuts off.
3. What still runs then is cut off, and the server says so. A job that was cut off runs again after the next start.
4. With SQLite, everything is moved from the log into the database file, so that file alone can be copied. The exit code is 0.

A second signal ends it at once. If nothing runs, it takes about 20 ms, whoever is connected. [`compare/stopping.ts`](compare/stopping.ts) compares all of this with onebase.

## Options

`onebase serve --blood` sets them as for onebase's own server. This program reads them from variables.

- **Allowed origins** (`origin.blood`), `ONEBASE_CORS`: a page from elsewhere gets answers without the headers that let it read them, and no socket. Without a list any page may call functions, but the answer to a sign-in goes to your own site and `localhost` only.
- **Time limits** (`times.blood`), `ONEBASE_QUERY_TIMEOUT`, `ONEBASE_MUTATION_TIMEOUT` and `ONEBASE_ACTION_TIMEOUT`: `30s`, `2m`, or `off`. They're for all of a call, waiting included, and the errors are onebase's. One that's set also replaces the 5 seconds that a function may compute without a pause. Without one, those stay.

[`compare/options.ts`](compare/options.ts) compares both with onebase.

### Backups

With `--backup`, onebase takes them, not this program: it's started for each one as `onebase backup`, a process of its own that lets this one go first, and does what it does for its own server. So a backup is the same whichever server runs, and `onebase restore` doesn't care.

- **When:** 5 seconds after the start, then every `--backup-every`, never two at once.
- **Meanwhile** writes go on. SQLite's log can't start over while the database is copied, so it may grow by 256 MB freely and by 16 MB a second after that, as in onebase. Writes that go faster have to wait.
- **When the server stops,** a backup under way is given up, and its copy of the database deleted.
- **Only with `--blood`,** since this program doesn't know where onebase is. It refuses `ONEBASE_BACKUP` without it.

## What's missing

- **For languages and regions** [very little](#languages-and-regions).
- **The dashboard** doesn't say when a newer onebase is out. Queries appear in its logs up to a quarter of a second late, and when there are very many, only the first 250 of each quarter of a second from each engine. The counts have them all.
- **Live queries** run again in a few cases where onebase knows better: for a document created in the same moment as the last one of a page, and for one that reads more than 200 parts of indexes. Clients don't notice: an answer that didn't change isn't sent.
- MySQL and libSQL.

Also, Blood calls itself early pre-alpha, changes without compatibility, and has unaudited cryptography. The C functions of SQLite and the JavaScript engine, and those in `engines/`, are outside what its compiler can check.

[MIGRATION.md](MIGRATION.md) is the plan from here.

## Writes side by side

It follows the rules onebase has since [#89](https://github.com/abdullah-bl/onebase/pull/89). Nested mutations of one caller take turns, so a failing one undoes only its own writes. What a function starts after it has returned is refused. An error that nobody handled, as after a forgotten `await`, is logged with the function's name, and the server goes on. Waiting for turns made a message sent about 3% slower than in the table above, which was measured before.

## What was checked

Each of these makes the same calls to onebase and to this server and compares every answer and error message. When a server with SQLite stops, its database has to pass SQLite's `integrity_check`, which also finds an index that doesn't say what the documents do.

- [`compare/features.ts`](compare/features.ts), 214 answers: indexes, ranges, filters, text search, pages, nested calls, wrong arguments.
- [`compare/writes.ts`](compare/writes.ts), 2,500 answers: odd values, every form of query right and wrong, signed-in requests over HTTP before and after signing out, functions that call each other three deep, scheduled jobs, live queries and single documents that are followed while they change, the call log and its counts, what an app can do with `ctx`, how many steps each call takes, and hundreds of made-up mutations that write side by side, also after they have returned or failed. 6,000 more of those didn't differ either. On Postgres the made-up ones are left out: what comes back first depends on the network, and there onebase differs from itself just as often.
- [`compare/calls.ts`](compare/calls.ts), 19 answers: queries in the dashboard's logs and counts, over HTTP and sockets, live, from the cache, and failing in every way.
- [`compare/endless.ts`](compare/endless.ts): endless mutations next to other writes, called by clients, actions, jobs and other mutations. No confirmed write was lost, and nothing of a mutation that was only tried was saved.
- [`compare/stopping.ts`](compare/stopping.ts): stopping while nothing runs, during calls and jobs of every kind, while 20 clients go on writing, with an endless action and job, and with two signals. Every answer that was under way arrives, no confirmed write is lost, and no job is lost or done twice. On SQLite and Postgres.
- [`compare/serve.ts`](compare/serve.ts): one app and one data folder, served by `onebase serve` and `onebase serve --blood` in turn. Documents, files, variables and deploys stay. On SQLite and Postgres. Then backups under writes, one of them restored and one cut off, and `onebase dev --blood`.
- [`compare/options.ts`](compare/options.ts), 404 checks on SQLite and 155 on Postgres: allowed origins and time limits.
- [`compare/actions.ts`](compare/actions.ts), 159 answers: actions and HTTP routes, every kind of value they can get and give, URLs and headers, what they call, their errors and what they log. Once on threads of their own and once in the first engine, and on SQLite and Postgres. In the first engine a function, a symbol or an object of the app's own class may pass between functions, which threads refuse: those nine cases are left out there. Then endless and greedy ones next to other calls, also one that used to be quick and one that calls something endless. After 60,000 short ones memory is where it was. On SQLite also mutations side by side, one of which goes over a limit, and `kill -9` in the middle of many.
- [`compare/bodies.ts`](compare/bodies.ts), 81 answers: large bodies for an app's own routes, with and without a length, read whole, bit by bit, halfway or not at all, sent back while they arrive, and clients that leave. Then memory, and how long others wait.
- [`compare/platform.ts`](compare/platform.ts), 91 answers: scheduler, crons, HTTP routes, variables, `fetch`, timers, components, accounts over HTTP and sockets, files, `kill -9`, and a new schema.
- [`compare/heavy.ts`](compare/heavy.ts): actions, routes and queries that compute a lot, which run in Bun, against onebase's: values of every kind, errors, files, variables, calls, bodies, who is signed in, logs, live queries, endless ones and one that quits. Then that process is killed, stopped with the server and without it, left without work, turned off, and can't start. On SQLite and Postgres.
- [`compare/groups.ts`](compare/groups.ts): 47 kinds of mutations that search and change the same documents, also within bounds and right at them, by the time, by what another document says, and by what they compute, called in bursts, against the same calls one by one on onebase. Every answer, the live queries and all tables have to be the same. Then two servers on one database, also onebase and Blood: no task taken twice, no number counted twice. On SQLite and Postgres.
- [`compare/ranges.ts`](compare/ranges.ts): live queries that read a part of an index, which only run again if something is written there. 120 made-up ones at a time are followed while documents of every kind come, go and move, and after each write all are asked again and compared. In more than 50,000 rounds of writes on SQLite, 4,000 of them with deploys that change the indexes meanwhile, and 5,000 on Postgres with a second server, no answer was old. It also counts which run again for a write that concerns some of 240. Then 100 clients come at once, three times, half of them are cut off, and what the rest have is worked out from the documents.
- [`compare/files.ts`](compare/files.ts), 363 answers: files in S3-compatible storage, here SeaweedFS, also in parts, 24 at once, and when it's down, silent or cut off halfway. 41 signed links are the same as those of Bun's own client. AWS and R2 themselves weren't tested.
- [`compare/answers.ts`](compare/answers.ts), 42 answers: results around and far over the size from which they aren't copied, over HTTP and sockets, for clients that read slowly or leave halfway, and live ones that change meanwhile. On SQLite and Postgres.
- [`compare/large.ts`](compare/large.ts), 29 answers: files of 60 MB up and down, parts of files, bodies without a length or over the limit, clients that leave halfway, files missing on the disk. Then memory, and how long others wait.
- [`compare/check.ts`](compare/check.ts), 67 checks: the protocol, limits on what one call may read and write, concurrent writes, `kill -9` during writes, a database passed from onebase to this server and back, and vector search against a plain comparison of every vector. No answered write was lost, also not in 200 more kills while the log was being moved. A power cut wasn't tested.
- [`compare/undo.ts`](compare/undo.ts): 20,000 mutations, of which a quarter fail in one of nine ways, most after they have written, next to others in the same transaction. Then `kill -9`. Everything answered was there and nothing of the others. It was also run with a disk that refuses some writes or does half of them, and with 38 deploys meanwhile (`DEPLOYS=1`).
- [`compare/twice.ts`](compare/twice.ts), on Postgres: clients of two servers, of one kind or one of each, change the same documents all the time, also in mutations that fail and are caught. Everything a client was told is saved has to be there once, no mutation may fail for losing, and every notice has to say that its server takes turns. Then another program changes the same document, which takes no turns.
- [`compare/pauses.ts`](compare/pauses.ts), on Postgres: one server and then two are paused for 115 ms again and again while clients write. Everything a client was told is saved has to be there once, and no call may take longer than 8 seconds. Then a mutation returns and leaves something running that never ends, and the server has to go on saving after it.
- [`compare/http.ts`](compare/http.ts), 23 answers: bodies in chunks, however they're cut and with other requests behind them, connections that end after one request, and IPv6. Then 11 broken ones that a proxy in front could take for something else: each is refused and the connection closed.
- [`compare/doors.ts`](compare/doors.ts), 59 answers: calls over the limit on every route, addresses made up by the client, live queries that have to wait, and the dashboard's files.
- [`compare/streams.ts`](compare/streams.ts), 13 checks: parts that arrive as they're made, answers that break off, clients that leave or don't read, 200 MB, and the dashboard's live events.
- [`compare/deploy.ts`](compare/deploy.ts), 185 answers: pushes by onebase's CLI, 20 that are refused, rollbacks, restarts, variables, and a database passed on to the other server and back. Then 30 deploys while 30 clients read, write and watch, about 900,000 calls each time. No answer came from old code after a deploy was confirmed, and no confirmed write or index entry was lost. After 110 deploys memory was where it was after 10. And 17 deploys while 120 mutations at a time wait (`waiting`): none ran old code after a deploy, and none was missing from a new search index. And 9 deploys that add and drop an index while its documents change (`editing`).
- [`compare/intl.ts`](compare/intl.ts), 32,441 answers: numbers, prices, units, dates in 13 time zones and 11 calendars, ranges, lists, plurals, durations, sorting and names in 73 languages, with options drawn at random, and what's said about wrong ones. All were the same. Another 74,000 were compared with Bun directly: besides [what's known to differ](#languages-and-regions), two ranges in Turkish lira did, and the wording of one error. Of test262's 1,509 tests for languages, 1,386 pass, one more than in Bun, and 90 don't apply. With the compiler's checks for wrong use of memory nothing was found.
- [`compare/temporal.ts`](compare/temporal.ts), 33,000 answers of `Temporal` to questions drawn at random, in 16 calendars and 18 time zones, many of them close to where the clocks change. All were the same, as were another 297,000 but for nine: seven were Chinese and Korean dates tens of thousands of years ahead, where nobody knows the calendar, and in two Bun is wrong. The official tests were also run with the compiler's checks for wrong use of memory. Nothing was found.
- [`compare/cache.ts`](compare/cache.ts): results older than a confirmed write, shared random numbers, somebody else's answer, and memory. None were found, and memory stayed level for 600,000 calls.
- [`compare/postgres.ts`](compare/postgres.ts), 62 checks: 40 clients writing one document, made-up documents that have to come back as the same text, endless queries next to other calls, how many connections there are, two servers on one database, where each write has to see what the other server has just confirmed, 400 writes at once of which some fail, `kill -9` during writes, and a database that restarts or freezes. No answered write was lost. The first three comparisons were also run on Postgres, with the same result; of `writes.ts` that's 1,051 answers. Besides, connections were cut in the middle of an answer and right before or after a `COMMIT`, and the database was killed seven times: every confirmed write was there once, and none that was said to have failed.
- [`compare/signin.ts`](compare/signin.ts): every message a connection gets about who it is, in 14 situations, on SQLite and Postgres. Among them: a new token before the last one runs out, as onebase's client sends it for sign-ins from outside providers, a provider that can't be reached, a token that turns out to be void, and signing out while the last token is still being checked. That last one used to sign the client in again.
- [`compare/deltas.ts`](compare/deltas.ts): every message with [only what changed](#changes-to-large-results) in a live query's result, on SQLite and Postgres. Rows that come, go and move, characters of every length, results around the size where it begins, clients that come back with the right or a wrong name for what they have, and somebody else signing in. Then 6,000 random changes: every message was the same. onebase's own client showed the right result after every one of 3,000 steps with random changes, lost connections and sign-ins.
- [`compare/sessions.ts`](compare/sessions.ts), 83 checks on Postgres: every kind of request with a good and a wrong token, endless queries, several over one connection in one go or in pieces, sessions that are over, about to be, long unused or gone, a user who is removed or changed, and 50 sessions that end at another server while they're used here. None was still good after that, nor any of 1,000 more under load.
- [`compare/tls.ts`](compare/tls.ts), 440 situations: every `sslmode` with right, wrong, expired and foreign certificates, with the system's `libpq` next to it, which has to connect or refuse in the same places. The same for several servers with one that follows, sockets, variables, password files, certificates of one's own, lists of revoked ones and odd passwords. The same for every `channel_binding`, with eight kinds of certificates, every way to sign in, and somebody in the middle who passes the sign-in along, takes the offer to tie the password out, or asks for it in the clear. Then messages slipped in before the encryption starts, connections that break off or go silent in the handshake, documents of 12 MB, 3,000 calls at once, cancelling, a restart, and 150 times all connections cut.
- [`limits/stress.ts`](limits/stress.ts): endless and greedy functions, large uploads, clients that read large answers slowly or never, and searching while vectors change.
- The engine alone, with the compiler's checks for wrong use of memory: 2,290 odd mutations and 882 odd queries of `writes.ts`, and memory running out at 284 points of a mutation and 516 of a query, after which the engine has to answer as before. Nothing was found that's still there, and nothing was left behind.
- The `chat`, `jobs` and `notes-auth` examples run on it as they are. `chat` was used in a browser, the other two over HTTP.

### Is the patched QuickJS sound?

`engines/quickjs.patch` changes the engine that runs everybody's code, so it's tested on its own too, with the compiler's checks for wrong use of memory:

- [`compare/test262.ts`](compare/test262.ts) runs QuickJS's own tests and test262, the test suite of the ECMAScript standard. Of 82,550 runs 64 fail. They fail in the same way without the patch, and QuickJS lists them as known. QuickJS's own tests also pass with a garbage collection before every allocation.
- [`compare/memory.ts`](compare/memory.ts) lets each of 6,962 allocations fail in turn, once only that one and once all after it too, while six scripts are compiled and run. Afterwards the engine has to run the script as if nothing had happened, and nothing may be left behind. This matters because the server goes on with the engine after a function wanted too much memory.

The first found nothing. The second found nothing that the patch had broken, but a lot in QuickJS itself: it goes wrong in at least 390 of these cases without the patch. The patch now fixes all that were found:

- A built-in that was used for the first time just when memory ran out was `undefined` from then on, for every later call.
- `Promise.all`, `Promise.any` and `Promise.allSettled` left functions behind, and QuickJS ends the whole program if there are any when an engine is freed.
- Making an array of a new kind, compiling code and using a regular expression with named groups could read and write where they mustn't. Functions can compile code with `eval` and `new Function`.

The server ends a call moments after its memory has run out, so there's little time for any of this. An attempt to cause the first one with an app's own functions, on the server without these fixes, failed.

It's as fast as before. What isn't tested is what only happens in QuickJS after a long time or with much more memory.

### Is the patched SQLite sound?

`engines/sqlite.patch` changes how the server finds and writes everybody's data. [`compare/sqlite.ts`](compare/sqlite.ts) builds SQLite's own test program with the patch and without it, runs SQLite's tests on both, and compares how each file of tests ends:

| | Tests | Fail with the patch | Fail without it |
|---|---|---|---|
| All of SQLite's tests in Tcl ("full") | 1,709,638 | 0 | 0 |
| The quick ones, with a memory-mapped file as in the server | 396,632 | 19 | the same 19 |
| The quick ones, with the server's options for the compiler | 378,524 | 156 | the same 156 |
| Nearly all, with a memory-mapped file and a log in every test | 839,019 | 2,633 | 2,629 |

The last one was also run with the compiler's checks for wrong use of memory, which found nothing that the patch had caused. The script runs the second one and most of the last.

- With a log in every test, a few thousand tests fail, with the patch and without it: they were written for a database without one. It's still worth it, because the server always has a log, most of SQLite's tests don't, and the faster way to a page is only taken with one. The tests took it 34 million times.
- 17 files in the last row don't run the same number of tests. Sixteen of them let each step fail in turn, and with the patch there are more or fewer steps, mostly fewer. The other searches for random words. In one of the sixteen, `walfault.test`, up to five tests more fail on one side or the other: all of its tests of one kind fail with a log, and how many there are depends on what ran before, without the patch too.
- In the first row, five files have another number of tests too. They also let steps fail, or draw random numbers.
- Three files are left out of the last row. They wait without end for something that doesn't happen with a log.

SQLite's tests don't know of the UPDATE that leaves indexes alone, so [`compare/sqlite.c`](compare/sqlite.c) makes the same random changes with it and with an ordinary one, and checks that both databases are the same and that every index fits its table. This found a mistake: if a database had a trigger that changes an indexed field, the index wasn't changed with it. onebase makes no triggers, so no app was affected. It's fixed.

SQLite's authors have more tests that aren't public.

## Older results

The version ported by hand is compared with onebase and Rust in the [Rust experiment](../experiments/rust/README.md#results). [`limits/`](limits/README.md) has what happens on a small server.

## Download it

[Releases](https://github.com/abdullah-bl/onebase/releases) after 0.3.1 have `onebase_blood-linux-x64.tar.gz` for Intel and AMD, and `onebase_blood-linux-arm64.tar.gz` for ARM: 14 MB, 37 unpacked. The program starts empty, and [`onebase deploy`](#deploys) pushes an app to it:

```sh
./onebase_blood                 # or with a port, a database and an address: ./onebase_blood 8090 app.sqlite 0.0.0.0
# in the app's folder, with the key that the server put in admin.key:
ONEBASE_DEPLOY_KEY=<key> onebase deploy --url http://127.0.0.1:8090
```

- **Linux with glibc 2.34 or newer:** Debian 12, Ubuntu 22.04, RHEL 9, Amazon Linux 2023, and later ones. Alpine doesn't have glibc. The program is built on a newer Linux than those. `engines/compat.c` has the few functions that would keep it from starting there, and `BLOOD_NO_RELR=1` leaves out a way to write down addresses that only glibc 2.36 reads.
- **Any 64-bit processor.** It's built with `BLOOD_CPU=generic`, which was as fast as the usual build on the ARM machine where both were measured.
- **For `fetch`, passwords and signed tokens** it uses the system's libraries: `apt install ca-certificates libcurl4 libargon2-1 libssl3`.
- `NOTICES` has the licences of everything that's in it.

### With onebase serve

`onebase serve --blood` runs your functions folder on this server. It finds the program next to `onebase`, in `$PATH` or at `$ONEBASE_BLOOD`. It has to be from the same release as `onebase`, and newer than 0.4.2:

```sh
onebase serve --blood --port 8090
```

All other options mean the same, also those from `.env` files, and it uses the same data folder: leave `--blood` out, and onebase goes on with that data. `onebase` bundles the functions as for a deploy, writes them to `blood/app.js` in the data folder, and then becomes this program: there is one process, with one number, and signals go straight to it. The program reads that file through `ONEBASE_APP`. As with onebase, code pushed by `onebase deploy` comes before the folder, unless there's `--no-deploy`.

`onebase dev --blood` restarts it when a file changes, as `onebase dev` does with its own. Clients then see errors as they are, code that was pushed doesn't count, and running calls have one second to end.

### Checksums

`SHA256SUMS-blood` has the checksums, and `gh attestation verify <file> --repo abdullah-bl/onebase` says whether GitHub built a file from this repository. [`blood.yml`](../.github/workflows/blood.yml) builds them. It does the same for every change, with all the tests, and keeps those files for a week.

## Run it

The server is a native program with no Bun in it. To build it you need Blood 0.0.28, Clang 16 or newer, and Bun, which turns the TypeScript that its JavaScript engine runs into one file. The C sources aren't kept here. From this folder, this downloads SQLite 3.53.2, QuickJS 0.19.0 and ICU 79.1 (34 MB), checks that they're the right ones and puts them in `vendor/`:

```sh
sh engines/sources.sh
```

ICU's license asks that its notice, `vendor/icu/LICENSE`, goes along with the program when you pass it on.

Then compile ICU and the JavaScript engine. This takes about a minute with 20 cores and also needs `llvm-profdata`, which comes with Clang, and `patch`. ICU is compiled only the first time:

```sh
sh engines/build.sh
```

For `fetch`, passwords and signed tokens the server uses the system's `libcurl`, `libargon2` and `libcrypto`, once an app needs them, and `libssl` for encrypted connections to Postgres.

```sh
blood pkg fetch     # Blood's own http and pg, the first time
blood test
blood build -o onebase_blood
bun js/build.ts compare/onebase app.js     # turns the app into one file; needs `bun install` at the top
./onebase_blood app.js 8090 app.sqlite
```

With a built program as a third argument, `js/build.ts` puts the app inside it. Then it's one file that needs no other:

```sh
bun js/build.ts compare/onebase app onebase_blood
./app 8090 app.sqlite
```

This makes the file to download and tries it on other systems, which takes Docker and `../dist/onebase`:

```sh
BLOOD_CPU=generic BLOOD_NO_RELR=1 blood build -o onebase_blood
bun pack.ts download
bun compare/download.ts download/*.tar.gz debian:bookworm-slim ubuntu:22.04
```

To compare it with onebase, run `bun install && bun run build:binary` at the top of the repository, then the following here. [`compare/all.ts`](compare/all.ts) runs most comparisons, and [CI](../.github/workflows/blood.yml) does that for every change, on Intel and on ARM.

```sh
export BLOOD_SERVER=$PWD/onebase_blood BLOOD_APP=$PWD/app.js ONEBASE_SERVER=$PWD/../dist/onebase
bun compare/all.ts     # COMPARE_PG=postgres://user:password@host:port for the ones on Postgres too
SECONDS=1.2 SERVER_CPUS=5-9 LOAD_CPUS=15-19 bun compare/bench.ts
bun js/build.ts compare/kinds kinds.js && export BLOOD_APP=$PWD/kinds.js
bun compare/undo.ts
SERVER_CPUS=5-6 LOAD_CPUS=15-19 bun compare/kinds.ts     # kinds of reads and writes
bun js/build.ts compare/postgres postgres.js && BLOOD_APP=$PWD/postgres.js bun compare/tls.ts     # needs Docker and openssl
bun compare/memory.ts     # QuickJS alone, when memory runs out; a minute
bun compare/test262.ts quickjs     # QuickJS alone; the file says what to download
bun compare/sqlite.ts sqlite-src   # SQLite alone; the same
```

Choose CPU numbers that suit your machine, or leave them out.

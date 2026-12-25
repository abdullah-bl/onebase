# onebase in Blood: an experiment

How much could onebase gain from being rewritten in [Blood](https://github.com/anomalyco/blood)? This is a small server that answers the question without a full rewrite. It isn't a product, and nothing in `src/` uses it.

It speaks onebase's [client protocol](../../docs/client-protocol.md): queries and mutations over HTTP and WebSocket, live queries, and SQLite storage. onebase's own browser client works with it unchanged. The app's five functions, and a `ping`, are ported by hand from TypeScript in `functions.blood`.

## Results

December 25, 2026, on an NVIDIA DGX Spark (arm64, Linux). Median of three rounds, with 100 connections. Each server had five cores to itself and the load came from five others. onebase is commit `9381d54`, compiled with Bun 1.5.0. Blood is 0.0.23.

| | onebase | Blood | |
|---|---|---|---|
| Executable | 147 MB | 5.2 MB | 28× smaller |
| Memory, idle | 50 MB | 7 MB | 7× less |
| Memory, peak | 154 MB | 44 MB | 3.5× less |
| Start | 64 ms | 32 ms | 2× faster |
| `ping`, per second | 76,363 | 188,839 | 2.5× more |
| Read 50 messages, per second | 17,423 | 24,747 | 1.4× more |
| The same read, repeated through `/api/query` | 76,275 | 24,771 | 3× **fewer** |
| Send a message, per second | 20,581 | 23,579 | 1.15× more |
| Live update to 500 clients | 4.1 ms | 3.5 ms | 1.2× faster |

- **These flatter Blood.** It has no accounts, call log, metrics, dashboard, schema checks, scheduler, files or search, and its functions are compiled rather than loaded from a user's TypeScript. onebase does that work, or checks whether it has to, on each call.
- **onebase wins repeated reads** because it caches them. This server has no cache.
- **Blood's SQLite may be what holds reads back.** They cost 41 µs of CPU here, 5 of them for HTTP. Real SQLite (3.54.1, through Bun) returns the same 50 rows in 14 µs. That's a comparison, not a profile.

## What a real rewrite would still have to solve

1. **Running users' TypeScript.** Blood has no JavaScript engine. Keeping Bun beside it gives up most of the savings in memory and size.
2. **Existing databases.** Blood's SQLite won't write to a database with an index on an expression, and every onebase index is one. This server copies the indexed field into a column instead.
3. **MySQL and libSQL.** Blood has a client for Postgres only.
4. **Trust.** Blood calls itself early pre-alpha, changes without compatibility, and has unaudited cryptography.

## What was checked

`compare/check.ts` runs the same checks against both servers, and both pass: the protocol, concurrent writes, errors, a client that stops reading, and `kill -9` during writes. No answered write was lost, and real SQLite finds nothing wrong with the file Blood wrote. A power cut wasn't tested.

## Run it

You need Blood 0.0.23, Clang 16 or newer, and Bun. From this folder:

```sh
blood test
blood build -o onebase_blood
./onebase_blood 8090 app.sqlite
```

To compare the two, run `bun install && bun run build:binary` at the top of the repository, then here:

```sh
export BLOOD_SERVER=$PWD/onebase_blood ONEBASE_SERVER=$PWD/../../dist/onebase
bun compare/check.ts
SECONDS=1.5 SERVER_CPUS=5-9 LOAD_CPUS=15-19 bun compare/bench.ts
```

Choose CPU numbers that suit your machine, or leave them out.

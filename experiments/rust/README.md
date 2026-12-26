# onebase in Rust: an experiment

The first draft of the [Blood server](../../blood/README.md) again, in Rust: the same small server without its vector search, the same functions ported by hand, the same checks and load. It isn't a product, and nothing in `src/` uses it.

Both use the real SQLite, with onebase's own table layout, indexes and ids. onebase and these servers can carry on with each other's database files. They also cache repeated reads, as onebase does.

## Results

December 25, 2026, on an NVIDIA DGX Spark (arm64, Linux). Median of three rounds, with 100 connections. Each server had five cores to itself and the load came from five others. onebase is commit `9381d54`, compiled with Bun 1.5.0.

| | onebase | Blood 0.0.23 | Rust 1.97 |
|---|---|---|---|
| Executable | 147 MB | 1.9 MB | 1.9 MB |
| Memory, idle | 50 MB | 3 MB | 3 MB |
| Memory, peak | 143 MB | 18 MB | 20 MB |
| Start | 61 ms | 27 ms | 37 ms |
| `ping`, per second | 76,418 | 184,987 | 164,766 |
| Read 50 messages, per second | 17,093 | 52,007 | 42,980 |
| The same read, repeated through `/api/query` | 77,403 | 140,233 | 116,901 |
| Send a message, per second | 20,688 | 27,416 | 30,253 |
| Live update to 500 clients | 3.8 ms | 2.9 ms | 2.4 ms |

Blood and Rust use the same SQLite version, nearly the same build settings (`.cargo/config.toml` here, `package.blood` there) and the same design, so most of what separates them is the language and its libraries. That is 10 to 20% either way. onebase uses the SQLite that comes with Bun.

[`limits/`](../../blood/limits/README.md) has what happens on a small server, with Convex too.

These flatter Rust and Blood. Neither has accounts, a call log, metrics, a dashboard, schema checks, a scheduler, files or text search, and their functions are compiled in rather than loaded from a user's TypeScript.

### Databases and files without a server

One-off programs, not kept here, did the same work through each language's client. For Blood's SQLite that is its own rewrite, not the real one it uses above. The others are Bun's own, Blood's `pg` and a hand-written S3 signer, and Rust's `tokio-postgres` and `object_store`. Postgres 17 and SeaweedFS ran on the same machine. Operations per second, with CPU time for each in brackets:

| | Bun | Blood | Rust |
|---|---|---|---|
| SQLite, read 50 rows | 61,142 (17 µs) | 30,959 (32 µs) | 84,098 (12 µs) |
| SQLite, one write per commit | 19,917 (17 µs) | 13,426 (26 µs) | 19,784 (14 µs) |
| Postgres, read 50 rows | 26,602 (23 µs) | 29,318 (17 µs) | 26,022 (17 µs) |
| Postgres, write | 3,322 (30 µs) | 3,618 (29 µs) | 3,719 (17 µs) |
| S3, upload 64 KB | 3,163 (54 µs) | 3,321 (87 µs) | 3,350 (35 µs) |
| S3, download 64 KB | 8,922 (54 µs) | 8,542 (129 µs) | 8,481 (42 µs) |

Over a network the language hardly changes the speed. It changes how much CPU each call costs the server.

## What a real rewrite would still have to solve

1. **Users' functions.** Compiled in, as here, every change means a build and a restart, and one bad function can take the server down. Running TypeScript needs a JavaScript engine inside the server, which this doesn't measure.
2. **Components.** All of onebase's are TypeScript, so they need that engine too, or porting.
3. **Everything else.** onebase's engine is about 14,000 lines.

## Run it

You need Rust, a C compiler (to build SQLite) and Bun. From this folder:

```sh
cargo build --release
./target/release/onebase-rust 8090 app.sqlite
```

To compare it with onebase, run `bun install && bun run build:binary` at the top of the repository, then here:

```sh
export RUST_SERVER=$PWD/target/release/onebase-rust ONEBASE_SERVER=$PWD/../../dist/onebase
bun ../../blood/compare/check.ts
SECONDS=1.2 SERVER_CPUS=5-9 LOAD_CPUS=15-19 bun ../../blood/compare/bench.ts
```

Set `BLOOD_SERVER` too to include that one. Choose CPU numbers that suit your machine, or leave them out.

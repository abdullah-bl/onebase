// What a read on Postgres costs, and what it leaves behind (PostgresDriver.read). Runs when TEST_POSTGRES_URL is set.

import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { createDriver, type Exec } from "../src/engine/driver";
import { defineSchema, defineTable, mutation, query } from "../src/server";
import { v } from "../src/values";
import { openRuntime } from "./helpers";

const URL_ = process.env.TEST_POSTGRES_URL;

const FINE = "SELECT CAST(? AS TEXT) AS v";
const FAILS = "SELECT 1 / (length(?) - 1) AS v";
const SLOW = "SELECT CAST(? AS TEXT) AS v, pg_sleep(0.5)";

/** Between a driver and the database: counts the times the driver sent something after an answer, and can cut connections. */
async function between(url: string) {
  const target = new URL(url);
  const open = new Set<() => void>();
  const state = { trips: 0, cut: () => open.forEach((end) => end()), /** Cuts a connection when it sends this many more times. */ cutIn: 0 };
  const server = net.createServer((client) => {
    const db = net.connect({ host: target.hostname, port: Number(target.port || 5432) });
    const end = () => (open.delete(end), client.destroy(), db.destroy());
    open.add(end);
    for (const socket of [client, db]) socket.on("error", end).on("close", end);
    let answered = true;
    client.on("data", (bytes) => {
      if (answered) state.trips++;
      if (answered && state.cutIn && --state.cutIn === 0) return end();
      answered = false;
      db.write(bytes);
    });
    db.on("data", (bytes) => {
      answered = true;
      client.write(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String((server.address() as net.AddressInfo).port);
  return { url: through.toString(), state, close: () => server.close() };
}

describe.skipIf(!URL_)("postgres: reads", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    delete process.env.ONEBASE_DB_POOL;
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** A driver with two connections, the fewest there can be, so what one read leaves behind reaches the next. */
  const connect = (url = URL_!) => {
    process.env.ONEBASE_DB_POOL = "2";
    const driver = createDriver(url);
    cleanup.push(() => driver.close());
    return driver;
  };
  const outcome = (p: Promise<unknown>) => p.then((value) => ({ value }), (err) => ({ error: err.message, code: err.errno ?? err.code }));

  test("take the trips of their statements, and none for the transaction", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const driver = connect(proxy.url);
    /** Two reads that wait for each other, so each has a connection of its own. One after another, they'd all take the first while the second is still being opened. */
    const onBoth = async (fn: (tx: Exec) => Promise<unknown>) => {
      let ready = 0;
      let go = () => {};
      const both = new Promise<void>((resolve) => (go = resolve));
      const read = async (tx: Exec) => {
        await fn(tx);
        if (++ready === 2) go();
        await both;
      };
      await Promise.all([driver.read(read), driver.read(read)]);
    };
    /** Trips until the read is answered, with every statement prepared and nothing under way. */
    const trips = async (fn: (tx: Exec) => Promise<unknown>) => {
      for (let i = 0; i < 4; i++) await onBoth(fn);
      await Bun.sleep(50);
      const before = proxy.state.trips;
      await driver.read(fn);
      return proxy.state.trips - before;
    };
    expect(await trips((tx) => tx.get(FINE, ["a"]))).toBe(1);
    expect(await trips((tx) => Promise.all(Array.from({ length: 10 }, (_, i) => tx.get(FINE, [`${i}`]))))).toBe(1);
    expect(await trips(async (tx) => { for (let i = 0; i < 5; i++) await tx.get(FINE, [`${i}`]); })).toBe(5);
  });

  test("are read-only, and see one snapshot however much is written meanwhile", async () => {
    const schema = defineSchema({ halves: defineTable({ side: v.string(), n: v.number() }).index("by_side", ["side"]) });
    const side = (ctx: any, name: string) => ctx.db.query("halves").withIndex("by_side", (q: any) => q.eq("side", name)).unique();
    const modules = {
      halves: {
        both: mutation({
          args: { n: v.number() },
          handler: async (ctx, { n }) => {
            for (const name of ["left", "right"]) {
              const doc = await side(ctx, name);
              if (doc) await ctx.db.patch(doc._id, { n });
              else await ctx.db.insert("halves", { side: name, n });
            }
          },
        }),
        look: query({
          args: { rounds: v.number() },
          handler: async (ctx, { rounds }) => {
            const seen: number[] = [];
            for (let i = 0; i < rounds; i++) seen.push((await side(ctx, "left")).n, ...(await Promise.all([side(ctx, "right"), side(ctx, "left")])).map((d) => d.n));
            return seen;
          },
        }),
      },
    };
    const { driver, runtime } = await openRuntime(() => createDriver(URL_!), { schema, modules, actionWorkers: 0, queryWorkers: 0 });
    cleanup.push(() => driver.close(), () => runtime.stop());
    await runtime.runMutation("halves:both", { n: 0 });
    let writing = true;
    const writes = (async () => { for (let n = 1; writing; n++) await runtime.runMutation("halves:both", { n }); })();
    const seen = new Set<number>();
    for (let i = 0; i < 40; i++) {
      for (const { value } of await Promise.all([1, 2, 5].map((rounds) => runtime.runQuery("halves:look", { rounds })))) {
        expect(new Set(value as number[]).size).toBe(1);
        seen.add((value as number[])[0]!);
      }
    }
    writing = false;
    await writes;
    expect(seen.size).toBeGreaterThan(1);
    expect(await outcome(driver.read((tx) => tx.run("DELETE FROM documents WHERE id = ?", ["x"])))).toMatchObject({ code: "25006" });
  });

  test("that fail say why, and leave nothing for the next one", async () => {
    const driver = connect();
    const divided = { error: "division by zero", code: "22012" };
    const rolledBack = { error: "COMMIT was rolled back by the server because the transaction was already aborted", code: "ERR_POSTGRES_COMMIT_ROLLED_BACK" };
    const mine = new TypeError("mine");
    const cases: [(tx: Exec) => Promise<unknown>, object][] = [
      [(tx) => tx.get(FAILS, ["x"]), divided],
      [(tx) => Promise.all([tx.get(FINE, ["a"]), tx.get(FAILS, ["x"]), tx.get(FINE, ["b"])]), divided],
      // What it returns may rest on a read that never happened.
      [async (tx) => void (await tx.get(FAILS, ["x"]).catch(() => {})), rolledBack],
      [async (tx) => void tx.get(FAILS, ["x"]).catch(() => {}), rolledBack],
      [async (tx) => (await tx.get(FAILS, ["x"]).catch(() => {}), tx.get(FINE, ["a"])), { code: "25P02" }],
      [async (tx) => { await tx.get(FINE, ["a"]); throw mine; }, { error: "mine" }],
      [async () => { throw mine; }, { error: "mine" }],
      [async (tx) => void tx.get(FINE, ["a"]), { value: undefined }],
      [async () => 5, { value: 5 }],
      [(tx) => tx.get(FINE, ["a"]), { value: { v: "a" } }],
    ];
    for (const [fn, expected] of cases) expect(await outcome(driver.read(fn))).toMatchObject(expected);
    // All mixed up, on two connections.
    let seed = 20261230;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    await Promise.all(
      Array.from({ length: 400 }, async () => {
        const [fn, expected] = cases[random(cases.length)]!;
        expect(await outcome(driver.read(fn))).toMatchObject(expected);
      }),
    );
    const left = await driver.read((tx) => tx.get("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid() AND CAST(? AS TEXT) = 'x'", ["x"]));
    expect(Number(left!.n)).toBe(0);
  });

  test("that throw are answered at once, and the connection waits for what they left running", async () => {
    const driver = connect();
    await driver.read((tx) => tx.get(FINE, ["a"]));
    let ran = false;
    const failed = await outcome(driver.read(async (tx) => { void tx.get(SLOW, ["a"]).then(() => (ran = true)); throw new Error("too late"); }));
    expect(failed).toMatchObject({ error: "too late" });
    expect(ran).toBe(false);
    expect(await Promise.all(["b", "c", "d", "e"].map((x) => driver.read((tx) => tx.get(FINE, [x]))))).toEqual([{ v: "b" }, { v: "c" }, { v: "d" }, { v: "e" }]);
  });

  test("whose connection is lost fail, also if they ignore it, and the next one gets another", async () => {
    const proxy = await between(URL_!);
    cleanup.push(proxy.close);
    const driver = connect(proxy.url);
    const lost = (err: { code?: unknown }) => expect(String(err.code)).toStartWith("ERR_POSTGRES_CONNECTION");
    const works = async () => {
      await Bun.sleep(50); // until the driver knows which connections are gone, and COMMIT has been answered
      expect(await driver.read((tx) => tx.get(FINE, ["a"]))).toEqual({ v: "a" });
      await Bun.sleep(50);
    };
    await works();
    lost(await outcome(driver.read(async (tx) => { await tx.get(FINE, ["a"]); proxy.state.cut(); return tx.get(FINE, ["b"]); })) as object);
    await works();
    lost(await outcome(driver.read(async (tx) => { await tx.get(FINE, ["a"]); proxy.state.cut(); return tx.get(FINE, ["b"]).catch(() => "made up"); })) as object);
    await works();
    // With its first statement, which BEGIN goes out with.
    proxy.state.cutIn = 1;
    lost(await outcome(driver.read((tx) => tx.get(FINE, ["a"]).catch(() => "made up"))) as object);
    await works();
    // With COMMIT: by then everything has been read.
    proxy.state.cutIn = 2;
    await works();
    expect(proxy.state.cutIn).toBe(0);
    await works();
  });
});

describe.skipIf(!URL_)("postgres: lists of documents", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  const schema = defineSchema({
    messages: defineTable({ room: v.string(), text: v.string() }).index("by_room", ["room"]),
    notes: defineTable(v.any()).index("by_a", ["a"]).index("by_x_a", ["p.x", "a"]).index("by_deep", ["p.q.y", "b"]).index("by_length", ["list.length", "a"]).index("by_constructor", ["p.constructor"]),
  });
  /** What `query` finds, and the SQL it took. */
  const start = async () => {
    let build: (db: any) => Promise<any>;
    const { driver, runtime } = await openRuntime(() => createDriver(URL_!), {
      schema,
      modules: { any: { run: query({ handler: (ctx: any) => build(ctx.db) }) } },
      queryWorkers: 0,
      actionWorkers: 0,
    });
    cleanup.push(() => driver.close(), () => runtime.stop());
    const asked: { sql: string; params: unknown[] }[] = [];
    const read = driver.read.bind(driver);
    driver.read = ((fn: any, ...rest: any[]) =>
      (read as any)((tx: Exec) => fn({ ...tx, all: (sql: string, params: unknown[] = []) => (asked.push({ sql, params }), tx.all(sql, params)) }), ...rest)) as typeof driver.read;
    const run = async (q: (db: any) => Promise<any>) => {
      build = q;
      asked.length = 0;
      return (await runtime.runQuery("any:run", {})).value as any;
    };
    return { driver, run, asked };
  };

  test("the latest of a room are found without unpacking its other large documents", async () => {
    const { driver, run, asked } = await start();
    // About 10 KB each that don't compress, so all but a few hundred bytes are kept outside of the table. With 3,000 in all, Postgres sorts what it finds: of many more it reads the index in order.
    await driver.write((tx) =>
      tx.run(
        `INSERT INTO documents (id, tbl, ct, doc) SELECT 'm' || i, 'messages', i, jsonb_build_object('room', 'r' || i % 3, 'text', (SELECT string_agg(md5(i || '.' || j), '') FROM generate_series(1, 300) j)) FROM generate_series(1, 3000) i`,
      ),
    );
    await driver.write((tx) => tx.all("ANALYZE documents"));
    const latest = (db: any) => db.query("messages").withIndex("by_room", (q: any) => q.eq("room", "r0")).order("desc");
    const expected = Array.from({ length: 20 }, (_, i) => `m${3000 - 3 * i}`);
    for (const list of [(db: any) => latest(db).take(20), async (db: any) => (await latest(db).paginate({ numItems: 20, cursor: null })).page]) {
      expect((await run(list)).map((d: any) => d._id)).toEqual(expected);
      const { sql, params } = asked.find((q) => /FROM documents .*ORDER BY/.test(q.sql))!;
      const plan = (await driver.read((tx) => tx.all(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params))).map((row) => String(Object.values(row)[0]));
      const [, hit = 0, read = 0] = /shared(?: hit=(\d+))?(?: read=(\d+))?/.exec(plan.find((line) => line.includes("Buffers"))!)!;
      // Each large document takes four pages or more to unpack, and the room has 1,000.
      expect(Number(hit) + Number(read)).toBeLessThan(1000);
    }
  }, 60_000);

  test("a cursor holds what Postgres has in the index, whatever that is", async () => {
    const { driver, run } = await start();
    const values: unknown[] = [undefined, null, 0, -0, 1.5, 0.1 + 0.2, 1e21, 1e308, 5e-324, 2 ** 53 + 2, "", "a", "é", "😀", "\ud83d", "\\ud83d", "null", "1", '"\\\n\u0001', true, false, [], [1, null], {}, { a: null }, { length: 3 }];
    await driver.write(async (tx) => {
      let n = 0;
      const add = (json: string) => tx.run(`INSERT INTO documents (id, tbl, ct, doc) VALUES (?, 'notes', ?, ?::text::jsonb)`, [`n${n}`, 1000 + Math.floor(n++ / 2), json]);
      for (const [i, a] of values.entries()) {
        const other = values[(i * 7 + 3) % values.length];
        const p = [{ x: a, q: { y: other } }, { x: other, q: a }, a][i % 3];
        // As insert() stores them.
        await add(JSON.stringify({ a, b: other, p, list: [other, [1, 2], "text"][i % 3] }).replaceAll(/(?<!\\)\\ud83d/g, "\ufffd"));
        if (i % 4 === 0) await add(JSON.stringify({ a: 1, list: { length: i } }));
      }
      // Written by hand, with more digits than JavaScript would.
      await add('{"a": 1.50, "b": 1E+2, "p": {"x": 2.0}}');
    });
    const paths: Record<string, string[]> = { by_a: ["a"], by_x_a: ["p.x", "a"], by_deep: ["p.q.y", "b"], by_length: ["list.length", "a"], by_constructor: ["p.constructor"] };
    for (const [index, fields] of Object.entries(paths)) {
      const columns = fields.map((f, i) => `doc${f.split(".").map((part) => ` -> '${part}'`).join("")} AS k${i}`).join(", ");
      const rows = await driver.read((tx) => tx.all(`SELECT *, ${fields.map((_, i) => `k${i} IS NULL AS missing${i}`).join(", ")} FROM (SELECT id, ct, ${columns} FROM documents WHERE tbl = 'notes') AS keys`));
      /** The cursor after a document as it was made until now: of columns next to it. */
      const cursors = new Map(rows.map((row) => {
        const missing = fields.flatMap((_, i) => (row[`missing${i}`] ? [i] : []));
        const key = [...fields.map((_, i) => row[`k${i}`]), Number(row.ct), row.id, ...(missing.length ? [missing] : [])];
        return [row.id as string, Buffer.from(JSON.stringify(key)).toString("base64url")];
      }));
      for (const order of ["asc", "desc"] as const) {
        const all: string[] = (await run((db) => db.query("notes").withIndex(index).order(order).collect())).map((d: any) => d._id);
        expect(all.length).toBe(rows.length);
        let cursor: string | null = null;
        for (let i = 0; i < all.length; i++) {
          const page: any = await run((db) => db.query("notes").withIndex(index).order(order).paginate({ numItems: 1, cursor }));
          expect(page.page.map((d: any) => d._id)).toEqual([all[i]]);
          expect(page.continueCursor).toBe(cursors.get(all[i]!)!);
          cursor = page.continueCursor;
        }
      }
    }
  }, 60_000);
});

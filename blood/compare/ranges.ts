// A live query only runs again if a write may have changed what it read, also when that's a part of an index. This looks for what
// that could get wrong: an answer that's older than a write. Many made-up queries are followed while documents of every kind come,
// go and move, and after each write all are asked again and compared. It also counts which
// queries run again for a write. onebase isn't beside it: there, one for `true` doesn't hear of a `1`, which SQLite finds too.
// bun compare/ranges.ts, with BLOOD_APP a bundle of compare/ranges. SEED=1 WRITES=150 QUERIES=120 DEPLOYS=1 (other indexes meanwhile)
// COMPARE_DB, for Postgres, as in servers.ts: there, a second server writes too.
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleProject } from "../../src/deploy";
import { VERSION } from "../../src/version";
import { call, SERVERS, start, type Server } from "./servers";

const WRITES = Number(process.env.WRITES ?? 150), QUERIES = Number(process.env.QUERIES ?? 120), PORT = Number(process.env.COMPARE_PORT ?? 3890);
const KEY = (process.env.ONEBASE_ADMIN_KEY = "a-key-only-for-this-test");
process.env.ONEBASE_QUERY_CACHE_MB ??= "4";
let seed = Number(process.env.SEED ?? 1), bad = 0, nonce = 0;
const say = (good: boolean, what: string) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", what);
};
const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
const chance = (p: number) => random() < p;
const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

// ---------- What's in the documents and what's asked ----------

const ODD = [
  null, true, false, 0, 1, -1, 0.5, -0.5, 1.1, 1.1000000000000003, 10, -10, 9, 1e300, -1e300, 5e-324, 1.7976931348623157e308, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, 2 ** 60, 2 ** 63, -(2 ** 63), 1e19, 1e21, 123456789012345680000,
  "", " ", "!", "\"", "\\", "~", "|", "a|b", "!|", "a", "a!", "a ", "a\u0000", "a\u0000b", "\u0001", "a\nb", "ab", "aB", "b", "B", "Z", "é", "e\u0301", "z", "ß", "ss", "\u007f", "\uffff", "😀", "\ud83d", "10", "9", "1", "x".repeat(300),
].filter((x) => !process.env.COMPARE_DB || !String(x).includes("\u0000")); // which Postgres can't store
const value = () => (chance(0.7) ? pick([0, 1, 2, 3, "a", "b", "c"]) : chance(0.08) ? pick([[], [1], { k: 1 }, { length: 2 }]) : pick(ODD));
/** For a condition, which can also be on what JSON has no word for. */
const asked = () => (chance(0.1) ? { $: pick(["missing", "nan", "endless", "minus0"]) } : value());
const doc = () => ({
  ...(chance(0.9) && { a: value() }), ...(chance(0.9) && { b: value() }), ...(chance(0.5) && { c: value() }), ...(chance(0.4) && { text: "some words" }),
  ...(chance(0.5) && { n: chance(0.8) ? { x: value() } : {} }),
});
const INDEXES: Record<string, string[]> = { by_a: ["a"], by_a_b: ["a", "b"], by_b: ["b"], by_all: ["a", "b", "c"], by_x: ["n.x"], by_creation_time: [] };

function range(): object {
  if (chance(0.1)) return {};
  const index = pick(Object.keys(INDEXES)), fields = [...INDEXES[index]!, "_creationTime"], range: unknown[] = [];
  let i = 0;
  while (i < fields.length - 1 && chance(0.55)) range.push(["eq", fields[i++], asked()]);
  const time = i === fields.length - 1;
  const bound = () => (time && !chance(0.05) ? pick(created) : asked());
  if (chance(0.7)) {
    if (chance(0.7)) range.push([pick(["gt", "gte"]), fields[i], bound()]);
    if (chance(0.7)) range.push([pick(["lt", "lte"]), fields[i], bound()]);
  }
  return { index, range };
}
const made = () => ({
  table: pick(["plain", "plain", "searched"]), ...range(), ...(chance(0.7) && { order: pick(["asc", "desc"]) }), end: pick(["first", "take", "take", "page", "page", "page", "collect", "each", "then", "inside", ...(chance(0.2) ? ["many"] : [])]), n: 1 + Math.floor(random() * 5),
  ...(chance(0.2) && { filter: times(1 + Math.floor(random() * 2), () => [pick(["eq", "gt", "lte", "neq"]), pick(["a", "b", "n.x"]), pick([0, 1, 2, "a", "b"])]) }),
});
let created: number[] = [0];

type Query = { path: string; plan: any; socket: number; got?: unknown; runs: number; changes: number };
const text = (v: unknown): string => JSON.stringify(v, (_, o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).toSorted(([a], [b]) => (a < b ? -1 : 1))) : o)) ?? "null";
const ask = (s: Server, path: string, args: object) => call(s.url, path, args).then((v) => (path === "docs:counted" ? v.value : v), (err: Error) => ({ failed: err.message }));

/** Follows queries over a few connections. */
class Followed {
  readonly queries = new Map<number, Query>();
  private sockets: WebSocket[] = [];
  private next = 0;
  constructor(private readonly s: Server) {}
  async open(n = 4) {
    for (let i = 0; i < n; i++) await this.connect(i);
  }
  private async connect(i: number) {
    const ws = (this.sockets[i] = new WebSocket(`${this.s.url.replace("http", "ws")}/api/sync`));
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(String(data)), q = m.type === "update" && this.queries.get(m.id);
      if (!q || this.sockets[i] !== ws) return;
      const got = !m.ok ? { failed: m.error } : q.path === "docs:read" ? m.value : m.value.value;
      q.runs++;
      if (text(got) !== text(q.got)) q.changes++;
      q.got = got;
    };
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  }
  private send(id: number, { path, plan, socket }: Query) {
    this.sockets[socket]!.send(JSON.stringify({ type: "sub", id, path, args: argsOf(path, plan) }));
  }
  add(path: string, plan: any): Query {
    const q: Query = { path, plan, socket: this.next % this.sockets.length, runs: 0, changes: 0 };
    this.queries.set(this.next, q);
    this.send(this.next++, q);
    return q;
  }
  remove(id: number) {
    const q = this.queries.get(id)!;
    this.queries.delete(id);
    this.sockets[q.socket]!.send(JSON.stringify({ type: "unsub", id }));
  }
  /** A connection is lost, and the client comes back. */
  async lose(i: number) {
    const old = this.sockets[i]!;
    await this.connect(i);
    old.close();
    for (const [id, q] of this.queries) if (q.socket === i) this.send(id, q);
  }
  close() {
    for (const ws of this.sockets) ws.close();
  }
  /** Without a word to the server. */
  cut() {
    for (const ws of this.sockets) (ws as any).terminate();
  }
  count = () => [...this.queries.values()].reduce((n, q) => n + q.runs, 0);
  /** Until nothing has come for a while. */
  async quiet(ms = 150) {
    for (let n = -1; n !== this.count(); ) (n = this.count()), await Bun.sleep(ms);
  }
}
const argsOf = (path: string, plan: any) => (path === "docs:read" || path === "docs:counted" ? { plan } : plan);

/** Asks all of them again, past everything that's kept. A new answer may still be on its way, but not for long. Returns those that are old. */
async function stale(s: Server, f: Followed, ms = 4000): Promise<string[]> {
  let left = [...f.queries.values()], old: string[] = [];
  for (const end = Date.now() + ms; left.length; await Bun.sleep(10)) {
    const now = await Promise.all(left.map((q) => ask(s, q.path, { ...argsOf(q.path, q.plan), nonce: ++nonce })));
    // What the server has kept of the same call.
    const kept = await Promise.all(left.map((q, i) => (q.path === "docs:read" ? ask(s, q.path, argsOf(q.path, q.plan)) : now[i])));
    old = [];
    left = left.filter((q, i) => {
      const want = text(now[i]);
      if (text(q.got) === want && text(kept[i]) === want) return false;
      old.push(`${text(q.plan)}\n        has  ${text(q.got).slice(0, 300)}\n        kept ${text(kept[i]).slice(0, 300)}\n        now  ${want.slice(0, 300)}`);
      return true;
    });
    if (Date.now() > end) break;
  }
  return left.length ? old : [];
}

// ---------- Everything at random ----------

/** The same functions with other tables: an index less, one with the same name for another field, and hooks on the tables. */
async function variants(): Promise<string[]> {
  const work = join(import.meta.dir, ".onebase", `ranges-${process.pid}`);
  process.once("exit", () => rmSync(work, { recursive: true, force: true }));
  cpSync(join(import.meta.dir, "ranges"), work, { recursive: true });
  const schema = await Bun.file(join(work, "schema.ts")).text(), codes = [(await bundleProject(work)).code];
  writeFileSync(join(work, "schema.ts"), schema.replaceAll('.index("by_b", ["b"])', "").replaceAll('"by_a_b", ["a", "b"]', '"by_a_b", ["b", "a"]').replaceAll('"by_a", ["a"]', '"by_a", ["a", "c"]'));
  codes.push((await bundleProject(work)).code);
  writeFileSync(join(work, "schema.ts"), schema);
  writeFileSync(join(work, "components.ts"), `import { defineComponents } from "onebase/components";
import { aggregate } from "onebase/components/aggregate";
export default defineComponents({ sums: aggregate({ table: "plain", sortKey: (d: any) => d._creationTime }) });`);
  codes.push((await bundleProject(work)).code);
  return codes;
}
async function deploy(s: Server, code: string) {
  const res = await fetch(`${s.url}/_admin/api/deploy`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ code, assets: null, dryRun: false, onebaseVersion: VERSION }) });
  const answer = (await res.json()) as any;
  if (!answer.ok) throw new Error(`Refused a deploy: ${answer.error}`);
}

/** Documents that were created at the same moment, which one server alone doesn't make. */
async function sameTimes(s: Server, port: number): Promise<Server> {
  const change = "UPDATE documents SET ct = floor(ct / 5) * 5";
  if (process.env.COMPARE_DB) {
    const sql = new SQL(process.env.COMPARE_DB.replace("WHICH", s.name), { max: 1 });
    await sql.unsafe(change);
    await sql.end();
    return s;
  }
  await s.crash();
  const db = new Database(join(s.data, "db.sqlite"));
  db.run(change);
  db.close();
  return start(s.name as any, port, s.data, "ranges");
}

/** `other`: a second server on the same database, which gets half of the writes. */
async function anything(s: Server, codes: string[], other = s) {
  const f = new Followed(s);
  await f.open();
  const add = async () => {
    const plan: any = made();
    if (plan.end === "page") {
      plan.page = { numItems: Math.floor(random() * 5), cursor: null };
      // Further on, and sometimes up to where a page ended, as clients ask for it once more is there.
      for (let n = Math.floor(random() * 3); n > 0; n--) {
        const page = await ask(s, "docs:read", { plan, nonce: ++nonce });
        if (!page.continueCursor) break;
        plan.page = { ...plan.page, cursor: page.continueCursor };
      }
      if (chance(0.3)) {
        const page = await ask(s, "docs:read", { plan, nonce: ++nonce });
        if (page.continueCursor) plan.page = { ...plan.page, endCursor: page.continueCursor };
      }
    }
    f.add(chance(0.5) ? "docs:read" : "docs:counted", plan);
  };
  const note = async () => {
    const all = await Promise.all(["plain", "searched"].map((table) => call(s.url, "docs:read", { plan: { table, end: "collect" }, nonce: ++nonce })));
    created = all.flat().map((d: any) => d._creationTime);
    return all.map((docs) => docs.map((d: any) => d._id)) as [string[], string[]];
  };
  let [plain, searched] = await note();
  for (let i = 0; i < QUERIES; i++) await add();
  let old = await stale(s, f), done = 0;
  const step = (): unknown[] => {
    const ids = chance(0.6) ? plain : searched, table = ids === plain ? "plain" : "searched", what = random();
    if (what < 0.35 || !ids.length || ids.length < 25) return ["insert", table, doc()];
    // An id at random, as they were: some are gone by now.
    return what < 0.6 ? ["patch", pick(ids), doc()] : what < 0.75 ? ["replace", pick(ids), doc()] : ["delete", pick(ids)];
  };
  for (; done < WRITES && !old.length; done++) {
    if (codes.length && done % 8 === 7) await deploy(s, codes[(done >> 3) % codes.length]!);
    if (chance(0.05)) await f.lose(Math.floor(random() * 4));
    for (const id of f.queries.keys()) if (chance(0.03)) f.remove(id), await add();
    // Often several at once, which then share a transaction. And sometimes many one after another, so queries run while the next is written.
    const many = chance(0.1), writes = times(many ? 60 : chance(0.3) ? 1 + Math.floor(random() * 6) : 1, () => ({ steps: times(chance(0.02) ? 200 : 1 + Math.floor(random() * 3), step), way: pick(["", "", "", "nested", "caught", "scheduled"]) }));
    await Promise.all(times(many ? 4 : writes.length, async (lane) => {
      for (let i = lane; i < writes.length; i += many ? 4 : writes.length) await call(pick([s, other]).url, "docs:write", writes[i]);
    }));
    old = await stale(s, f);
    if (old.length) console.log(`      after ${text(writes).slice(0, 1500)}`);
    [plain, searched] = await note();
  }
  if (!old.length) await f.quiet(), (old = await stale(s, f));
  const counted = [...f.queries.values()].filter((q) => q.path === "docs:counted"), sum = (of: "runs" | "changes") => counted.reduce((n, q) => n + q[of], 0);
  const failing = [...f.queries.values()].filter((q: any) => q.got?.failed).length;
  say(!old.length, `${s.name}: ${f.queries.size} live queries during ${done} rounds of writes${codes.length ? " and deploys" : ""}: ${old.length} with an old answer (${counted.length} of them ran ${sum("runs")} times for ${sum("changes")} new answers, ${failing} have an error)${old.slice(0, 3).map((o) => `\n      ${o}`).join("")}`);
  f.close();
}

// ---------- How often they run ----------

/** What runs again for a write: the live queries that it may matter to, and no others. */
async function counts(s: Server) {
  const f = new Followed(s);
  await f.open();
  for (let i = 0; i < 4; i++) await call(s.url, "docs:write", { steps: times(100, (k) => ["insert", "plain", { a: "one", b: i * 100 + k }]) });
  // Everybody has scrolled to another older page of one channel, and looks at ten days of one calendar.
  const older: Query[] = [], between: Query[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 40; i++) {
    const page: object = { numItems: 5, cursor };
    older.push(f.add("docs:older", { a: "one", page }));
    cursor = (await call(s.url, "docs:older", { a: "one", page })).value.continueCursor;
  }
  for (let i = 0; i < 200; i++) between.push(f.add("docs:between", { a: "one", from: i, to: i + 10 }));
  await f.quiet();
  const ran = async (steps: unknown[]) => {
    for (const q of f.queries.values()) q.runs = 0;
    await call(s.url, "docs:write", { steps });
    await f.quiet();
    const which = (list: Query[]) => list.flatMap((q, i) => (q.runs ? [i] : [])).join();
    return `${which(older)} / ${which(between)}`;
  };
  // The first says which part of what it reads matters.
  await ran([["insert", "plain", { a: "two", b: 0 }]]);
  const from = (n: number, to: number) => times(to - n + 1, (i) => n + i).join();
  const found = await call(s.url, "docs:between", { a: "one", from: 100, to: 101 }), id = found.value[0]._id; // 299 are newer
  const want: [what: string, steps: unknown[], runs: string][] = [
    ["a new document at the end", [["insert", "plain", { a: "one", b: 1000 }]], "0 / "],
    ["one in some of the parts", [["insert", "plain", { a: "one", b: 50.5 }]], `0 / ${from(41, 50)}`],
    ["one for others", [["insert", "plain", { a: "two", b: 50.5 }]], " / "],
    ["one moves from some to others", [["patch", id, { b: 20.5 }]], `${await placeOf(id)} / ${from(11, 20)},${from(91, 100)}`],
    ["it leaves", [["patch", id, { a: "two" }]], `${await placeOf(id)} / ${from(11, 20)}`],
    ["one is deleted", [["delete", (await call(s.url, "docs:between", { a: "one", from: 0, to: 1 })).value[0]._id]], " / 0"],
  ];
  async function placeOf(id: string) {
    return older.flatMap((q, i) => ((q.got as any).page.some((d: any) => d._id === id) ? [i] : [])).join();
  }
  for (const [what, steps, runs] of want) {
    const got = await ran(steps);
    say(got === runs, `${s.name}: ${what}: of 40 pages and 200 parts of an index, these ran again: ${got}${got === runs ? "" : `, and not ${runs}`}`);
  }
  f.close();
}

// ---------- What another server says ----------

/** What another server has written is told through Postgres, and if it's too much for one message, without the long fields. Whoever reads
 *  where such a field is or was still has to hear of it. */
async function told(s: Server, other: Server) {
  const f = new Followed(s), long = "x".repeat(300), much = times(60, (i) => ["insert", "searched", { a: `much ${i}`, b: 100 + i, c: "y".repeat(80) }]);
  await f.open(1);
  await call(s.url, "docs:write", { steps: [["insert", "searched", { a: "told", b: 1, n: { x: "told" } }]] });
  const all: any[] = await call(s.url, "docs:read", { plan: { table: "searched", end: "collect" }, nonce: ++nonce });
  const id = all.find((d) => d.a === "told")._id;
  const by = (index: string, ...range: unknown[]) => f.add("docs:read", { table: "searched", order: "asc", end: "collect", index, range });
  by("by_a", ["eq", "a", "told"]);
  by("by_a", ["eq", "a", long]);
  by("by_b", ["gte", "b", 1], ["lt", "b", 2]);
  by("by_a_b", ["eq", "a", "told"], ["gt", "b", 0]);
  by("by_x", ["eq", "n.x", "told"]);
  await f.quiet();
  for (const change of [{ a: long }, { a: "told" }, { b: long }, { b: 1 }, { n: { x: long } }, { n: { x: "told" } }]) {
    await call(other.url, "docs:write", { steps: [["patch", id, change], ...much] });
    const old = await stale(s, f, 1500);
    say(!old.length, `${s.name}: another server wrote much, and ${text(change).replace(long, "a long text")}: ${old.length} of ${f.queries.size} live queries have an old answer`);
  }
  f.close();
}

/** Both servers change the same few documents all the time, so many writes lose against another and run again. */
async function fights(s: Server, other: Server) {
  const few = (): any => ({ ...(chance(0.95) && { a: pick(["a", "b", "c"]) }), b: pick([0, 1, 2]), ...(chance(0.5) && { n: { x: pick([0, 1, 2]) } }) });
  const change = (ids: string[]) => () => {
    const w = random();
    return w < 0.15 || ids.length < 8 ? ["insert", "searched", few()] : w < 0.45 ? ["patch", pick(ids), few()] : w < 0.8 ? ["replace", pick(ids), few()] : ["delete", pick(ids)];
  };
  const f = new Followed(s), by = (index: string, end: string, range: unknown[][], more = {}) => f.add("docs:read", { table: "searched", order: "asc", n: 2, index, end, range, ...more });
  await f.open();
  await call(s.url, "docs:write", { steps: times(12, () => ["insert", "searched", few()]) });
  for (const a of ["a", "b", "c"]) {
    by("by_a", "collect", [["eq", "a", a]]);
    by("by_a", "first", [["eq", "a", a]]);
    by("by_a", "page", [["eq", "a", a]], { page: { cursor: null, numItems: 3 }, filter: [["eq", "n.x", 2]] });
    for (const b of [0, 1, 2]) by("by_a_b", "collect", [["eq", "a", a], ["gte", "b", b]], { order: "desc" });
  }
  for (const x of [0, 1, 2]) by("by_x", "collect", [["eq", "n.x", x]]);
  await f.quiet();
  let old: string[] = [], done = 0, failed = 0;
  for (const until = Date.now() + Number(process.env.FIGHTS ?? 8000); Date.now() < until && !old.length; done++) {
    const ids: string[] = (await call(s.url, "docs:read", { plan: { table: "searched", end: "collect" }, nonce: ++nonce })).map((d: any) => d._id);
    const writes = times(24, () => ({ steps: times(1 + Math.floor(random() * 2), change(ids)), way: pick(["", "", "", "nested", "caught", "scheduled"]) }));
    // Some fail, as another has just deleted their document.
    await Promise.all(times(8, async (lane) => {
      for (let i = lane; i < writes.length; i += 8) await call((lane % 2 ? s : other).url, "docs:write", writes[i]).catch(() => failed++);
    }));
    old = await stale(s, f, 2500);
    if (old.length) console.log(`      after ${text(writes)}`);
  }
  say(!old.length, `${s.name}: two servers fought over the same documents ${done} times, and ${failed} writes failed: ${old.length} of ${f.queries.size} live queries have an old answer${old.slice(0, 2).map((o) => `\n      ${o}`).join("")}`);
  f.close();
}

// ---------- Many come and go ----------

/** 100 clients come at once while others write. About half are cut off, before they have their answers or after. What the rest have
 *  is compared with what the documents say, worked out here. */
async function crowds(s: Server) {
  let wrong = 0, checked = 0, cut = 0, writes = 0;
  const number = (n: number) => Math.floor(random() * n);
  for (let round = 0; round < 3; round++) {
    let on = true;
    const ids: string[] = await call(s.url, "docs:ids", { table: "plain" });
    // Also for a while after they have come.
    const writers = times(4, async () => {
      for (let i = 0; on || i < 100; i++, writes++) await call(s.url, "docs:write", { steps: [pick([["insert", "plain", { a: "one", b: number(400) }], ["patch", pick(ids), { b: number(400) }], ["delete", pick(ids)]])] });
    });
    const came = await Promise.all(times(100, async () => {
      const f = new Followed(s), fate = random();
      await f.open(1);
      for (let i = 0; i < 10; i++) {
        const from = number(400);
        f.add("docs:between", { a: "one", from, to: from + 10 });
      }
      if (fate < 0.2) await Bun.sleep(number(5));
      else for (const end = Date.now() + 10_000; [...f.queries.values()].some((q) => !q.runs) && Date.now() < end; ) await Bun.sleep(5);
      if (fate >= 0.5) return [f];
      f.cut();
      cut++;
      return [];
    }));
    on = false;
    await Promise.all(writers);
    const docs = (await call(s.url, "docs:read", { plan: { table: "plain", end: "collect" }, nonce: ++nonce })).filter((d: any) => d.a === "one").toSorted((x: any, y: any) => x.b - y.b || x._creationTime - y._creationTime);
    const right = (q: Query) => text(q.got) === text(docs.filter((d: any) => d.b >= q.plan.from && d.b < q.plan.to));
    const queries = came.flat().flatMap((f) => [...f.queries.values()]);
    for (const end = Date.now() + 4000; !queries.every(right) && Date.now() < end; ) await Bun.sleep(20);
    checked += queries.length;
    wrong += queries.filter((q) => !right(q)).length;
    for (const f of came.flat()) f.close();
  }
  say(!wrong && writes > 0, `${s.name}: 3 times 100 clients with 10 live queries each, ${cut} of them cut off, next to ${writes} writes: ${wrong} of ${checked} have an old answer`);
}

const codes = process.env.DEPLOYS ? await variants() : [];
for (const [i, which] of SERVERS.entries()) {
  const port = PORT + i;
  let s = await start(which, port, undefined, "ranges");
  await counts(s);
  await crowds(s);
  await call(s.url, "docs:write", { steps: times(30, () => [["insert", "plain", doc()], ["insert", "searched", doc()]]).flat() });
  s = await sameTimes(s, port);
  const other = process.env.COMPARE_DB ? await start(which, port + 5, undefined, "ranges") : undefined;
  if (other) await told(s, other), await fights(s, other);
  await anything(s, codes, other);
  await other?.stop();
  await s.stop();
}
process.exit(bad ? 1 : 0);

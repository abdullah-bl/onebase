// Mutations that fail after they have written, next to others that share a transaction with them: only their own writes may go.
// bun compare/undo.ts, with SERVERS as in bench.ts and the app `kinds`. CALLS=20000 SEED=1. With DEPLOYS=1 the same code is
// also pushed again and again meanwhile, each time with a table more or less. COMPARE_DB, for Postgres, as in servers.ts.
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { bundleProject } from "../../src/deploy";
import { VERSION } from "../../src/version";
import { call, SERVERS, start } from "./servers";

const CALLS = Number(process.env.CALLS ?? 20_000);
const CLIENTS = 80;
const KEY = (process.env.ONEBASE_ADMIN_KEY = "a-key-only-for-this-test");
const codes: string[] = [];
if (process.env.DEPLOYS) {
  const work = join(import.meta.dir, ".onebase", `undo-${process.pid}`);
  process.once("exit", () => rmSync(work, { recursive: true, force: true }));
  cpSync(join(import.meta.dir, "kinds"), join(work, "kinds"), { recursive: true });
  codes.push((await bundleProject(join(work, "kinds"))).code);
  const schema = join(work, "kinds", "schema.ts");
  const text = await Bun.file(schema).text();
  writeFileSync(schema, text.replace("defineSchema({", 'defineSchema({ extra: defineTable({ a: v.number() }).index("by_a", ["a"]),'));
  codes.push((await bundleProject(join(work, "kinds"))).code);
}
let seed = Number(process.env.SEED ?? 1);
const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
/** What each way to end leaves: undefined, nothing. */
const LEAVES: Record<string, ((parts: number) => number[]) | undefined> = {
  fine: () => [], nested: () => [100, 101], caught: () => [], unawaited: () => [200],
  refused: undefined, read: undefined, failed: undefined, broken: undefined, wrong: undefined, inner: undefined, deleted: undefined, endless: undefined, greedy: undefined,
};
const usual = ["fine", "nested", "caught", "unawaited", "refused", "read", "failed", "broken", "wrong", "inner", "deleted"];
let bad = 0;
const ok = (name: string, pass: boolean, detail: unknown = "") => {
  if (!pass) bad++;
  console.log(`  ${pass ? "ok  " : "FAIL"} ${name}${pass ? "" : ` ${JSON.stringify(detail)}`}`);
};

/** The entries in the database, by call and part. `sound`: whether SQLite finds its file in order. */
async function documents(data: string, which: string): Promise<{ docs: { call: number; part: number }[]; sound: boolean | null }> {
  const sorted = (docs: { call: number; part: number }[]) => docs.sort((a, b) => a.call - b.call || a.part - b.part);
  if (process.env.COMPARE_DB) {
    const sql = new SQL(process.env.COMPARE_DB.replace("WHICH", which), { max: 1 });
    const rows = await sql`SELECT (doc ->> 'call')::int AS call, (doc ->> 'part')::int AS part FROM documents WHERE tbl = 'entries'`;
    await sql.close();
    return { docs: sorted([...rows]), sound: null };
  }
  const db = new Database(join(data, "db.sqlite"));
  const docs = (db.query("SELECT doc FROM documents WHERE tbl = 'entries'").all() as { doc: string }[]).map(({ doc }) => JSON.parse(doc));
  const sound = Object.values(db.query("PRAGMA integrity_check").get() as object)[0] === "ok";
  db.close();
  return { docs: sorted(docs), sound };
}

for (const which of SERVERS) {
  console.log(which);
  const s = await start(which, Number(process.env.COMPARE_PORT ?? 5270), undefined, "kinds");
  await call(s.url, "undo:start");
  const expected = new Map<number, number[]>();
  const numbers: number[] = [];
  const surprises: string[] = [];
  let next = 0;
  // From hardly any that fail to nearly all: with one in a hundred, most transactions have one failure at most.
  const share = (i: number) => [0.01, 0.1, 0.5, 0.95][Math.floor((i / CALLS) * 4)]!;
  const client = async () => {
    while (next < CALLS) {
      const i = next++;
      let how = random() < share(i) ? usual[Math.floor(random() * usual.length)]! : "fine";
      // These take seconds, or a lot of memory: a few of each. onebase itself can't stop an endless one.
      if (which === "blood" && i % (CALLS / 4) === 1000) how = i % (CALLS / 2) === 1000 ? "endless" : "greedy";
      const parts = 2 + Math.floor(random() ** 4 * 30);
      const leaves = LEAVES[how];
      try {
        const n = await call(s.url, "undo:some", { call: i, parts, how });
        if (!leaves) surprises.push(`${how} went well`);
        numbers.push(n);
        expected.set(i, [...Array.from({ length: parts }, (_, p) => p), ...(leaves?.(parts) ?? [])]);
      } catch (err) {
        if (leaves) surprises.push(`${how}: ${(err as Error).message}`);
      }
    }
  };
  let pushes = 0;
  const pushing = async () => {
    while (codes.length && next < CALLS) {
      const body = JSON.stringify({ code: codes[++pushes % 2], assets: null, dryRun: false, onebaseVersion: VERSION });
      const res = await fetch(`${s.url}/_admin/api/deploy`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body });
      if (!res.ok) surprises.push(`push ${pushes}: ${await res.text()}`);
      await Bun.sleep(50);
    }
  };
  await Promise.all([pushing(), ...Array.from({ length: CLIENTS }, client)]);
  if (codes.length) console.log(`       ${pushes} deploys meanwhile`);
  ok("each ended as it should", surprises.length === 0, surprises.slice(0, 5));
  numbers.sort((a, b) => a - b);
  ok(`${numbers.length} of ${CALLS} were saved, and each saw all before it`, numbers.every((n, i) => n === i + 1), numbers.findIndex((n, i) => n !== i + 1));
  ok("they were counted", (await call(s.url, "undo:counted")) === numbers.length);
  await s.crash();
  const saved = await documents(s.data, which);
  const found = new Map<number, number[]>();
  for (const { call, part } of saved.docs) {
    if (!found.has(call)) found.set(call, []);
    found.get(call)!.push(part);
  }
  const wrong = [...new Set([...expected.keys(), ...found.keys()])].filter((i) => String(expected.get(i)) !== String(found.get(i)));
  ok("after kill -9 there's all of what was saved, and nothing of the others", wrong.length === 0, wrong.slice(0, 5).map((i) => [i, expected.get(i), found.get(i)]));
  if (saved.sound !== null) ok("the file is sound", saved.sound);
  await s.stop();
}
console.log(bad ? `${bad} failed` : `all passed on ${SERVERS.join(", ")}`);
process.exit(bad ? 1 : 0);

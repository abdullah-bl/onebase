// Mutations that fail after they have written, next to others that share a transaction with them: only their own writes may go.
// bun compare/undo.ts, with SERVERS as in bench.ts and the app `kinds`. CALLS=20000 SEED=1
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { call, SERVERS, start } from "./servers";

const CALLS = Number(process.env.CALLS ?? 20_000);
const CLIENTS = 80;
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
  await Promise.all(Array.from({ length: CLIENTS }, client));
  ok("each ended as it should", surprises.length === 0, surprises.slice(0, 5));
  numbers.sort((a, b) => a - b);
  ok(`${numbers.length} of ${CALLS} were saved, and each saw all before it`, numbers.every((n, i) => n === i + 1), numbers.findIndex((n, i) => n !== i + 1));
  ok("they were counted", (await call(s.url, "undo:counted")) === numbers.length);
  await s.crash();
  const db = new Database(join(s.data, "db.sqlite"));
  const found = new Map<number, number[]>();
  for (const { doc } of db.query("SELECT doc FROM documents WHERE tbl = 'entries' ORDER BY doc ->> '$.call', doc ->> '$.part'").all() as { doc: string }[]) {
    const { call, part } = JSON.parse(doc);
    if (!found.has(call)) found.set(call, []);
    found.get(call)!.push(part);
  }
  const wrong = [...new Set([...expected.keys(), ...found.keys()])].filter((i) => String(expected.get(i)) !== String(found.get(i)));
  ok("after kill -9 there's all of what was saved, and nothing of the others", wrong.length === 0, wrong.slice(0, 5).map((i) => [i, expected.get(i), found.get(i)]));
  ok("the file is sound", Object.values(db.query("PRAGMA integrity_check").get() as object)[0] === "ok");
  db.close();
  await s.stop();
}
console.log(bad ? `${bad} failed` : `all passed on ${SERVERS.join(", ")}`);
process.exit(bad ? 1 : 0);

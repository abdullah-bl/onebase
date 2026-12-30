// Whether the dashboard's logs and counts have the same queries as onebase's: bun compare/calls.ts
// ONEBASE_SERVER and BLOOD_SERVER, and BLOOD_APP a bundle of compare/calls. COMPARE_DB as in servers.ts.
import { OnebaseClient } from "../../src/client/index";
import { call, start, type Which } from "./servers";

process.env.ONEBASE_ADMIN_KEY = "an-admin-key-that-is-long-enough";
const port = Number(process.env.COMPARE_PORT ?? 3750);

async function told(which: Which, port: number) {
  const s = await start(which, port, undefined, "calls");
  const admin = async (path: string) => {
    const r = (await (await fetch(`${s.url}/_admin/api/${path}`, { method: "POST", headers: { Authorization: `Bearer ${process.env.ONEBASE_ADMIN_KEY}` }, body: "{}" })).json()) as any;
    return r.value ?? r;
  };
  const listening = await fetch(`${s.url}/_admin/api/events`, { headers: { Authorization: `Bearer ${process.env.ONEBASE_ADMIN_KEY}` } }).catch(() => null);
  void listening?.body?.cancel();

  const http = (name: string, args: unknown = {}) => call(s.url, `notes:${name}`, args).catch((err: Error) => err.message);
  const client = new OnebaseClient(s.url);
  const socket = (name: string, args: unknown = {}) => client.query(`notes:${name}` as any, args as any).catch((err: Error) => err.message);
  for (const ask of [http, socket]) {
    for (let n = 0; n < 5; n++) await ask("says", { n: ask === http ? n : n + 10 });
    for (let n = 0; n < 3; n++) await ask("refuses", { n }), await ask("breaks", { n }), await ask("says", { n: "one" });
    await ask("who");
    await ask("nothing");
    await ask("takesLong", { n: ask === http ? 1 : 2 });
    await ask("shouldBeQuick", { n: ask === http ? 1 : 2 });
  }
  // Watched, and run again when something is written.
  const seen: number[] = [];
  const stop = client.subscribe("notes:count" as any, {} as any, (update: any) => void (update.ok && seen.push(update.value)));
  const until = async (n: number) => { while (seen.at(-1) !== n) await Bun.sleep(2); };
  await until(0);
  for (let n = 1; n <= 5; n++) await client.mutation("notes:add" as any, { text: "x" } as any), await until(n);
  stop();
  await Bun.sleep(600);
  const records = (await admin("calls")) as any[];
  // The same ones over and over: most are answered from what's known.
  for (let i = 0; i < 40; i++) await Promise.all(Array.from({ length: 50 }, () => fetch(`${s.url}/api/query`, { method: "POST", body: '{"path":"notes:count","args":{}}' }).then((r) => r.text())));
  client.close?.();
  await Bun.sleep(600);
  const metrics = await admin("metrics");
  const recent = await admin("calls");
  await s.stop();

  const functions = metrics.functions.filter((f: any) => f.type === "query").toSorted((a: any, b: any) => (a.name < b.name ? -1 : 1));
  const answers: [string, unknown][] = [];
  const about = records.filter((r) => r.type === "query").map(({ id, at, ms, name, source, ok, error, reason, lines }) => ({ name, source, ok, error, reason, lines, took: ms > 250 ? "long" : ms > 30 ? "a while" : ms >= 0, now: Math.abs(Date.now() - at) < 60_000 }));
  for (const name of [...new Set(about.map((r) => r.name))].toSorted()) answers.push([`the records of ${name}`, about.filter((r) => r.name === name).map((r) => JSON.stringify(r)).toSorted()]);
  answers.push(["what they're ordered by", records.every((r, i) => !i || r.id > records[i - 1].id)]);
  // onebase doesn't keep results of a Postgres database, as another server may have changed it. The Blood server hears of that.
  for (const f of functions) answers.push([`the counts of ${f.name}`, { ...f, cached: !!process.env.COMPARE_DB || f.cached > 0, p50: f.p50 > 0, p95: f.p95 > 0 && f.p95 <= f.maxMs, maxMs: f.maxMs > 0, lastAt: Date.now() - f.lastAt < 60_000, lastErrorAt: f.lastErrorAt && Date.now() - f.lastErrorAt < 60_000 }]);
  const { calls, errors, unexpected } = metrics.ranges["1h"];
  answers.push(["the counts of all", { calls, errors, unexpected }]);
  answers.push(["the last minutes", metrics.minutes.reduce((n: number, m: any) => n + m.ok + m.err, 0)]);
  answers.push(["whether the log has many of them", recent.length > 200]);
  answers.push(["the last of them", (({ name, type, source, ok }) => ({ name, type, source, ok }))(recent.at(-1))]);
  return answers;
}

const [want, got] = await Promise.all([told("onebase", port), told("blood", port + 1)]);
let differ = 0;
for (let i = 0; i < Math.max(want.length, got.length); i++) {
  if (Bun.deepEquals(want[i], got[i])) continue;
  differ++;
  console.log(`DIFFERS ${want[i]?.[0]}\n  onebase: ${JSON.stringify(want[i]?.[1])}\n  blood:   ${JSON.stringify(got[i]?.[1])}`);
}
console.log(`${want.length} answers compared, ${differ} differ`);
process.exit(differ ? 1 : 0);

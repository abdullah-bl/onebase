// Asks every server what Temporal says about random dates, times, durations and time zones, and compares the answers with
// onebase's: bun compare/temporal.ts. Set BLOOD_APP to a bundle of compare/temporal. COUNT: how many questions of each kind,
// SEED: which ones, SHOW: how many differences of a kind to print.
import { SERVERS, start } from "./servers";
import { KINDS } from "./temporal/questions";

const SHOW = Number(process.env.SHOW ?? 3), COUNT = Number(process.env.COUNT ?? 1000), SEED = Number(process.env.SEED ?? 1);
const port = Number(process.env.COMPARE_PORT ?? 3980);
const servers = await Promise.all(SERVERS.map((which, i) => start(which, port + i, undefined, "temporal")));
const call = async (url: string, args: unknown): Promise<[string, string][]> => {
  const body: any = await (await fetch(`${url}/api/run`, { method: "POST", body: JSON.stringify({ path: "temporal:some", args }) })).json();
  if (body.status !== "success") throw new Error(`${JSON.stringify(args)}: ${JSON.stringify(body)}`);
  return body.value;
};
let different = 0;
const kinds = Object.keys(KINDS);
await Promise.all(
  Array.from({ length: 4 }, async (_, lane) => {
    for (let i = lane; i < kinds.length; i += 4) {
      const kind = kinds[i]!, found: string[] = [];
      for (let asked = 0; asked < COUNT; asked += 250) {
        const args = { kind, seed: SEED * 1_000_003 + i * 1009 + asked, count: Math.min(250, COUNT - asked) };
        const [expected, got] = await Promise.all(servers.map((s) => call(s.url, args)));
        expected!.forEach(([question, answer], n) => {
          const [also, other] = got![n] ?? ["nothing", "nothing"];
          if (question !== also || answer !== other) found.push(`${question}${question === also ? "" : ` or ${also}`}\n      ${SERVERS[0]}: ${answer}\n      ${SERVERS[1]}: ${other}`);
        });
      }
      different += found.length;
      console.log(`${found.length ? "DIFF" : "ok  "} ${kind}: ${COUNT - found.length} the same, ${found.length} different`);
      for (const text of found.slice(0, SHOW)) console.log(`    ${text}`);
    }
  }),
);
for (const s of servers) await s.stop();
process.exit(different ? 1 : 0);

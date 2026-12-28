// Asks every server how languages write numbers, dates, lists and names, and how they sort, and compares the answers with
// onebase's: bun compare/intl.ts. Set BLOOD_APP to a bundle of compare/intl. SHOW: how many differences of a kind to print.
import { KINDS, LANGUAGES } from "./intl/questions";
import { SERVERS, start } from "./servers";

const SHOW = Number(process.env.SHOW ?? 3);
type Lines = [string, string][];

const port = Number(process.env.COMPARE_PORT ?? 3970);
const servers = await Promise.all(SERVERS.map((which, i) => start(which, port + i, undefined, "intl")));
const call = async (url: string, path: string, args: unknown): Promise<Lines> => {
  const body: any = await (await fetch(`${url}/api/run`, { method: "POST", body: JSON.stringify({ path, args }) })).json();
  if (body.status !== "success") throw new Error(`${path} ${JSON.stringify(args)}: ${JSON.stringify(body)}`);
  return body.value;
};
const asked = [{ kind: "all", path: "intl:all", args: {} }, ...KINDS.flatMap((kind) => LANGUAGES.map((language) => ({ kind, path: "intl:one", args: { kind, language } })))];
const counts = new Map<string, { same: number; different: string[] }>();
let next = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let job; (job = asked[next++]); ) {
      const [expected, got] = await Promise.all(servers.map((s) => call(s.url, job.path, job.args)));
      const count = counts.get(job.kind) ?? { same: 0, different: [] };
      counts.set(job.kind, count);
      const answers = new Map(got), wanted = new Map(expected), who = "language" in job.args ? `${job.args.language} ` : "";
      for (const question of new Set([...wanted.keys(), ...answers.keys()])) {
        const a = wanted.get(question) ?? "nothing", b = answers.get(question) ?? "nothing";
        if (a === b) count.same++;
        else {
          let at = 0;
          while (a[at] === b[at]) at++;
          const from = Math.max(0, at - 40);
          count.different.push(`${who}${question}\n      ${SERVERS[0]}: ${a.slice(from, from + 160)}\n      ${SERVERS[1]}: ${b.slice(from, from + 160)}`);
        }
      }
    }
  }),
);
for (const s of servers) await s.stop();
let different = 0;
for (const [kind, count] of counts) {
  different += count.different.length;
  console.log(`${count.different.length ? "DIFF" : "ok  "} ${kind}: ${count.same} the same, ${count.different.length} different`);
  for (const text of count.different.slice(0, SHOW)) console.log(`    ${text}`);
}
process.exit(different ? 1 : 0);

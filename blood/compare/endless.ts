// How long other writes wait beside mutations that compute for long, or never end: bun compare/endless.ts
// BLOOD_SERVER, and BLOOD_APP a bundle of compare/endless. COMPARE_DB as in servers.ts.
import { call, start } from "./servers";

const s = await start("blood", Number(process.env.COMPARE_PORT ?? 3740));
let bad = 0;
const say = (good: boolean, ...what: unknown[]) => {
  if (!good) bad++;
  console.log(good ? "ok  " : "BAD ", ...what);
};
const run = (name: string, args: unknown = {}) => call(s.url, `slow:${name}`, args);
const count = (kind: string) => run("count", { kind });
const error = (p: Promise<unknown>) => p.then((value) => `no error: ${value}`, (err: Error) => err.message);

/** Writes from five clients until `over`. Returns how many, and the longest that one took, in ms. */
async function beside(over: Promise<unknown>) {
  let on = true, longest = 0, n = 0;
  over.finally(() => (on = false)).catch(() => {});
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (on) {
      const at = performance.now();
      await run("note", { kind: "beside" });
      longest = Math.max(longest, performance.now() - at);
      n++;
      await Bun.sleep(1);
    }
  }));
  written += n;
  return { n, longest };
}
let written = 0;
/** Others may wait for the moment that it takes to notice, and for whatever else the computer does. */
const MOMENT = 400;
const LIMIT = /ran for more than 5s, the limit for one call/;

for (const when of ["first", "written", "writing", "caught"]) {
  const all = Promise.all(Array.from({ length: 2 }, () => error(run("endless", { when }))));
  const { n, longest } = await beside(all);
  const errors = await all;
  const limit = when === "writing" ? /wrote more than 128000 documents|mutation time limit \(10s\)/ : LIMIT;
  say(errors.every((e) => limit.test(e)) && longest < MOMENT, `an endless mutation (${when}): ${n} other writes, the longest ${longest.toFixed(0)} ms`, errors.every((e) => limit.test(e)) ? "" : errors);
}
say((await run("endless", { when: "never" })) === "ended", "it runs when it ends");
say((await count("endless")) === 1, "and nothing is left of the others");

for (let i = 0; i < 2; i++) {
  const long = run("long", { kind: "long", ms: 600 });
  const { longest } = await beside(long);
  say((await long) === 10 * (i + 1) && longest < 1600, `one that takes 600 ms ends, and has written what it should; others waited ${longest.toFixed(0)} ms`);
}
const alone = await run("long", { kind: "alone", ms: 600 });
say(alone === 10 && (await count("alone")) === 10, "so does one that nobody waits for");
{
  const refused = error(run("refuses", { ms: 300 }));
  await beside(refused);
  say((await refused) === "No, thanks." && (await count("refused")) === 0, "one that takes a while and then fails says why");
}
say(LIMIT.test(await error(run("calls"))), "an action whose mutation never ends is stopped");
{
  const second = run("calls");
  const { longest } = await beside(second);
  say(LIMIT.test(await second) && longest < MOMENT, `the next time it hears that from the mutation, and others don't wait: ${longest.toFixed(0)} ms`);
}
await run("plans", { n: 2 });
{
  const { longest } = await beside(Bun.sleep(3000));
  say(longest < MOMENT, `nor for scheduled ones: ${longest.toFixed(0)} ms`);
}
say((await count("beside")) === written, `all ${written} other writes are there`);
await s.stop();
console.log(bad ? `${bad} BAD` : "all ok");
process.exit(bad ? 1 : 0);

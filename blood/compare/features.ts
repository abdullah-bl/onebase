// Makes the same calls to every server, on an app that uses more of onebase, and compares the answers with
// onebase's: bun compare/features.ts. Set BLOOD_APP to a bundle of compare/features.
import { OnebaseClient } from "../../src/client/index";
import { SERVERS, start, type Server } from "./servers";

type Step = { name: string; answer: unknown };

/** Ids and times differ between servers: each becomes the place where it first appeared. */
function normalizer() {
  const seen = new Map<string, string>();
  // Creation times inside a text or a list. The start of the clock's digits holds for a day or more.
  const now = new RegExp(`\\b${String(Date.now()).slice(0, 5)}\\d{8}(\\.\\d+)?\\b`, "g");
  return (x: unknown) =>
    JSON.parse(
      JSON.stringify(x, (key, value) => (key === "_creationTime" ? "time" : key === "_score" ? value.toFixed(6) : key === "continueCursor" ? typeof value : value)).replace(now, "0").replace(/\b[0-9a-hjkmnp-tv-z]{20}\b/g, (id) => {
        if (!seen.has(id)) seen.set(id, `id${seen.size}`);
        return seen.get(id)!;
      }),
    );
}

async function run(s: Server): Promise<Step[]> {
  const steps: Step[] = [];
  const normal = normalizer();
  const call = async (path: string, args: unknown = {}, name = `${path} ${JSON.stringify(args)}`, how = "run") => {
    const res = await fetch(`${s.url}/api/${how}`, { method: "POST", body: JSON.stringify({ path, args }) });
    const body: any = await res.json();
    steps.push({ name, answer: normal([res.status, body]) });
    return body.value;
  };
  const read = (table: string, ...query: unknown[][]) => call("tasks:read", { table, steps: query });

  const task = (project: string, status: string, title: string, priority?: number, owner?: string) => ({ project, status, title, ...(priority !== undefined && { priority }), ...(owner && { meta: { owner, tags: ["x", owner] } }) });
  const ids: string[] = await call("tasks:add", {
    tasks: [
      task("a", "open", "Write the plan", 3, "ada"), task("a", "open", "Écrire le résumé", 1), task("a", "open", "Plan the party", undefined, "bo"), task("a", "done", "Read \"it\" \\ again", 2, "ada"),
      task("b", "open", "the plan of plans", 2.5), task("b", "done", "🩸 test", -1), ...Array.from({ length: 25 }, (_, i) => task("c", i % 3 ? "open" : "done", `bulk ${i}`, i % 7)),
    ],
  });

  // Reading.
  await read("tasks", ["collect"]);
  await read("tasks", ["order", "desc"], ["take", 4]);
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "a"], ["eq", "status", "open"], ["gt", "priority", 1]]], ["collect"]);
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "a"], ["eq", "status", "open"]]], ["order", "desc"], ["collect"]);
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "a"], ["eq", "status", "open"], ["eq", "priority", undefined]]], ["collect"]);
  await read("tasks", ["withIndex", "by_project", [["gte", "project", "b"], ["lt", "project", "c"]]], ["collect"]);
  await read("tasks", ["withIndex", "by_owner", [["eq", "meta.owner", "ada"]]], ["collect"]);
  await read("tasks", ["withIndex", "by_a_name_much_too_long_for_a_database_identifier_so_it_is_cut", [["eq", "title", "🩸 test"]]], ["unique"]);
  await read("tasks", ["withIndex", "by_creation_time"], ["first"]);
  await read("tasks", ["filter", ["and", ["eq", ["field", "project"], "c"], ["or", ["gt", ["field", "priority"], 5], ["not", ["eq", ["field", "status"], "open"]]]]], ["collect"]);
  await read("tasks", ["filter", ["eq", ["add", ["field", "priority"], 1], 3.5]], ["collect"]);
  await read("tasks", ["filter", ["eq", ["field", "_id"], ids[3]]], ["unique"]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "plan"]]], ["collect"]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "resume bul"], ["eq", "project", "c"]]], ["take", 3]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "résu"]]], ["collect"]);
  await read("tasks", ["count"]);
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "a"], ["eq", "status", "open"], ["gt", "priority", 1]]], ["count"]);
  await read("tasks", ["filter", ["eq", ["field", "status"], "open"]], ["count"]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "plan"]]], ["count"]);
  await call("tasks:iterate");
  await call("tasks:get", { id: ids[0] });
  await call("tasks:get", { id: "00000000000000000000" });

  // Reading what can't be read.
  await read("nothing", ["collect"]);
  await read("tasks", ["withIndex", "by_nothing", []], ["collect"]);
  await read("tasks", ["withIndex", "by_project", [["eq", "status", "open"]]], ["collect"]);
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "c"]]], ["unique"]);
  await read("tasks", ["take", -1]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "x"]]], ["order", "desc"], ["collect"]);

  // Pages, to the end.
  for (let cursor: string | null = null, n = 0; n < 10; n++) {
    const page: any = await call("tasks:page", { project: "c", paginationOpts: { numItems: 10, cursor } }, `page ${n}`);
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  await call("tasks:page", { project: "c", paginationOpts: { numItems: 10, cursor: "rubbish" } });

  // Changing.
  await call("tasks:change", { how: "patch", id: ids[0], value: { priority: 9, meta: { owner: "cy", tags: [] } } });
  await call("tasks:change", { how: "patch", id: ids[0], value: { priority: "high" } });
  await call("tasks:change", { how: "patch", id: ids[0], value: { _id: "x" } });
  await call("tasks:change", { how: "replace", id: ids[1], value: { project: "a", status: "done", title: "replaced plan" } });
  await call("tasks:change", { how: "replace", id: ids[1], value: { project: "a" } });
  await call("tasks:change", { how: "delete", id: ids[2] });
  await call("tasks:change", { how: "delete", id: ids[2] });
  await read("tasks", ["withIndex", "by_owner", [["eq", "meta.owner", "cy"]]], ["collect"]);
  await read("tasks", ["withSearchIndex", "search_title", [["search", "title", "plan"]]], ["collect"]);
  await call("tasks:add", { tasks: [{ project: "a", status: "nope", title: "x" }] });
  await call("tasks:add", { tasks: [{ project: "a", status: "open", title: "x", extra: 1 }] });
  await call("tasks:date");
  await call("tasks:halfway");
  await call("tasks:careless");
  for (const project of ["halfway", "careless"]) await read("tasks", ["withIndex", "by_project", [["eq", "project", project]]], ["collect"]);

  // Calls inside calls.
  await call("tasks:nested");
  await call("tasks:act");
  await read("tasks", ["withIndex", "by_project", [["eq", "project", "nested"]]], ["collect"]);

  // Answers and errors.
  for (const path of ["wrongReturn", "crashes", "richError", "strange", "nothing", "fetches", "hidden", "missing"]) await call(`tasks:${path}`);
  for (const how of ["query", "mutation", "action"]) for (const path of ["tasks:iterate", "tasks:nested", "tasks:inner"]) await call(path, { n: 1 }, undefined, how);
  await call("tasks:inner", { n: "one" });
  await call("tasks:inner", { n: 1, m: 2 });
  await call("tasks:inner", [1]);

  // Vectors.
  const point = (name: string, group: string, big: boolean, ...at: number[]) => ({ name, group, big, at });
  const points: string[] = await call("points:put", { points: [point("x", "axis", true, 1, 0, 0.1), point("y", "axis", false, 0, 1, 0.1), point("z", "axis", true, 0, 0, 9), point("xy", "mix", true, 1, 1, 0), point("yz", "mix", false, 0, 2, 2)] });
  const near = (vector: number[], filter?: unknown[], limit?: number) => call("points:near", { vector, ...(filter && { filter }), ...(limit !== undefined && { limit }) });
  await near([1, 0.1, 0.03]);
  await near([1, 0.1, 0.03], ["eq", "group", "mix"]);
  await near([1, 0.1, 0.03], ["eq", "big", true]);
  await near([1, 0.1, 0.03], ["or", ["eq", "group", "mix"], ["eq", "big", true]], 3);
  await near([1, 0.1, 0.03], ["eq", "group", null]);
  await near([1, 0.1, 0.03], ["eq", "name", "x"]);
  await near([1, 0]);
  await near([0, 0, 0]);
  await near([1, 0.1, 0.03], undefined, 0);
  await call("points:move", { id: points[1], at: [5, 0, 0] });
  await near([1, 0.1, 0.03], undefined, 2);
  await call("points:remove", { id: points[1] });
  await near([1, 0.1, 0.03], undefined, 2);
  await call("points:move", { id: points[0], at: [1, 2] });
  await call("points:put", { points: [point("late", "axis", true, 1, 0, 0)] });
  await near([1, 0.1, 0.03], ["eq", "group", "axis"], 2);

  // Documents, handled in every way.
  await call("documents:fill");
  const ways: string[] = await call("documents:names");
  for (const way of ways) for (const how of ["collect", "get", "filtered"]) await call("documents:poke", { way, how });
  await call("documents:rewrite");
  for (const path of ["circle", "big", "special"]) await call(`documents:${path}`);

  // Live queries: one update when something it read changes, by any index, a document or the search, and none otherwise.
  const client = new OnebaseClient(s.url);
  const updates: Record<string, unknown[]> = {};
  const watch = (name: string, path: string, args: any) => {
    updates[name] = [];
    client.onUpdate(path as any, args, (v: any) => void updates[name]!.push(v));
  };
  watch("open in a", "tasks:read", { table: "tasks", steps: [["withIndex", "by_project", [["eq", "project", "a"], ["eq", "status", "open"]]], ["collect"]] });
  watch("owned by cy", "tasks:read", { table: "tasks", steps: [["withIndex", "by_owner", [["eq", "meta.owner", "cy"]]], ["collect"]] });
  watch("one document", "tasks:get", { id: ids[4] });
  watch("search", "tasks:read", { table: "tasks", steps: [["withSearchIndex", "search_title", [["search", "title", "party"]]], ["collect"]] });
  watch("filtered", "tasks:read", { table: "tasks", steps: [["filter", ["eq", ["field", "priority"], 77]], ["collect"]] });
  await Bun.sleep(100);
  await client.mutation("tasks:add" as any, { tasks: [task("a", "open", "party on", 77, "cy")] } as any);
  await client.mutation("tasks:change" as any, { how: "patch", id: ids[4], value: { priority: 77 } } as any);
  await client.mutation("tasks:change" as any, { how: "patch", id: ids[0], value: { status: "done" } } as any);
  await client.mutation("tasks:change" as any, { how: "patch", id: ids[0], value: { meta: undefined } } as any);
  await client.action("tasks:act" as any, {} as any);
  await Bun.sleep(150);
  for (const [name, seen] of Object.entries(updates)) steps.push({ name: `live: ${name}`, answer: normal(seen) });
  const failure = await client.mutation("tasks:richError" as any, {} as any).catch((e: any) => ({ message: e.message, data: e.data }));
  steps.push({ name: "an error with data, over a socket", answer: failure });
  client.close();
  return steps;
}

const answers = await Promise.all(
  SERVERS.map(async (which, i) => {
    const s = await start(which, Number(process.env.COMPARE_PORT ?? 3981) + i, undefined, "features");
    try {
      return await run(s);
    } finally {
      await s.stop();
    }
  }),
);
let differ = 0;
for (const [i, which] of SERVERS.entries()) {
  if (i === 0) continue;
  answers[0]!.forEach((want, n) => {
    const got = answers[i]![n]!;
    if (Bun.deepEquals(got.answer, want.answer)) return;
    differ++;
    console.log(`DIFFERS ${want.name}\n  ${SERVERS[0]}: ${JSON.stringify(want.answer).slice(0, 600)}\n  ${which}: ${JSON.stringify(got.answer).slice(0, 600)}`);
  });
  console.log(`${which}: ${answers[0]!.length} answers compared with ${SERVERS[0]}'s, ${differ} differ`);
}
process.exit(differ ? 1 : 0);

// After how many rounds of the queue of jobs each thing a function can do is done: what an app does side by side depends on that.
import { action, anyApi, internalMutation, internalQuery, mutation, query } from "onebase/server";
import { v } from "onebase/values";

const { rounds } = anyApi as any;
let round = 0;

async function counted(fn: () => Promise<unknown>) {
  let on = true;
  round = 0;
  (async () => { for (; on && round < 1000; round++) await null; })();
  const error = await fn().then(() => undefined, (err: any) => err.message);
  const taken = round;
  on = false;
  await null;
  await null;
  return error === undefined ? taken : [taken, error];
}

const reading = {
  nothing: async () => 1,
  get: (ctx: any, id: string) => ctx.db.get(id),
  getFromTable: (ctx: any, id: string) => ctx.db.get("docs", id),
  getNone: (ctx: any) => ctx.db.get("0".repeat(20)),
  getWrong: (ctx: any) => ctx.db.get(5),
  collect: (ctx: any) => ctx.db.query("docs").collect(),
  first: (ctx: any) => ctx.db.query("docs").withIndex("by_name", (q: any) => q.eq("name", "r")).first(),
  inOrder: (ctx: any) => ctx.db.query("docs").withIndex("by_name").collect(),
  take: (ctx: any) => ctx.db.query("docs").withIndex("by_name").order("desc").take(1),
  takeWrong: (ctx: any) => ctx.db.query("docs").take(-1),
  unique: (ctx: any) => ctx.db.query("docs").withIndex("by_name", (q: any) => q.eq("name", "nope")).unique(),
  notUnique: (ctx: any) => ctx.db.query("docs").withIndex("by_creation_time", (q: any) => q.gt("_creationTime", 0)).unique(),
  filtered: (ctx: any) => ctx.db.query("docs").filter((q: any) => q.eq(q.field("n"), 1)).first(),
  page: (ctx: any) => ctx.db.query("docs").paginate({ numItems: 1, cursor: null }),
  search: (ctx: any) => ctx.db.query("found").withSearchIndex("by_text", (q: any) => q.search("text", "x")).collect(),
  runQuery: (ctx: any) => ctx.runQuery(rounds.one, {}),
  runWrongQuery: (ctx: any) => ctx.runQuery(rounds.one, { x: 1 }),
  whoIs: (ctx: any) => ctx.auth.getUserIdentity(),
  fileUrl: (ctx: any) => ctx.storage.getUrl("nope"),
};
const changing = {
  insert: (ctx: any) => ctx.db.insert("docs", { name: "r" }),
  insertWrong: (ctx: any) => ctx.db.insert("docs", { name: 5 }),
  insertFound: (ctx: any) => ctx.db.insert("found", { name: "r", text: "x" }),
  insertTimed: (ctx: any) => ctx.db.insert("timed", { name: "r" }),
  patch: (ctx: any, id: string) => ctx.db.patch(id, { n: 1 }),
  patchWithId: (ctx: any, id: string) => ctx.db.patch(id, { _id: id, n: 1 }),
  patchWrong: (ctx: any, id: string) => ctx.db.patch(id, { n: "x" }),
  // Only onebase's own code knows what to do with half a character.
  patchHalf: (ctx: any, id: string) => ctx.db.patch(id, { name: "r\ud800" }),
  replaceHalf: (ctx: any, id: string) => ctx.db.replace(id, { name: "r\ud800" }),
  replace: (ctx: any, id: string) => ctx.db.replace("docs", id, { name: "s" }),
  runMutation: (ctx: any) => ctx.runMutation(rounds.write, { fail: false }),
  runFailing: (ctx: any) => ctx.runMutation(rounds.write, { fail: true }),
  schedule: (ctx: any) => ctx.scheduler.runAfter(1e9, rounds.one, {}),
  limiter: (ctx: any) => ctx.components.limiter.limit({ name: "posts", key: "r" }),
  uploadUrl: (ctx: any) => ctx.storage.generateUploadUrl(),
  delete: (ctx: any, id: string) => ctx.db.delete(id),
  deleteNone: (ctx: any) => ctx.db.delete("0".repeat(20)),
  patchNone: (ctx: any) => ctx.db.patch("0".repeat(20), {}),
};
async function all(ctx: any, what: Record<string, (ctx: any, id: string) => Promise<unknown>>, id: string) {
  const taken: unknown[] = [];
  for (const [name, fn] of Object.entries(what)) taken.push([name, await counted(async () => await fn(ctx, id))]);
  return taken;
}

export const one = internalQuery({ args: {}, handler: async () => 1 });
export const write = internalMutation({ handler: async (ctx: any, { fail }: any) => { await ctx.db.insert("docs", { name: "w" }); if (fail) throw new Error("told to"); } });
export const make = mutation({ handler: async (ctx: any) => await ctx.db.insert("docs", { name: "r" }) });
export const ask = query({ handler: async (ctx: any, { id }: any) => await all(ctx, reading, id) });
export const change = mutation({ handler: async (ctx: any, { id }: any) => await all(ctx, { ...reading, ...changing }, id) });
/** The same with `args`, as nearly every function has them: the Blood server's engine runs those itself. */
const args = { id: v.any() };
export const askKnown = query({ args, handler: async (ctx: any, { id }: any) => await all(ctx, reading, id) });
export const changeKnown = mutation({ args, handler: async (ctx: any, { id }: any) => await all(ctx, { ...reading, ...changing }, id) });
/** Each on its own, before anything else has asked for more than ctx.db. */
export const oneOf = query({ args: { id: v.any(), what: v.string() }, handler: async (ctx: any, { id, what }: any) => await counted(async () => await (reading as any)[what](ctx, id)) });
export const oneOfThere = mutation({ args: { id: v.any(), what: v.string() }, handler: async (ctx: any, { id, what }: any) => await counted(async () => await ({ ...reading, ...changing } as any)[what](ctx, id)) });
export const names = query({ args: {}, handler: async () => [Object.keys(reading), Object.keys(changing)] });
export const viaAction = action({ handler: async (ctx: any, { id }: any) => [await ctx.runQuery(rounds.ask, { id }), await ctx.runMutation(rounds.change, { id })] });
/** Goes on writing after its answer, once in each round. */
export const goesOn = mutation({ handler: async (ctx: any) => { void (async () => { for (let i = 0; i < 40; i++) { await null; void ctx.db.insert("docs", { name: `on ${i}` }); } })(); } });

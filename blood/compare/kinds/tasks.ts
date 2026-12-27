import { OneBaseError, v } from "onebase/values";
import { anyApi, internalMutation, mutation, query } from "onebase/server";

// What mutations mostly do, for kinds.ts to measure.

export const project = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => await ctx.db.insert("projects", { name, open: 0 }) });

/** One document, in a table with two indexes. */
export const add = mutation({
  args: { project: v.id("projects"), title: v.string(), position: v.number() },
  handler: async (ctx, args) => await ctx.db.insert("tasks", { ...args, done: false }),
});

/** Changes a document without looking at it. */
export const rename = mutation({
  args: { id: v.id("tasks"), title: v.string() },
  handler: async (ctx, { id, title }) => {
    await ctx.db.patch(id, { title });
  },
});

/** Reads a document, and changes it. */
export const toggle = mutation({
  args: { id: v.id("tasks") },
  handler: async (ctx, { id }) => {
    const task = await ctx.db.get(id);
    if (!task) throw new OneBaseError("There's no such task.");
    await ctx.db.patch(id, { done: !task.done });
    return !task.done;
  },
});

/** Finds a document through an index, and writes three. */
export const next = mutation({
  args: { project: v.id("projects") },
  handler: async (ctx, { project }) => {
    const task = await ctx.db.query("tasks").withIndex("by_project", (q) => q.eq("project", project)).first();
    if (!task) return null;
    await ctx.db.patch(task._id, { position: task.position + 1000 });
    await ctx.db.insert("events", { task: task._id, kind: "moved" });
    const { open } = (await ctx.db.get(project))!;
    await ctx.db.patch(project, { open: open + 1 });
    return task._id;
  },
});

/** Four documents, one after another. */
export const addFour = mutation({
  args: { project: v.id("projects"), titles: v.array(v.string()) },
  handler: async (ctx, { project, titles }) => {
    for (const [position, title] of titles.entries()) await ctx.db.insert("tasks", { project, title, position, done: false });
  },
});

export const count = query({ args: {}, handler: async (ctx) => (await ctx.db.query("projects").collect()).length });

/** One document. */
export const get = query({ args: { id: v.id("tasks") }, handler: async (ctx, { id }) => await ctx.db.get(id) });

/** A project's tasks, by position. */
export const list = query({
  args: { project: v.id("projects") },
  handler: async (ctx, { project }) => await ctx.db.query("tasks").withIndex("by_project", (q) => q.eq("project", project)).take(10),
});

export const ping = query({ args: {}, handler: async () => "pong" });

// What many apps have, and isn't quite as usual.

/** Neither says what its arguments are. */
export const bareGet = query({ handler: async (ctx: any, { id }: any) => await ctx.db.get(id) });
export const bareAdd = mutation({ handler: async (ctx: any, args: any) => await ctx.db.insert("tasks", { ...args, done: false }) });

export const broken = internalMutation({
  args: { project: v.id("projects") },
  handler: async (ctx, { project }) => {
    await ctx.db.insert("tasks", { project, title: "Undone", position: 0, done: false });
    throw new OneBaseError("It's to be undone.");
  },
});
/** Adds one. If `fails`, so did another that it called first, and what that has written is undone. */
export const addAfter = mutation({
  args: { project: v.id("projects"), title: v.string(), position: v.number(), fails: v.boolean() },
  handler: async (ctx, { fails, ...task }) => {
    if (fails) await ctx.runMutation(anyApi.tasks!.broken as any, { project: task.project }).catch(() => {});
    return await ctx.db.insert("tasks", { ...task, done: false });
  },
});

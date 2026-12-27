// "Deploys" an app for the Blood server: turns its TypeScript, onebase's own and what's in this folder into
// one JavaScript file. bun js/build.ts <functions folder> <output file>

import { join, resolve } from "node:path";
import { projectEntry, SERVER_MODULES } from "../../src/project";

const [dir, out] = process.argv.slice(2);
if (!dir || !out) {
  console.error("Usage: bun js/build.ts <functions folder> <output file>");
  process.exit(2);
}
const src = resolve(import.meta.dir, "../../src");
const here = (file: string) => join(import.meta.dir, file);

/** Node's modules that this server has something in place of. */
const NODE: Record<string, string> = Object.fromEntries(["buffer", "util", "path", "fs", "os", "crypto"].map((name) => [name, here(`node/${name}.ts`)]));
NODE.async_hooks = here("async_hooks.ts");
NODE["path/posix"] = NODE.path!;
NODE.worker_threads = here("node/none.ts");

/**
 * onebase's code that costs much more in an interpreter than in Bun, and what goes in its place. Each does the same thing:
 * where something is wrong with a value, onebase's own code still finds out what and says so.
 */
const FASTER: Record<string, [from: string, to: string][]> = {
  "values.ts": [
    [
      `export function validate(val: AnyValidator, value: unknown, path = "value", opts: ValidateOptions = {}): string[] {\n`,
      `export function validate(val: AnyValidator, value: unknown, path = "value", opts: ValidateOptions = {}): string[] {
  if (native.fits(val, value, opts.idTable)) return [];
`,
    ],
  ],
  "ids.ts": [
    [`export function newId(table?: string): string {\n`, `export function newId(table?: string): string {\n  return native.id(table);\n`],
    [`function tableTag(table: string): string {\n`, `const tags = new Map<string, string>();\nfunction tableTag(table: string): string {\n  const known = tags.get(table);\n  if (known) return known;\n`],
    [`  return tag;\n`, `  if (tags.size < 10_000) tags.set(table, tag);\n  return tag;\n`],
  ],
  // Not every action goes to another engine: see workers.ts.
  // run() in async_hooks.ts takes one round of the queue of jobs more than Bun's. What runs side by side in an app would notice.
  "engine/runtime.ts": [
    [
      `const result = await currentFunction.run({ type: fn.type, name, handle, reads }, () => fn.handler(ctx, checked));\n`,
      `const before = native.context();
    let result: unknown;
    try {
      currentFunction.enterWith({ type: fn.type, name, handle, reads });
      result = fn.handler(ctx, checked);
    } finally {
      native.context(before);
    }
    try {
      result = await result;
    } finally {
      native.context(before);
    }
`,
    ],
    [`    const pool = this.actionPool;\n    return this.calls.track(name, "http",`, `    const pool = (this as any).poolFor(handler) as ActionPool | null;\n    return this.calls.track(name, "http",`],
    [`const call = { identity: this.identityFor(mount, identity),`, `const call = { fn: handler, gone: request.signal, identity: this.identityFor(mount, identity),`],
    [`    const pool = this.actionPool;\n    return this.calls.track(name, "action",`, `    const pool = (this as any).poolFor(fn) as ActionPool | null;\n    return this.calls.track(name, "action",`],
    [`const call = { name, args: checked,`, `const call = { fn, name, args: checked,`],
  ],
  // Its threads are engines here.
  "engine/action-pool.ts": [[`import { availableParallelism } from "node:os";\n`, `import { availableParallelism } from "node:os";\nimport { bodyOf, Worker } from ${JSON.stringify(here("workers.ts"))};\nimport { here } from ${JSON.stringify(here("tasks.ts"))};\n`],
    // A body that comes bit by bit goes on like that.
    [`? await request.arrayBuffer() : null;`, `? await bodyOf(request) : null;`],
    // A call that waits for its thread to start goes on with what AsyncLocalStorage held: see async_hooks.ts.
    [`const ok = await thread.ready;`, `const ok = await new Promise<boolean>((resolve) => void thread.ready.then(here(resolve)));`],
  ],
  // An answer that's all there goes in one message. Otherwise its parts would come one by one, and its length wouldn't be known.
  "engine/action-thread.ts": [
    // An action goes on with what AsyncLocalStorage held when it asked: see async_hooks.ts.
    [`      job.pending.set(seq, { resolve, reject });\n`, `      job.pending.set(seq, { resolve: here(resolve), reject: here(reject) });\n`],
    [`import { serveQueries } from "./query-thread";\n`, `import { serveQueries } from "./query-thread";\nimport { here } from ${JSON.stringify(here("tasks.ts"))};\n`],
    [`headers: m.headers, body: m.body });\n`, `headers: m.headers, body: m.body, signal: (m as any).gone });\n`],
    // runtime.ts looks after errors that nobody handled.
    [`  surviveStrayErrors((message) => console.error(message));\n`, ``],
    [
      `      job.body = response.body?.getReader();\n`,
      `      if ((response as any).whole !== undefined) {
        end(m.job);
        return post({ t: "done", job: m.job, ok: true, value: response });
      }
      job.body = response.body?.getReader();\n`,
    ],
  ],
  // For fast.ts.
  // The same few statements again and again. Those without a value may have a name made up for them, so they aren't kept.
  "engine/driver.ts": [
    [
      `function numbered(sql: string): string {\n  let i = 0;\n  return sql.replace(/\\?/g, () => \`$\${++i}\`);\n}`,
      `const known = new Map<string, string>();\nfunction numbered(sql: string): string {\n  const before = known.get(sql);\n  if (before !== undefined) return before;\n  let i = 0;\n  const made = sql.replace(/\\?/g, () => \`$\${++i}\`);\n  if (i && known.size < 1000) known.set(sql, made);\n  return made;\n}`,
    ],
  ],
  "engine/guard.ts": [[`function markImpure() {\n`, `function markImpure() {\n  if (native.impure()) return;\n`]],
  "engine/calllog.ts": [
    [`const capture = new AsyncLocalStorage`, `export const capture = new AsyncLocalStorage`],
    [`function reasonOf(`, `export function reasonOf(`],
    [`const bucketOf =`, `export const bucketOf =`],
    [`const FN_SLOT_MS =`, `export const FN_SLOT_MS =`],
    // It runs again later, and counts then.
    [`    } catch (err) {\n      const error =`, `    } catch (err) {\n      if ((err as any)?.putOff) throw err;\n      const error =`],
  ],
  // The Blood half has the live queries. This one only has those asked for over HTTP with a token.
  "engine/sync.ts": [
    [`runtime.onCommit((event) => this.invalidate(event));`, `runtime.onCommit(Object.assign((event: CommitEvent) => this.invalidate(event), { idle: () => !this.entries.size && !this.executing.size }));`],
    [`  async invalidate(event: CommitEvent): Promise<void> {\n`, `  async invalidate(event: CommitEvent): Promise<void> {\n    if (!this.entries.size && !this.executing.size) return;\n`],
  ],
  // What a deployment serves is made before it's saved: afterwards nothing may go wrong any more. See runtime.ts.
  "engine/deployments.ts": [
    [
      `export function toDeployment(stored: StoredDeployment): Deployment {\n`,
      `export const made = new WeakMap<StoredDeployment, Deployment>();\nexport function toDeployment(stored: StoredDeployment): Deployment {\n  const before = made.get(stored);\n  if (before) return before;\n`,
    ],
  ],
  "engine/database.ts": [
    [`function wellFormed(value`, `export function wellFormed(value`],
    [
      `function checkStorable(value: unknown, path: string, depth = 1): void {\n`,
      `/** Whether checkStorable() finds nothing wrong. */
function storable(value: any, depth: number): boolean {
  switch (typeof value) {
    case "string": case "boolean": return true;
    case "number": return Number.isFinite(value);
    case "object": break;
    default: return false;
  }
  if (value === null) return true;
  if (depth > MAX_NESTING) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (i in value && !storable(value[i], depth + 1)) return false;
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.keys(value)) if (value[k] !== undefined && !storable(value[k], depth + 1)) return false;
  return true;
}
function checkStorable(value: unknown, path: string, depth = 1): void {
  if (storable(value, depth)) return;
`,
    ],
  ],
};

/** What code that's deployed later can import: see deploy.ts. */
const provided = [...SERVER_MODULES, ...Object.keys(NODE)];

const { imports, fields } = await projectEntry(resolve(dir));
const entry = [
  `import ${JSON.stringify(here("shims.ts"))};`, // first: the app's own files may use what it adds
  `import { serve } from ${JSON.stringify(here("runtime.ts"))};`,
  `import { clientBundle } from ${JSON.stringify(join(src, "client/bundle.generated.ts"))};`,
  `import { dashboardAssets } from ${JSON.stringify(join(src, "dashboard/bundle.generated.ts"))};`,
  `import { provide } from ${JSON.stringify(here("deploy.ts"))};`,
  ...provided.map((name, i) => `import * as p${i} from ${JSON.stringify(name)};`),
  `provide({ ${provided.map((name, i) => `${JSON.stringify(name)}: p${i}`).join(", ")} });`,
  ...imports,
  `serve({ ${fields} }, clientBundle, dashboardAssets);`,
].join("\n");

/**
 * What fast.ts, acts.ts, hot.blood and native_* in engines/quickjs.c, hot.c and call.c do in place of onebase, as it was when they were written: every function between a
 * client's call and its handler, and between ctx.db and the SQL. Also those that say whether that's right for a call (which function
 * and tables it means, what a document may be), and those with an `await` on the way: see `soon` in native.ts. Not what is only
 * called, or only says what's wrong.
 */
const REPEATED: Record<string, Record<string, string>> = {
  "api.ts": {
    normalizeFunctionName: "f4302fc", getFunctionName: "5ae86a9a",
  },
  "values.ts": {
    validate: "6e787323", isPlainObject: "16874e1e",
  },
  "ids.ts": {
    tableTag: "2e122473", newId: "9918b758", isIdForTable: "e5d7d01d", ID_ALPHABET: "f5277c3b", ID_PATTERN: "85cd053",
  },
  "engine/auth.ts": {
    identifySession: "4cd3edc3", identityFor: "7306faa9",
  },
  "engine/calllog.ts": {
    track: "e95f0e4", "CallLog.add": "81d036ed", "CallLog.measure": "8982e8c4", "TimeRing.add": "38683a97", FN_SLOT_MS: "dbb3355e", SLOW_MS: "4d759c4d",
  },
  "engine/catalog.ts": {
    tableMount: "3b176c04", validatesTable: "3bcf870d", "TableScope.table": "ef89e4fb", "TableScope.owns": "cc13be7", indexIdent: "d543f943",
  },
  "engine/code.ts": {
    lookupFunction: "610e71d5", lookupRoute: "6de688a1",
  },
  "engine/database.ts": {
    checkStorable: "696e8355", prepareValue: "eef4b286", loadRaw: "d1562f90", tableFirst: "bca44c5d", get: "b629fb2e", insert: "9cced50f", prepareInsert: "5cc8568a", store: "72e43a1b", withTx: "c1f96de9", existing: "c4997d67", writeDoc: "c04456fb", patch: "8a104deb", replace: "b3c18ab5", delete: "ebcf1e1e", readerView: "81f6be83", writerView: "c5dae3f5", cleanDocument: "594edcb8", "DatabaseImpl.constructor": "db7c0ad4", withScope: "259db359", checkTable: "704f74aa", validateDoc: "dcab571e", requireId: "43f36800", syncSearch: "3e2bbfc0", syncVectors: "44383c25",
    "QueryImpl.withIndex": "395201c6", "QueryImpl.checkRange": "55b85b57", "QueryImpl.order": "77ea0f8", "QueryImpl.keys": "8d97bea", "QueryImpl.condSql": "bbe65840", "QueryImpl.run": "9056aaa1", "QueryImpl.rows": "966f448b", "QueryImpl.shouldNameIndex": "9978b703", "QueryImpl.recordRead": "db4f7254", "QueryImpl.collect": "883fff82", "QueryImpl.take": "3b765817", "QueryImpl.first": "ef45d6d1", "QueryImpl.unique": "59f60ec3", condSql: "5e9e1679", checkPlan: "86cdbbed", indexFields: "af9c5d79", "DatabaseImpl.query": "bd513187", getPath: "99585240", wellFormed: "7476b6b6",
  },
  "engine/dialect.ts": {
    sqliteEncode: "ba8a4296", tableLiteral: "16e2e97", sqliteDialect: "6a998c0f",
  },
  "engine/driver.ts": {
    retrying: "a48f4710", savepoint: "f1ba3605", whileOpen: "ad450fba", "PostgresDriver.read": "788c0e3", "PostgresDriver.write": "6132228e", "SqliteDriver.exec": "636d5be5", "SqliteDriver.write": "7c0e3e70",
  },
  "engine/files.ts": {
    fileMetadata: "63f17386",
  },
  "engine/guard.ts": {
    surviveStrayErrors: "240234a1", markImpure: "7fc89f79",
  },
  "engine/http.ts": {
    identityFromRequest: "74259826", fetch: "8b2924a2",
  },
  "engine/mcp.ts": {
    handle: "5877cfd1",
  },
  "engine/limits.ts": {
    CallBudget: "ba730852",
  },
  "engine/runtime.ts": {
    nextCreationTime: "a4728045", identify: "62c87c66", actionCtx: "caefb598", runHttpAction: "3fdd5170", runAction: "39303499", withWriter: "fbad4b09", notifyCommit: "9def0777", checkArgs: "e002cc24", checkReturn: "e1372692", newDb: "6dd84fdf", queryCtx: "e6762ba9", mutationCtx: "4c6302cf", invoke: "a5ff0439", runQuery: "6e4e7f9", queryHere: "836bf0f4", runMutation: "b6a33fa2", transact: "cccda2b0", "Deadline.guard": "a4297755", "Deadline.exec": "fd3e8e48", withinLimit: "97acc54e", nestedMutation: "abe2c4b2", flushHooks: "5076a107", resolve: "5346546a", identityFor: "ad5cfafc", authFor: "a8fb4a03", schedulerFor: "4b65d0b5", pokeScheduler: "6dbee971", storageReader: "83d066e4", fileUrl: "cae79ba7",
  },
  "engine/turns.ts": {
    Turns: "1ec76e4f",
  },
  // For deploy.ts and runtime.ts.
  "project.ts": {
    unknownOnebaseImports: "748798af", importBundle: "57ef82f4",
  },
};
/** The lines of a function, class or constant. `Class.method` is looked for in that class. */
function linesOf(lines: string[], path: string): string[] | null {
  const [name, holder] = path.split(".").reverse();
  if (holder) lines = linesOf(lines, holder) ?? [];
  let starts = lines.filter((line) => new RegExp(`^((export )?const ${name}\\b.*;| {0,2}(export )?const ${name}\\b.*[{(]| {0,4}(export |private |async |function |class )*${name}(?=[(<{ ]).*[{(])$`).test(line));
  if (starts.length > 1) starts = starts.filter((line) => line[0] !== " "); // a function and a method of the same name
  if (starts.length !== 1) return null;
  const start = lines.indexOf(starts[0]!);
  const close = `${/^ */.exec(starts[0]!)![0]}}`;
  const end = starts[0]!.endsWith(";") ? start : lines.findIndex((line, i) => i > start && (line === close || line === `${close};` || line === `${close},`));
  return end < 0 ? null : lines.slice(start, end + 1);
}
/** If one of these has changed: see what that means for the code that repeats it, and then put the new number here. */
async function checkRepeated() {
  const changed: string[] = [];
  for (const [file, functions] of Object.entries(REPEATED)) {
    const lines = (await Bun.file(join(src, file)).text()).split("\n");
    for (const [name, was] of Object.entries(functions)) {
      const found = linesOf(lines, name);
      const is = found ? Bun.hash.crc32(found.join("\n")).toString(16) : "not found";
      if (is !== was) changed.push(`${file}: ${name} (${is})`);
    }
  }
  if (changed.length) throw new Error(`js/fast.ts, js/acts.ts, js/remote.ts, hot.blood and the engine repeat functions of onebase that have changed:\n  ${changed.join("\n  ")}`);
}
await checkRepeated();

const result = await Bun.build({
  entrypoints: ["app"],
  target: "browser",
  format: "iife",
  minify: { syntax: true, whitespace: true },
  // A script has no import.meta; what asks for it is onebase's worker threads, which aren't started here.
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '"file:///app.js"' },
  plugins: [
    {
      name: "onebase",
      setup(build) {
        build.onResolve({ filter: /^app$/ }, () => ({ path: "app", namespace: "entry" }));
        build.onLoad({ filter: /.*/, namespace: "entry" }, () => ({ contents: entry, loader: "ts" }));
        build.onResolve({ filter: /^onebase(\/.*)?$/ }, ({ path }) => ({ path: Bun.resolveSync(join(src, path === "onebase" ? "server" : path.slice(8)), src) }));
        build.onResolve({ filter: /^(node:.*|bun:sqlite|bun|buffer|util|path|path\/posix|fs|os|crypto|worker_threads|async_hooks)$/ }, ({ path }) => {
          const name = path.replace(/^node:/, "");
          const file = path === "bun:sqlite" || path === "bun" ? here("node/none.ts") : NODE[name];
          if (!file) throw new Error(`The app uses ${path}, which isn't in this server.`);
          return { path: file };
        });
        build.onLoad({ filter: /src\/(values|ids|engine\/guard|engine\/sync|engine\/calllog|engine\/deployments|engine\/action-pool|engine\/action-thread|engine\/runtime|engine\/database)\.ts$/ }, async ({ path }) => {
          let contents = await Bun.file(path).text();
          const file = Object.keys(FASTER).find((f) => path.endsWith(`src/${f}`))!;
          for (const [from, to] of FASTER[file]!) {
            if (contents.split(from).length !== 2) throw new Error(`${file} has changed: build.ts doesn't find ${JSON.stringify(from)} in it once.`);
            contents = contents.replace(from, () => to);
          }
          contents = `import { native } from ${JSON.stringify(here("native.ts"))};\n${contents}`;
          if (file !== "engine/database.ts") return { contents, loader: "ts" };
          // Where a document gets its id and creation time: see `wholeDoc` in driver.ts.
          let found = 0;
          contents = contents.replace(
            /(?:(\w+)\.map\(\(row\) => \()?\{ _id: row\.id, _creationTime: Number\(row\.ct\), \.\.\.(d|this\.dialect)\.parseDoc\(row\.doc\) \}(?:\) as Doc\))?/g,
            (_all, rows, dialect) => (found++, rows ? `(${dialect} as any).wholeDocs(${rows})` : `(${dialect} as any).wholeDoc(row)`),
          );
          if (found !== 3) throw new Error(`database.ts builds documents in ${found} places that build.ts knows, not 3.`);
          return { contents, loader: "ts" };
        });
      },
    },
  ],
});
// The app's files are modules, which are always strict. A plain script isn't.
const script = `"use strict";${await result.outputs[0]!.text()}`;
await Bun.write(out, script);
console.log(`${out}: ${(script.length / 1024).toFixed(0)} KB`);

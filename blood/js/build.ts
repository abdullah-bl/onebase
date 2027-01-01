// "Deploys" an app for the Blood server: turns its TypeScript, onebase's own and what's in this folder into
// one JavaScript file. bun js/build.ts <functions folder> <output file> [program]
// With a program, a built onebase_blood, the output is that program with the app inside: one file that runs by itself.

import { chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectEntry, SERVER_MODULES } from "../../src/project";

const [dir, out, program] = process.argv.slice(2);
if (!dir || !out) {
  console.error("Usage: bun js/build.ts <functions folder> <output file> [program]");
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
    // problems() asks the engine at every step, so it's not worth asking fits() about the whole first.
    [`  return fits(val, value, opts) ? [] : problems(val, value, path, opts);\n`, `  return problems(val, value, path, opts);\n`],
    [
      `function problems(val: AnyValidator, value: unknown, path: string, opts: ValidateOptions): string[] {\n`,
      `function problems(val: AnyValidator, value: unknown, path: string, opts: ValidateOptions): string[] {
  if (native.fits(val, value, opts.idTable)) return [];
`,
    ],
    [
      `function fits(val: AnyValidator, value: unknown, opts: ValidateOptions): boolean {\n`,
      `function fits(val: AnyValidator, value: unknown, opts: ValidateOptions): boolean {
  if (native.fits(val, value, opts.idTable)) return true;
`,
    ],
  ],
  "ids.ts": [
    [`export function newId(table?: string): string {\n`, `export function newId(table?: string): string {\n  return native.id(table);\n`],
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
  "engine/action-pool.ts": [[`import { availableParallelism } from "node:os";\n`, `import { availableParallelism } from "node:os";\nimport { bodyOf, Worker } from ${JSON.stringify(here("workers.ts"))};\nimport { here } from ${JSON.stringify(here("tasks.ts"))};\nimport { BUN, BunWorker } from ${JSON.stringify(here("heavy.ts"))};\n`],
    [`this.worker = new Worker(entry, { env: SHARE_ENV } as WorkerOptions);`, `this.worker = (entry === BUN ? new BunWorker() : new Worker(entry, { env: SHARE_ENV } as WorkerOptions)) as any;`],
    // A body that comes bit by bit goes on like that.
    [`? await request.arrayBuffer() : null;`, `? await bodyOf(request) : null;`],
    // A call that waits for its thread to start goes on with what AsyncLocalStorage held: see async_hooks.ts.
    [`const ok = await thread.ready;`, `const ok = await new Promise<boolean>((resolve) => void thread.ready.then(here(resolve)));`],
  ],
  // Only Bun's have queries here: see heavy.ts.
  "engine/query-pool.ts": [
    [`import { availableParallelism } from "node:os";\n`, `import { availableParallelism } from "node:os";\nimport { BunWorker } from ${JSON.stringify(here("heavy.ts"))};\n`],
    [`this.worker = new Worker(entry, { env: SHARE_ENV } as WorkerOptions);`, `this.worker = new BunWorker() as any;`],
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
  "engine/guard.ts": [[`function markImpure() {\n`, `function markImpure() {\n  if (native.impure()) return;\n`]],
  "engine/calllog.ts": [
    // It runs again later, and counts then.
    [`    } catch (err) {\n      const error =`, `    } catch (err) {\n      if ((err as any)?.putOff) throw err;\n      const error =`],
  ],
  // What a deployment serves is made before it's saved: afterwards nothing may go wrong any more. See runtime.ts.
  "engine/deployments.ts": [
    [
      `export function toDeployment(stored: StoredDeployment): Deployment {\n`,
      `export const made = new WeakMap<StoredDeployment, Deployment>();\nexport function toDeployment(stored: StoredDeployment): Deployment {\n  const before = made.get(stored);\n  if (before) return before;\n`,
    ],
  ],
};

/** The files that it changes: these, and database.ts for where documents come from. */
const CHANGED = new RegExp(`/src/(${[...Object.keys(FASTER), "engine/database.ts"].join("|").replaceAll(".", "\\.")})$`);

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
 * What's done in place of onebase, as it was when that was written: every function between a client's call and its handler, and between
 * ctx.db and the SQL. The engine does most of it (hot.blood, and native_* in engines/quickjs.c, hot.c and call.c), fast.ts and driver.ts
 * how a mutation begins and ends, acts.ts what's around actions, remote.ts and driver-postgres.ts queries on Postgres. Also here are
 * those that say whether that's right for a call (which function and tables it means, what a document may be), and those with an `await`
 * on the way: see `soon` in native.ts. Not what is only called, or only says what's wrong.
 */
const REPEATED: Record<string, Record<string, string>> = {
  "api.ts": {
    normalizeFunctionName: "f4302fc", getFunctionName: "5ae86a9a",
  },
  "values.ts": {
    validate: "7010f952", fits: "87196d48", isIdOf: "dadbfc38", isPlainObject: "16874e1e",
  },
  "ids.ts": {
    tableTag: "ea8d9fda", newId: "9918b758", isIdForTable: "e5d7d01d", ID_ALPHABET: "f5277c3b", ID_PATTERN: "85cd053",
  },
  "engine/auth.ts": {
    identifySession: "6360b254", identityFor: "7306faa9",
  },
  "engine/calllog.ts": {
    track: "6b72ffe4", "CallLog.add": "dc6585f4", "CallLog.measure": "7b559ef6", "TimeRing.add": "d7c24531", SLOW_MS: "4d759c4d",
  },
  "engine/catalog.ts": {
    tableMount: "3b176c04", validatesTable: "3bcf870d", "TableScope.table": "ef89e4fb", "TableScope.owns": "cc13be7", indexIdent: "af8e2852",
  },
  "engine/code.ts": {
    lookupFunction: "610e71d5", lookupRoute: "6de688a1",
  },
  "engine/database.ts": {
    checkStorable: "fd1502dc", prepareValue: "eef4b286", loadRaw: "a957b4ce", tableFirst: "bca44c5d", get: "3774f80a", insert: "9cced50f", prepareInsert: "5cc8568a", store: "72e43a1b", withTx: "c1f96de9", existing: "c4997d67", patched: "149386b6", replaced: "aa922362", writeDoc: "c04456fb", patch: "e47b7b40", replace: "92fb57b2", delete: "ebcf1e1e", readerView: "81f6be83", writerView: "c5dae3f5", cleanDocument: "594edcb8", "DatabaseImpl.constructor": "db7c0ad4", withScope: "259db359", checkTable: "704f74aa", validateDoc: "dcab571e", requireId: "43f36800", syncSearch: "b9c3c2b1", syncVectors: "1cbdcad9",
    "QueryImpl.withIndex": "395201c6", "QueryImpl.checkRange": "55b85b57", "QueryImpl.order": "77ea0f8", "QueryImpl.keys": "8d97bea", "QueryImpl.condSql": "bbe65840", "QueryImpl.run": "98b3a6ba", "QueryImpl.rows": "7b07817a", "QueryImpl.indexToRead": "1ca55f60", "QueryImpl.recordRead": "db4f7254", "QueryImpl.collect": "883fff82", "QueryImpl.take": "3b765817", "QueryImpl.first": "ef45d6d1", "QueryImpl.unique": "59f60ec3", condSql: "5e9e1679", checkPlan: "86cdbbed", indexFields: "af9c5d79", "DatabaseImpl.query": "bd513187", getPath: "99585240",
  },
  "engine/dialect.ts": {
    sqliteEncode: "ba8a4296", tableLiteral: "16e2e97", sqliteDialect: "5f1ee6ac",
  },
  "engine/driver.ts": {
    retrying: "a48f4710", savepoint: "f1ba3605", whileOpen: "4e2a42a2", "PostgresDriver.read": "7f7df143", "PostgresDriver.write": "570eab8a", "SqliteDriver.exec": "78b95d4f", "SqliteDriver.write": "7c0e3e70",
  },
  "engine/files.ts": {
    fileMetadata: "63f17386",
  },
  "engine/guard.ts": {
    surviveStrayErrors: "7f3b05ec", markImpure: "7fc89f79",
  },
  "engine/http.ts": {
    identityFromRequest: "74259826", fetch: "10c1d5dc",
  },
  "engine/mcp.ts": {
    handle: "21ffdaf6",
  },
  "engine/limits.ts": {
    CallBudget: "ba730852",
  },
  "engine/runtime.ts": {
    nextCreationTime: "a4728045", identify: "62c87c66", actionCtx: "23b07a2c", runHttpAction: "3fdd5170", runAction: "39303499", withWriter: "edbae67b", notifyCommit: "9def0777", checkArgs: "e002cc24", checkReturn: "e1372692", newDb: "6673794a", queryCtx: "fb8420a0", mutationCtx: "1f44197f", invoke: "a5ff0439", runQuery: "47c6e364", queryHere: "ecff069d", runMutation: "3bb467be", transact: "ae9793be", "Deadline.guard": "a4297755", "Deadline.exec": "39eb16d1", withinLimit: "7f557be9", nestedMutation: "d3184428", flushHooks: "5076a107", resolve: "5346546a", identityFor: "ad5cfafc", authFor: "925336a", schedulerFor: "c084d3b4", pokeScheduler: "6dbee971", storageReader: "83d066e4", fileUrl: "cae79ba7",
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
  if (changed.length) throw new Error(`The engine, js/fast.ts, js/acts.ts and js/remote.ts repeat functions of onebase that have changed:\n  ${changed.join("\n  ")}`);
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
        build.onLoad({ filter: CHANGED }, async ({ path }) => {
          let contents = await Bun.file(path).text();
          const file = path.slice(src.length + 1);
          for (const [from, to] of FASTER[file] ?? []) {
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
if (program) {
  // After the program: the app, its length in 8 bytes, and 8 letters that say so. See ob_own_app() in engines/services.c.
  const MARK = "OB-APP-1";
  let bare = new Uint8Array(await Bun.file(program).arrayBuffer());
  const end = Buffer.from(bare.buffer, bare.length - 16);
  if (end.toString("latin1", 8) === MARK) bare = bare.subarray(0, bare.length - 16 - Number(end.readBigUInt64LE(0))); // it has one already
  const app = Buffer.from(script);
  const tail = Buffer.alloc(16, MARK, "latin1");
  tail.writeBigUInt64LE(BigInt(app.length));
  tail.write(MARK, 8, "latin1");
  await Bun.write(out, Buffer.concat([bare, app, tail]));
  chmodSync(out, 0o755);
} else {
  await Bun.write(out, script);
}
console.log(`${out}: ${(script.length / 1024).toFixed(0)} KB`);

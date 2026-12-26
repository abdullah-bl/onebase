// Code that comes with `onebase deploy`: one module, which imports onebase and Node's modules from this server. It takes the
// place of importBundle() in src/project.ts, which writes a file for Bun to load.

import { OnebaseError } from "../../src/engine/database";
import type { ProjectCode } from "../../src/engine/runtime";
import { native } from "./native";

/** What the app's code can import, by name. build.ts makes the list: these are the same modules the server itself uses. */
let modules: Record<string, object>;
export const provide = (all: Record<string, object>) => void (modules = all);

function find(name: string): object {
  const plain = name.replace(/^node:/, "");
  if (Object.hasOwn(modules, plain)) return modules[plain]!;
  throw new Error(/^onebase(\/|$)/.test(name) ? `Cannot find package '${name}'` : `The app uses ${name}, which isn't in this server.`);
}

/** As in project.ts. */
function unknownOnebaseImports(source: string): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](onebase(?:\/[^"']*)?)["']/g)) {
    if (!Object.hasOwn(modules, m[1]!)) found.add(m[1]!);
  }
  return [...found].sort();
}

export function checkImports(source: string) {
  const unknown = unknownOnebaseImports(source);
  if (unknown.length) {
    const provided = Object.keys(modules).filter((name) => name.startsWith("onebase"));
    throw new OnebaseError(
      `The pushed code imports ${unknown.map((m) => `"${m}"`).join(", ")}, which this server's onebase doesn't provide to server code ` +
        `(it provides ${provided.join(", ")}). Remove the import, or upgrade the server to a onebase that has it.`,
    );
  }
}

let count = 0;

/** Runs it. `ms`: how long it may go on without a pause. */
export async function load(source: string, id: string, ms: number): Promise<ProjectCode> {
  const file = `/deployed/${++count}/${id}.js`; // each has another name, also the same code again
  const meta = { url: `file://${file}`, path: file, filename: file, file: `${id}.js`, dir: `/deployed/${count}`, dirname: `/deployed/${count}`, main: false, env: process.env, require: find };
  const run = () => {
    const before = native.patience(ms);
    try {
      return native.module(source, file, meta, find);
    } finally {
      native.patience(before);
    }
  };
  try {
    await run();
  } catch (err) {
    native.moduleOver(file);
    const missing = /^Could not find export '(.*)' in module '(.*)'$/.exec((err as Error)?.message);
    throw missing ? new SyntaxError(`Export named '${missing[1]}' not found in module '${missing[2]}'.`) : err;
  }
  const project = native.moduleOver(file)?.default as any;
  if (!project || typeof project !== "object" || typeof project.modules !== "object") {
    throw new OnebaseError("This isn't a onebase deploy bundle. Push code with onebase deploy.");
  }
  if (project.schema && !project.schema.__isOnebaseSchema) {
    throw new OnebaseError("schema.ts must `export default defineSchema({ ... })`.");
  }
  return {
    source: { bundle: "", id }, // for workers.ts, whose engines get it from the database
    schema: project.schema ?? null,
    modules: project.modules,
    http: project.http ?? null,
    auth: project.authConfig ?? null,
    crons: project.crons?.jobs ?? [],
    components: project.components ?? null,
    builtWith: typeof project.onebaseVersion === "string" ? project.onebaseVersion : null,
  };
}

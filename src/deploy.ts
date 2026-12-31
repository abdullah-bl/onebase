// `onebase deploy`: bundles the functions (and the frontend) on your machine and pushes them to a
// running server, which checks them against its data and swaps them in without a restart.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { codegen } from "./codegen";
import { doctor, printFindings } from "./doctor";
import { buildCatalog } from "./engine/catalog";
import type { DeployResult, ProjectCode } from "./engine/runtime";
import { projectEntry } from "./project";
import { isRegisteredFunction } from "./server";
import { VERSION } from "./version";

/**
 * Bundles the functions in `dir` and the npm packages they import into one ES module. The
 * onebase modules stay external: the server provides its own. `entry`: where to put the file that
 * imports them all, by default next to `dir`.
 */
export async function bundleProject(dirInput: string, entry = join(dirname(resolve(dirInput)), ".onebase", "deploy.ts")): Promise<{ code: string; files: number }> {
  const dir = resolve(dirInput);
  const { imports, fields, files } = await projectEntry(dir);
  mkdirSync(dirname(entry), { recursive: true });
  // The version goes with the code, so a server can tell what it was built against.
  writeFileSync(entry, `${imports.join("\n")}\nexport default { ${fields}, onebaseVersion: ${JSON.stringify(VERSION)} };\n`);
  let result: Bun.BuildOutput;
  try {
    result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      format: "esm",
      external: ["onebase", "onebase/*"],
      // Bun would bake in this machine's NODE_ENV; the server's own should apply, as for a functions folder.
      define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
    });
  } catch (err) {
    const logs = (err as AggregateError)?.errors;
    throw new Error(`Bundling failed:\n${Array.isArray(logs) && logs.length ? logs.map(String).join("\n") : String(err)}`);
  }
  if (!result.success) throw new Error(`Bundling failed:\n${result.logs.map(String).join("\n")}`);
  return { code: await result.outputs[0]!.text(), files };
}

export { importBundle } from "./project";

/** The frontend as { "/path": base64 }. */
async function readPublic(dir: string): Promise<Record<string, string>> {
  const root = resolve(dir);
  const files: Record<string, string> = {};
  for await (const rel of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true })) {
    files["/" + rel.replace(/\\/g, "/")] = Buffer.from(await Bun.file(join(root, rel)).arrayBuffer()).toString("base64");
  }
  return files;
}

/**
 * The schema and function count of the project that was just bundled, read by importing its entry
 * here (the developer's own machine, like onebase dev and doctor). A dry run ships them as data,
 * so the server can check the schema against its data without ever running the pushed code.
 */
async function dryRunFacts(entry: string): Promise<{ schema: string | null; functions: number }> {
  const project = ((await import(entry)) as { default?: any }).default ?? {};
  const mounts = Object.entries(project.components?.mounts ?? {}).map(([mount, m]: [string, any]) => ({ mount, schema: m.definition.schema }));
  const catalog = buildCatalog(project.schema ?? null, mounts);
  const json = catalog
    ? JSON.stringify({
        schemaValidation: catalog.schemaValidation,
        open: catalog.open,
        tables: Object.fromEntries(Object.entries(catalog.tables).map(([name, table]: [string, any]) => [name, { validator: table.validator }])),
      })
    : null;
  let functions = 0;
  const count = (tree: Record<string, unknown>) => {
    for (const value of Object.values(tree ?? {})) {
      if (isRegisteredFunction(value)) functions++;
      else if (typeof value === "object" && value !== null) count(value as Record<string, unknown>);
    }
  };
  for (const exports of Object.values(project.modules ?? {}) as Record<string, unknown>[]) {
    for (const value of Object.values(exports ?? {})) if (isRegisteredFunction(value)) functions++;
  }
  for (const m of Object.values(project.components?.mounts ?? {}) as any[]) count(m.definition.functions);
  return { schema: json, functions };
}

export type DeployOptions = {
  dir: string;
  /** The server's URL, e.g. https://api.example.com. */
  url: string | undefined;
  /** The server's admin key. */
  key: string | undefined;
  /** Frontend directory to ship, or null to keep serving the server's own. */
  public: string | null;
  dryRun?: boolean;
  rollback?: boolean;
  log?: (line: string) => void;
};

const KEY_HINT =
  "The key is the server's admin key: the value of $ONEBASE_ADMIN_KEY there, or the contents of onebase_data/admin.key.";

/** Sends one admin API call; errors explain what to fix. */
export async function adminCall(url: string, key: string, name: string, body: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${url}/_admin/api/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeout: false, // Bun gives up after five minutes, and building an index for a big table can take longer
    } as RequestInit);
  } catch (err) {
    throw new Error(`Couldn't reach ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  let reply: { ok?: boolean; value?: unknown; error?: string } | null = null;
  try {
    reply = JSON.parse(text);
  } catch {}
  if (res.status === 401) throw new Error(`The server rejected the deploy key. ${KEY_HINT}`);
  if (!reply || (res.status === 404 && !reply.error)) {
    throw new Error(`${url} doesn't look like a onebase server with its admin API (HTTP ${res.status}). Is the URL right, and is the dashboard on (no --no-dashboard)?`);
  }
  if (!reply.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
  return reply.value;
}

const kb = (bytes: number) => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** The server URL to call (without a trailing /), after checking a key was given. */
export function adminTarget(url: string | undefined, key: string | undefined, warn: (msg: string) => void): string {
  if (!url) throw new Error("Where to? Pass --url https://your-server or set ONEBASE_DEPLOY_URL (for example in .env.local).");
  if (!key) throw new Error(`Set ONEBASE_DEPLOY_KEY (for example in .env.local, which git ignores). ${KEY_HINT}`);
  const clean = url.replace(/\/$/, "");
  const { hostname, protocol } = new URL(clean);
  if (protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname) && !hostname.endsWith(".localhost")) {
    warn(`\x1b[33mwarn\x1b[0m ${clean} is plain HTTP, so the deploy key travels unencrypted. Use https:// in production.`);
  }
  return clean;
}

/** The `onebase deploy` command. */
export async function deploy(opts: DeployOptions): Promise<DeployResult> {
  const log = opts.log ?? console.log;
  const url = adminTarget(opts.url, opts.key, log);
  const key = opts.key!;
  const start = performance.now();

  if (opts.rollback) {
    const r: DeployResult = await adminCall(url, key, "rollback", {});
    log(`\x1b[32m✓\x1b[0m Rolled back ${url} to ${r.id} (pushed ${new Date(r.created).toLocaleString()}): ${r.functions} function(s).`);
    return r;
  }

  const dir = resolve(opts.dir);
  if (!existsSync(dir)) throw new Error(`Functions directory not found: ${dir}. Run onebase deploy from your project, or pass --dir.`);
  await codegen(dir);
  const findings = await doctor(dir);
  const errors = findings.filter((f) => f.level === "error");
  if (findings.length) printFindings(findings, log);
  if (errors.length) throw new Error("Fix the errors above before deploying (onebase doctor shows them).");

  const bundle = await bundleProject(dir);
  const assets = opts.public ? await readPublic(opts.public) : null;
  const assetBytes = assets ? Object.values(assets).reduce((n, b) => n + (b.length * 3) / 4, 0) : 0;
  const what = `${bundle.files} source file(s) (${kb(bundle.code.length)})`;
  const frontend = assets ? ` and ${Object.keys(assets).length} static file(s) from ${relative(process.cwd(), opts.public!) || "."}/ (${kb(assetBytes)})` : "";
  log(`${opts.dryRun ? "Checking" : "Deploying"} ${what}${frontend} to ${url}…`);

  const r: DeployResult = await adminCall(url, key, "deploy", {
    code: bundle.code,
    assets,
    dryRun: opts.dryRun ?? false,
    onebaseVersion: VERSION,
    ...(opts.dryRun ? await dryRunFacts(join(dirname(dir), ".onebase", "deploy.ts")) : {}),
  });
  for (const w of r.warnings) log(`\x1b[33mwarn\x1b[0m ${w}`);
  const ms = performance.now() - start;
  const took = ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
  if (r.dryRun) {
    log(`\x1b[32m✓\x1b[0m Dry run passed: ${r.functions} function(s) and the schema fit the data on ${url}. Nothing was changed.`);
    return r;
  }
  const indexes = r.indexes.created.length || r.indexes.dropped.length ? `, indexes +${r.indexes.created.length} -${r.indexes.dropped.length}` : "";
  log(`\x1b[32m✓\x1b[0m Deployed ${r.id} to ${url} in ${took}: ${r.functions} function(s)${indexes}${r.files ? `, ${r.files} static file(s)` : ""}.`);
  return r;
}

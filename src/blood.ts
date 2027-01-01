// `onebase serve --blood` and `onebase dev --blood`: runs the app on the Blood server in blood/ (a preview), instead of on this one.

import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bundleProject } from "./deploy";
import { loadAdminKey } from "./engine/admin";
import { parseS3Url } from "./engine/files";
import { VERSION } from "./version";

export type BloodOptions = {
  /** The functions folder, or null to run only what `onebase deploy` pushes. */
  dir: string | null;
  public: string | null;
  data: string;
  /** A SQLite file or a postgres:// URL. */
  db: string;
  port: number;
  host: string;
  siteUrl?: string;
  files?: string;
  rateLimit?: string;
  /** How many proxies append to X-Forwarded-For. */
  hops: number | false;
  maxUpload?: string;
  adminHost?: string;
  dashboard: boolean;
  deploys: boolean;
  /** The browser origins that may call it, as --cors has them. */
  cors?: string;
  /** What starts a process that runs actions which compute for long: see engine/action-host.ts. */
  bun?: string[];
  /** Backups of the SQLite database. This program takes them, each in a process of its own: `command` starts it. */
  backup?: { url: string; every: string; keep: number; keepDaily: number; command: string[] };
  dev: boolean;
};

const NAME = "onebase_blood";

/** $ONEBASE_BLOOD, or the program beside this one, or the one in $PATH. */
export function bloodProgram(env = process.env, beside = dirname(process.execPath)): string {
  const given = env.ONEBASE_BLOOD?.trim();
  const found = given ? resolve(given) : existsSync(join(beside, NAME)) ? join(beside, NAME) : Bun.which(NAME, { PATH: env.PATH ?? "" });
  if (!found || !existsSync(found)) {
    throw new Error(
      `--blood needs the program ${NAME}${given ? `, and there's none at ${found}` : ""}. Download it from https://github.com/abdullah-bl/onebase/releases ` +
        `(${NAME}-linux-${process.arch}.tar.gz) and put it next to onebase or in $PATH, or set $ONEBASE_BLOOD to where it is.`,
    );
  }
  try {
    accessSync(found, constants.X_OK);
  } catch {
    throw new Error(`${found} can't be run: make it executable with chmod +x.`);
  }
  return found;
}

/** The program's arguments and environment for these options. `app`: the file with the bundled functions. */
export function bloodCommand(opts: BloodOptions, app: string | null, env: Record<string, string | undefined> = process.env): { args: string[]; env: Record<string, string> } {
  if (/^[a-z]+:\/\//.test(opts.db) && !/^postgres(ql)?:\/\//.test(opts.db)) throw new Error("The Blood server works with SQLite and Postgres only.");
  if (opts.backup) {
    if (/^postgres/.test(opts.db)) throw new Error("--backup works with the SQLite driver. For Postgres, use your provider's backups.");
    parseS3Url(opts.backup.url); // now, and not when the first one fails
  }
  if (!opts.port) throw new Error("With --blood, --port must be a number above 0.");
  const all: Record<string, string | undefined> = {
    ...env,
    ONEBASE_APP: app ?? undefined,
    ONEBASE_DATA: opts.data,
    // Not an argument: everyone on this machine can read those, and it may have a password.
    ONEBASE_DB: opts.db.replace(/^file:/, ""),
    ONEBASE_SITE_URL: opts.siteUrl,
    ONEBASE_FILES: opts.files,
    ONEBASE_RATE_LIMIT: opts.rateLimit,
    ONEBASE_TRUST_PROXY: opts.hops ? String(opts.hops) : undefined,
    ONEBASE_MAX_UPLOAD: opts.maxUpload,
    ONEBASE_ADMIN_HOST: opts.adminHost,
    ONEBASE_DASHBOARD: opts.dashboard ? undefined : "off",
    ONEBASE_DEPLOY: opts.deploys ? undefined : "off",
    ONEBASE_CORS: opts.cors,
    ONEBASE_DEV: opts.dev ? "1" : undefined,
    ONEBASE_BUN: opts.bun?.join("\n"),
    ONEBASE_BACKUP: opts.backup?.url,
    ONEBASE_BACKUP_EVERY: opts.backup?.every,
    ONEBASE_BACKUP_KEEP: opts.backup && String(opts.backup.keep),
    ONEBASE_BACKUP_KEEP_DAILY: opts.backup && String(opts.backup.keepDaily),
    ONEBASE_BACKUP_COMMAND: opts.backup?.command.join("\n"),
  };
  return {
    args: [String(opts.port), "", opts.host, ...(opts.public ? [resolve(opts.public)] : [])],
    env: Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined)),
  };
}

/** Becomes that server: this process goes on as the program, so signals, its number and its memory are the program's alone. */
export async function serveBlood(opts: BloodOptions): Promise<never> {
  const program = bloodProgram();
  bloodCommand(opts, null); // says what's wrong before anything is written
  // One from before this flag would start without the app, on another database.
  if (!Bun.spawnSync([program, "--help"]).stderr.toString().includes("ONEBASE_BACKUP")) {
    throw new Error(`${program} can't be used with --blood: it's from an older release, or doesn't run on this system. Take the one from the same release as this onebase.`);
  }
  let app: string | null = null;
  mkdirSync(opts.data, { recursive: true }); // as onebase itself does
  if (opts.dir) {
    const folder = resolve(opts.data, "blood");
    mkdirSync(folder, { recursive: true });
    app = join(folder, "app.js");
    writeFileSync(app, (await bundleProject(opts.dir, join(folder, "entry.ts"))).code, { mode: 0o600 });
  }
  const { args, env } = bloodCommand(opts, app);
  if (!process.execve) throw new Error("--blood works on Linux only.");
  if (opts.dev) {
    // The program doesn't show the key, and only says that it listens.
    const url = `http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${opts.port}`;
    console.log(`\x1b[1monebase\x1b[0m v${VERSION} (dev, on the Blood server)\n  http       ${url}`);
    const admin = opts.dashboard ? opts.adminHost?.replace(/^(?!https?:)/, "https://") ?? url : null;
    if (admin) console.log(`  dashboard  ${admin}/_admin#key=${loadAdminKey(opts.data, { dev: true }).key}`);
  }
  return process.execve(program, [program, ...args], env);
}

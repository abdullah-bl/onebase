// `onebase serve --blood`: runs the app on the Blood server in blood/ (a preview), instead of on this one.

import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bundleProject } from "./deploy";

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
  /** Set, but not known to that server, by the names people know them by. */
  unknown: string[];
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
  if (opts.unknown.length) throw new Error(`The Blood server doesn't have ${opts.unknown.join(", ")} yet. Leave ${opts.unknown.length > 1 ? "them" : "it"} out, or run without --blood.`);
  if (/^[a-z]+:\/\//.test(opts.db) && !/^postgres(ql)?:\/\//.test(opts.db)) throw new Error("The Blood server works with SQLite and Postgres only.");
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
  if (!Bun.spawnSync([program, "--help"]).stderr.toString().includes("ONEBASE_APP")) {
    throw new Error(`${program} can't be used with --blood: it's from an older release, or doesn't run on this system. Take the one from the same release as this onebase.`);
  }
  let app: string | null = null;
  if (opts.dir) {
    const folder = resolve(opts.data, "blood");
    mkdirSync(folder, { recursive: true });
    app = join(folder, "app.js");
    writeFileSync(app, (await bundleProject(opts.dir, join(folder, "entry.ts"))).code, { mode: 0o600 });
  }
  const { args, env } = bloodCommand(opts, app);
  if (!process.execve) throw new Error("--blood works on Linux only.");
  return process.execve(program, [program, ...args], env);
}

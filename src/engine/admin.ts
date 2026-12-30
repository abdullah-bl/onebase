// The dashboard: served at /_admin, with a JSON API at /_admin/api/* (which `onebase deploy` also
// uses) and a live event stream at /_admin/api/events. Every API call needs
// `Authorization: Bearer <admin key>`.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "../values";
import type { CallRecord } from "./calllog";
import { tableMount } from "./catalog";
import { OnebaseError } from "./database";
import { hookState, readProgress } from "./hooks";
import { RateLimiter } from "./http";
import type { Runtime } from "./runtime";
import { serveStatic, type StaticFile } from "./static";
import type { UpdateInfo } from "../update-check";

/** The dashboard's script, stylesheet and fonts (file name → base64 woff2; names carry a content hash). */
export type DashboardAssets = { js: string; css: string; fonts?: Record<string, string> };

const MIN_ADMIN_KEY = 16;
/** Wrong admin keys allowed per client before it has to wait. The right key always works. */
const WRONG_KEYS = { max: 10, windowMs: 60_000 };

/** $ONEBASE_ADMIN_KEY, or a random key kept in <data>/admin.key (created on first run). */
export function loadAdminKey(dataDir: string, opts: { dev?: boolean } = {}): { key: string; source: string } {
  const fromEnv = process.env.ONEBASE_ADMIN_KEY?.trim();
  if (fromEnv) {
    // The key can deploy code, so a guessable one hands over the server.
    if (fromEnv.length < MIN_ADMIN_KEY && !opts.dev) {
      throw new Error(
        `$ONEBASE_ADMIN_KEY is ${fromEnv.length} characters, which is short enough to guess: it needs at least ${MIN_ADMIN_KEY}. ` +
          `Make one with: openssl rand -base64 24  (or unset it, and onebase creates one in ${join(dataDir, "admin.key")}).`,
      );
    }
    return { key: fromEnv, source: "$ONEBASE_ADMIN_KEY" };
  }
  const path = join(dataDir, "admin.key");
  if (existsSync(path)) return { key: readFileSync(path, "utf8").trim(), source: path };
  mkdirSync(dataDir, { recursive: true });
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  writeFileSync(path, key + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return { key, source: path };
}

// Bun's built-in hasher: importing node:crypto would add ~5 MB of memory.
const digest = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest();

/** Compares two equal-length digests in constant time. */
function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Applies the saved theme before the first paint (allowed by its hash in the CSP). */
const THEME_SCRIPT = `try{var t=localStorage.getItem("ob-theme");if(t)document.documentElement.dataset.theme=t}catch(e){}`;

/**
 * Sent with everything under /_admin. The dashboard shares its origin with the app, so an injected
 * script on an app page must not be able to frame it, open it and script it, or run script inside
 * it: no framing, a separate browsing context group (COOP), and only the dashboard's own script.
 * Images may come from anywhere: S3 file previews redirect to the bucket. Inline styles stay
 * allowed (the UI sets a few style attributes); they can't run script.
 */
export const ADMIN_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'none'",
    `script-src 'self' 'sha256-${new Bun.CryptoHasher("sha256").update(THEME_SCRIPT).digest("base64")}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src * data: blob:",
    "media-src * blob:",
    "connect-src 'self'",
    "font-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const HTML = (version: string, font?: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OneBase dashboard</title><meta name="robots" content="noindex">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cstyle%3E.a{fill:%23000}.b{fill:%23fff}.c{fill:none;stroke:%23fff;stroke-width:2.6}@media(prefers-color-scheme:dark){.a{fill:%23fff}.b{fill:%23000}.c{stroke:%23000}}%3C/style%3E%3Crect class='a' width='32' height='32' rx='4.5'/%3E%3Ccircle class='b' cx='16' cy='16' r='3.6'/%3E%3Ccircle class='c' cx='16' cy='16' r='8.6'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/_admin/app.css?v=${version}">${font ? `<link rel="preload" href="/_admin/fonts/${font}" as="font" type="font/woff2" crossorigin>` : ""}
<script>${THEME_SCRIPT}</script>
</head><body><div id="app"></div><script type="module" src="/_admin/app.js?v=${version}"></script></body></html>`;

type Handler = (body: any) => Promise<unknown> | unknown;

// Searching a table reads its documents one by one: this many per request, then the caller may ask to go on.
const SEARCH_BATCH = 250;
const MAX_SEARCHED = 5_000;

/** Whether a value, or anything inside it, contains `text` (lowercase). */
function contains(value: unknown, text: string): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "object") return Object.values(value).some((v) => contains(v, text));
  return String(value).toLowerCase().includes(text);
}

/** What may wait for a slow reader of the event stream, in bytes. */
const MAX_UNREAD_EVENTS = 256 * 1024;

/** A pending job this late means the scheduler isn't keeping up (or nothing is running it). */
const OVERDUE_MS = 60_000;

/**
 * A mount's configuration as JSON for the dashboard: functions (an aggregate's sortKey, say) become
 * "ƒ name", and anything too deep or too long is cut short.
 */
export function describeConfig(value: unknown, depth = 0): unknown {
  if (typeof value === "function") return `ƒ ${value.name || "function"}`;
  if (typeof value === "bigint") return `${value}n`;
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= 6) return "…";
  if (Array.isArray(value)) {
    const items = value.slice(0, 50).map((v) => describeConfig(v, depth + 1));
    return value.length > 50 ? [...items, `… ${value.length - 50} more`] : items;
  }
  if ((value as { __onebase?: unknown }).__onebase) return `ƒ ${(value as { name?: string }).name ?? "function"}`;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value).slice(0, 100)) out[k] = describeConfig(v, depth + 1);
  return out;
}

export function createAdmin(opts: {
  runtime: Runtime;
  key: string;
  assets: DashboardAssets;
  version: string;
  /** A newer onebase release, if the server's daily check found one. */
  update?: () => UpdateInfo | null;
}) {
  const { runtime } = opts;
  // Assets are cached for an hour: their URL has to change whenever they do, even within one release.
  const assetsVersion = Bun.hash(opts.assets.js + opts.assets.css).toString(36);
  const file = (key: string, text: string, type: string): StaticFile => ({ key, version: assetsVersion, body: new Blob([text]), type, cacheControl: "public, max-age=3600" });
  const script = file("dashboard app.js", opts.assets.js, "text/javascript; charset=utf-8");
  const style = file("dashboard app.css", opts.assets.css, "text/css; charset=utf-8");
  const fonts = new Map(Object.entries(opts.assets.fonts ?? {}).map(([name, b64]) => [name, Buffer.from(b64, "base64")]));
  const preload = Object.keys(opts.assets.fonts ?? {}).find((name) => name.startsWith("plex-sans"));
  const keyDigest = digest(opts.key);
  const authorized = (req: Request) => {
    const header = req.headers.get("Authorization") ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    return given.length > 0 && sameDigest(digest(given), keyDigest);
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

  const tableCounts = () =>
    runtime.adminRead(async (_db, tx) => {
      const rows = await tx.all("SELECT tbl, COUNT(*) AS n FROM documents GROUP BY tbl");
      return new Map(rows.map((r) => [r.tbl as string, Number(r.n)]));
    });

  const tables = async () => {
    const counts = await tableCounts();
    const schemaTables = runtime.catalog?.tables ?? {};
    const names = [...new Set([...Object.keys(schemaTables), ...counts.keys()])].sort();
    return names.map((name) => {
      const def = (schemaTables as any)[name];
      return {
        name,
        /** The component that owns the table ("limiter" for "limiter.rateLimits"), or null for the app's. */
        component: tableMount(name),
        count: counts.get(name) ?? 0,
        inSchema: Boolean(def),
        fields: def?.validator?.kind === "object" ? Object.keys(def.validator.fields) : [],
        validator: def?.validator ?? null,
        indexes: [{ name: "by_creation_time", fields: ["_creationTime"] }, ...(def?.indexes ?? [])],
        searchIndexes: def?.searchIndexes ?? [],
        vectorIndexes: (def?.vectorIndexes ?? []).map((i: any) => ({ name: i.name, vectorField: i.vectorField, dimensions: i.dimensions })),
      };
    });
  };

  /** Mounted components: what each is, how it's mounted, and the app tables it follows (with each hook's backfill state). */
  const components = () =>
    runtime.adminRead(async (_db, tx) => {
      const out = [];
      for (const mount of runtime.mounts.values()) {
        const follows = [];
        for (const hook of mount.hooks) follows.push({ table: hook.table, state: hookState(await readProgress(tx, hook.key), hook.fingerprint) });
        out.push({
          name: mount.name,
          component: mount.definition.name,
          auth: Boolean(mount.options.auth),
          expose: [...(mount.options.expose ?? [])],
          httpPrefix: mount.httpPrefix,
          follows,
          /** HTTP routes as served: the mount's prefix and the route's path ("*" after a path prefix). */
          routes: mount.httpPrefix
            ? mount.routes.map((r) => ({ method: r.method, path: `${mount.httpPrefix}${r.path ?? `${r.pathPrefix}*`}` }))
            : [],
          config: describeConfig(mount.config),
          /** Its functions as the component defined them: internal ones only it can call. */
          functions: [...mount.names]
            .map(([fn, name]) => ({ name, type: fn.type, internal: fn.visibility === "internal" }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        });
      }
      return out;
    });

  const crons = () =>
    runtime.adminRead(async (_db, tx) => {
      const rows = new Map((await tx.all("SELECT name, next_run, last_run, last_error FROM _crons")).map((r) => [r.name as string, r]));
      return runtime.cronJobs.map((job) => {
        const row = rows.get(job.name);
        const s = job.schedule;
        return {
          name: job.name,
          fn: job.fn,
          args: job.args,
          schedule: s.type === "cron" ? s.expression : `every ${humanMs(s.ms)}`,
          nextRun: row ? Number(row.next_run) : null,
          lastRun: row?.last_run ? Number(row.last_run) : null,
          lastError: row?.last_error ?? null,
        };
      });
    });

  const api: Record<string, Handler> = {
    overview: async () => {
      const mem = process.memoryUsage();
      const t = await tables();
      const files = await runtime.adminRead(async (_db, tx) => tx.get("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM _storage"));
      const jobs = await runtime.adminRead(async (_db, tx) => tx.all("SELECT state, COUNT(*) AS n FROM _scheduled GROUP BY state"));
      return {
        version: opts.version,
        instanceId: runtime.instanceId,
        uptimeMs: Date.now() - runtime.startedAt,
        memory: { rss: mem.rss, heapUsed: mem.heapUsed },
        driver: { kind: runtime.driver.kind, description: runtime.driver.description },
        files: { backend: runtime.files.backend.description, count: Number(files?.n ?? 0), bytes: Number(files?.bytes ?? 0) },
        /** The app's own; a component's are listed with the component. */
        functions: [...runtime.functions].reduce<Record<string, number>>((acc, [name, f]) => {
          if (!name.startsWith("components/")) acc[f.type] = (acc[f.type] ?? 0) + 1;
          return acc;
        }, {}),
        crons: runtime.cronJobs.length,
        jobs: Object.fromEntries(jobs.map((j) => [j.state, Number(j.n)])),
        connections: runtime.stats.connections,
        subscriptions: runtime.stats.subscriptions(),
        totals: runtime.calls.totals,
        tables: t.map(({ name, count, inSchema }) => ({ name, count, inSchema })),
        schema: Boolean(runtime.schema),
        signIn: runtime.auth?.ids ?? [],
        deployment: runtime.deployment ? { id: runtime.deployment.id, created: runtime.deployment.created } : null,
        update: opts.update?.() ?? null,
      };
    },

    tables,

    components,

    /**
     * One page of a table. `sort`: any field (creation time without it). `search`: only documents
     * with that text in some value, or in `searchField`; a document's whole id finds just that one.
     * A search reads up to MAX_SEARCHED documents, so a page can come back short, or empty, before
     * the end: `isDone` says whether there's more to search.
     */
    documents: async ({ table, cursor = null, numItems = 50, order = "desc", sort, filter, search, searchField, id }) => {
      if (typeof table !== "string") throw new OnebaseError("table is required.");
      return runtime.adminRead(async (db) => {
        if (id) {
          const doc = await db.get(String(id));
          return { page: doc ? [doc] : [], isDone: true, continueCursor: "" };
        }
        const text = typeof search === "string" ? search.trim() : "";
        if (text && !searchField && db.normalizeId(table, text)) {
          const doc = await db.get(text);
          if (doc) return { page: [doc], isDone: true, continueCursor: "" };
        }
        if (filter !== undefined && filter !== null && !isPlainObject(filter)) throw new OnebaseError('Filter must be a JSON object, e.g. {"author": "ali"}.');
        const from = (at: string | null, n: number) => {
          const q = (sort && sort !== "_creationTime" ? db.queryBy(table, String(sort)) : db.query(table)).order(order === "asc" ? "asc" : "desc");
          return (filter ? q.filter(filter) : q).paginate({ numItems: n, cursor: at });
        };
        const wanted = Math.min(Math.max(1, Number(numItems) || 50), 500);
        if (!text) return from(cursor, wanted);

        const needle = text.toLowerCase();
        const page: Record<string, unknown>[] = [];
        let searched = 0;
        let at = cursor;
        for (;;) {
          const batch = await from(at, SEARCH_BATCH);
          searched += batch.page.length;
          at = batch.continueCursor;
          for (const { _creationTime, ...doc } of batch.page) {
            if (contains(searchField ? doc[String(searchField)] : doc, needle)) page.push({ ...doc, _creationTime });
          }
          if (batch.isDone || page.length >= wanted || searched >= MAX_SEARCHED) return { page, isDone: batch.isDone, continueCursor: at, searched };
        }
      });
    },

    insert: ({ table, doc }) => runtime.adminWrite((db) => db.insert(table, doc)),
    patch: ({ id, fields }) => runtime.adminWrite((db) => db.patch(id, fields)),
    replace: ({ id, doc }) => runtime.adminWrite((db) => db.replace(id, doc)),
    delete: ({ ids }) =>
      runtime.adminWrite(async (db) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) await db.delete(id);
        return null;
      }),

    /** Deletes every document of a table that's no longer in any schema (say, of a component that was unmounted). */
    clearTable: async ({ table }) => {
      if (typeof table !== "string") throw new OnebaseError("table is required.");
      if (runtime.catalog?.tables[table]) throw new OnebaseError(`"${table}" is in use; only tables no schema declares can be cleared.`);
      let deleted = 0;
      for (;;) {
        const n = await runtime.adminWrite(async (db) => {
          const docs = await db.query(table).take(500);
          for (const doc of docs) await db.delete(doc._id);
          return docs.length;
        });
        deleted += n;
        if (n < 500) return { deleted };
      }
    },

    functions: () =>
      [...runtime.functions.entries()]
        .map(([name, fn]) => ({
          name,
          component: name.startsWith("components/") ? name.slice(11).split(/[/:]/)[0]! : null,
          type: fn.type,
          visibility: fn.visibility,
          args: fn.args ?? null,
          returns: fn.returns ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),

    run: async ({ name, args, identity }) => {
      const start = performance.now();
      try {
        const who =
          identity && typeof identity.subject === "string"
            ? { tokenIdentifier: `dashboard|${identity.subject}`, ...identity }
            : null;
        const value = await runtime.call(name, args ?? {}, { allowInternal: true, source: "dashboard", identity: who });
        return { ok: true, value: value ?? null, ms: performance.now() - start };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), ms: performance.now() - start };
      }
    },

    calls: ({ limit = 500 }) => runtime.calls.recent(Math.min(Number(limit) || 500, 1000)),

    metrics: () => runtime.calls.metrics(),

    jobs: ({ state }) =>
      runtime.adminRead(async (_db, tx) => {
        const rows = state
          ? await tx.all("SELECT id, fn, args, run_at, state, error FROM _scheduled WHERE state = ? ORDER BY run_at DESC LIMIT 200", [state])
          : await tx.all("SELECT id, fn, args, run_at, state, error FROM _scheduled ORDER BY run_at DESC LIMIT 200");
        // While a job runs, the column holds its lease (see Scheduler.renewLeases), not an error.
        return rows.map((r) => ({ id: r.id, fn: r.fn, args: JSON.parse(r.args), runAt: Number(r.run_at), state: r.state, error: r.state === "running" ? null : r.error }));
      }),

    cancelJob: async ({ id }) => {
      await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = 'canceled' WHERE id = ? AND state = 'pending'", [id]));
      return null;
    },

    runJobNow: async ({ id }) => {
      await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET run_at = ? WHERE id = ? AND state = 'pending'", [Date.now(), id]));
      runtime.pokeScheduler();
      return null;
    },

    /** Puts a failed job back in the queue, due now. */
    retryJob: async ({ id }) => {
      const { changes } = await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = 'pending', error = NULL, run_at = ? WHERE id = ? AND state = 'failed'", [Date.now(), id]));
      runtime.pokeScheduler();
      return { retried: changes };
    },

    retryFailedJobs: async () => {
      const { changes } = await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = 'pending', error = NULL, run_at = ? WHERE state = 'failed'", [Date.now()]));
      runtime.pokeScheduler();
      return { retried: changes };
    },

    crons,

    /** What the scheduler needs someone to look at, plus what runs next. */
    scheduler: async () => {
      const now = Date.now();
      const summary = await runtime.adminRead(async (_db, tx) => {
        const states = await tx.all("SELECT state, COUNT(*) AS n FROM _scheduled GROUP BY state");
        const overdue = await tx.get("SELECT COUNT(*) AS n, MIN(run_at) AS oldest FROM _scheduled WHERE state = 'pending' AND run_at < ?", [now - OVERDUE_MS]);
        const upcoming = await tx.all("SELECT id, fn, run_at FROM _scheduled WHERE state = 'pending' ORDER BY run_at LIMIT 6");
        const failed = await tx.all("SELECT fn, run_at, error FROM _scheduled WHERE state = 'failed' ORDER BY run_at DESC LIMIT 1");
        return { states, overdue, upcoming, failed };
      });
      return {
        jobs: Object.fromEntries(summary.states.map((j) => [j.state, Number(j.n)])),
        overdue: { count: Number(summary.overdue?.n ?? 0), oldest: summary.overdue?.oldest ? Number(summary.overdue.oldest) : null },
        upcoming: summary.upcoming.map((j) => ({ id: j.id, fn: j.fn, runAt: Number(j.run_at) })),
        lastFailed: summary.failed[0] ? { fn: summary.failed[0].fn, runAt: Number(summary.failed[0].run_at), error: summary.failed[0].error } : null,
        crons: await crons(),
      };
    },

    files: ({ before = null, limit = 60 }) =>
      runtime.adminRead(async (_db, tx) => {
        const n = Math.min(Number(limit) || 60, 200);
        const rows = before
          ? await tx.all(`SELECT id, ct, sha256, size, content_type FROM _storage WHERE ct < ? ORDER BY ct DESC LIMIT ${n}`, [before])
          : await tx.all(`SELECT id, ct, sha256, size, content_type FROM _storage ORDER BY ct DESC LIMIT ${n}`);
        return rows.map((r) => ({ id: r.id, createdAt: Number(r.ct), size: Number(r.size), contentType: r.content_type, sha256: r.sha256 || null }));
      }),

    // `onebase deploy`: the bundle's code, the frontend as { "/path": base64 } (or null), dryRun,
    // and for a dry run the schema and function count as data (so the pushed code is never run).
    deploy: ({ code, assets = null, dryRun = false, schema = null, functions, onebaseVersion }) => {
      if (assets !== null && !isPlainObject(assets)) throw new OnebaseError("assets must be an object of { \"/path\": base64 }.");
      return runtime.deploy({ code, assets, dryRun: dryRun === true, schema, functions, onebaseVersion });
    },

    rollback: () => runtime.rollback(),

    // Environment variables (the dashboard and `onebase env`). Applied without a redeploy.
    envList: () => runtime.listEnvVars(),
    /** { set: { NAME: "value" }, remove: ["NAME"] }, in one transaction. */
    envSet: ({ set = {}, remove = [] }) => {
      if (!isPlainObject(set)) throw new OnebaseError('set must be an object of { NAME: "value" }.');
      if (!Array.isArray(remove)) throw new OnebaseError('remove must be an array of names.');
      return runtime.setEnvVars(set as Record<string, string>, remove);
    },

    /** A one-time token for POST /api/storage/upload, so the dashboard can upload like a client does. */
    uploadToken: () => runtime.withWriter((tx) => runtime.files.createUploadToken(tx)),

    deleteFile: ({ id }) =>
      runtime.adminWrite(async (_db, state) => {
        await state.deleteFile(id);
        return null;
      }),
  };

  /**
   * Server-sent events: each call, each commit (tables touched) and stats every few seconds.
   * A reader too slow for all of it misses calls and stats, so that they don't pile up in memory;
   * the tables that changed meanwhile are sent once it has caught up.
   */
  const events = (req: Request) => {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const missed = new Set<string>();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          if (controller.desiredSize! <= 0) {
            if (event === "commit") for (const table of (data as { tables: string[] }).tables) missed.add(table);
            return;
          }
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };
        const stats = () =>
          send("stats", {
            connections: runtime.stats.connections,
            subscriptions: runtime.stats.subscriptions(),
            totals: runtime.calls.totals,
            memory: process.memoryUsage().rss,
            uptimeMs: Date.now() - runtime.startedAt,
          });
        const offCall = runtime.calls.listen((record: CallRecord) => send("call", record));
        const offCommit = runtime.onCommit(async (event) => {
          send("commit", { tables: event.tables ?? [...new Set(event.writes.map((w) => w.table))] });
        });
        const timer = setInterval(stats, 3000);
        const ping = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            cleanup();
          }
        }, 5000);
        cleanup = () => {
          offCall();
          offCommit();
          clearInterval(timer);
          clearInterval(ping);
        };
        req.signal.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        });
        stats();
      },
      pull(controller) {
        if (!missed.size) return;
        controller.enqueue(encoder.encode(`event: commit\ndata: ${JSON.stringify({ tables: [...missed] })}\n\n`));
        missed.clear();
      },
      cancel() {
        cleanup();
      },
    }, { highWaterMark: MAX_UNREAD_EVENTS, size: (chunk) => chunk!.byteLength });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" },
    });
  };

  const wrongKeys = new RateLimiter(WRONG_KEYS);

  // How late a timer fires says how long the one thread was busy with something else. Measured
  // from the first scrape on, and the worst value since the scrape before is what gets reported.
  let lagTimer: ReturnType<typeof setInterval> | null = null;
  let lagMax = 0;
  const watchLag = () => {
    if (lagTimer) return;
    let expected = performance.now() + 250;
    lagTimer = setInterval(() => {
      if (runtime.shuttingDown) return clearInterval(lagTimer!);
      const now = performance.now();
      lagMax = Math.max(lagMax, now - expected);
      expected = now + 250;
    }, 250);
    lagTimer.unref?.();
  };

  /** GET /_admin/api/metrics: counters and gauges in the Prometheus text format. */
  const metrics = async () => {
    watchLag();
    const jobs = await runtime.adminRead(async (_db, tx) => tx.all("SELECT state, COUNT(*) AS n FROM _scheduled GROUP BY state"));
    const sync = runtime.stats.sync();
    const lines: string[] = [];
    const add = (name: string, type: "counter" | "gauge", help: string, value: number, labels = "") => {
      if (!lines.some((l) => l.startsWith(`# TYPE onebase_${name} `))) lines.push(`# HELP onebase_${name} ${help}`, `# TYPE onebase_${name} ${type}`);
      lines.push(`onebase_${name}${labels} ${Number.isFinite(value) ? value : 0}`);
    };
    add("uptime_seconds", "gauge", "Seconds since the server started.", (Date.now() - runtime.startedAt) / 1000);
    add("memory_rss_bytes", "gauge", "Resident memory of the server process.", process.memoryUsage().rss);
    add("connections", "gauge", "Open WebSocket connections.", runtime.stats.connections);
    add("subscriptions", "gauge", "Distinct live queries being kept up to date.", runtime.stats.subscriptions());
    add("subscriptions_waiting", "gauge", "Live queries out of date and waiting for a background re-run.", sync.waiting);
    add("calls_active", "gauge", "Function calls running right now.", runtime.calls.active);
    add("calls_total", "counter", "Function calls finished.", runtime.calls.totals.calls);
    add("call_errors_total", "counter", "Function calls that failed.", runtime.calls.totals.errors);
    add("query_runs_total", "counter", "Runs of live and cached queries.", sync.runs);
    add("query_background_runs_total", "counter", "Live-query re-runs done after the write that caused them had returned.", sync.background);
    add("query_worker_runs_total", "counter", "Live-query re-runs done on a query worker thread (ONEBASE_QUERY_WORKERS).", runtime.queryWorkerRuns);
    add("query_workers", "gauge", "Query worker threads running now.", runtime.queryPool?.size ?? 0);
    add("queries_shared_total", "counter", "Per-user live queries merged into one shared between users.", sync.shared);
    add("queries_split_total", "counter", "Shared live queries split per user after reading the caller's identity.", sync.split);
    add("writes_total", "counter", "Write transactions started.", runtime.stats.writes);
    add("write_wait_seconds_total", "counter", "Time write transactions spent waiting for the writer.", runtime.stats.writeWaitMs / 1000);
    add("connections_refused_total", "counter", "WebSocket connections turned away because memory was short.", runtime.stats.refused);
    add("connections_dropped_slow_total", "counter", "WebSocket connections closed to free memory because the client wasn't reading.", runtime.stats.droppedSlow);
    add("storage_full", "gauge", "1 while the disk is too full to store anything new (SQLite).", runtime.driver.storageFull?.() ? 1 : 0);
    add("event_loop_lag_seconds", "gauge", "Longest the server's thread was held up since the last scrape.", lagMax / 1000);
    lagMax = 0;
    for (const state of ["pending", "running", "failed"]) {
      const n = Number(jobs.find((j) => j.state === state)?.n ?? 0);
      add("scheduled_jobs", "gauge", "Scheduled jobs by state.", n, `{state="${state}"}`);
    }
    return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" } });
  };

  const handle = async (req: Request, url: URL, client: string): Promise<Response> => {
    const path = url.pathname;
    if (path === "/_admin" || path === "/_admin/") {
      return new Response(HTML(assetsVersion, preload), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (path === "/_admin/app.js") return serveStatic(req, script);
    if (path === "/_admin/app.css") return serveStatic(req, style);
    if (path.startsWith("/_admin/fonts/")) {
      const font = fonts.get(path.slice(14));
      if (!font) return new Response("Not found", { status: 404 });
      // The name holds the file's hash, so it never changes under the same URL.
      return new Response(font, { headers: { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000, immutable" } });
    }
    if (!path.startsWith("/_admin/api/")) return new Response("Not found", { status: 404 });
    if (!authorized(req)) {
      const retryMs = wrongKeys.take(client);
      if (!retryMs) return json({ error: "Invalid or missing admin key." }, 401);
      const seconds = Math.ceil(retryMs / 1000);
      return json({ error: `Too many wrong admin keys. Try again in ${seconds}s.` }, 429, { "Retry-After": String(seconds) });
    }

    const name = path.slice("/_admin/api/".length);
    if (name === "events" && req.method === "GET") return events(req);
    if (name === "metrics" && req.method === "GET") return metrics();
    const handler = api[name];
    if (!handler || req.method !== "POST") return json({ error: `Unknown admin endpoint ${req.method} ${path}` }, 404);
    let body: unknown = {};
    try {
      const text = await req.text();
      body = text ? JSON.parse(text) : {};
    } catch {
      return json({ error: "Body must be JSON." }, 400);
    }
    try {
      return json({ ok: true, value: (await handler(body ?? {})) ?? null });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  return async (req: Request, url: URL, client = "unknown"): Promise<Response> => {
    const res = await handle(req, url, client);
    for (const [name, value] of Object.entries(ADMIN_SECURITY_HEADERS)) res.headers.set(name, value);
    return res;
  };
}

function humanMs(ms: number): string {
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) {
    if (ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
}

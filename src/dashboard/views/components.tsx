/** @jsxImportSource preact */
// Mounted components: for each mount, what it is and how it's mounted, its tables, functions,
// table hooks, crons, HTTP routes and configuration, with links to where each is handled.

import { useEffect, useState } from "preact/hooks";
import { call, on, type Cron } from "../api";
import { Badge, Empty, Icon, JsonView, SideList, ago, errorText, fullTime, rowLink, throttle } from "../ui";

type Mount = {
  name: string;
  component: string;
  auth: boolean;
  expose: string[];
  httpPrefix: string | null;
  follows: { table: string; state: "ready" | "backfilling" | "resetting" }[];
  routes: { method: string; path: string }[];
  config: unknown;
  functions: Fn[];
};
type Table = { name: string; component: string | null; count: number; inSchema: boolean; indexes: { name: string }[] };
type Fn = { name: string; type: "query" | "mutation" | "action"; internal: boolean };

const HOOK_STATE = { ready: "up to date", backfilling: "catching up", resetting: "resetting" } as const;

/** "components/limiter/lib:check" → "lib.check": the name the app calls it by. */
const shortFn = (name: string, mount: string) => name.slice(`components/${mount}`.length).replace(/^\//, "").replace(/[/:]/g, ".").replace(/^\./, "");

export function ComponentsView({ name, go }: { name?: string; go: (route: string) => void }) {
  const [mounts, setMounts] = useState<Mount[] | null>(null);
  const [tables, setTables] = useState<Table[]>([]);
  const [crons, setCrons] = useState<Cron[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      Promise.all([call<Mount[]>("components"), call<Table[]>("tables"), call<Cron[]>("crons")]).then(
        ([m, t, c]) => {
          setMounts(m);
          setTables(t);
          setCrons(c);
        },
        (e) => setError(errorText(e)),
      );
    void load();
    // Commits change counts and move hooks along; a deploy changes the mounts.
    const refresh = throttle(() => void load(), 3000);
    const off = on("commit", refresh);
    return () => {
      off();
      refresh.cancel();
    };
  }, []);

  const mount = mounts?.find((m) => m.name === name) ?? mounts?.[0] ?? null;
  useEffect(() => {
    if (!name && mounts?.length) go(`components/${encodeURIComponent(mounts[0]!.name)}`);
  }, [name, mounts]);

  if (error) return <div class="page"><p class="error-box">{error}</p></div>;

  return (
    <div class="data-layout">
      <SideList label="Component" current={mount?.name}>
        <p class="list-title">Components</p>
        {mounts === null && <div class="skeleton" style="height:120px" />}
        {mounts?.length === 0 && <p class="muted pad">None mounted.</p>}
        {mounts?.map((m) => (
          <a href={`#/components/${encodeURIComponent(m.name)}`} aria-current={m.name === mount?.name ? "page" : undefined} title={`${m.name} (${m.component})`}>
            <span>{m.name}</span>
            <small class="kind">{m.component}</small>
          </a>
        ))}
      </SideList>
      <section class="data-main">
        {mounts === null ? (
          <div class="skeleton" style="height:320px" />
        ) : !mount ? (
          <Empty title="No components mounted">
            Mount one in <code>onebase/components.ts</code> with <code>defineComponents({"{ … }"})</code>: a rate limiter, a counter, a work queue.
          </Empty>
        ) : (
          <Detail
            mount={mount}
            tables={tables.filter((t) => t.component === mount.name)}
            crons={crons.filter((c) => c.name.startsWith(`components/${mount.name}/`))}
            go={go}
          />
        )}
      </section>
    </div>
  );
}

function Detail(props: {
  mount: Mount;
  tables: Table[];
  crons: Cron[];
  go: (route: string) => void;
}) {
  const { mount: m, tables, crons, go } = props;
  const fns = m.functions;
  const docs = tables.reduce((n, t) => n + t.count, 0);
  const exposed = new Set(m.expose);
  const publicFns = fns.filter((f) => !f.internal).length;
  const hasConfig = m.config !== null && typeof m.config === "object" && Object.keys(m.config as object).length > 0;

  return (
    <div class="comp-page">
      <header class="page-head compact">
        <div>
          <h1><code>{m.name}</code></h1>
          <p class="badges">
            <Badge kind="muted">{m.component}</Badge>
            {m.auth && <span title="Mounted with auth: true: its functions see the caller's identity"><Badge kind="warn">sees the caller</Badge></span>}
            {m.expose.length > 0 && <span title="Browsers can call these directly, as api.components…"><Badge kind="ok">{m.expose.length} exposed to clients</Badge></span>}
          </p>
        </div>
      </header>

      <div class="figures small comp-figures">
        <div class="figure"><span>Tables</span><b>{tables.length}</b><small>{docs.toLocaleString()} documents</small></div>
        <div class="figure"><span>Functions</span><b>{fns.length}</b><small>{publicFns} your app can call</small></div>
        <div class="figure"><span>Exposed</span><b>{m.expose.length}</b><small>callable from browsers</small></div>
        <div class="figure"><span>Runs by itself</span><b>{crons.length + m.routes.length + m.follows.length}</b><small>crons, routes and table hooks</small></div>
      </div>

      {m.follows.length > 0 && (
        <div class="card">
          <div class="card-head"><h3>Follows</h3><span class="muted">Gets every change to these tables, in the writing transaction</span></div>
          <ul class="rows compact comp-rows">
            {m.follows.map((f) => (
              <li>
                <a class="link mono" href={`#/data/${encodeURIComponent(f.table)}`}>{f.table}</a>
                <span class="spacer" />
                <Badge kind={f.state === "ready" ? "ok" : "warn"}>{HOOK_STATE[f.state]}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div class="card">
        <div class="card-head"><h3>Tables</h3><a class="link" href="#/schema">Schema <Icon name="arrow" size={13} /></a></div>
        {tables.length === 0 ? (
          <p class="muted pad">No tables of its own.</p>
        ) : (
          <div class="grid-wrap flat">
            <table class="tbl">
              <thead><tr><th>Table</th><th class="num">Documents</th><th>Indexes</th></tr></thead>
              <tbody>
                {tables.map((t) => (
                  <tr class="clickable" {...rowLink(() => go(`data/${encodeURIComponent(t.name)}`))} title={`Browse ${t.name}`}>
                    <td><span class="mono">{t.name.slice(m.name.length + 1)}</span>{!t.inSchema && <> <Badge kind="warn">not in schema</Badge></>}</td>
                    <td class="num">{t.count.toLocaleString()}</td>
                    <td class="muted mono">{t.indexes.filter((i) => i.name !== "by_creation_time").map((i) => i.name).join(", ") || "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div class="card">
        <div class="card-head"><h3>Functions</h3><span class="muted">Called as <code>ctx.components.{m.name}.…</code></span></div>
        {fns.length === 0 ? (
          <p class="muted pad">No functions.</p>
        ) : (
          <div class="grid-wrap flat">
            <table class="tbl">
              <thead><tr><th>Function</th><th>Type</th><th>Who can call it</th></tr></thead>
              <tbody>
                {fns.map((f) => {
                  const short = shortFn(f.name, m.name);
                  return (
                    <tr class="clickable" {...rowLink(() => go(`functions/${encodeURIComponent(f.name)}`))} title={`Open ${f.name}`}>
                      <td><span class="mono">{short}</span></td>
                      <td><Badge kind={f.type}>{f.type}</Badge></td>
                      <td>
                        {f.internal ? (
                          <span class="muted" title="Only the component itself can call it">only the component</span>
                        ) : exposed.has(short) ? (
                          <span title="Your functions and browsers can call it">your app and browsers</span>
                        ) : (
                          <span title="Your functions can call it; browsers can't">your app</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {crons.length > 0 && (
        <div class="card">
          <div class="card-head"><h3>Cron jobs</h3><a class="link" href="#/scheduler">Scheduler <Icon name="arrow" size={13} /></a></div>
          <div class="grid-wrap flat">
            <table class="tbl">
              <thead><tr><th>Name</th><th>Schedule (UTC)</th><th>Next run</th><th>Last run</th></tr></thead>
              <tbody>
                {crons.map((c) => (
                  <tr>
                    <td class="mono">{c.name.slice(`components/${m.name}/`.length)}</td>
                    <td class="mono">{c.schedule}</td>
                    <td title={c.nextRun ? fullTime(c.nextRun) : ""}>{c.nextRun ? ago(c.nextRun) : "–"}</td>
                    <td>
                      {c.lastRun ? <span title={fullTime(c.lastRun)}>{ago(c.lastRun)}</span> : <span class="muted">never</span>}
                      {c.lastError && <> <Badge kind="error">failed</Badge></>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {m.routes.length > 0 && (
        <div class="card">
          <div class="card-head"><h3>HTTP routes</h3><span class="muted">Routes in your own <code>http.ts</code> win over these</span></div>
          <ul class="rows compact comp-rows">
            {m.routes.map((r) => (
              <li><Badge kind="muted">{r.method}</Badge><code>{r.path}</code></li>
            ))}
          </ul>
        </div>
      )}

      <div class="card">
        <div class="card-head"><h3>Configuration</h3><span class="muted">As mounted in <code>components.ts</code></span></div>
        {hasConfig ? <JsonView value={m.config} class="comp-config" /> : <p class="muted pad">Mounted with no configuration.</p>}
      </div>
    </div>
  );
}

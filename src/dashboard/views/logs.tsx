/** @jsxImportSource preact */
import { Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { call, on, type CallRecord } from "../api";
import { Badge, Empty, Icon, clockTime, duration, errorText, rowLink } from "../ui";
import { throttle } from "../refresh";

const SOURCES = ["client", "http", "subscription", "scheduler", "cron", "function", "mcp", "dashboard", "auth"];
/** Failures that aren't faults: shown quietly, so the real ones stand out. */
const REASONS = { refused: "refused", arguments: "bad arguments" } as const;

/** Names a call for good: ids alone start over when the server restarts. */
const keyOf = (r: CallRecord) => `${r.at}-${r.id}`;
/** The last 1,000 of both, without the calls that are in each. */
function join(list: CallRecord[], more: CallRecord[]): CallRecord[] {
  const known = new Set(list.map(keyOf));
  return [...list, ...more.filter((r) => !known.has(keyOf(r)))].slice(-1000);
}

/** Routes: logs, logs/errors, logs/all/<function>, logs/errors/<function>. */
export function LogsView({ scope, fn, go }: { scope?: string; fn?: string; go: (route: string) => void }) {
  const errorsOnly = scope === "errors";
  const [records, setRecords] = useState<CallRecord[]>([]);
  const [paused, setPaused] = useState(false);
  const [hideSubs, setHideSubs] = useState(false);
  const [type, setType] = useState("");
  const [source, setSource] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<CallRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const buffer = useRef<CallRecord[]>([]);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const flush = () => {
    const calls = buffer.current;
    buffer.current = [];
    if (calls.length) setRecords((list) => join(list, calls));
  };

  useEffect(() => {
    call<CallRecord[]>("calls", { limit: 1000 }).then((past) => setRecords((list) => join(past, list))).catch((e) => setError(errorText(e)));
    // A busy server makes hundreds of calls a second: draw them a few times a second, not one by one.
    const add = throttle(() => !pausedRef.current && flush(), 250, () => 0);
    const off = on("call", (r) => {
      buffer.current.push(r);
      add();
    });
    return () => {
      off();
      add.cancel();
    };
  }, []);

  useEffect(() => {
    if (!paused) flush();
  }, [paused]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return records
      .filter((r) => (!errorsOnly || !r.ok) && (!fn || r.name === fn) && (!hideSubs || r.source !== "subscription") && (!type || r.type === type) && (!source || r.source === source))
      .filter((r) => !q || r.name.toLowerCase().includes(q) || r.error?.toLowerCase().includes(q) || r.lines.some((l) => l.text.toLowerCase().includes(q)))
      .slice(-500)
      .reverse();
  }, [records, errorsOnly, fn, hideSubs, type, source, search]);

  const route = (errors: boolean, name?: string) => `logs${errors || name ? `/${errors ? "errors" : "all"}` : ""}${name ? `/${encodeURIComponent(name)}` : ""}`;
  const narrowed = errorsOnly || fn || hideSubs || type || source || search.trim();
  const clear = () => {
    setSearch("");
    setType("");
    setSource("");
    setHideSubs(false);
    go("logs");
  };

  return (
    <div class="page wide fit">
      <header class="page-head">
        <div>
          <h1>Logs</h1>
          <p class="muted">The last 1,000 function calls, live. Kept in memory: they reset when the server restarts.</p>
        </div>
        <div class="toolbar">
          <input class="search" aria-label="Search calls" placeholder="Search name, error or output" value={search} onInput={(e) => setSearch((e.target as HTMLInputElement).value)} />
          <select value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value)} aria-label="Function type">
            <option value="">All types</option>
            <option value="query">Queries</option>
            <option value="mutation">Mutations</option>
            <option value="action">Actions</option>
            <option value="http">HTTP</option>
          </select>
          <select value={source} onChange={(e) => setSource((e.target as HTMLSelectElement).value)} aria-label="Called from">
            <option value="">All sources</option>
            {SOURCES.map((s) => <option value={s}>{s}</option>)}
          </select>
          <label class="check"><input type="checkbox" checked={errorsOnly} onChange={(e) => go(route((e.target as HTMLInputElement).checked, fn))} /> Errors</label>
          <label class="check"><input type="checkbox" checked={hideSubs} onChange={(e) => setHideSubs((e.target as HTMLInputElement).checked)} /> Hide re-runs</label>
          <button class={`btn ${paused ? "primary" : ""}`} onClick={() => setPaused(!paused)}>
            {paused ? `Resume${buffer.current.length ? ` (${buffer.current.length})` : ""}` : "Pause"}
          </button>
        </div>
      </header>
      {fn && (
        <p class="filter-chip">
          <span>Only <code>{fn}</code></span>
          <button class="icon tiny" aria-label="Show all functions" title="Show all functions" onClick={() => go(route(errorsOnly))}><Icon name="close" size={13} /></button>
        </p>
      )}
      {error && <p class="error-box">{error}</p>}
      {shown.length === 0 ? (
        narrowed ? (
          <Empty title="No matching calls">
            <button class="btn small" onClick={clear}>Clear filters</button>
          </Empty>
        ) : (
          <Empty title="No calls yet">Calls show up here as clients use your functions.</Empty>
        )
      ) : (
        <div class="grid-wrap">
          <table class="tbl logs">
            <thead>
              <tr>
                <th>Time</th>
                <th>Function</th>
                <th>Type</th>
                <th>Source</th>
                <th class="num">Duration</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <Fragment key={keyOf(r)}>
                  <tr class={`clickable ${r.ok || r.reason ? "" : "row-err"}`} aria-expanded={open === r} {...rowLink(() => setOpen(open === r ? null : r))}>
                    <td class="mono nowrap muted">{clockTime(r.at)}</td>
                    <td><code>{r.name}</code>{r.lines.length > 0 && <span class="lines-count" title="console output">{r.lines.length}</span>}</td>
                    <td><Badge kind={r.type} /></td>
                    <td class="muted">{SOURCES.includes(r.source) ? r.source : "–"}</td>
                    <td class={`num mono ${r.ms > 500 ? "slow" : ""}`}>{duration(r.ms)}</td>
                    <td class="ellipsis">{r.ok ? <span class="ok">ok</span> : r.reason ? <><Badge kind="muted">{REASONS[r.reason]}</Badge> {r.error}</> : <span class="err">{r.error}</span>}</td>
                  </tr>
                  {open === r && (
                    <tr class="detail">
                      <td colSpan={6}>
                        {r.error && <pre class="json err">{r.error}</pre>}
                        {r.lines.length ? (
                          <pre class="console">
                            {r.lines.map((l) => (
                              <div class={`ln ln-${l.level}`}>{l.text}</div>
                            ))}
                          </pre>
                        ) : (
                          <p class="muted">No console output.</p>
                        )}
                        <p class="detail-links">
                          {r.name !== fn && <button class="link" onClick={() => go(route(errorsOnly, r.name))}>Only this function</button>}
                          {r.type !== "http" && r.name.includes(":") && <button class="link" onClick={() => go(`functions/${encodeURIComponent(r.name)}`)}>Open function</button>}
                        </p>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

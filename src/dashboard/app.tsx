/** @jsxImportSource preact */
// The onebase dashboard, served at /_admin.

import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { AuthError, call, connected, getKey, on, setKey, startEvents } from "./api";
import { Palette } from "./palette";
import { Confirm, Icon, Toasts, errorText, shortcut, useLive } from "./ui";
import { ComponentsView } from "./views/components";
import { DataView } from "./views/data";
import { SchemaView } from "./views/schema";
import { EnvView } from "./views/env";
import { FilesView } from "./views/files";
import { FunctionsView } from "./views/functions";
import { LogsView } from "./views/logs";
import { OverviewView } from "./views/overview";
import { SchedulerView } from "./views/scheduler";

const NAV = [
  { id: "overview", label: "Overview" },
  { id: "data", label: "Data" },
  { id: "schema", label: "Schema" },
  { id: "components", label: "Components" },
  { id: "functions", label: "Functions" },
  { id: "logs", label: "Logs" },
  { id: "scheduler", label: "Scheduler" },
  { id: "files", label: "Files" },
  { id: "env", label: "Environment" },
];

/** The sidebar's problem counts (`page: "all"`: their sum, for the small screen's menu button). Its own component, so a refresh doesn't re-render the open page. */
function NavCount({ page }: { page: string }) {
  const { metrics, scheduler } = useLive();
  const errors = metrics?.ranges["1h"].unexpected ?? 0;
  const failed = (scheduler?.jobs.failed ?? 0) + (scheduler?.crons.filter((c) => c.lastError).length ?? 0);
  let count = 0;
  let label = "";
  if (page === "logs") [count, label] = [errors, "unexpected errors in the last hour"];
  else if (page === "scheduler") [count, label] = [failed, "failed jobs and crons"];
  else if (page === "all") [count, label] = [errors + failed, "problems"];
  if (!count) return null;
  return <em class="nav-count" title={`${count.toLocaleString()} ${label}`}>{count > 99 ? "99+" : count}</em>;
}

function toggleTheme() {
  const dark = (document.documentElement.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
  document.documentElement.dataset.theme = dark ? "light" : "dark";
  try {
    localStorage.setItem("ob-theme", dark ? "light" : "dark");
  } catch {}
}

function signOut() {
  setKey(null);
  location.reload();
}

function useRoute(): [string[], (r: string) => void] {
  const parse = () => (location.hash.replace(/^#\/?/, "") || "overview").split("/").map(decodeURIComponent);
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const onHash = () => setRoute(parse());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  return [route, (r) => (location.hash = `/${r}`)];
}

function Login({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    setKey(value.trim());
    try {
      await call("overview");
      onDone();
    } catch (err) {
      setKey(null);
      setError(err instanceof AuthError ? "That key doesn't match this server." : errorText(err));
    }
  };
  return (
    <div class="login">
      <form class="login-card" onSubmit={submit}>
        <Logo />
        <h1>OneBase dashboard</h1>
        <p class="muted">
          Enter the admin key. It's in <code>onebase_data/admin.key</code> (or <code>$ONEBASE_ADMIN_KEY</code>); in <code>onebase dev</code> the startup link signs you in.
        </p>
        <label class="field">
          <span>Admin key</span>
          <input type="password" autocomplete="current-password" value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} autofocus />
        </label>
        {error && <p class="error-box" role="alert">{error}</p>}
        <button class="btn primary" disabled={!value.trim()}>Sign in</button>
      </form>
    </div>
  );
}

/** A solid square with the mark knocked out of it: black on white, white on black. */
function Logo() {
  return (
    <svg class="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="4.5" fill="currentColor" />
      <circle cx="16" cy="16" r="3.6" fill="var(--bg)" />
      <circle cx="16" cy="16" r="8.6" fill="none" stroke="var(--bg)" stroke-width="2.6" />
    </svg>
  );
}

function App() {
  const [authed, setAuthed] = useState<boolean | null>(getKey() ? null : false);
  const [live, setLive] = useState(connected);
  const [route, go] = useRoute();
  const [palette, setPalette] = useState(false);
  /** The navigation on a small screen, where it's behind a button. */
  const [menu, setMenu] = useState(false);
  useEffect(() => setMenu(false), [route.join("/")]);

  useEffect(() => {
    if (authed !== null) return;
    call("overview")
      .then(() => setAuthed(true))
      .catch(() => {
        setKey(null);
        setAuthed(false);
      });
  }, [authed]);

  useEffect(() => {
    if (!authed) return;
    startEvents();
    return on("status", setLive);
  }, [authed]);

  useEffect(() => {
    if (!authed) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        // The page behind an open dialog is inert, the palette included.
        if (document.querySelector("dialog[open]")) return;
        setPalette((open) => !open);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [authed]);

  if (authed === null) return null;
  if (!authed) return <Login onDone={() => setAuthed(true)} />;

  const [page, ...rest] = route;

  return (
    <div class="shell">
      <aside
        class={`side ${menu ? "open" : ""}`}
        onKeyDown={(e) => e.key === "Escape" && setMenu(false)}
        onClick={(e) => (e.target as Element).closest("a") && setMenu(false)}
      >
        <a class="brand" href="#/overview"><Logo /><span>OneBase</span></a>
        <button class="side-search" onClick={() => setPalette(true)} aria-label="Go to a page, table or function">
          <Icon name="search" size={15} />
          <span>Go to…</span>
          <kbd>{shortcut("K")}</kbd>
        </button>
        <button class="menu-toggle" aria-expanded={menu} aria-controls="side-menu" onClick={() => setMenu(!menu)}>
          <Icon name={menu ? "close" : "menu"} size={17} /> {menu ? "Close" : "Menu"}
          {!menu && <NavCount page="all" />}
        </button>
        <div class="side-menu" id="side-menu">
          <nav aria-label="Pages">
            {NAV.map((n) => (
              <a href={`#/${n.id}`} aria-current={page === n.id ? "page" : undefined}>
                <Icon name={n.id} size={17} />
                <span>{n.label}</span>
                <NavCount page={n.id} />
              </a>
            ))}
          </nav>
          <div class="side-foot">
            <span class={`live ${live ? "on" : ""}`}>{live ? "Live" : "Reconnecting…"}</span>
            <button class="icon" onClick={toggleTheme} aria-label="Toggle dark mode" title="Toggle dark mode"><Icon name="theme" /></button>
            <button class="icon" onClick={signOut} aria-label="Sign out" title="Sign out"><Icon name="signout" /></button>
          </div>
        </div>
      </aside>
      <main class="main">
        {page === "overview" && <OverviewView go={go} />}
        {page === "data" && <DataView table={rest[0]} doc={rest[1]} go={go} />}
        {page === "functions" && <FunctionsView name={rest[0]} go={go} />}
        {page === "logs" && <LogsView scope={rest[0]} fn={rest[1]} go={go} />}
        {page === "scheduler" && <SchedulerView state={rest[0]} go={go} />}
        {page === "files" && <FilesView />}
        {page === "schema" && <SchemaView key={rest[0] ?? ""} focus={rest[0]} go={go} />}
        {page === "components" && <ComponentsView name={rest[0]} go={go} />}
        {page === "env" && <EnvView />}
        {!NAV.some((n) => n.id === page) && <OverviewView go={go} />}
      </main>
      {palette && (
        <Palette
          pages={NAV}
          go={go}
          onClose={() => setPalette(false)}
          actions={[
            { label: "Toggle dark mode", icon: "theme", run: toggleTheme },
            { label: "Sign out", icon: "signout", run: signOut },
          ]}
        />
      )}
      <Confirm />
      <Toasts />
    </div>
  );
}

render(<App />, document.getElementById("app")!);

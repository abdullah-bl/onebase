/** @jsxImportSource preact */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { call, on } from "../api";
import { Empty, Icon, Menu, Modal, SideList, ago, confirmAction, errorText, fullTime, preview, refresher, rowLink, sample, shortcut, toast, typeText, useLatest } from "../ui";
import { CellEditor, cellKind } from "./cell-edit";

type Table = {
  name: string;
  component: string | null;
  count: number;
  inSchema: boolean;
  fields: string[];
  validator: any;
  indexes: { name: string; fields: string[] }[];
  searchIndexes: { name: string; searchField: string }[];
};
type Doc = Record<string, unknown> & { _id: string; _creationTime: number };
/** `searched`: how many documents a text search read for this page. */
type Page = { page: Doc[]; isDone: boolean; continueCursor: string; searched?: number };
type Find = { search?: string; searchField?: string; filter?: Record<string, unknown> };

const PAGE = 50;
/** Tables with more fields than this start with the rest hidden; the Columns menu says so. */
const MAX_COLUMNS = 12;
const SORTABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function Editor({ table, doc, onClose }: { table: Table; doc: Doc | "new"; onClose: (changed?: boolean) => void }) {
  const isNew = doc === "new";
  // Read once: a refresh of the page behind mustn't replace what's being typed.
  const [initial] = useState(() => {
    if (isNew) return JSON.stringify(sample(table.validator), null, 2);
    const { _id, _creationTime, ...fields } = doc;
    return JSON.stringify(fields, null, 2);
  });
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = text !== initial;

  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [changed]);

  const close = async () => {
    if (busy) return;
    if (changed && !(await confirmAction({ title: "Discard your changes?", body: "What you typed hasn't been saved.", action: "Discard", cancel: "Keep editing", danger: true }))) return;
    onClose();
  };

  const save = async () => {
    if (busy) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (e) {
      return setError(`Not valid JSON: ${errorText(e)}`);
    }
    setBusy(true);
    try {
      if (isNew) {
        const id = await call<string>("insert", { table: table.name, doc: value });
        toast(`Inserted ${id}`);
      } else {
        await call("replace", { id: doc._id, doc: value });
        toast("Saved");
      }
      onClose(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (isNew || !(await confirmAction({ title: "Delete this document?", body: `${doc._id} is deleted for good.`, action: "Delete", danger: true }))) return;
    setBusy(true);
    try {
      await call("delete", { ids: [doc._id] });
      toast("Deleted");
      onClose(true);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Modal class="drawer" label={isNew ? `New ${table.name} document` : `Edit ${table.name} document`} onClose={() => void close()}>
      <div class="drawer-head">
        <div>
          <h2>{isNew ? `New ${table.name} document` : `Edit ${table.name}`}</h2>
          {!isNew && <p class="muted"><code>{doc._id}</code> · <span title={fullTime(doc._creationTime)}>created {ago(doc._creationTime)}</span></p>}
        </div>
        <button class="icon" onClick={() => void close()} aria-label="Close"><Icon name="close" /></button>
      </div>
      {table.validator && <p class="hint" id="doc-shape"><code>{typeText(table.validator)}</code></p>}
      <textarea
        class="code-input"
        aria-label="Document, as JSON"
        aria-describedby={table.validator ? "doc-shape" : undefined}
        autofocus
        spellcheck={false}
        value={text}
        onInput={(e) => {
          setText((e.target as HTMLTextAreaElement).value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            void save();
          }
        }}
      />
      {error && <p class="error-box" role="alert">{error}</p>}
      <div class="drawer-actions">
        {!isNew && <button class="btn danger" disabled={busy} onClick={() => void remove()}>Delete</button>}
        <span class="spacer" />
        <button class="btn" onClick={() => void close()}>Cancel</button>
        <button class="btn primary" disabled={busy || (!isNew && !changed)} onClick={() => void save()}>{isNew ? "Insert" : "Save"} <kbd>{shortcut("S")}</kbd></button>
      </div>
      <p class="hint">Saving replaces the whole document and is checked against schema.ts. Live queries update right away.</p>
    </Modal>
  );
}

/** App tables first, then each component's under its name. */
function groupByComponent(tables: Table[]): [string | null, Table[]][] {
  const groups = new Map<string | null, Table[]>([[null, []]]);
  for (const t of tables) groups.set(t.component, [...(groups.get(t.component) ?? []), t]);
  return [...groups].filter(([, list]) => list.length);
}

/** Shortens an id for a reference cell; the full id is in the link title. */
const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function DataView({ table: selected, doc, go }: { table?: string; doc?: string; go: (route: string) => void }) {
  const [tables, setTables] = useState<Table[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const table = tables?.find((t) => t.name === selected) ?? null;

  const loadTables = () => call<Table[]>("tables").then(setTables).catch((e) => setError(errorText(e)));

  useEffect(() => {
    void loadTables();
    // On a busy server this keeps one open tab from running a scan per commit.
    const refresh = refresher(loadTables, 5000);
    const off = on("commit", refresh);
    return () => {
      off();
      refresh.cancel();
    };
  }, []);

  useEffect(() => {
    // Start on the app's first table; a component's only when the app has none.
    if (!selected && tables?.length) go(`data/${encodeURIComponent((tables.find((t) => t.component === null) ?? tables[0]!).name)}`);
  }, [tables, selected]);

  return (
    <div class="data-layout">
      <SideList label="Table" current={selected}>
        <p class="list-title">Tables</p>
        {tables === null && <div class="skeleton" style="height:120px" />}
        {tables?.length === 0 && <p class="muted pad">No tables yet.</p>}
        {groupByComponent(tables ?? []).map(([component, list]) => (
          <>
            {component && <p class="list-title">Component: {component}</p>}
            {list.map((t) => (
              <a href={`#/data/${encodeURIComponent(t.name)}`} aria-current={t.name === selected ? "page" : undefined}>
                <span>{component ? t.name.slice(component.length + 1) : t.name}</span>
                <small>{t.count.toLocaleString()}</small>
              </a>
            ))}
          </>
        ))}
      </SideList>
      {table ? (
        <Documents key={table.name} table={table} tables={tables!} doc={doc} go={go} reloadTables={() => void loadTables()} />
      ) : (
        <section class="data-main">
          {error && <p class="error-box">{error}</p>}
          {tables && !error && <Empty title={tables.length ? "Pick a table" : "No data yet"}>Documents appear here as your functions write them.</Empty>}
        </section>
      )}
    </div>
  );
}

/** Which columns show, per table, for as long as the browser tab is open; null for the default ones. */
function useColumns(table: string): [string[] | null, (columns: string[] | null) => void] {
  const key = `ob-columns-${table}`;
  const [columns, set] = useState<string[] | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  });
  return [
    columns,
    (next) => {
      set(next);
      try {
        if (next) sessionStorage.setItem(key, JSON.stringify(next));
        else sessionStorage.removeItem(key);
      } catch {}
    },
  ];
}

function Documents({ table, tables, doc, go, reloadTables }: { table: Table; tables: Table[]; doc?: string; go: (route: string) => void; reloadTables: () => void }) {
  /** null until the first page is in. */
  const [rows, setRows] = useState<Doc[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [done, setDone] = useState(true);
  const [searched, setSearched] = useState(0);
  const [sort, setSort] = useState<{ field: string; order: "asc" | "desc" }>({ field: "_creationTime", order: "desc" });
  // The search box and its field, and what they amount to once typing pauses.
  const [text, setText] = useState("");
  const [field, setField] = useState("");
  const [find, setFind] = useState<Find>({});
  const [chosen, setChosen] = useColumns(table.name);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Doc | "new" | null>(null);
  const [flash, setFlash] = useState(false);
  const flashing = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Seconds between refreshes, which a slow sort or filter stretches. */
  const [every, setEvery] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** The cell being edited in place. */
  const [cellEdit, setCellEdit] = useState<{ id: string; field: string } | null>(null);
  const saving = useRef<Promise<unknown> | null>(null);
  const loaded = useRef(PAGE);
  const request = useRef(0);
  /** The document this page's address names, once its editor has been opened. */
  const opened = useRef<string | null>(null);
  const finding = Boolean(find.search || find.filter);

  const load = async (more = false) => {
    const mine = ++request.current;
    try {
      const res = await call<Page>(
        "documents",
        doc
          ? { table: table.name, id: doc }
          : { table: table.name, sort: sort.field, order: sort.order, ...find, cursor: more ? cursor : null, numItems: more ? PAGE : Math.max(PAGE, loaded.current) },
      );
      if (mine !== request.current) return;
      const next = more ? [...(rows ?? []), ...res.page] : res.page;
      loaded.current = Math.min(Math.max(next.length, PAGE), 500);
      setRows(next);
      setCursor(res.continueCursor);
      setDone(res.isDone);
      setSearched((n) => (more ? n : 0) + (res.searched ?? 0));
      setError(null);
      if (doc && opened.current !== doc && res.page[0]) {
        opened.current = doc;
        setEditing(res.page[0]);
      }
    } catch (e) {
      if (mine === request.current) setError(errorText(e));
    }
  };

  const loadRef = useLatest(load);
  const [refresh] = useState(() => refresher(() => loadRef.current(), 500, (every) => setEvery(Math.round(every / 1000))));

  useEffect(() => {
    if (!doc) opened.current = null;
    loaded.current = PAGE;
    setPicked(new Set());
    setCellEdit(null);
    void refresh.now();
  }, [sort, find, doc]);

  // Refresh when this table changes, whoever changed it.
  useEffect(() => {
    const off = on("commit", ({ tables: changed }) => {
      if (!changed.includes(table.name)) return;
      refresh();
      setFlash(true);
      flashing.current ??= setTimeout(() => {
        flashing.current = null;
        setFlash(false);
      }, 700);
    });
    return () => {
      off();
      refresh.cancel();
    };
  }, []);

  /** Turns the search box into a query. A half-typed JSON filter waits, or explains itself on Enter. */
  const apply = (entered: boolean) => {
    const t = text.trim();
    let next: Find = t ? { search: t, ...(field && { searchField: field }) } : {};
    if (t.startsWith("{")) {
      try {
        next = { filter: JSON.parse(t) };
      } catch {
        if (entered) setError('A filter is JSON, like {"author": "ali"}.');
        return;
      }
    }
    if (doc && t) go(`data/${encodeURIComponent(table.name)}`);
    if (JSON.stringify(next) !== JSON.stringify(find)) setFind(next);
  };
  useEffect(() => {
    const timer = setTimeout(() => apply(false), 300);
    return () => clearTimeout(timer);
  }, [text, field]);

  const clearFind = () => {
    setText("");
    setField("");
    setFind({});
    setError(null);
    if (doc) go(`data/${encodeURIComponent(table.name)}`);
  };

  const fields = useMemo(() => {
    const keys = new Set<string>(table.fields);
    for (const r of rows ?? []) for (const k of Object.keys(r)) if (!k.startsWith("_")) keys.add(k);
    return [...keys];
  }, [rows, table]);
  const columns = chosen ? fields.filter((f) => chosen.includes(f)) : fields.slice(0, MAX_COLUMNS);

  // Fields declared as v.id("table") link to the document they point to.
  const refs = useMemo(() => {
    const out = new Map<string, string>();
    const declared = table.validator?.kind === "object" ? table.validator.fields : {};
    for (const [k, f] of Object.entries<any>(declared ?? {})) {
      if (f?.kind !== "id") continue;
      const own = f.tableName as string;
      const scoped = table.component ? `${table.component}.${own}` : own;
      out.set(k, tables.some((t) => t.name === scoped) ? scoped : own);
    }
    return out;
  }, [table, tables]);

  const cell = (c: string, value: unknown) => {
    if (value === undefined) return <span class="muted">–</span>;
    const ref = refs.get(c);
    if (ref && typeof value === "string") {
      const href = ref === "_storage" ? "#/files" : `#/data/${encodeURIComponent(ref)}/${encodeURIComponent(value)}`;
      return (
        <a class="ref" href={href} title={`${value} in ${ref}`} onClick={(e) => e.stopPropagation()}>
          <span>{ref === "_storage" ? "file" : ref}</span><code>{shortId(value)}</code>
        </a>
      );
    }
    return preview(value);
  };

  const fieldValidator = (c: string) => (table.inSchema && table.validator?.kind === "object" ? (table.validator.fields?.[c] ?? null) : null);

  const saveCell = async (row: Doc, name: string, value: unknown): Promise<boolean> => {
    const patch = call("patch", { id: row._id, fields: { [name]: value } });
    saving.current = patch.catch(() => {});
    try {
      await patch;
      setRows((list) => list?.map((r) => (r._id === row._id ? { ...r, [name]: value } : r)) ?? null);
      setCellEdit((open) => (open?.id === row._id && open.field === name ? null : open));
      toast(`Saved ${name}`);
      void refresh.now();
      return true;
    } catch (e) {
      toast(errorText(e), "error");
      return false;
    }
  };

  const open = async (r: Doc) => {
    if (!saving.current) return setEditing(r);
    // Clicking away from a cell saves it. The editor replaces the whole document, so it has to open on
    // what that save leaves: on the row as it was, saving would undo the cell.
    await saving.current;
    saving.current = null;
    const fresh = await call<Page>("documents", { table: table.name, id: r._id }).catch(() => null);
    setEditing(fresh?.page[0] ?? r);
  };

  const closeEditor = (changed = false) => {
    setEditing(null);
    if (changed) void refresh.now();
  };

  const list = rows ?? [];
  // Ids that have left the table (or the loaded rows) don't count as selected.
  const pickedRows = list.filter((r) => picked.has(r._id));
  const allPicked = list.length > 0 && pickedRows.length === list.length;

  const togglePick = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };

  const removePicked = async () => {
    const ids = pickedRows.map((r) => r._id);
    const what = count(ids.length, "document");
    if (!(await confirmAction({ title: `Delete ${what}?`, body: `${ids.length === 1 ? "It's" : "They're"} deleted from ${table.name} for good.`, action: "Delete", danger: true }))) return;
    try {
      await call("delete", { ids });
      toast(`Deleted ${what}`);
      setPicked(new Set());
      void refresh.now();
      reloadTables();
    } catch (e) {
      setError(errorText(e));
    }
  };

  /** Saves what's selected, or everything loaded, as a JSON file. */
  const exportRows = () => {
    const docs = pickedRows.length ? pickedRows : list;
    const url = URL.createObjectURL(new Blob([JSON.stringify(docs, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${table.name}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const clearTable = async () => {
    if (!(await confirmAction({ title: `Delete everything in ${table.name}?`, body: `All ${count(table.count, "document")} are deleted for good.`, action: "Delete all", danger: true }))) return;
    try {
      await call("clearTable", { table: table.name });
      reloadTables();
      void refresh.now();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const sortHead = (name: string) => {
    const on = sort.field === name;
    return (
      <th aria-sort={on ? (sort.order === "asc" ? "ascending" : "descending") : "none"}>
        {SORTABLE.test(name) ? (
          <button class="th-sort" title={`Sort by ${name}`} onClick={() => setSort({ field: name, order: on ? (sort.order === "asc" ? "desc" : "asc") : "asc" })}>{name}</button>
        ) : name}
      </th>
    );
  };

  return (
    <section class="data-main fit">
      <header class="page-head compact">
        <div>
          <h1>
            {table.name} <span class={`count ${flash ? "flash" : ""}`}>{table.count.toLocaleString()}</span>
          </h1>
          <p class="muted">
            {table.inSchema
              ? `Indexes: ${table.indexes.map((i) => i.name).join(", ")}` +
                (table.searchIndexes.length ? ` · Search: ${table.searchIndexes.map((i) => `${i.name} (${i.searchField})`).join(", ")}` : "")
              : table.component
                ? `Component "${table.component}" isn't mounted in components.ts anymore; these documents are kept until you delete them.`
                : "This table has documents but isn't in schema.ts."}
          </p>
        </div>
        <div class="toolbar">
          {table.inSchema && <button class="btn primary" onClick={() => setEditing("new")}>Add document</button>}
          {!table.inSchema && table.count > 0 && <button class="btn danger" onClick={() => void clearTable()}>Delete all</button>}
        </div>
      </header>

      <div class="data-bar">
        <form class="finder" role="search" onSubmit={(e) => { e.preventDefault(); apply(true); }}>
          <select aria-label="Search in" value={field} onChange={(e) => setField((e.target as HTMLSelectElement).value)}>
            <option value="">Any field</option>
            {fields.map((f) => <option value={f}>{f}</option>)}
          </select>
          <span class="find-box">
            <input
              aria-label={`Search ${table.name}`}
              placeholder='Text, an id, or {"field": value}'
              value={text}
              onInput={(e) => {
                setText((e.target as HTMLInputElement).value);
                setError(null);
              }}
              onKeyDown={(e) => e.key === "Escape" && clearFind()}
              spellcheck={false}
            />
            {text && <button type="button" class="icon" aria-label="Clear search" onClick={clearFind}><Icon name="close" size={14} /></button>}
          </span>
        </form>
        <span class="spacer" />
        {pickedRows.length > 0 && <button class="btn danger" onClick={() => void removePicked()}>Delete {pickedRows.length.toLocaleString()}</button>}
        {fields.length > 0 && (
          <Menu title="Choose which fields show" button={<><Icon name="columns" size={14} /> Columns{columns.length < fields.length ? ` ${columns.length} of ${fields.length}` : ""}</>}>
            {fields.map((f) => (
              <label class="check">
                <input
                  type="checkbox"
                  checked={columns.includes(f)}
                  onChange={() => setChosen(columns.includes(f) ? columns.filter((c) => c !== f) : fields.filter((c) => c === f || columns.includes(c)))}
                />{" "}
                {f}
              </label>
            ))}
            <div class="menu-foot">
              <button class="link" onClick={() => setChosen(fields)}>Show all</button>
              <button class="link" onClick={() => setChosen(null)}>Reset</button>
            </div>
          </Menu>
        )}
        <button class="btn" disabled={!list.length} onClick={exportRows} title="Saves the selected documents, or every loaded one, as JSON">
          <Icon name="download" size={14} /> Export{pickedRows.length ? ` ${pickedRows.length.toLocaleString()}` : ""}
        </button>
      </div>

      {doc && (
        <p class="filter-chip">
          <span>Only <code>{doc}</code></span>
          <button class="icon tiny" aria-label="Show every document" title="Show every document" onClick={clearFind}><Icon name="close" size={13} /></button>
        </p>
      )}
      {error && <p class="error-box" role="alert">{error}</p>}

      {rows === null ? (
        !error && <div class="skeleton" style="height:320px" />
      ) : list.length === 0 ? (
        <Empty title={finding || doc ? (done ? "No matching documents" : "Nothing found so far") : "No documents"}>
          {finding || doc ? <button class="btn small" onClick={clearFind}>Clear search</button> : table.inSchema ? "Add one above, or write one from a function." : null}
        </Empty>
      ) : (
        <div class="grid-wrap">
          <table class="tbl grid">
            <thead>
              <tr>
                <th class="pick">
                  <input type="checkbox" aria-label="Select all loaded documents" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(list.map((r) => r._id)))} />
                </th>
                <th>_id</th>
                {columns.map(sortHead)}
                {sortHead("_creationTime")}
              </tr>
            </thead>
            <tbody>
              {list.map((r) => (
                <tr
                  key={r._id}
                  class={`clickable ${editing !== "new" && editing?._id === r._id ? "selected" : ""}`}
                  aria-label={`Edit ${r._id}`}
                  // Letting go after selecting some text to copy isn't a click on the row.
                  {...rowLink(() => !getSelection()?.toString() && void open(r))}
                >
                  <td class="pick" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" aria-label={`Select ${r._id}`} checked={picked.has(r._id)} onChange={() => togglePick(r._id)} />
                  </td>
                  <td><code class="id">{r._id}</code></td>
                  {columns.map((c) => {
                    const kind = cellKind(fieldValidator(c), r[c]);
                    // A field outside the schema can't be added this way; an unset optional one can.
                    const editable = kind && (r[c] !== undefined || table.inSchema);
                    if (cellEdit?.id === r._id && cellEdit.field === c && kind) {
                      return (
                        <td class="editing" onClick={(e) => e.stopPropagation()}>
                          <CellEditor kind={kind} label={c} value={r[c]} onSave={(v) => saveCell(r, c, v)} onCancel={() => setCellEdit(null)} />
                        </td>
                      );
                    }
                    return (
                      <td class={`${typeof r[c] === "string" ? "" : "mono"} ${editable ? "editable" : ""}`}>
                        {cell(c, r[c])}
                        {editable && (
                          // Out of the tab order: from the keyboard, Enter on the row edits every field.
                          <button class="cell-pencil" tabIndex={-1} aria-label={`Edit ${c}`} title={`Edit ${c}`} onClick={(e) => { e.stopPropagation(); setCellEdit({ id: r._id, field: c }); }}>
                            <Icon name="edit" size={14} />
                          </button>
                        )}
                      </td>
                    );
                  })}
                  <td class="muted nowrap" title={fullTime(r._creationTime)}>{ago(r._creationTime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows !== null && !doc && (list.length > 0 || !done) && (
        <div class="grid-foot">
          <span>
            {find.search
              ? `${list.length.toLocaleString()} found${done ? "" : `, in ${count(searched, "document")} searched so far`}`
              : find.filter
                ? `${list.length.toLocaleString()} ${done ? "matching" : "matching loaded"}`
                : `${list.length.toLocaleString()} of ${count(Math.max(table.count, list.length), "document")}`}
            {every >= 2 && ` · refreshes every ${every} s`}
          </span>
          {!done && <button class="btn small" onClick={() => void refresh.now(() => load(true))}>{find.search ? "Search further" : "Load more"}</button>}
        </div>
      )}

      {editing && <Editor key={editing === "new" ? "new" : editing._id} table={table} doc={editing} onClose={closeEditor} />}
    </section>
  );
}

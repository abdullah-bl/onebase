/** @jsxImportSource preact */
// The schema as a diagram. Your tables come first, then one labelled area per mounted component.
// Inside each area, tables sit in columns by what they point to: a table is drawn left of every
// table whose v.id() fields point to it, so lines run one way. A component's area also has a dashed
// line to each app table it follows through a table hook.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { call, on } from "../api";
import { Empty, errorText, throttle, typeText } from "../ui";

type V = { kind: string; isOptional?: boolean; tableName?: string; element?: V; fields?: Record<string, V>; values?: V; members?: V[]; value?: unknown } | null;
type Table = {
  name: string;
  component: string | null;
  count: number;
  inSchema: boolean;
  validator: V;
  indexes: { name: string; fields: string[] }[];
  searchIndexes: { name: string; searchField: string }[];
  vectorIndexes?: { name: string; vectorField: string; dimensions: number }[];
};
type Mount = { name: string; component: string; follows: { table: string; state: "ready" | "backfilling" | "resetting" }[] };
type Link = { from: string; field: string; to: string };
type Path = { d: string; ends: [string, string]; kind: "ref" | "hook" };
type Group = { id: string; mount: Mount | null; label: string; columns: Table[][] };

/** The tables a validator points to, through objects, arrays, unions, records and optionals. */
function referencedTables(v: V, out = new Set<string>()): Set<string> {
  if (!v) return out;
  if (v.kind === "id" && v.tableName) out.add(v.tableName);
  if (v.element) referencedTables(v.element, out);
  if (v.values) referencedTables(v.values, out);
  for (const f of Object.values(v.fields ?? {})) referencedTables(f, out);
  for (const m of v.members ?? []) referencedTables(m, out);
  return out;
}

/** v.id("x") inside a component means that component's "x" if it has one. */
function resolve(target: string, from: Table, names: Set<string>): string | null {
  if (target === "_storage") return null;
  const scoped = from.component ? `${from.component}.${target}` : target;
  if (names.has(scoped)) return scoped;
  return names.has(target) ? target : null;
}

/** The object a field holds, if it's one (directly, optional, or as array elements): what can be expanded. */
function nestedObject(v: V): { fields: Record<string, V>; array: boolean } | null {
  if (v?.kind === "object") return { fields: v.fields ?? {}, array: false };
  if (v?.kind === "array" && v.element?.kind === "object") return { fields: v.element.fields ?? {}, array: true };
  return null;
}

const key = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
const fieldsOf = (t: Table) => (t.validator?.kind === "object" ? Object.entries(t.validator.fields ?? {}) : []);

/**
 * Columns for one area's tables: a table goes one column right of the furthest table it points
 * to, so every line runs right to left. Cycles are cut where they're found.
 */
function columns(tables: Table[], links: Link[]): Table[][] {
  const names = new Set(tables.map((t) => t.name));
  const out = new Map<string, string[]>();
  for (const l of links) if (l.from !== l.to && names.has(l.from) && names.has(l.to)) out.set(l.from, [...(out.get(l.from) ?? []), l.to]);
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const rankOf = (name: string): number => {
    if (rank.has(name)) return rank.get(name)!;
    if (visiting.has(name)) return 0;
    visiting.add(name);
    let r = 0;
    for (const to of out.get(name) ?? []) r = Math.max(r, rankOf(to) + 1);
    visiting.delete(name);
    rank.set(name, r);
    return r;
  };
  const inbound = new Map<string, number>();
  for (const l of links) if (l.from !== l.to) inbound.set(l.to, (inbound.get(l.to) ?? 0) + 1);
  const cols: Table[][] = [];
  for (const t of [...tables].sort((a, b) => (inbound.get(b.name) ?? 0) - (inbound.get(a.name) ?? 0) || a.name.localeCompare(b.name))) {
    (cols[rankOf(t.name)] ??= []).push(t);
  }
  return cols.filter(Boolean);
}

type Box = { left: number; right: number; top: number; bottom: number };

/** A curve from a point on one box to another box, leaving and entering on the sides that face each other. */
function curve(src: Box, y: number, dst: Box, dy: number): string {
  if (dst.left >= src.right) {
    const mid = (src.right + dst.left) / 2;
    return `M ${src.right} ${y} C ${mid} ${y}, ${mid} ${dy}, ${dst.left} ${dy}`;
  }
  if (dst.right <= src.left) {
    const mid = (src.left + dst.right) / 2;
    return `M ${src.left} ${y} C ${mid} ${y}, ${mid} ${dy}, ${dst.right} ${dy}`;
  }
  // Overlapping horizontally (same column, or a loop to itself): out of the right side and back in.
  const x = Math.max(src.right, dst.right) + 36;
  return `M ${src.right} ${y} C ${x} ${y}, ${x} ${dy}, ${dst.right} ${dy}`;
}

/** A vertical curve from the top of one box to the bottom of another (a component area to the app table it follows). */
function vertical(src: Box, dst: Box): string {
  const x1 = (src.left + src.right) / 2;
  const x2 = (dst.left + dst.right) / 2;
  if (dst.bottom <= src.top) {
    const mid = (src.top + dst.bottom) / 2;
    return `M ${x1} ${src.top} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${dst.bottom}`;
  }
  return curve(src, (src.top + src.bottom) / 2, dst, (dst.top + dst.bottom) / 2);
}

const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25];

export function SchemaView({ go }: { go: (route: string) => void }) {
  const [tables, setTables] = useState<Table[] | null>(null);
  const [mounts, setMounts] = useState<Mount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [showComponents, setShowComponents] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [paths, setPaths] = useState<Path[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const canvas = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const load = () =>
      Promise.all([call<Table[]>("tables"), call<Mount[]>("components")]).then(([t, m]) => {
        setTables(t);
        setMounts(m);
      }, (e) => setError(errorText(e)));
    void load();
    // A deploy changes the schema; commits can add tables outside it and move hooks along.
    const refresh = throttle(() => void load(), 5000);
    const off = on("commit", refresh);
    return () => {
      off();
      refresh.cancel();
    };
  }, []);

  const { groups, links, hookLinks, visible } = useMemo(() => {
    const list = (tables ?? []).filter((t) => t.inSchema || t.count > 0);
    const names = new Set(list.map((t) => t.name));
    const links: Link[] = [];
    for (const t of list) {
      for (const [field, v] of fieldsOf(t)) {
        for (const target of referencedTables(v)) {
          const to = resolve(target, t, names);
          if (to) links.push({ from: t.name, field, to });
        }
      }
    }
    const groups: Group[] = [];
    const app = list.filter((t) => t.component === null);
    if (app.length) groups.push({ id: "app", mount: null, label: "Your tables", columns: columns(app, links) });
    if (showComponents) {
      const byMount = new Map<string, Table[]>();
      for (const t of list) if (t.component !== null) byMount.set(t.component, [...(byMount.get(t.component) ?? []), t]);
      for (const m of mounts) {
        const own = byMount.get(m.name) ?? [];
        byMount.delete(m.name);
        if (own.length || m.follows.length) groups.push({ id: `mount:${m.name}`, mount: m, label: m.name, columns: columns(own, links) });
      }
      // Tables of components that are no longer mounted.
      for (const [name, own] of [...byMount].sort(([a], [b]) => a.localeCompare(b))) {
        groups.push({ id: `mount:${name}`, mount: null, label: name, columns: columns(own, links) });
      }
    }
    const visible = new Set(groups.flatMap((g) => g.columns.flat().map((t) => t.name)));
    const hookLinks = showComponents ? mounts.flatMap((m) => m.follows.filter((f) => visible.has(f.table)).map((f) => ({ mount: m.name, table: f.table }))) : [];
    return { groups, links: links.filter((l) => visible.has(l.from) && visible.has(l.to)), hookLinks, visible };
  }, [tables, mounts, showComponents]);

  // Lines are drawn between the cards' rendered positions, so they follow any layout and zoom.
  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const draw = () => {
      const box = root.getBoundingClientRect();
      const at = (el: Element | null): Box | null => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: (r.left - box.left) / zoom, right: (r.right - box.left) / zoom, top: (r.top - box.top) / zoom, bottom: (r.bottom - box.top) / zoom };
      };
      const next: Path[] = [];
      for (const l of links) {
        const src = at(root.querySelector(`[data-field="${key(l.from)}--${key(l.field)}"]`));
        const head = at(root.querySelector(`[data-table="${key(l.to)}"] .schema-head`));
        if (!src || !head) continue;
        const y = (src.top + src.bottom) / 2;
        const dy = (head.top + head.bottom) / 2;
        // Measure sides against the cards, not the rows, so lines leave from the card's edge.
        const card = at(root.querySelector(`[data-table="${key(l.from)}"]`))!;
        next.push({ d: curve({ ...card, top: src.top, bottom: src.bottom }, y, head, dy), ends: [l.from, l.to], kind: "ref" });
      }
      for (const h of hookLinks) {
        const src = at(root.querySelector(`[data-group="${key(`mount:${h.mount}`)}"] .schema-group-head`));
        const dst = at(root.querySelector(`[data-table="${key(h.table)}"]`));
        if (src && dst) next.push({ d: vertical(src, dst), ends: [`mount:${h.mount}`, h.table], kind: "hook" });
      }
      setPaths(next);
      setSize({ w: root.offsetWidth, h: root.offsetHeight });
    };
    draw();
    const observer = new ResizeObserver(() => draw());
    observer.observe(root);
    return () => observer.disconnect();
  }, [groups, links, hookLinks, zoom, open]);

  /** What hovering highlights: linked tables, and for components, the app tables they follow (and back). */
  const related = useMemo(() => {
    if (!hover) return null;
    const set = new Set([hover]);
    for (const l of links) {
      if (l.from === hover) set.add(l.to);
      if (l.to === hover) set.add(l.from);
    }
    const mountOf = hover.startsWith("mount:") ? hover.slice(6) : tables?.find((t) => t.name === hover)?.component ?? null;
    for (const h of hookLinks) {
      if (h.mount === mountOf) set.add(h.table).add(`mount:${h.mount}`);
      if (h.table === hover) set.add(`mount:${h.mount}`);
    }
    if (mountOf) set.add(`mount:${mountOf}`);
    return set;
  }, [hover, links, hookLinks, tables]);

  const needle = search.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return null;
    const set = new Set<string>();
    for (const t of tables ?? []) {
      if (!visible.has(t.name)) continue;
      if (t.name.toLowerCase().includes(needle) || fieldsOf(t).some(([f]) => f.toLowerCase().includes(needle))) set.add(t.name);
    }
    return set;
  }, [needle, tables, visible]);

  const reveal = () => {
    const first = matches ? [...matches][0] : undefined;
    const el = first ? canvas.current?.querySelector(`[data-table="${key(first)}"]`) : null;
    el?.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
  };

  const fit = () => {
    const el = scroller.current;
    if (!el || !size.w || !size.h) return;
    setZoom(Math.max(0.4, Math.min(1, (el.clientWidth - 2) / size.w, (el.clientHeight - 2) / size.h)));
  };

  const dimmed = (name: string) => (related !== null && !related.has(name)) || (matches !== null && !name.startsWith("mount:") && !matches.has(name));
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const renderGroup = (g: Group) => (
    <section
      class={`schema-group ${g.mount || g.id === "app" ? "" : "unmounted"} ${g.id !== "app" && dimmed(g.id) ? "dim" : ""}`}
      data-group={key(g.id)}
    >
      <header class="schema-group-head" onMouseEnter={() => g.id !== "app" && setHover(g.id)} onMouseLeave={() => setHover(null)} onFocusCapture={() => g.id !== "app" && setHover(g.id)} onBlurCapture={() => setHover(null)}>
        {g.mount ? (
          <a class="schema-group-name" href={`#/components/${encodeURIComponent(g.mount.name)}`} title={`Open the ${g.mount.name} component`}>{g.label}</a>
        ) : (
          <strong>{g.label}</strong>
        )}
        {g.mount && <span class="badge">{g.mount.component}</span>}
        {g.id !== "app" && !g.mount && <span class="schema-note-inline">no longer mounted</span>}
        {g.mount?.follows.map((f) => (
          <span class="schema-follows" title={`Gets every change to ${f.table} through a table hook`}>
            follows <code>{f.table}</code>
            {f.state !== "ready" && <em> · {f.state === "resetting" ? "resetting" : "catching up"}</em>}
          </span>
        ))}
      </header>
      {g.columns.length > 0 ? (
        <div class="schema-columns">
          {g.columns.map((col) => (
            <div class="schema-column">
              {col.map((t) => (
                <TableCard
                  table={t}
                  links={links}
                  dim={dimmed(t.name)}
                  needle={needle}
                  open={open}
                  onToggle={toggle}
                  onHover={setHover}
                  onOpen={() => go(`data/${encodeURIComponent(t.name)}`)}
                />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p class="muted schema-group-empty">No tables of its own.</p>
      )}
    </section>
  );

  const hasComponents = mounts.length > 0 || (tables ?? []).some((t) => t.component !== null);

  return (
    <div class="page wide fit">
      <header class="page-head">
        <div>
          <h1>Schema</h1>
          <p class="muted">
            Tables from <code>schema.ts</code> and each mounted component. Arrows run from a <code>v.id()</code> field to its table; dashed lines show the app tables a component follows. Point at a table to follow its links; open its name to browse it.
          </p>
        </div>
        <div class="toolbar">
          <input
            class="search"
            aria-label="Find a table or field"
            placeholder="Find a table or field"
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => e.key === "Enter" && reveal()}
          />
          {hasComponents && (
            <label class="check">
              <input type="checkbox" checked={showComponents} onChange={(e) => setShowComponents((e.target as HTMLInputElement).checked)} /> Components
            </label>
          )}
          <div class="schema-zoom" role="group" aria-label="Zoom">
            <button class="btn small" onClick={() => setZoom(ZOOMS.filter((z) => z < zoom - 0.01).at(-1) ?? zoom)} disabled={zoom <= ZOOMS[0]!} aria-label="Zoom out">−</button>
            <button class="btn small" onClick={() => setZoom(1)} title="Actual size">{Math.round(zoom * 100)}%</button>
            <button class="btn small" onClick={() => setZoom(ZOOMS.find((z) => z > zoom + 0.01) ?? zoom)} disabled={zoom >= ZOOMS.at(-1)!} aria-label="Zoom in">+</button>
            <button class="btn small" onClick={fit}>Fit</button>
          </div>
        </div>
      </header>
      {error && <p class="error-box">{error}</p>}
      {tables === null && !error ? (
        <div class="skeleton" style="height:320px" />
      ) : groups.length === 0 ? (
        <Empty title="No schema yet">Define tables in schema.ts with defineSchema().</Empty>
      ) : (
        <div class="schema-scroll" ref={scroller}>
          <div class="schema-sizer" style={{ width: `${size.w * zoom}px`, height: `${size.h * zoom}px` }}>
            <div class="schema-canvas" ref={canvas} style={{ transform: zoom === 1 ? undefined : `scale(${zoom})` }}>
              <svg class="schema-lines" width={size.w} height={size.h} aria-hidden="true">
                <defs>
                  <marker id="schema-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 0 L8 4 L0 8 z" fill="context-stroke" />
                  </marker>
                </defs>
                {paths.map((p) => {
                  const active = hover !== null && related !== null && p.ends.every((e) => related.has(e)) && (p.kind === "hook" || p.ends.includes(hover));
                  const cls = active ? "active" : hover || (matches && !p.ends.some((e) => matches.has(e))) ? "dim" : "";
                  return <path d={p.d} class={`schema-line ${p.kind} ${cls}`} marker-end="url(#schema-arrow)" />;
                })}
              </svg>
              {groups.filter((g) => g.id === "app").map(renderGroup)}
              {groups.some((g) => g.id !== "app") && <div class="schema-mounts">{groups.filter((g) => g.id !== "app").map(renderGroup)}</div>}
            </div>
          </div>
        </div>
      )}
      {(links.length > 0 || hookLinks.length > 0) && (
        <p class="muted schema-legend">
          {links.length} link{links.length === 1 ? "" : "s"}
          {hookLinks.length > 0 && ` · ${hookLinks.length} table hook${hookLinks.length === 1 ? "" : "s"}`}
          {matches && ` · ${matches.size} match${matches.size === 1 ? "" : "es"}`}
        </p>
      )}
    </div>
  );
}

function TableCard(props: {
  table: Table;
  links: Link[];
  dim: boolean;
  needle: string;
  open: Set<string>;
  onToggle: (id: string) => void;
  onHover: (name: string | null) => void;
  onOpen: () => void;
}) {
  const { table: t, links, dim, needle, open, onToggle, onHover, onOpen } = props;
  const refsOf = (field: string) => links.filter((l) => l.from === t.name && l.field === field).map((l) => l.to);
  const shortName = t.component ? t.name.slice(t.component.length + 1) : t.name;
  const indexes = t.indexes.filter((i) => i.name !== "by_creation_time");
  return (
    <section
      class={`schema-table ${t.inSchema ? "" : "orphan"} ${dim ? "dim" : ""}`}
      data-table={key(t.name)}
      onMouseEnter={() => onHover(t.name)}
      onMouseLeave={() => onHover(null)}
      onFocusCapture={() => onHover(t.name)}
      onBlurCapture={() => onHover(null)}
    >
      <header class="schema-head">
        <button class="schema-name" onClick={onOpen} title={`Browse ${t.name}`}>{shortName}</button>
        <span class={`muted ${t.count === 0 ? "schema-empty" : ""}`} title={`${t.count.toLocaleString()} documents`}>{t.count.toLocaleString()}</span>
      </header>
      {!t.inSchema && <p class="schema-note">Not in the schema</p>}
      <ul class="schema-fields">
        <li class="schema-field system"><span>_id</span><code>Id&lt;"{shortName}"&gt;</code></li>
        {fieldsOf(t).map(([name, v]) => (
          <Field
            id={`${t.name}.${name}`}
            name={name}
            v={v}
            depth={0}
            anchor={`${key(t.name)}--${key(name)}`}
            linked={refsOf(name).length > 0}
            needle={needle}
            open={open}
            onToggle={onToggle}
          />
        ))}
        {t.validator && t.validator.kind !== "object" && (
          <li class="schema-field"><span>document</span><code>{typeText(t.validator)}</code></li>
        )}
        <li class="schema-field system"><span>_creationTime</span><code>number</code></li>
      </ul>
      {(indexes.length > 0 || t.searchIndexes.length > 0 || (t.vectorIndexes?.length ?? 0) > 0) && (
        <ul class="schema-indexes">
          {indexes.map((i) => (
            <li title="index"><span class="schema-kind">idx</span><code>{i.name}</code><span class="muted">{i.fields.join(", ")}</span></li>
          ))}
          {t.searchIndexes.map((i) => (
            <li title="search index"><span class="schema-kind">search</span><code>{i.name}</code><span class="muted">{i.searchField}</span></li>
          ))}
          {(t.vectorIndexes ?? []).map((i) => (
            <li title="vector index"><span class="schema-kind">vector</span><code>{i.name}</code><span class="muted">{i.vectorField} · {i.dimensions}d</span></li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One field, with its nested fields when it holds an object (click to expand). */
function Field(props: { id: string; name: string; v: V; depth: number; anchor?: string; linked?: boolean; needle: string; open: Set<string>; onToggle: (id: string) => void }) {
  const { id, name, v, depth, anchor, linked, needle, open, onToggle } = props;
  const nested = nestedObject(v);
  const expanded = nested !== null && open.has(id);
  const storage = referencedTables(v).has("_storage");
  const type = nested ? `{ ${Object.keys(nested.fields).length} field${Object.keys(nested.fields).length === 1 ? "" : "s"} }${nested.array ? "[]" : ""}` : typeText(v);
  const hit = needle !== "" && name.toLowerCase().includes(needle);
  const content = (
    <>
      <span>
        {nested && <i class={`schema-caret ${expanded ? "open" : ""}`} aria-hidden="true" />}
        {name}
        {v?.isOptional && <em title="optional">?</em>}
      </span>
      <code>{type}</code>
    </>
  );
  return (
    <>
      <li
        class={`schema-field ${linked ? "ref" : ""} ${storage ? "storage" : ""} ${hit ? "hit" : ""} ${nested ? "nested" : ""}`}
        data-field={anchor}
        style={depth ? { paddingLeft: `${12 + depth * 14}px` } : undefined}
        title={nested ? typeText(v) : storage ? "A file in storage" : undefined}
      >
        {nested ? <button aria-expanded={expanded} onClick={() => onToggle(id)}>{content}</button> : content}
      </li>
      {expanded &&
        Object.entries(nested!.fields).map(([n, fv]) => (
          <Field id={`${id}.${n}`} name={n} v={fv} depth={depth + 1} needle={needle} open={open} onToggle={onToggle} />
        ))}
    </>
  );
}

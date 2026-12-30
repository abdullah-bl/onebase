/** @jsxImportSource preact */
// The schema as a diagram you can move around in. Your tables come first, then one labelled frame
// per mounted component. Tables sit in columns by what they point to: a table is drawn left of
// every table whose v.id() fields point to it, so lines run one way. A component's frame also has a
// dashed line to each app table it follows through a table hook. Drag to pan, ⌘/Ctrl+scroll or
// pinch to zoom, drag a table's header to move it. Positions and lines come from schema-layout.ts.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { call, on } from "../api";
import { Empty, errorText, shortcut, throttle, typeText, useLatest } from "../ui";
import { CARD_W, frameOf, hookRoute, layout, route, union, type Box, type Pt, type Size } from "./schema-layout";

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
type Link = { from: string; field: string; to: string; optional: boolean };
type Line = { d: string; ends: [string, string]; kind: "ref" | "hook"; optional: boolean; active: boolean };
type Group = { id: string; mount: Mount | null; label: string; tables: Table[] };
/** A card's rendered size: its height, its header's, and the middle of each field's row. */
type Measure = { h: number; head: number; rows: Record<string, number> };
type Measures = { cards: Record<string, Measure>; heads: Record<string, Size> };
type View = { x: number; y: number; k: number };
type Gesture =
  | { kind: "pan"; sx: number; sy: number; vx: number; vy: number; moved: boolean; node: string | null }
  | { kind: "card"; name: string; sx: number; sy: number; ox: number; oy: number; moved: boolean };

const MIN_K = 0.1;
const MAX_K = 2;
const POSITIONS = "ob-schema-positions";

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

const NOTHING_FOUND = { needle: "", matches: null as Set<string> | null };
const number = new Intl.NumberFormat(); // toLocaleString() makes one for every call
const clamp = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k));
const fieldsOf = (t: Table) => (t.validator?.kind === "object" ? Object.entries(t.validator.fields ?? {}) : []);

/** Every field name in a validator, however deep: what a search can mark, some of it only once expanded. */
function fieldNames(v: V, out = new Set<string>()): Set<string> {
  for (const [name, f] of Object.entries(nestedObject(v)?.fields ?? {})) fieldNames(f, out.add(name));
  return out;
}

/** A first guess at a card's size, used until it has been rendered and measured. */
function estimate(t: Table): Measure {
  const indexes = t.indexes.length - 1 + t.searchIndexes.length + (t.vectorIndexes?.length ?? 0);
  return { h: 46 + (fieldsOf(t).length + 2) * 25 + (indexes > 0 ? 9 + indexes * 24 : 0), head: 38, rows: {} };
}

/** Where tables were dragged to, kept in this browser. */
function loadMoved(): Record<string, Pt> {
  try {
    const saved = JSON.parse(localStorage.getItem(POSITIONS) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function saveMoved(moved: Record<string, Pt>) {
  try {
    if (Object.keys(moved).length) localStorage.setItem(POSITIONS, JSON.stringify(moved));
    else localStorage.removeItem(POSITIONS);
  } catch {}
}

export function SchemaView({ focus: initial, go }: { focus?: string; go: (route: string) => void }) {
  const [tables, setTables] = useState<Table[] | null>(null);
  const [mounts, setMounts] = useState<Mount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [tabbed, setTabbed] = useState<string | null>(null); // where keyboard focus is
  const [pinned, setPinned] = useState<string | null>(initial ?? null);
  const [search, setSearch] = useState("");
  const [showComponents, setShowComponents] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [measures, setMeasures] = useState<Measures>({ cards: {}, heads: {} });
  const [moved, setMoved] = useState<Record<string, Pt>>(loadMoved);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [smooth, setSmooth] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  const [vp, setVp] = useState<Size>({ w: 0, h: 0 });
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Pt>());
  const pinch = useRef<{ d: number; k: number } | null>(null);
  const fitted = useRef(false);
  const target = useRef(initial);
  const movedNow = useRef(moved);
  const smoothing = useRef<ReturnType<typeof setTimeout>>();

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
      clearTimeout(smoothing.current);
    };
  }, []);

  // ---------- what's drawn ----------

  const { groups, byName, links, linksOf, hookLinks } = useMemo(() => {
    const list = (tables ?? []).filter((t) => t.inSchema || t.count > 0);
    const names = new Set(list.map((t) => t.name));
    const links: Link[] = [];
    for (const t of list) {
      for (const [field, v] of fieldsOf(t)) {
        for (const target of referencedTables(v)) {
          const to = resolve(target, t, names);
          if (to) links.push({ from: t.name, field, to, optional: !!v?.isOptional });
        }
      }
    }
    const groups: Group[] = [];
    const app = list.filter((t) => t.component === null);
    if (app.length) groups.push({ id: "app", mount: null, label: "Your tables", tables: app });
    if (showComponents) {
      const byMount = new Map<string, Table[]>();
      for (const t of list) if (t.component !== null) byMount.set(t.component, [...(byMount.get(t.component) ?? []), t]);
      for (const m of mounts) {
        const own = byMount.get(m.name) ?? [];
        byMount.delete(m.name);
        if (own.length || m.follows.length) groups.push({ id: `mount:${m.name}`, mount: m, label: m.name, tables: own });
      }
      // Tables of components that are no longer mounted.
      for (const [name, own] of [...byMount].sort(([a], [b]) => a.localeCompare(b))) {
        groups.push({ id: `mount:${name}`, mount: null, label: name, tables: own });
      }
    }
    const byName = new Map(groups.flatMap((g) => g.tables.map((t) => [t.name, t] as const)));
    const hookLinks = showComponents ? mounts.flatMap((m) => m.follows.filter((f) => byName.has(f.table)).map((f) => ({ mount: `mount:${m.name}`, table: f.table }))) : [];
    const drawnLinks = links.filter((l) => byName.has(l.from) && byName.has(l.to));
    const linksOf = new Map<string, Link[]>([...byName.keys()].map((n) => [n, []]));
    for (const l of drawnLinks) linksOf.get(l.from)!.push(l);
    return { groups, byName, links: drawnLinks, linksOf, hookLinks };
  }, [tables, mounts, showComponents]);
  const drawn = groups.length > 0;

  // Measure the rendered cards, so the layout and the lines use real heights and row positions.
  useLayoutEffect(() => {
    const root = world.current;
    if (!root) return;
    const read = () => {
      const next: Measures = { cards: {}, heads: {} };
      for (const el of root.querySelectorAll<HTMLElement>("[data-table]")) {
        const rows: Record<string, number> = {};
        for (const li of el.querySelectorAll<HTMLElement>("[data-row]")) rows[li.dataset.row!] = li.offsetTop + li.offsetHeight / 2;
        next.cards[el.dataset.table!] = { h: el.offsetHeight, head: el.querySelector<HTMLElement>(".schema-head")!.offsetHeight, rows };
      }
      for (const el of root.querySelectorAll<HTMLElement>("[data-head]")) next.heads[el.dataset.head!] = { w: el.offsetWidth, h: el.offsetHeight };
      setMeasures((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    read();
    let current = true;
    void document.fonts?.ready.then(() => current && read());
    return () => {
      current = false;
    };
  }, [groups, open]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const read = () => setVp({ w: el.clientWidth, h: el.clientHeight });
    read(); // now, so the first thing painted is already fitted
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawn]);

  const measure = (n: string) => measures.cards[n] ?? estimate(byName.get(n)!);
  const { boxes, frames, bounds } = useMemo(() => {
    const head = (id: string) => measures.heads[id] ?? { w: 160, h: 32 };
    const auto = layout(groups.map((g) => ({ id: g.id, tables: g.tables.map((t) => t.name) })), links, (n) => measure(n).h, head);
    const boxes = new Map<string, Box>();
    for (const [n, at] of auto.pos) {
      const to = moved[n];
      const p = to && Number.isFinite(to.x) && Number.isFinite(to.y) ? to : at;
      boxes.set(n, { x: p.x, y: p.y, w: CARD_W, h: measure(n).h });
    }
    const frames = new Map(groups.map((g) => [g.id, frameOf(g.id, g.tables.map((t) => boxes.get(t.name)!), head(g.id), auto.origins.get(g.id)!)]));
    return { boxes, frames, bounds: union([...frames.values()]) };
  }, [groups, links, measures, moved]);

  // ---------- what's highlighted ----------

  const known = (id: string | null) => (id !== null && (boxes.has(id) || frames.has(id)) ? id : null);
  const focus = known(hover) ?? known(tabbed) ?? known(pinned);
  /** What the focused table or component is linked to: tables, and components by the app tables they follow (and back). */
  const related = useMemo(() => {
    if (!focus) return null;
    const set = new Set([focus]);
    for (const l of links) {
      if (l.from === focus) set.add(l.to);
      if (l.to === focus) set.add(l.from);
    }
    const component = byName.get(focus)?.component;
    const mount = component ? `mount:${component}` : focus;
    if (component) set.add(mount);
    for (const h of hookLinks) {
      if (h.mount === mount) set.add(h.table);
      if (h.table === focus) set.add(h.mount);
    }
    return set;
  }, [focus, links, hookLinks, byName]);

  const needle = search.trim().toLowerCase();
  const found = useMemo(() => {
    if (!needle) return NOTHING_FOUND;
    return { needle, matches: new Set([...byName.values()].filter((t) => t.name.toLowerCase().includes(needle) || fieldsOf(t).some(([f]) => f.toLowerCase().includes(needle))).map((t) => t.name)) };
  }, [needle, byName]);
  // Marking what was found can take long in a large schema, so the key you typed is painted first. If the last
  // marks took long to draw, the next ones also wait that long for another key, so they don't hold up your typing.
  const [marked, setMarked] = useState(found);
  const took = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (found === marked) return;
    let timer: ReturnType<typeof setTimeout>;
    const mark = () => {
      const start = performance.now();
      setMarked(found);
      requestAnimationFrame(() => requestAnimationFrame(() => (took.current = performance.now() - start)));
    };
    const cost = took.current ?? 2 * byName.size; // a guess until the first ones are drawn
    const frame = requestAnimationFrame(() => (timer = setTimeout(mark, cost > 50 ? Math.min(cost, 300) : 0)));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [found]);

  // A focused table's links win over the search, so what a found table is linked to stays readable.
  const dimmed = (id: string) => (related ? !related.has(id) : marked.matches !== null && boxes.has(id) && !marked.matches.has(id));

  const lines = useMemo(() => {
    const out: Line[] = [];
    for (const l of links) {
      const y = measure(l.from).rows[l.field];
      if (y === undefined) continue;
      const s = boxes.get(l.from)!;
      const t = boxes.get(l.to)!;
      out.push({ d: route(s, s.y + y, t, t.y + measure(l.to).head / 2), ends: [l.from, l.to], kind: "ref", optional: l.optional, active: l.from === focus || l.to === focus });
    }
    for (const h of hookLinks) {
      const active = related !== null && related.has(h.mount) && related.has(h.table);
      out.push({ d: hookRoute(frames.get(h.mount)!, boxes.get(h.table)!), ends: [h.mount, h.table], kind: "hook", optional: false, active });
    }
    return out.sort((a, b) => Number(a.active) - Number(b.active)); // active lines on top
  }, [links, hookLinks, boxes, frames, measures, focus, related]);

  // ---------- view ----------

  const animate = (next: View) => {
    setSmooth(true);
    setView(next);
    clearTimeout(smoothing.current);
    smoothing.current = setTimeout(() => setSmooth(false), 320);
  };
  const show = (next: View, animated: boolean) => (animated ? animate(next) : setView(next));
  const fit = (animated = true) => {
    const pad = 28;
    const k = clamp(Math.min((vp.w - 2 * pad) / bounds.w, (vp.h - 2 * pad) / bounds.h, 1));
    show({ k, x: Math.max(pad, (vp.w - bounds.w * k) / 2) - bounds.x * k, y: pad - bounds.y * k }, animated);
  };
  const centerOn = (name: string, animated = true) => {
    const b = boxes.get(name);
    if (!b) return;
    const k = view.k < 0.8 ? 1 : view.k;
    show({ k, x: vp.w / 2 - (b.x + b.w / 2) * k, y: b.h * k < vp.h - 80 ? vp.h / 2 - (b.y + b.h / 2) * k : 40 - b.y * k }, animated);
  };
  /** Zooms to `to`, keeping the point (px, py) of the viewport where it is. */
  const zoomed = (v: View, px: number, py: number, to: number): View => {
    const k = clamp(to);
    return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
  };
  const zoomTo = (k: number) => animate(zoomed(view, vp.w / 2, vp.h / 2, k));

  // The first time there's something to show: fit it all, or go to the table in the route.
  useLayoutEffect(() => {
    if (fitted.current || !vp.w || !Object.keys(measures.heads).length) return;
    fitted.current = true;
    if (target.current && boxes.has(target.current)) centerOn(target.current, false);
    else fit(false);
    target.current = undefined;
  }, [vp, measures, boxes]);

  const latest = useLatest(view);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    // Scroll pans; ⌘/Ctrl+scroll (and a trackpad pinch, which arrives as Ctrl+wheel) zooms.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
      if (e.ctrlKey || e.metaKey) {
        const d = Math.max(-60, Math.min(60, e.deltaY * unit));
        setView((v) => zoomed(v, e.clientX - r.left, e.clientY - r.top, v.k * Math.pow(2, -d / 100)));
      } else {
        const sideways = e.shiftKey && !e.deltaX;
        const dx = (sideways ? e.deltaY : e.deltaX) * unit;
        const dy = (sideways ? 0 : e.deltaY) * unit;
        setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
      }
    };
    // Safari's trackpad pinch.
    let start = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      start = latest.current.k;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      const r = el.getBoundingClientRect();
      setView((v) => zoomed(v, g.clientX - r.left, g.clientY - r.top, start * g.scale));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, [drawn]);

  // ---------- pointer: pan, pinch, drag a table, click to keep its links highlighted ----------

  const onPointerDown = (e: PointerEvent) => {
    const el = e.target as HTMLElement;
    if (e.button !== 0 || el.closest("button, a, .schema-mini")) return;
    viewport.current!.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)), k: view.k };
      gesture.current = null;
      return;
    }
    const card = el.closest<HTMLElement>("[data-table]")?.dataset.table;
    if (card && el.closest(".schema-head")) {
      const at = boxes.get(card)!;
      gesture.current = { kind: "card", name: card, sx: e.clientX, sy: e.clientY, ox: at.x, oy: at.y, moved: false };
    } else {
      const head = el.closest<HTMLElement>("[data-head]")?.dataset.head;
      gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false, node: card ?? (head === "app" ? null : head) ?? null };
    }
    setGrabbing(true);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = pinch.current;
    if (p && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const r = viewport.current!.getBoundingClientRect();
      const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      setView((v) => zoomed(v, (a!.x + b!.x) / 2 - r.left, (a!.y + b!.y) / 2 - r.top, (p.k * d) / p.d));
      return;
    }
    const g = gesture.current;
    if (!g) return;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    if (!g.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    g.moved = true;
    if (g.kind === "pan") setView((v) => ({ ...v, x: g.vx + dx, y: g.vy + dy }));
    else {
      movedNow.current = { ...movedNow.current, [g.name]: { x: Math.round(g.ox + dx / view.k), y: Math.round(g.oy + dy / view.k) } };
      setMoved(movedNow.current);
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const g = gesture.current;
    gesture.current = null;
    setGrabbing(false);
    if (!g) return;
    if (g.moved) {
      if (g.kind === "card") saveMoved(movedNow.current);
      return;
    }
    const node = g.kind === "card" ? g.name : g.node;
    setPinned((p) => (p === node ? null : node));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    const pan = (dx: number, dy: number) => animate({ ...view, x: view.x + dx, y: view.y + dy });
    const keys: Record<string, () => void> = {
      "+": () => zoomTo(view.k * 1.25),
      "=": () => zoomTo(view.k * 1.25),
      "-": () => zoomTo(view.k / 1.25),
      "0": () => zoomTo(1),
      f: () => fit(),
      Escape: () => (setPinned(null), setSearch("")),
      ArrowLeft: () => pan(80, 0),
      ArrowRight: () => pan(-80, 0),
      ArrowUp: () => pan(0, 80),
      ArrowDown: () => pan(0, -80),
    };
    const run = keys[e.key];
    if (!run) return;
    e.preventDefault();
    run();
  };

  /** Tabbing to a table or a component highlights it, and pans to it if it's outside the view. */
  const onNodeFocus = (id: string, el: HTMLElement) => {
    if (!el.matches(":focus-visible")) return;
    setTabbed(id);
    // Work in the diagram's own coordinates, which hold while an earlier pan is still moving.
    const origin = world.current!.getBoundingClientRect();
    const k = new DOMMatrix(getComputedStyle(world.current!).transform).a;
    const v = latest.current;
    const m = 24;
    const inView = (r: DOMRect) => ({ x: ((r.left - origin.left) / k) * v.k + v.x, y: ((r.top - origin.top) / k) * v.k + v.y, w: (r.width / k) * v.k, h: (r.height / k) * v.k });
    const card = inView((el.closest("[data-table], [data-head]") ?? el).getBoundingClientRect());
    const b = card.w <= vp.w - 2 * m && card.h <= vp.h - 2 * m ? card : inView(el.getBoundingClientRect());
    const shift = (at: number, size: number, room: number) => (at < m ? m - at : at + size > room - m ? room - m - at - size : 0);
    const dx = shift(b.x, b.w, vp.w);
    const dy = shift(b.y, b.h, vp.h);
    if (dx || dy) animate({ ...v, x: v.x + dx, y: v.y + dy });
  };

  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") setSearch("");
    if (e.key !== "Enter" || !found.matches?.size) return;
    // Tables with a matching name before ones with a matching field, the closest name first.
    const byField = (n: string) => Number(!n.toLowerCase().includes(needle));
    const first = [...found.matches].sort((a, b) => byField(a) - byField(b) || a.length - b.length || a.localeCompare(b))[0]!;
    setPinned(first);
    centerOn(first);
  };

  const resetLayout = () => {
    movedNow.current = {};
    setMoved({});
    saveMoved({});
    fitted.current = false; // fit again once the automatic layout is back
  };

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // ---------- drawing ----------

  // Nothing in here depends on the view, so panning and zooming don't draw the cards again.
  const content = useMemo(() => {
    const over = (id: string | null) => !gesture.current && setHover(id);
    return (
      <>
        {groups.map((g) => {
          const f = frames.get(g.id)!;
          const hovers = g.id !== "app";
          return (
            <div
              key={g.id}
              class={`schema-group ${g.id === "app" ? "app" : g.mount ? "" : "unmounted"} ${hovers && dimmed(g.id) ? "dim" : ""} ${g.id === focus ? "focus" : ""}`}
              style={{ left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` }}
            >
              <header
                class="schema-group-head"
                data-head={g.id}
                onMouseEnter={() => hovers && over(g.id)}
                onMouseLeave={() => over(null)}
                onFocusCapture={(e) => onNodeFocus(g.id, e.target as HTMLElement)}
                onBlurCapture={() => setTabbed(null)}
              >
                {g.mount ? (
                  <a class="schema-group-name" href={`#/components/${encodeURIComponent(g.mount.name)}`} title={`Open the ${g.mount.name} component`}>{g.label}</a>
                ) : (
                  <strong>{g.label}</strong>
                )}
                {g.mount && <span class="badge">{g.mount.component}</span>}
                {hovers && !g.mount && <span class="schema-note-inline">no longer mounted</span>}
                {g.mount?.follows.map((f) => (
                  <span class="schema-follows" title={`Gets every change to ${f.table} through a table hook`}>
                    follows <code>{f.table}</code>
                    {f.state !== "ready" && <em> · {f.state === "resetting" ? "resetting" : "catching up"}</em>}
                  </span>
                ))}
              </header>
              {g.tables.length === 0 && <p class="muted schema-group-empty">No tables of its own.</p>}
            </div>
          );
        })}
        <svg class="schema-lines" aria-hidden="true">
          <defs>
            <marker id="schema-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0 0 L8 4 L0 8 z" fill="context-stroke" />
            </marker>
          </defs>
          {lines.map((l) => (
            <path
              d={l.d}
              class={`schema-line ${l.kind} ${l.optional ? "optional" : ""} ${l.active ? "active" : related || (marked.matches && !l.ends.some((e) => marked.matches!.has(e))) ? "dim" : ""}`}
              marker-end="url(#schema-arrow)"
            />
          ))}
        </svg>
        {groups.flatMap((g) =>
          g.tables.map((t) => (
            <TableCard
              key={t.name}
              table={t}
              at={boxes.get(t.name)!}
              links={linksOf.get(t.name)!}
              focus={focus}
              dim={dimmed(t.name)}
              needle={marked.needle}
              open={open}
              onToggle={toggle}
              onHover={over}
              onFocus={onNodeFocus}
              onBlur={() => setTabbed(null)}
              onOpen={() => go(`data/${encodeURIComponent(t.name)}`)}
            />
          )),
        )}
      </>
    );
  }, [groups, boxes, frames, lines, linksOf, focus, related, marked, open, vp]);

  // The dot grid moves and scales with the canvas, but never gets denser than every 9px on screen.
  let grid = 18 * view.k;
  while (grid < 9) grid *= 2;
  const left = bounds.x * view.k + view.x;
  const top = bounds.y * view.k + view.y;
  const allVisible = left >= 0 && top >= 0 && left + bounds.w * view.k <= vp.w && top + bounds.h * view.k <= vp.h;
  const hasComponents = mounts.length > 0 || (tables ?? []).some((t) => t.component !== null);

  return (
    <div class="page wide fit">
      <header class="page-head">
        <div>
          <h1>Schema</h1>
          <p class="muted">
            Tables from <code>schema.ts</code> and each mounted component. Arrows run from a <code>v.id()</code> field to its table; dashed lines show the app tables a component follows. Click a table to keep its links highlighted, or its name to browse it. Drag to pan, {shortcut(" scroll")} or pinch to zoom, and drag a table by its header to move it.
          </p>
        </div>
        <div class="toolbar">
          <input
            class="search"
            aria-label="Find a table or field"
            placeholder="Find a table or field"
            value={search}
            onInput={(e) => {
              setSearch((e.target as HTMLInputElement).value);
              setPinned(null);
            }}
            onKeyDown={onSearchKey}
          />
          {hasComponents && (
            <label class="check">
              <input type="checkbox" checked={showComponents} onChange={(e) => setShowComponents((e.target as HTMLInputElement).checked)} /> Components
            </label>
          )}
          {drawn && (
            <div class="schema-zoom" role="group" aria-label="Zoom">
              <button class="btn small" onClick={() => zoomTo(view.k / 1.25)} disabled={view.k <= MIN_K} aria-label="Zoom out" title="Zoom out (−)">−</button>
              <button class="btn small schema-pct" onClick={() => zoomTo(1)} title="Actual size (0)">{Math.round(view.k * 100)}%</button>
              <button class="btn small" onClick={() => zoomTo(view.k * 1.25)} disabled={view.k >= MAX_K} aria-label="Zoom in" title="Zoom in (+)">+</button>
              <button class="btn small" onClick={() => fit()} title="Fit everything (F)">Fit</button>
              <button class="btn small" onClick={resetLayout} disabled={!Object.keys(moved).some((n) => byName.has(n))} title="Put moved tables back where the automatic layout puts them">Reset layout</button>
            </div>
          )}
        </div>
      </header>
      {error && <p class="error-box">{error}</p>}
      {tables === null && !error ? (
        <div class="skeleton" style="height:320px" />
      ) : !drawn ? (
        <Empty title="No schema yet">Define tables in schema.ts with defineSchema().</Empty>
      ) : (
        <div
          ref={viewport}
          class={`schema-viewport ${grabbing ? "grabbing" : ""}`}
          style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
          tabIndex={0}
          role="group"
          aria-label="Schema diagram. Arrow keys pan, plus and minus zoom, F fits everything, 0 is actual size."
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={onKeyDown}
          onScroll={(e) => (e.currentTarget as HTMLElement).scrollTo(0, 0)} // the view pans; focusing a card mustn't scroll it too
        >
          <div ref={world} class={`schema-world ${smooth ? "smooth" : ""}`} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
            {content}
          </div>
          {!allVisible && vp.w > 0 && (
            <Minimap
              bounds={bounds}
              boxes={boxes}
              frames={[...frames].filter(([id]) => id !== "app").map(([, f]) => f)}
              focus={focus}
              matches={marked.matches}
              view={view}
              vp={vp}
              onMove={(x, y) => setView((v) => ({ ...v, x: vp.w / 2 - x * v.k, y: vp.h / 2 - y * v.k }))}
            />
          )}
        </div>
      )}
      {(links.length > 0 || hookLinks.length > 0) && (
        <p class="muted schema-legend">
          {links.length} link{links.length === 1 ? "" : "s"}
          {links.some((l) => l.optional) && " (dotted: optional)"}
          {hookLinks.length > 0 && ` · ${hookLinks.length} table hook${hookLinks.length === 1 ? "" : "s"}`}
          {marked.matches && ` · ${marked.matches.size} match${marked.matches.size === 1 ? "" : "es"}`}
        </p>
      )}
    </div>
  );
}

/** Everything at a glance, with the part that's in view outlined. Click or drag to go somewhere. */
function Minimap(props: {
  bounds: Box;
  boxes: Map<string, Box>;
  frames: Box[];
  focus: string | null;
  matches: Set<string> | null;
  view: View;
  vp: Size;
  onMove: (x: number, y: number) => void;
}) {
  const { bounds: b, boxes, frames, focus, matches, view, vp, onMove } = props;
  const margin = 40;
  const all = { x: b.x - margin, y: b.y - margin, w: b.w + 2 * margin, h: b.h + 2 * margin };
  const s = Math.min(180 / all.w, 120 / all.h);
  const move = (e: PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    onMove(all.x + (e.clientX - r.left) / s, all.y + (e.clientY - r.top) / s);
  };
  return (
    <div class="schema-mini" aria-hidden="true">
      <svg
        width={all.w * s}
        height={all.h * s}
        viewBox={`${all.x} ${all.y} ${all.w} ${all.h}`}
        onPointerDown={(e) => {
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
          move(e);
        }}
        onPointerMove={(e) => (e.currentTarget as Element).hasPointerCapture(e.pointerId) && move(e)}
      >
        {frames.map((f) => <rect class="mini-frame" x={f.x} y={f.y} width={f.w} height={f.h} rx={12} />)}
        {[...boxes].map(([name, c]) => (
          <rect class={`mini-card ${name === focus ? "on" : matches?.has(name) ? "match" : ""}`} x={c.x} y={c.y} width={c.w} height={c.h} rx={8} />
        ))}
        <rect class="mini-view" x={-view.x / view.k} y={-view.y / view.k} width={vp.w / view.k} height={vp.h / view.k} />
      </svg>
    </div>
  );
}

function TableCard(props: {
  table: Table;
  at: Box;
  links: Link[];
  focus: string | null;
  dim: boolean;
  needle: string;
  open: Set<string>;
  onToggle: (id: string) => void;
  onHover: (name: string | null) => void;
  onFocus: (name: string, el: HTMLElement) => void;
  onBlur: () => void;
  onOpen: () => void;
}) {
  const { table: t, at, links, focus, dim, needle, open, onToggle, onHover, onFocus, onBlur, onOpen } = props;
  const names = useMemo(() => [...fieldNames(t.validator)], [t]);
  const found = needle ? JSON.stringify(names.filter((n) => n.toLowerCase().includes(needle))) : "[]";
  const linked = focus === t.name || links.some((l) => l.to === focus) ? focus : null;
  // What's in a card is drawn again only if it changed: a key in the search, or pointing at a table, changes few cards.
  const inside = useMemo(() => {
    const shortName = t.component ? t.name.slice(t.component.length + 1) : t.name;
    const indexes = t.indexes.filter((i) => i.name !== "by_creation_time");
    const hits = new Set<string>(JSON.parse(found));
    return (
      <>
        <header class="schema-head" title="Drag to move">
          <button class="schema-name" onClick={onOpen} title={`Browse ${t.name}`}>{shortName}</button>
          <span class={`muted ${t.count === 0 ? "schema-empty" : ""}`} title={`${number.format(t.count)} documents`}>{number.format(t.count)}</span>
        </header>
        {!t.inSchema && <p class="schema-note">Not in the schema</p>}
        <ul class="schema-fields">
          <li class="schema-field system"><span>_id</span><code>Id&lt;"{shortName}"&gt;</code></li>
          {fieldsOf(t).map(([name, v]) => {
            const to = links.filter((l) => l.field === name).map((l) => l.to);
            return (
              <Field
                id={`${t.name}.${name}`}
                name={name}
                v={v}
                depth={0}
                row={name}
                linked={to.length > 0}
                hot={linked !== null && to.length > 0 && (linked === t.name || to.includes(linked))}
                hits={hits}
                open={open}
                onToggle={onToggle}
              />
            );
          })}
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
      </>
    );
  }, [t, links, linked, found, open]);
  return (
    <section
      class={`schema-table ${t.inSchema ? "" : "orphan"} ${dim ? "dim" : ""} ${t.name === focus ? "focus" : ""}`}
      data-table={t.name}
      style={{ left: `${at.x}px`, top: `${at.y}px`, width: `${CARD_W}px` }}
      onMouseEnter={() => onHover(t.name)}
      onMouseLeave={() => onHover(null)}
      onFocusCapture={(e) => onFocus(t.name, e.target as HTMLElement)}
      onBlurCapture={onBlur}
    >
      {inside}
    </section>
  );
}

/** One field, with its nested fields when it holds an object (click to expand). */
function Field(props: { id: string; name: string; v: V; depth: number; row?: string; linked?: boolean; hot?: boolean; hits: Set<string>; open: Set<string>; onToggle: (id: string) => void }) {
  const { id, name, v, depth, row, linked, hot, hits, open, onToggle } = props;
  const nested = nestedObject(v);
  const expanded = nested !== null && open.has(id);
  const storage = referencedTables(v).has("_storage");
  const type = nested ? `{ ${Object.keys(nested.fields).length} field${Object.keys(nested.fields).length === 1 ? "" : "s"} }${nested.array ? "[]" : ""}` : typeText(v);
  const hit = hits.has(name);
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
        class={`schema-field ${linked ? "ref" : ""} ${storage ? "storage" : ""} ${hit ? "hit" : ""} ${nested ? "nested" : ""} ${hot ? "hot" : ""}`}
        data-row={row}
        style={depth ? { paddingLeft: `${12 + depth * 14}px` } : undefined}
        title={nested ? typeText(v) : storage ? "A file in storage" : undefined}
      >
        {nested ? <button aria-expanded={expanded} onClick={() => onToggle(id)}>{content}</button> : content}
      </li>
      {expanded &&
        Object.entries(nested!.fields).map(([n, fv]) => (
          <Field id={`${id}.${n}`} name={n} v={fv} depth={depth + 1} hits={hits} open={open} onToggle={onToggle} />
        ))}
    </>
  );
}

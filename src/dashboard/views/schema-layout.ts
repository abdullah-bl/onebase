// Where the Schema page draws things: positions for every table, and the lines between them.
// Pure functions, so they can be tested without a browser.

export type Pt = { x: number; y: number };
export type Size = { w: number; h: number };
export type Box = Pt & Size;
export type Edge = { from: string; to: string };
/** Your tables ("app"), or one component's. */
export type LayoutGroup = { id: string; tables: string[] };

export const CARD_W = 300;
export const FRAME_PAD = 16;
export const FRAME_TOP = 12;
/** The height kept for "No tables of its own." in a component without tables. */
export const EMPTY_H = 20;
const COL_GAP = 96; // between columns of linked tables: room for the lines
const ROW_GAP = 28;
const PACK_GAP = 48; // between clusters that aren't linked, and between component frames
const GROUP_GAP = 56; // between your tables and the component frames

type Neighbours = Map<string, Set<string>>;
type Placed = Size & { pos: Map<string, Pt> };

/** Packs boxes into rows no wider than `maxW` (unless one box is), left to right and top to bottom. */
function shelf(sizes: Size[], maxW: number, gap: number): Size & { at: Pt[] } {
  const at: Pt[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  let w = 0;
  for (const s of sizes) {
    if (x > 0 && x + s.w > maxW) {
      x = 0;
      y += rowH + gap;
      rowH = 0;
    }
    at.push({ x, y });
    x += s.w + gap;
    rowH = Math.max(rowH, s.h);
    w = Math.max(w, x - gap);
  }
  return { at, w, h: sizes.length ? y + rowH : 0 };
}

/**
 * One linked cluster in columns: a table goes one column right of the furthest table it points to,
 * so lines run right to left. Within a column, tables are ordered and lined up with their links.
 */
function columns(nodes: string[], out: Neighbours, inc: Neighbours, height: (n: string) => number): Placed {
  // Cut cycles (users → orgs → users): keep only the edges a depth-first walk doesn't close a loop with.
  const dag = new Map<string, string[]>(nodes.map((n) => [n, []]));
  const state = new Map<string, "open" | "done">();
  const visit = (n: string) => {
    state.set(n, "open");
    for (const m of [...out.get(n)!].sort()) {
      if (state.get(m) === "open") continue;
      dag.get(n)!.push(m);
      if (!state.has(m)) visit(m);
    }
    state.set(n, "done");
  };
  for (const n of [...nodes].sort((a, b) => inc.get(a)!.size - inc.get(b)!.size || a.localeCompare(b))) if (!state.has(n)) visit(n);

  const col = new Map<string, number>();
  const colOf = (n: string): number => {
    const known = col.get(n);
    if (known !== undefined) return known;
    const c = Math.max(-1, ...dag.get(n)!.map(colOf)) + 1;
    col.set(n, c);
    return c;
  };
  nodes.forEach(colOf);
  const cols: string[][] = Array.from({ length: Math.max(...col.values()) + 1 }, () => []);
  for (const n of [...nodes].sort()) cols[col.get(n)!]!.push(n);

  // Order each column by where its neighbours sit (barycentre sweeps), to uncross the lines.
  const near = (n: string) => [...out.get(n)!, ...inc.get(n)!];
  const rank = new Map<string, number>();
  const reindex = (c: string[]) => c.forEach((n, i) => rank.set(n, (i + 0.5) / c.length));
  cols.forEach(reindex);
  for (let pass = 0; pass < 8; pass++) {
    const forward = pass % 2 === 0;
    for (let i = 0; i < cols.length; i++) {
      const c = forward ? i : cols.length - 1 - i;
      const bary = new Map<string, number>();
      for (const n of cols[c]!) {
        const ns = near(n).filter((m) => (forward ? col.get(m)! < c : col.get(m)! > c));
        bary.set(n, ns.length ? ns.reduce((s, m) => s + rank.get(m)!, 0) / ns.length : rank.get(n)!);
      }
      cols[c]!.sort((a, b) => bary.get(a)! - bary.get(b)!);
      reindex(cols[c]!);
    }
  }

  // Stack the first column, then line each table up with the tables it links to on its left.
  const pos = new Map<string, Pt>();
  let h = 0;
  cols.forEach((names, c) => {
    let floor = 0;
    for (const n of names) {
      const ns = near(n).filter((m) => col.get(m)! < c);
      const want = ns.length ? ns.reduce((s, m) => s + pos.get(m)!.y, 0) / ns.length : floor;
      const y = Math.max(floor, want);
      pos.set(n, { x: c * (CARD_W + COL_GAP), y });
      floor = y + height(n) + ROW_GAP;
      h = Math.max(h, y + height(n));
    }
  });
  return { pos, w: cols.length * CARD_W + (cols.length - 1) * COL_GAP, h };
}

/** One group's tables: linked clusters first, biggest first, then the tables nothing links to. */
function arrange(nodes: string[], edges: Edge[], height: (n: string) => number): Placed {
  const out: Neighbours = new Map(nodes.map((n) => [n, new Set<string>()]));
  const inc: Neighbours = new Map(nodes.map((n) => [n, new Set<string>()]));
  for (const e of edges) {
    if (e.from === e.to || !out.has(e.from) || !out.has(e.to)) continue;
    out.get(e.from)!.add(e.to);
    inc.get(e.to)!.add(e.from);
  }
  const seen = new Set<string>();
  const clusters: string[][] = [];
  for (const n of [...nodes].sort()) {
    if (seen.has(n)) continue;
    seen.add(n);
    const cluster = [n]; // grows while it's walked
    for (const m of cluster) {
      for (const k of [...out.get(m)!, ...inc.get(m)!]) {
        if (seen.has(k)) continue;
        seen.add(k);
        cluster.push(k);
      }
    }
    clusters.push(cluster);
  }
  clusters.sort((a, b) => b.length - a.length); // stable, so equal ones stay in name order
  const parts = clusters.map((c) => columns(c, out, inc, height));
  const packed = shelf(parts, Math.max(3 * CARD_W + 2 * PACK_GAP, ...parts.map((p) => p.w)), PACK_GAP);
  const pos = new Map<string, Pt>();
  parts.forEach((p, i) => {
    const o = packed.at[i]!;
    for (const [n, q] of p.pos) pos.set(n, { x: o.x + q.x, y: o.y + q.y });
  });
  return { pos, w: packed.w, h: packed.h };
}

/**
 * Positions every table: yours at the top, each component's in a frame below them. `head` is the
 * size of a group's heading. `origins` is each group's top left corner, which places the frame of
 * a component that has no tables.
 */
export function layout(groups: LayoutGroup[], edges: Edge[], height: (table: string) => number, head: (group: string) => Size) {
  const pos = new Map<string, Pt>();
  const origins = new Map<string, Pt>();
  let top = 0;
  let appW = 0;
  const app = groups.find((g) => g.id === "app");
  if (app) {
    const placed = arrange(app.tables, edges, height);
    const dy = head("app").h;
    origins.set("app", { x: 0, y: 0 });
    for (const [n, p] of placed.pos) pos.set(n, { x: p.x, y: p.y + dy });
    top = dy + placed.h + GROUP_GAP;
    appW = placed.w;
  }
  const comps = groups.filter((g) => g.id !== "app");
  const inner = comps.map((g) => arrange(g.tables, edges, height));
  const frames = inner.map((p, i) => {
    const h = head(comps[i]!.id);
    return { w: Math.max(p.w, h.w) + 2 * FRAME_PAD, h: FRAME_TOP + h.h + (p.h || EMPTY_H) + FRAME_PAD };
  });
  const area = frames.reduce((s, f) => s + (f.w + PACK_GAP) * (f.h + PACK_GAP), 0);
  const packed = shelf(frames, Math.max(appW, Math.sqrt(area * 1.6), ...frames.map((f) => f.w)), PACK_GAP);
  comps.forEach((g, i) => {
    const o = { x: packed.at[i]!.x, y: top + packed.at[i]!.y };
    origins.set(g.id, o);
    for (const [n, p] of inner[i]!.pos) pos.set(n, { x: o.x + FRAME_PAD + p.x, y: o.y + FRAME_TOP + head(g.id).h + p.y });
  });
  return { pos, origins };
}

/** The frame around a group's cards, wherever they've been moved to. */
export function frameOf(id: string, cards: Box[], head: Size, origin: Pt): Box {
  const pad = id === "app" ? 0 : FRAME_PAD;
  const above = head.h + (id === "app" ? 0 : FRAME_TOP);
  const all = cards.length ? cards : [{ x: origin.x + pad, y: origin.y + above, w: 0, h: EMPTY_H }];
  const x = Math.min(...all.map((b) => b.x)) - pad;
  const y = Math.min(...all.map((b) => b.y)) - above;
  const right = Math.max(...all.map((b) => b.x + b.w), x + pad + head.w) + pad;
  return { x, y, w: right - x, h: Math.max(...all.map((b) => b.y + b.h)) + pad - y };
}

export function union(boxes: Box[]): Box {
  if (!boxes.length) return { x: 0, y: 0, w: 1, h: 1 };
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
}

/** A line from a height on one box to a height on another, out of whichever sides face each other. */
export function route(s: Box, sy: number, t: Box, ty: number): string {
  const sr = s.x + s.w;
  const tr = t.x + t.w;
  if (t.x >= sr + 24) {
    const dx = Math.max(40, (t.x - sr) / 2);
    return `M ${sr} ${sy} C ${sr + dx} ${sy}, ${t.x - dx} ${ty}, ${t.x} ${ty}`;
  }
  if (tr <= s.x - 24) {
    const dx = Math.max(40, (s.x - tr) / 2);
    return `M ${s.x} ${sy} C ${s.x - dx} ${sy}, ${tr + dx} ${ty}, ${tr} ${ty}`;
  }
  // Same column, or a table that points to itself: out of the right side and back in.
  const x = Math.max(sr, tr) + 44;
  return `M ${sr} ${sy} C ${x} ${sy}, ${x} ${ty}, ${tr} ${ty}`;
}

/** A line from a component's frame to an app table it follows: straight up if the table is above it. */
export function hookRoute(frame: Box, t: Box): string {
  const bottom = t.y + t.h;
  if (bottom > frame.y) return route(frame, frame.y + 20, t, t.y + 20);
  const x1 = frame.x + frame.w / 2;
  const x2 = t.x + t.w / 2;
  const mid = (frame.y + bottom) / 2;
  return `M ${x1} ${frame.y} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${bottom}`;
}

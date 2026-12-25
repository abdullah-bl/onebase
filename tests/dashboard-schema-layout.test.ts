// Where the dashboard's Schema page puts tables, component frames and the lines between them.

import { expect, test } from "bun:test";
import { CARD_W, frameOf, hookRoute, layout, route, union, type Box, type Edge, type LayoutGroup } from "../src/dashboard/views/schema-layout";

const head = () => ({ w: 160, h: 32 });
const heights: Record<string, number> = { users: 150, tasks: 260, comments: 90 };
const height = (n: string) => heights[n] ?? 120;
const edges = (...pairs: string[]): Edge[] => pairs.map((p) => ({ from: p.split(">")[0]!, to: p.split(">")[1]! }));

function place(groups: LayoutGroup[], links: Edge[]) {
  const { pos, origins } = layout(groups, links, height, head);
  const boxes = new Map<string, Box>([...pos].map(([n, p]) => [n, { ...p, w: CARD_W, h: height(n) }]));
  const frames = new Map(groups.map((g) => [g.id, frameOf(g.id, g.tables.map((t) => boxes.get(t)!), head(), origins.get(g.id)!)]));
  return { boxes, frames };
}

const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const contains = (a: Box, b: Box) => b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;
function expectApart(boxes: Iterable<Box>) {
  const all = [...boxes];
  all.forEach((a, i) => all.slice(i + 1).forEach((b) => expect(overlap(a, b)).toBe(false)));
}

const app = { id: "app", tables: ["users", "orgs", "members", "projects", "tasks", "comments", "settings"] };
const links = edges("orgs>users", "members>orgs", "members>users", "projects>orgs", "projects>users", "tasks>projects", "tasks>users", "tasks>tasks", "comments>tasks", "comments>users");
const groups = [app, { id: "mount:counts", tables: ["counts.nodes", "counts.trees"] }, { id: "mount:limiter", tables: ["limiter.rateLimits"] }, { id: "mount:empty", tables: [] }];

test("every table gets a place, and none overlap", () => {
  const { boxes } = place(groups, links);
  expect(boxes.size).toBe(10);
  expectApart(boxes.values());
});

test("a table is right of the tables it points to", () => {
  const { boxes } = place(groups, links);
  for (const l of links) if (l.from !== l.to) expect(boxes.get(l.from)!.x).toBeGreaterThanOrEqual(boxes.get(l.to)!.x + CARD_W);
});

test("tables that point to each other or to themselves are still laid out", () => {
  const { boxes } = place([{ id: "app", tables: ["a", "b", "c", "self"] }], edges("a>b", "b>c", "c>a", "b>a", "self>self"));
  expect(boxes.size).toBe(4);
  expectApart(boxes.values());
});

test("frames hold their tables, stay apart, and exist for a component without tables", () => {
  const { boxes, frames } = place(groups, links);
  for (const g of groups) for (const t of g.tables) expect(contains(frames.get(g.id)!, boxes.get(t)!)).toBe(true);
  expect(frames.get("mount:empty")!.w).toBeGreaterThan(head().w);
  expect(frames.get("mount:empty")!.h).toBeGreaterThan(head().h);
  expectApart(frames.values());
});

test("a frame follows a table that was moved, and everything is within the bounds", () => {
  const cards = [{ x: -500, y: 40, w: CARD_W, h: 100 }, { x: 900, y: 700, w: CARD_W, h: 100 }];
  const frame = frameOf("mount:counts", cards, head(), { x: 0, y: 0 });
  for (const c of cards) expect(contains(frame, c)).toBe(true);
  expect(contains(union([frame, ...cards]), frame)).toBe(true);
  expect(union([])).toEqual({ x: 0, y: 0, w: 1, h: 1 });
});

test("no tables, or only components, is fine", () => {
  expect(layout([], [], height, head).pos.size).toBe(0);
  expect(place([{ id: "mount:limiter", tables: ["limiter.rateLimits"] }], []).boxes.size).toBe(1);
});

test("lines leave and enter by the sides that face each other", () => {
  const a = { x: 0, y: 0, w: 100, h: 100 };
  const b = { x: 300, y: 0, w: 100, h: 100 };
  expect(route(b, 50, a, 20)).toMatch(/^M 300 50 .* 100 20$/);
  expect(route(a, 50, b, 20)).toMatch(/^M 100 50 .* 300 20$/);
  expect(route(a, 50, a, 20)).toMatch(/^M 100 50 .* 100 20$/);
  // A component's line goes from the top of its frame to the bottom of the table above it.
  expect(hookRoute({ x: 0, y: 300, w: 100, h: 100 }, b)).toMatch(/^M 50 300 .* 350 100$/);
});

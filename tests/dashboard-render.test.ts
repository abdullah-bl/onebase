// The dashboard's cost while it's open: what an idle page animates, and what the Logs page
// draws again when calls come in. Preact runs on a tiny stand-in for the DOM that counts.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { h, options, render } from "preact";
import type { CallRecord } from "../src/dashboard/api";

const css = await Bun.file(new URL("../src/dashboard/style.css", import.meta.url)).text();

test("endless animations only move or fade, so the page isn't painted on every frame", () => {
  const frames = new Map([...css.matchAll(/@keyframes ([\w-]+) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)].map((m) => [m[1]!, m[2]!]));
  const endless = [...css.matchAll(/animation: ([\w-]+) [^;]*infinite/g)].map((m) => m[1]!);
  expect(endless).toContain("breathe");
  for (const name of endless) {
    if (name === "shimmer") continue; // placeholders, gone once the page has loaded
    const properties = [...frames.get(name)!.matchAll(/([\w-]+):/g)].map((m) => m[1]!);
    expect(properties.length).toBeGreaterThan(0);
    for (const p of properties) expect(["opacity", "transform"]).toContain(p);
  }
});

// ---------- a stand-in for the DOM ----------

let made = 0; // elements created
class Node {
  childNodes: Node[] = [];
  parentNode: Node | null = null;
  attributes: { name: string; value: string }[] = [];
  style: Record<string, unknown> = {};
  data = "";
  onclick = null; // Preact looks for it to name the event
  constructor(public localName: string) {}
  get nodeType() {
    return this.localName === "#text" ? 3 : 1;
  }
  get firstChild(): Node | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): Node | null {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  contains(node: Node | null) {
    for (; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  insertBefore(node: Node, before: Node | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: Node) {
    return this.insertBefore(node, null);
  }
  removeChild(node: Node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name: string, value: unknown) {
    this.removeAttribute(name);
    this.attributes.push({ name, value: String(value) });
  }
  removeAttribute(name: string) {
    this.attributes = this.attributes.filter((a) => a.name !== name);
  }
  attr(name: string) {
    return this.attributes.find((a) => a.name === name)?.value;
  }
  handlers: Record<string, (e: unknown) => void> = {};
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.handlers[type] = fn;
  }
  removeEventListener(type: string) {
    delete this.handlers[type];
  }
  fire(type: string) {
    this.handlers[type]!.call(this, { type, target: this, currentTarget: this });
  }
  get text(): string {
    return this.data + this.childNodes.map((c) => c.text).join("");
  }
  all(match: (n: Node) => boolean): Node[] {
    return [...(match(this) ? [this] : []), ...this.childNodes.flatMap((c) => c.all(match))];
  }
}

const saved: Record<string, PropertyDescriptor | undefined> = {};
let past: CallRecord[] = [];
let stream!: ReadableStreamDefaultController<Uint8Array>;
let api: typeof import("../src/dashboard/api");
let LogsView: typeof import("../src/dashboard/views/logs").LogsView;

beforeAll(async () => {
  const create = (name: string) => {
    made++;
    return new Node(name);
  };
  const fakes: Record<string, unknown> = {
    location: { hash: "", pathname: "/", search: "" },
    history: { replaceState() {} },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      createElement: create,
      createElementNS: (_: string, name: string) => create(name),
      createTextNode: (data: string) => Object.assign(new Node("#text"), { data }),
    },
    fetch: async (url: string) =>
      String(url).endsWith("/events")
        ? new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }))
        : Response.json({ ok: true, value: past }),
  };
  for (const [name, value] of Object.entries(fakes)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  api = await import("../src/dashboard/api");
  ({ LogsView } = await import("../src/dashboard/views/logs"));
  api.startEvents();
  while (!stream) await Bun.sleep(1);
});

afterAll(() => {
  for (const [name, was] of Object.entries(saved)) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

const record = (id: number, more: Partial<CallRecord> = {}): CallRecord => ({ id, at: 1_700_000_000_000 + id, name: `app:f${id}`, type: "query", source: "client", ms: 1, ok: true, lines: [], ...more });
const arrive = (...records: CallRecord[]) => stream.enqueue(new TextEncoder().encode(records.map((r) => `event: call\ndata: ${JSON.stringify(r)}\n\n`).join("")));
/** Longer than the page collects calls for. */
const settle = () => Bun.sleep(400);

/** The Logs page, showing `calls`. */
async function open(calls: CallRecord[]) {
  past = calls;
  const root = new Node("div");
  render(h(LogsView, { go() {} }), root as any);
  await settle();
  const rows = () => root.all((n) => n.localName === "tr" && /clickable/.test(n.attr("class") ?? ""));
  return {
    rows,
    names: () => rows().map((r) => r.childNodes[1]!.childNodes[0]!.text),
    root,
    close: () => render(null, root as any),
  };
}

test("a new call adds its row to Logs and leaves the others alone", async () => {
  const page = await open(Array.from({ length: 300 }, (_, i) => record(i + 1)));
  try {
    const before = page.rows();
    expect(before.length).toBe(300);
    const perRow = made / 300;
    made = 0;
    arrive(record(301), record(302));
    await settle();
    const after = page.rows();
    expect(page.names().slice(0, 3)).toEqual(["app:f302", "app:f301", "app:f300"]);
    expect(after.slice(2).every((row, i) => row === before[i])).toBe(true); // the same elements, so selected text stays selected
    expect(made).toBeLessThan(3 * perRow);
  } finally {
    page.close();
  }
});

test("calls that come in one by one are drawn together", async () => {
  const page = await open([record(1)]);
  const diffed = options.diffed; // Preact's hooks are in here
  try {
    let draws = 0;
    options.diffed = (vnode) => {
      if (vnode.type === LogsView) draws++;
      diffed?.(vnode);
    };
    const start = performance.now();
    for (let id = 2; id <= 101; id++) {
      arrive(record(id));
      await Bun.sleep(5);
    }
    await settle();
    expect(page.rows().length).toBe(101);
    expect(draws).toBeGreaterThan(0);
    expect(draws).toBeLessThanOrEqual(Math.ceil((performance.now() - start) / 250) + 1);
  } finally {
    options.diffed = diffed;
    page.close();
  }
});

test("an open row stays open, in place, while calls arrive above it", async () => {
  const page = await open([record(1), record(2, { lines: [{ level: "log", text: "hello" }] }), record(3)]);
  try {
    const row = page.rows()[1]!;
    row.fire("click");
    await settle();
    const detail = row.nextSibling!;
    expect(detail.text).toContain("hello");
    arrive(record(4), record(5));
    await settle();
    expect(page.names()).toEqual(["app:f5", "app:f4", "app:f3", "app:f2", "app:f1"]);
    expect(page.rows()[3]).toBe(row);
    expect(row.nextSibling).toBe(detail);
    row.fire("click");
    await settle();
    expect(row.nextSibling!.text).toContain("app:f1");
  } finally {
    page.close();
  }
});

test("a call that is both in the first load and in the stream shows once; one with a used id after a restart shows too", async () => {
  const page = await open([record(1), record(2)]);
  try {
    arrive(record(2), record(3), record(1, { at: 1_700_000_100_000, name: "app:restarted" }));
    await settle();
    expect(page.names()).toEqual(["app:restarted", "app:f3", "app:f2", "app:f1"]);
    page.rows()[3]!.fire("click");
    await settle();
    expect(page.rows().map((r) => r.attr("aria-expanded"))).toEqual(["false", "false", "false", "true"]);
  } finally {
    page.close();
  }
});

test("while paused nothing is drawn; resuming shows what came in", async () => {
  const page = await open([record(1)]);
  try {
    const button = () => page.root.all((n) => n.localName === "button").at(-1)!;
    button().fire("click");
    await settle();
    arrive(record(2), record(3));
    await settle();
    expect(page.names()).toEqual(["app:f1"]);
    button().fire("click");
    await settle();
    expect(page.names()).toEqual(["app:f3", "app:f2", "app:f1"]);
  } finally {
    page.close();
  }
});

test("Logs keeps the last 1,000 calls and shows 500", async () => {
  const page = await open(Array.from({ length: 1000 }, (_, i) => record(i + 1)));
  try {
    arrive(...Array.from({ length: 700 }, (_, i) => record(1001 + i)));
    await settle();
    expect(page.rows().length).toBe(500);
    expect(page.names()[0]).toBe("app:f1700");
    expect(page.names()[499]).toBe("app:f1201");
  } finally {
    page.close();
  }
});

test("clock times read as toLocaleTimeString writes them", async () => {
  const { clockTime } = await import("../src/dashboard/ui");
  for (let i = 0; i < 500; i++) {
    const at = Math.floor(Math.random() * 4e12);
    expect(clockTime(at)).toBe(new Date(at).toLocaleTimeString([], { hour12: false }));
  }
});

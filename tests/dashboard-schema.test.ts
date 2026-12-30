// Searching the dashboard's Schema page: what a search marks, and how much is drawn again for a key.
// Preact runs on a tiny stand-in for the DOM.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { h, options, render } from "preact";
import "preact/hooks"; // before the stand-ins: it looks once for requestAnimationFrame, for every test in this process

class Node {
  childNodes: Node[] = [];
  parentNode: Node | null = null;
  attributes: { name: string; value: string }[] = [];
  style: Record<string, unknown> = {};
  data = "";
  // Preact looks for these to name the events
  oninput = null;
  onkeydown = null;
  onclick = null;
  onmouseenter = null;
  onmouseleave = null;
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
  has(name: string) {
    return (this.attr("class") ?? "").split(" ").includes(name);
  }
  handlers: Record<string, (e: unknown) => void> = {};
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.handlers[type] = fn;
  }
  removeEventListener(type: string) {
    delete this.handlers[type];
  }
  fire(type: string, more: Record<string, unknown> = {}) {
    this.handlers[type]!.call(this, { type, target: this, currentTarget: this, preventDefault() {}, ...more });
  }
  get text(): string {
    return this.data + this.childNodes.map((c) => c.text).join("");
  }
  all(match: (n: Node) => boolean): Node[] {
    return [...(match(this) ? [this] : []), ...this.childNodes.flatMap((c) => c.all(match))];
  }
  // What the page measures: every card has a header of 38 px and rows of 25.
  get dataset() {
    return { table: this.attr("data-table"), row: this.attr("data-row"), head: this.attr("data-head") };
  }
  querySelectorAll(selector: string) {
    return this.all((n) => n !== this && n.attr(selector.slice(1, -1)) !== undefined);
  }
  querySelector(selector: string) {
    return this.all((n) => n.has(selector.slice(1)))[0] ?? null;
  }
  offsetWidth = 100;
  get offsetHeight() {
    return this.has("schema-head") ? 38 : 25;
  }
  get offsetTop() {
    return 38 + 25 * (this.parentNode?.childNodes.indexOf(this) ?? 0);
  }
  clientWidth = 1000;
  clientHeight = 600;
}

const saved: Record<string, PropertyDescriptor | undefined> = {};
let tables: unknown[] = [];
let SchemaView: typeof import("../src/dashboard/views/schema").SchemaView;
const drawn = { cards: 0, fields: 0 }; // components drawn: TableCard, Field
const diffed = options.diffed; // Preact's hooks are in here

beforeAll(async () => {
  const fakes: Record<string, unknown> = {
    location: { hash: "", pathname: "/", search: "" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      createElement: (name: string) => new Node(name),
      createElementNS: (_: string, name: string) => new Node(name),
      createTextNode: (data: string) => Object.assign(new Node("#text"), { data }),
    },
    requestAnimationFrame: (fn: (t: number) => void) => setTimeout(() => fn(performance.now()), 5),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: async (url: string) => Response.json({ ok: true, value: String(url).endsWith("/tables") ? tables : [] }),
  };
  for (const [name, value] of Object.entries(fakes)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  options.diffed = (vnode) => {
    const name = typeof vnode.type === "function" ? vnode.type.name : "";
    if (name === "TableCard") drawn.cards++;
    if (name === "Field") drawn.fields++;
    diffed?.(vnode);
  };
  ({ SchemaView } = await import("../src/dashboard/views/schema"));
});

afterAll(() => {
  options.diffed = diffed;
  for (const [name, was] of Object.entries(saved)) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

beforeEach(() => void (drawn.cards = drawn.fields = 0));

type Field = { kind: string; isOptional?: boolean; tableName?: string; fields?: Record<string, Field> };
const string: Field = { kind: "string" };
const id = (tableName: string, isOptional = false): Field => ({ kind: "id", tableName, isOptional });
const table = (name: string, fields: Record<string, Field>) => ({
  name,
  component: null,
  count: 1234,
  inSchema: true,
  validator: { kind: "object", fields },
  indexes: [{ name: "by_creation_time", fields: [] }],
  searchIndexes: [],
});

/** The Schema page with `list`, once it's drawn. */
async function open(list: ReturnType<typeof table>[]) {
  tables = list;
  const root = new Node("div");
  render(h(SchemaView, { go() {} }), root as any);
  await Bun.sleep(60);
  const box = () => root.all((n) => n.attr("aria-label") === "Find a table or field")[0]!;
  const cards = () => root.all((n) => n.has("schema-table"));
  return {
    root,
    cards,
    card: (name: string) => cards().find((c) => c.attr("data-table") === name)!,
    type: (text: string) => box().fire("input", { target: { value: text } }),
    key: (key: string) => box().fire("keydown", { key }),
    lit: () => cards().filter((c) => !c.has("dim")).map((c) => c.attr("data-table")!).sort(),
    /** The marked fields, as "table.field". */
    marks: () => cards().flatMap((c) => c.all((n) => n.has("hit")).map((n) => `${c.attr("data-table")}.${(n.all((x) => x.localName === "span")[0]!.text).replace("?", "")}`)).sort(),
    legend: () => root.all((n) => n.has("schema-legend"))[0]!.text,
    close: () => render(null, root as any),
  };
}

const settle = () => Bun.sleep(60);

const shop = () => [
  table("users", { name: string, email: string, address: { kind: "object", fields: { city: string, street: string } } }),
  table("orders", { user: id("users"), total: string, status: string }),
  table("orderItems", { order: id("orders"), product: id("products", true), qty: string }),
  table("products", { title: string, prénom: string, اسم: string }),
  table("notes", { body: string, about: id("notes", true) }),
];

test("a search marks the tables and fields that match, and the lines between them", async () => {
  const page = await open(shop());
  try {
    page.type("user");
    await settle();
    expect(page.lit()).toEqual(["orders", "users"]);
    expect(page.marks()).toEqual(["orders.user"]);
    expect(page.legend()).toContain("4 links (dotted: optional) · 2 matches");
    const lines = page.root.all((n) => n.has("schema-line"));
    expect(lines.length).toBe(4);
    expect(lines.filter((l) => !l.has("dim")).length).toBe(2); // to and from orders
    page.type("");
    await settle();
    expect(page.lit().length).toBe(5);
    expect(page.marks()).toEqual([]);
    expect(page.legend()).not.toContain("match");
  } finally {
    page.close();
  }
});

test("any search marks what a plain comparison finds, in any order of typing", async () => {
  const list = shop();
  const page = await open(list);
  try {
    page.card("users").all((n) => n.localName === "button" && n.attr("aria-expanded") === "false")[0]!.fire("click");
    await settle();
    const texts = ["u", "US", " users ", "order", "prénom", "PRÉ", "pre", "اس", "zzz", "", "  ", "city", "t", "ti", "Title", "e", "ORDERITEMS", "ad"];
    for (let i = 0; i < 40; i++) {
      const text = texts[Math.floor(Math.random() * texts.length)]!;
      page.type(text);
      await settle();
      const needle = text.trim().toLowerCase();
      const has = (s: string) => needle !== "" && s.toLowerCase().includes(needle);
      const fields = list.flatMap((t) => Object.keys(t.validator.fields).map((f) => [t.name, f] as const));
      const lit = list.filter((t) => !needle || has(t.name) || fields.some(([n, f]) => n === t.name && has(f)));
      expect([text, page.lit()]).toEqual([text, lit.map((t) => t.name).sort()]);
      const marks = [...fields, ["users", "city"] as const, ["users", "street"] as const].filter(([, f]) => has(f));
      expect([text, page.marks()]).toEqual([text, marks.map((m) => m.join(".")).sort()]);
    }
  } finally {
    page.close();
  }
});

test("a key draws only the cards it changes something in", async () => {
  const page = await open(Array.from({ length: 20 }, (_, i) => table(`t${i}`, Object.fromEntries(Array.from({ length: 10 }, (_, f) => [`${i === 7 ? "price" : "field"}${f}`, string])))));
  try {
    page.type("p");
    await settle();
    expect(page.marks().length).toBe(10);
    drawn.fields = 0;
    page.type("pr"); // finds the same
    await settle();
    expect(drawn.fields).toBe(0);
    page.type("price3");
    await settle();
    expect(page.marks()).toEqual(["t7.price3"]);
    expect(drawn.fields).toBe(10); // the one card
  } finally {
    page.close();
  }
});

test("pointing at a table draws only the cards it's linked to", async () => {
  const page = await open([...shop(), ...Array.from({ length: 20 }, (_, i) => table(`t${i}`, { name: string }))]);
  try {
    drawn.fields = 0;
    page.card("users").fire("mouseenter");
    await settle();
    expect(page.lit()).toEqual(["orders", "users"]);
    expect(page.card("orders").all((n) => n.has("hot")).map((n) => n.attr("data-row"))).toEqual(["user"]);
    expect(drawn.fields).toBe(6); // users and orders
    page.card("users").fire("mouseleave");
    await settle();
    expect(page.lit().length).toBe(25);
    expect(page.root.all((n) => n.has("hot"))).toEqual([]);
  } finally {
    page.close();
  }
});

test("in a large schema, keys typed in a row are marked once, after the last one", async () => {
  const page = await open([table("needles", { name: string }), ...Array.from({ length: 119 }, (_, i) => table(`t${i}`, { name: string }))]);
  try {
    drawn.cards = 0;
    for (const text of ["n", "ne", "nee", "need"]) {
      page.type(text);
      await Bun.sleep(20);
    }
    expect(drawn.cards).toBe(0); // the keys themselves draw no cards
    await Bun.sleep(400);
    expect(page.lit()).toEqual(["needles"]);
    expect(drawn.cards).toBe(120);
  } finally {
    page.close();
  }
});

test("Enter goes to what's typed, also before it's marked", async () => {
  const page = await open([...shop(), ...Array.from({ length: 100 }, (_, i) => table(`t${i}`, { name: string }))]);
  try {
    page.type("order");
    await Bun.sleep(1);
    page.key("Enter");
    await Bun.sleep(20);
    expect(page.root.all((n) => n.has("focus")).map((n) => n.attr("data-table"))).toEqual(["orders"]);
    await Bun.sleep(400);
    expect(page.root.all((n) => n.has("focus")).map((n) => n.attr("data-table"))).toEqual(["orders"]);
    expect(page.marks()).toEqual(["orderItems.order"]);
  } finally {
    page.close();
  }
});

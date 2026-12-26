// format() and inspect(), close enough to Node's to read a log by.

const PLAIN = /^[A-Za-z_$][\w$]*$/;

export function inspect(x: unknown, depth = 2, seen: unknown[] = []): string {
  if (typeof x === "string") return seen.length ? (x.includes("'") ? JSON.stringify(x) : `'${x.replaceAll("\n", "\\n")}'`) : x;
  if (typeof x === "bigint") return `${x}n`;
  if (typeof x === "function") return `[${/^class\b/.test(String(x)) ? "class" : "Function"}: ${x.name || "(anonymous)"}]`;
  if (typeof x !== "object" || x === null) return Object.is(x, -0) ? "-0" : String(x);
  if (x instanceof Error) {
    const stack = x.stack?.trimEnd();
    const more = Object.keys(x).filter((k) => k !== "stack" && k !== "message");
    return `${x.name}: ${x.message}${stack ? `\n${stack}` : ""}${more.length ? ` ${inspect(Object.fromEntries(more.map((k) => [k, (x as any)[k]])), depth, [...seen, x])}` : ""}`;
  }
  if (x instanceof Date) return Number.isNaN(x.getTime()) ? "Invalid Date" : x.toISOString();
  if (x instanceof RegExp) return String(x);
  if (seen.includes(x)) return "[Circular]";
  const name = Object.getPrototypeOf(x)?.constructor?.name ?? "[Object: null prototype]";
  if (seen.length > depth) return Array.isArray(x) ? "[Array]" : `[${name}]`;
  const inside = [...seen, x];
  const show = (v: unknown) => inspect(v, depth, inside);
  const wrap = (open: string, parts: string[], close: string) => {
    if (!parts.length) return open + close;
    const one = `${open} ${parts.join(", ")} ${close}`;
    return one.length <= 80 && !one.includes("\n") ? one : `${open}\n${parts.map((p) => `  ${p.replaceAll("\n", "\n  ")}`).join(",\n")}\n${close}`;
  };
  const some = <T>(all: Iterable<T>, fn: (v: T) => string) => {
    const list = Array.from(all as any) as T[];
    return [...list.slice(0, 100).map(fn), ...(list.length > 100 ? [`... ${list.length - 100} more items`] : [])];
  };
  if (Array.isArray(x)) return wrap("[", some(x, show), "]");
  if (ArrayBuffer.isView(x)) return wrap(`${name}(${(x as any).length}) [`, some(x as any, show), "]");
  if (x instanceof Map) return wrap(`Map(${x.size}) {`, some(x, ([k, v]) => `${show(k)} => ${show(v)}`), "}");
  if (x instanceof Set) return wrap(`Set(${x.size}) {`, some(x, show), "}");
  if (x instanceof Promise) return "Promise {}";
  let entries: [string, unknown][] = [];
  try {
    entries = Object.entries(x);
  } catch {}
  return wrap(`${name === "Object" ? "" : `${name} `}{`, entries.map(([k, v]) => `${PLAIN.test(k) ? k : `'${k}'`}: ${show(v)}`), "}");
}

export function format(...args: unknown[]): string {
  let out = "";
  if (typeof args[0] === "string" && args.length > 1 && args[0].includes("%")) {
    const text = args.shift() as string;
    out = text.replace(/%([sdifjoOc%])/g, (all, kind) => {
      if (kind === "%") return "%";
      if (!args.length) return all;
      const x = args.shift();
      if (kind === "s") return typeof x === "object" ? inspect(x, 0) : String(x);
      if (kind === "d") return String(Number(x));
      if (kind === "i") return String(parseInt(String(x)));
      if (kind === "f") return String(parseFloat(String(x)));
      if (kind === "j") return JSON.stringify(x);
      return kind === "c" ? "" : inspect(x, 4, [null]);
    });
    if (args.length) out += " ";
  }
  return out + args.map((x) => inspect(x)).join(" ");
}
export const promisify = (fn: (...args: any[]) => void) => (...args: unknown[]) =>
  new Promise((resolve, reject) => fn(...args, (err: unknown, value: unknown) => (err ? reject(err) : resolve(value))));
export default { format, inspect, promisify };

export const sep = "/";
export const delimiter = ":";
export function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && out.length && out.at(-1) !== "..") out.pop();
    else if (part !== ".." || !path.startsWith("/")) out.push(part);
  }
  const end = path.endsWith("/") && out.length ? "/" : "";
  return (path.startsWith("/") ? "/" : "") + (out.join("/") || (path.startsWith("/") ? "" : ".")) + end;
}
export const join = (...parts: string[]) => normalize(parts.filter(Boolean).join("/"));
export const isAbsolute = (path: string) => path.startsWith("/");
export function resolve(...parts: string[]): string {
  let path = "";
  for (const part of parts.reverse()) if (!path.startsWith("/")) path = path ? `${part}/${path}` : part;
  return normalize(path.startsWith("/") ? path : `/${path}`).replace(/(.)\/$/, "$1");
}
export const basename = (path: string, end = "") => {
  const name = path.replace(/\/+$/, "").split("/").at(-1)!;
  return end && name.endsWith(end) && name !== end ? name.slice(0, -end.length) : name;
};
export const dirname = (path: string) => /^(.*)\/[^/]+\/*$/.exec(path)?.[1] || (path.startsWith("/") ? "/" : ".");
export const extname = (path: string) => /[^/](\.[^./]*)$/.exec(path)?.[1] ?? "";
export const relative = (from: string, to: string) => {
  const a = resolve(from).split("/").filter(Boolean);
  const b = resolve(to).split("/").filter(Boolean);
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  return [...a.slice(same).map(() => ".."), ...b.slice(same)].join("/");
};
export default { sep, delimiter, normalize, join, isAbsolute, resolve, basename, dirname, extname, relative };

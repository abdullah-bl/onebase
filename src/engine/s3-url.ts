// Links to files in S3 that stay the same for hours. Bun's presign() always signs the current second, so
// every link of its is a new address to a browser, which then downloads a file that it already has.

// Bun's built-in hasher: importing node:crypto would add about 5 MB of memory to every thread that has this file.
const hmac = (key: string | Uint8Array, text: string) => new Bun.CryptoHasher("sha256", key).update(text);

/** Query parameters, encoded. */
type Query = Map<string, string>;

const joined = (query: Query) => [...query].map(([k, v]) => `${k}=${v}`).sort().join("&");

/** The signature (AWS Signature Version 4) of a GET of `place` with `query`. Exported for tests. */
export function signature(place: string, query: Query, secret: string): string {
  const { origin, host } = new URL(place);
  const request = `GET\n${place.slice(origin.length)}\n${joined(query)}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  // <access key>/<day>/<region>/s3/aws4_request
  const scope = decodeURIComponent(query.get("X-Amz-Credential")!).split("/").slice(-4);
  let key: string | Uint8Array = `AWS4${secret}`;
  for (const part of scope) key = hmac(key, part).digest();
  const text = `AWS4-HMAC-SHA256\n${query.get("X-Amz-Date")}\n${scope.join("/")}\n${new Bun.CryptoHasher("sha256").update(request).digest("hex")}`;
  return hmac(key, text).digest("hex");
}

/**
 * `link`, a GET from Bun's presign(), as if signed at `at` (ms) for `seconds`, with `cacheControl` as what the store
 * answers with. The address, the encoding and the region are Bun's. Null when signing `link` itself this way doesn't
 * give Bun's own signature, or with temporary credentials, which may end before the link does.
 */
export function resign(link: string, secret: string, at: number, seconds: number, cacheControl: string): string | null {
  const [place, search] = link.split("?") as [string, string];
  const query: Query = new Map(search.split("&").map((p) => p.split("=") as [string, string]));
  const signed = query.get("X-Amz-Signature");
  query.delete("X-Amz-Signature");
  if (query.has("X-Amz-Security-Token") || signature(place, query, secret) !== signed) return null;
  const date = new Date(at).toISOString().replace(/[-:]|\.\d+/g, "");
  query.set("X-Amz-Credential", query.get("X-Amz-Credential")!.replace(/%2F\d{8}(?=%2F[^%]*%2Fs3%2Faws4_request$)/, `%2F${date.slice(0, 8)}`));
  query.set("X-Amz-Date", date);
  query.set("X-Amz-Expires", String(seconds));
  query.set("response-cache-control", encodeURIComponent(cacheControl));
  return `${place}?${joined(query)}&X-Amz-Signature=${signature(place, query, secret)}`;
}

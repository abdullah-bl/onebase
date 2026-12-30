// Live query results sent as what changed since the last one (docs/client-protocol.md, "Deltas").
//
// A delta edits the result's JSON as text: the client copies ranges of the text it has, adds the new
// parts and parses the outcome, so it works for any value and gives exactly what the whole result
// would have. Every delta is tried here first, on the same text the client has: one that doesn't give
// the new result is never sent.

// Deltas are for a small change in a large result. Everything else goes whole, as it always did.
/** Results shorter than this always go whole: they fit in a few packets, so there is little to win. */
export const MIN_CHARS = 4096;
/** A delta message is at most this part of the whole result, or the whole result goes. */
const AT_MOST = 1 / 10;
/** More new text than this in one edit, and it's worth looking for the rows that changed. */
const ONE_EDIT = 512;
/** What a delta message says besides its edits: two tags and a checksum. */
const DELTA_OVERHEAD = 120;
/** Between two rows of a list, as JSON.stringify writes them. It may also occur elsewhere; that costs size at most. */
const BETWEEN_ROWS = "},{";

/** Copy these characters of the old text (from, to), or add this new text. */
type Edit = [from: number, to: number] | string;

/** How many characters two texts have in common at the start (or, with `end`, at the end), up to `max`. */
function inCommon(a: string, b: string, max: number, end = false): number {
  const part = (s: string, from: number, to: number) => (end ? s.slice(s.length - to, s.length - from) : s.slice(from, to));
  let same = 0;
  while (same < max) {
    // Halves what is left, comparing only the part not compared yet.
    const next = (same + max + 1) >> 1;
    if (part(a, same, next) === part(b, same, next)) same = next;
    else max = next - 1;
  }
  return same;
}

const isHighSurrogate = (code: number) => (code & 0xfc00) === 0xd800;

/** One edit: everything before the first difference and after the last one stays. */
function splice(a: string, b: string): Edit[] {
  const shorter = Math.min(a.length, b.length);
  let start = inCommon(a, b, shorter);
  let end = inCommon(a, b, shorter - start, true);
  // Never between the two halves of a character.
  if (start && isHighSurrogate(a.charCodeAt(start - 1))) start--;
  if (end && isHighSurrogate(a.charCodeAt(a.length - end - 1))) end--;
  return [[0, start], b.slice(start, b.length - end), [a.length - end, a.length]];
}

/** Where the rows of the lists in a result begin and end: between the first `[{` and the last `}]`. */
function rowsOf(json: string) {
  const from = json.indexOf("[{") + 2;
  const to = json.lastIndexOf("}]");
  return from >= 2 && to >= from ? { from, to, rows: json.slice(from, to).split(BETWEEN_ROWS) } : null;
}

/** Row by row, for several changes, or rows that moved: rows found in the old text are copied. Null when too little is. */
function byRow(a: string, b: string): Edit[] | null {
  const old = rowsOf(a);
  const now = rowsOf(b);
  if (!old || !now) return null;
  const starts: number[] = [];
  const at = new Map<string, number>();
  for (let i = 0, pos = old.from; i < old.rows.length; i++) {
    starts.push(pos);
    pos += old.rows[i]!.length + BETWEEN_ROWS.length;
    if (!at.has(old.rows[i]!)) at.set(old.rows[i]!, i);
  }
  const edits: Edit[] = [];
  let fresh = 0;
  const copy = (from: number, to: number) => {
    const last = edits.at(-1);
    if (typeof last === "object" && last[1] === from) last[1] = to;
    else edits.push([from, to]);
  };
  const add = (text: string) => {
    fresh += text.length;
    if (typeof edits.at(-1) === "string") edits[edits.length - 1] += text;
    else edits.push(text);
  };
  const head = b.slice(0, now.from);
  if (a.startsWith(head) && old.from === now.from) copy(0, now.from);
  else add(head);
  let previous = -1;
  for (let i = 0; i < now.rows.length; i++) {
    const row = now.rows[i]!;
    // The row after the last one copied, if that's what comes next: equal rows stay in one range.
    const found = old.rows[previous + 1] === row ? previous + 1 : at.get(row);
    // Too much new, or too many pieces (each takes a few characters to name), to come out smaller.
    if (fresh + edits.length * 4 > b.length * AT_MOST) return null;
    if (found === undefined) {
      add(i ? BETWEEN_ROWS + row : row);
      continue;
    }
    // With the separator before it, when there is one in both.
    if (i && !found) add(BETWEEN_ROWS);
    copy(starts[found]! - (i && found ? BETWEEN_ROWS.length : 0), starts[found]! + row.length);
    previous = found;
  }
  const tail = b.slice(now.to);
  if (a.slice(old.to) === tail) copy(old.to, a.length);
  else add(tail);
  return edits;
}

const added = (edits: Edit[]) => edits.reduce((n, e) => n + (typeof e === "string" ? e.length : 0), 0);

/** Whether these edits make exactly `b` of `a`. */
function give(a: string, edits: Edit[], b: string): boolean {
  let at = 0;
  for (const e of edits) {
    const part = typeof e === "string" ? e : a.slice(e[0], e[1]);
    if (b.slice(at, at + part.length) !== part) return false;
    at += part.length;
  }
  return at === b.length;
}

/**
 * The edits that turn one result's JSON into the next one's, as the message carries them (two numbers
 * copy, a string adds); null when they aren't far smaller than it. Takes time in proportion to the
 * texts, whatever changed.
 */
export function editsBetween(a: string, b: string): string | null {
  if (b.length < MIN_CHARS) return null;
  let edits = splice(a, b);
  if (added(edits) > ONE_EDIT) {
    const rows = byRow(a, b);
    if (rows && added(rows) < added(edits)) edits = rows;
  }
  const text = JSON.stringify(edits.filter((e) => typeof e === "string" || e[1] > e[0]).flat());
  if (text.length + DELTA_OVERHEAD > b.length * AT_MOST) return null;
  return give(a, edits, b) ? text : null;
}

/** A checksum of every character, which the client makes too, of the text it put together, before it shows any of it. */
export function checksum(text: string): number {
  let h = text.length;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** One successful result of a live query, shared by everyone who gets it: what's made from it is made once. */
export class LiveResult {
  private named: string | null | undefined;
  private delta: { from: string; text: string | null } | null = null;

  /** `json` is the value as JSON. */
  constructor(readonly json: string) {}

  /**
   * Names this exact result; null for one too small to need it. It's a hash of the content, so equal
   * tags mean equal results, whichever server, process or user they came from, and nothing else does.
   */
  get tag(): string | null {
    if (this.named === undefined) {
      this.named = this.json.length < MIN_CHARS ? null : new Bun.CryptoHasher("sha256").update(this.json).digest("base64url").slice(0, 22);
    }
    return this.named;
  }

  /** The rest of a message that turns `from` into this result, or null when the whole result is the better message. */
  since(from: LiveResult): string | null {
    if (this.delta?.from !== from.tag) {
      const edits = editsBetween(from.json, this.json);
      this.delta = { from: from.tag!, text: edits && `"from":"${from.tag}","tag":"${this.tag}","check":${checksum(this.json)},"delta":${edits}` };
    }
    return this.delta!.text;
  }

  /** Lets go of the delta, which most likely nobody asks for again. */
  forget() {
    this.delta = null;
  }
}

/** What a connection was last sent for one of its live queries, when it asked for deltas. */
export class Sent {
  private result: LiveResult | null = null;
  private by: object | null = null;

  /** `tag`: the result the client says it has, from an earlier connection. */
  constructor(private tag: string | null) {}

  /**
   * The message that brings the client up to date, called when it is sent. `by` stands for one run of
   * the subscription as one user: a delta never builds on what another one sent.
   */
  message(id: number, result: LiveResult, by: object): string {
    const start = `{"type":"update","id":${JSON.stringify(id ?? null)},"ok":true,`;
    const { result: last, tag: had } = this;
    const mine = this.by === by;
    this.tag = result.tag;
    this.result = result.tag === null ? null : result;
    this.by = by;
    if (result.tag === null) return `${start}"value":${result.json}}`;
    if (had === result.tag) return `${start}"same":"${had}"}`;
    const delta = mine && last ? result.since(last) : null;
    return delta ? `${start}${delta}}` : `${start}"tag":"${result.tag}","value":${result.json}}`;
  }

  /** The client was sent an error: whatever comes next goes whole. */
  clear() {
    this.tag = null;
    this.result = null;
  }
}

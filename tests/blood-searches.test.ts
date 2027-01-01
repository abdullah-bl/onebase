import { expect, test } from "bun:test";
import { restOf } from "../blood/js/searches";

// A mutation that goes through a list and searches with each: what it will ask with the rest is worked out from two of them. A wrong
// guess only costs time, so the comparisons in blood/compare wouldn't notice one.

const WORDS = ["Ann", "Bo", "Cy", "Dee", "Ann", "Flo"];
const ids = WORDS.map((_, i) => `abcdefghij01234567${i}z`);
const docs = WORDS.map((word, i) => ({ id: ids[i]!, text: JSON.stringify({ n: i * 3 + 9, word, x: { y: i % 2 === 0 }, same: 5 }) }));
const list = { sql: "list", params: [], at: 0, found: ids.map((id) => ({ id })) };
type Key = (doc: any, id: string) => unknown;

/** What's guessed when the one at `at` has just been asked for, and what would be right. `skip`: those that the app left out. */
function guess(key: Key, at: number, { json = true, skip = [] as number[] } = {}) {
  const params = (i: number) => {
    const value = key(JSON.parse(docs[i]!.text), ids[i]!);
    return [json ? JSON.stringify(value) : value, 7];
  };
  const asked = ids.slice(0, at + 1).flatMap((_, i) => (skip.includes(i) ? [] : [{ sql: "each", params: params(i), at: 0 }]));
  const got = restOf({ sql: "each", params: params(at) }, [list, ...asked], (id) => docs.find((d) => d.id === id)).map((m) => m.params);
  return { got, right: ids.slice(at + 1).map((_, i) => params(at + 1 + i)) };
}

const keys: [string, Key, boolean?][] = [
  ["its id", (_, id) => id],
  ["its id, as it is", (_, id) => id, false],
  ["a number and its id", (d, id) => `${d.n} of ${id}`],
  ["a number in a text", (d) => `n${d.n}!`],
  ["a number", (d) => d.n, false],
  ["a little more than a number", (d) => d.n + 1],
  ["a little less than a number, as it is", (d) => d.n - 2.5, false],
  ["a word in small letters", (d) => `who:${d.word.toLowerCase()}`],
  ["several of them", (d, id) => `${d.word.toUpperCase()}-${d.n}-${id}`],
];
for (const [name, key, json] of keys) {
  test(`the rest of a list is known: ${name}`, () => {
    for (const at of [1, 2, 3]) {
      const { got, right } = guess(key, at, { json });
      expect(got).toEqual(right);
    }
  });
}

test("also if the app left one out", () => {
  const { got, right } = guess((d, id) => `${d.n} of ${id}`, 2, { skip: [1] });
  expect(got).toEqual(right);
});

test("nothing is guessed if nobody can know it", () => {
  const mixed = (id: string) => String(Bun.hash(id));
  for (const key of [(_: unknown, id: string) => mixed(id), (_: unknown, id: string) => `${mixed(id)} of ${id}`]) expect(guess(key, 2).got).toEqual([]);
});

// Live queries over totals. The aggregate component keeps counts and sums of many items in one
// tree, whose top document changes with every item. Going by documents alone, one new score would
// re-run every player's "my rank". So its queries also say which items their answer depends on
// (a Cover), its writes say which item came and went (ItemChange), and only the queries for which
// that makes a difference re-run. Both are plain data: they travel to query workers and other
// servers. A write that doesn't say, from an older server for example, affects every query.

import { before, type Edge, type Item } from "../components/aggregate/btree";
import type { DatabaseImpl, ReadSet } from "./database";

/** The items from one edge to another (all of them without edges), and what about them the answer depends on. */
export type Cover = { of: "items" | "count" | "sum"; from?: Edge; to?: Edge };
export type ItemChange = { removed?: Item; added?: Item };

/**
 * Could the change make a difference? A move within the covered items leaves their count as it was.
 * Items count the way the answers do: before `to`, less those before `from`.
 */
export function changesCovered(cover: Cover, { removed, added }: ItemChange): boolean {
  const weight = (x: Item) => (!cover.to || before(cover.to)(x) ? 1 : 0) - (cover.from && before(cover.from)(x) ? 1 : 0);
  const out = removed ? weight(removed) : 0;
  const into = added ? weight(added) : 0;
  if (cover.of === "items") return out !== 0 || into !== 0;
  if (cover.of === "count") return into !== out;
  // Fractions are rounded in the order they're added up, so any change may show in the last digits.
  if ([removed, added].some((x) => x && !Number.isSafeInteger(x.s))) return true;
  return into * (added?.s ?? 0) !== out * (removed?.s ?? 0);
}

/**
 * ctx.totals.read() of a component's queries: runs `read`, and files what it read under the covers
 * it returns instead of under each document. For that, every change to any of those documents must
 * come with a ctx.totals.patch() of a document in a range (not one read by id) that it read.
 */
export function totalsReader(db: DatabaseImpl) {
  return {
    async read<T>(read: (db: DatabaseImpl) => Promise<{ value: T; covers?: Cover[] }>): Promise<T> {
      const reads = db.readSet;
      if (!reads) return (await read(db)).value;
      const own: ReadSet = { ids: new Set(), ranges: [] };
      let covers: Cover[] | undefined;
      try {
        const result = await read(db.withReadSet(own));
        covers = result.covers;
        return result.value;
      } finally {
        if (covers) for (const range of own.ranges) reads.ranges.push(...covers.map((cover) => ({ ...range, cover })));
        else {
          for (const id of own.ids) reads.ids.add(id);
          reads.ranges.push(...own.ranges);
        }
      }
    },
  };
}

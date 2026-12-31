// How the components' clean-ups delete old rows: a portion to a transaction, since every other
// write waits for that one, and the next portion soon after, until nothing old is left.

/** What one transaction deletes: about this many rows, or about this much of them (as JSON). */
const PORTION_ROWS = 250;
const PORTION_CHARS = 4 * 2 ** 20;
/** The first few show how large the rows are, before many are read. */
const FIRST_ROWS = 10;
const AT_ONCE = 500;

/** The pause before the next portion, so that other writes get their turn. */
export const PORTION_PAUSE_MS = 100;
/** The clean-up a cron starts every minute goes on for this long: the next one finds it finished, so they don't add up. */
export const CLEANUP_MS = 50_000;

/** Deletes rows many at a time: one after another, each would take a trip to a remote database. All of them at once would take much memory. */
export async function deleteAll(db: any, rows: { _id: any }[]) {
  for (let i = 0; i < rows.length; i += AT_ONCE) await Promise.all(rows.slice(i, i + AT_ONCE).map((row) => db.delete(row._id)));
}

/** Deletes a portion of what `next` finds: about `n` rows, fewer if there are no more. Returns whether there may be more after it. */
export async function deletePortion(db: any, next: (n: number) => Promise<{ _id: any }[]>): Promise<boolean> {
  let deleted = 0;
  let chars = 0;
  let n = FIRST_ROWS;
  // Past half of it, the few that would still fit aren't worth the trips.
  while (n >= 1 && deleted < PORTION_ROWS / 2) {
    const rows = await next(n);
    if (!rows.length) return false;
    await deleteAll(db, rows);
    deleted += rows.length;
    for (const row of rows) chars += JSON.stringify(row).length;
    n = Math.floor(Math.min(n * 5, PORTION_ROWS - deleted, ((PORTION_CHARS - chars) * deleted) / chars));
  }
  return true;
}

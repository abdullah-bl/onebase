// What a write leaves to do once it's committed and everyone has heard of it: deleting files' bytes.
// With S3 that's slow and may fail, so nobody waits for it and nobody gets its errors. What isn't done
// here, or is dropped, is the sweep's: see Runtime.finish().

/** S3 deletes that run at the same time: enough to keep up with an app that deletes files all day, and a quarter of the connections Bun opens at most. */
const AT_ONCE = 64;
/** After this many failures in a row it's down, and the rest needn't try. */
const DOWN_AFTER = 16;
/** Beyond this (S3 hangs, say) nothing more is kept in memory. */
const MAX_WAITING = 50_000;
/** Work that doesn't wait for anything (files on disk) lets others go first after this long. */
const TURN_MS = 5;

export type AfterCommitWork = () => Promise<void> | void;

/** How many weren't done: they failed (`error` is the last one's), or were dropped. */
export type Result = { left: number; error?: unknown };

type Batch = Result & { works: AfterCommitWork[]; next: number; open: number; over: () => void };

export class AfterCommit {
  /** Those with work that hasn't started. */
  private batches: Batch[] = [];
  private waiting = 0;
  private running = 0;
  /** Since the last success. */
  private failures = 0;
  private stopped = false;

  /** Starts `works` in the background. Resolves when each has been done, has failed or was dropped; never rejects. */
  run(works: AfterCommitWork[]): Promise<Result> {
    return new Promise((resolve) => {
      const kept = this.stopped ? [] : works.slice(0, Math.max(0, MAX_WAITING - this.waiting));
      const batch: Batch = { works: kept, next: 0, open: kept.length, left: works.length - kept.length, over: () => resolve({ left: batch.left, error: batch.error }) };
      if (!kept.length) return batch.over();
      this.batches.push(batch);
      this.waiting += kept.length;
      while (this.waiting && this.running < AT_ONCE) void this.work();
    });
  }

  /** Drops what hasn't started, now and from now on. */
  stop() {
    this.stopped = true;
    this.drop();
  }

  private drop() {
    this.waiting = 0;
    for (const batch of this.batches.splice(0)) {
      const dropped = batch.works.length - batch.next;
      batch.left += dropped;
      this.ended(batch, dropped);
    }
  }

  private ended(batch: Batch, works: number) {
    batch.open -= works;
    if (!batch.open) batch.over();
  }

  private async work() {
    this.running++;
    let turn = performance.now();
    while (this.waiting) {
      const batch = this.batches[0]!;
      const work = batch.works[batch.next++]!;
      this.waiting--;
      if (batch.next === batch.works.length) this.batches.shift();
      try {
        await work();
        this.failures = 0;
      } catch (error) {
        batch.error = error;
        batch.left++;
        if (++this.failures >= DOWN_AFTER) this.drop();
      }
      this.ended(batch, 1);
      if (performance.now() - turn > TURN_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        turn = performance.now();
      }
    }
    this.running--;
  }
}

// confirmUpload() with S3 copies the upload to its file's own key, and that takes as long as S3 does. A mutation has the
// write lock while it runs, so every other write would wait for S3 too. So a mutation that needs a file that isn't copied
// yet is given up, and nothing of it is saved. The file is copied without the lock, and then the mutation runs again from
// the start, as after a conflict on Postgres. This time it finds the copy.

import { OnebaseError } from "./database";
import { Semaphore } from "./driver";
import type { BlobBackend, BlobStat } from "./files";
import { alreadyFinished, repeatedErrors } from "./guard";
import { TimeLimitError } from "./limits";

/**
 * A mutation runs again for files this often, all that it asks for together counting as once. The rest it copies with the
 * lock held: one that confirms many files one after another does all of it again each time.
 */
const MAX_AGAIN = 20;

/** The bytes go through this server, up to about 25 MB of a file at a time. Larger files than Bun sends in one piece are copied two at a time. */
const LARGE = 5 * 1024 * 1024;
const LARGE_AT_ONCE = 2;
const SMALL_AT_ONCE = 16;

/**
 * Bun's client waits for S3 forever. A HEAD that takes longer than `statMs` fails here, and so does a copy that takes
 * `copyMs` longer than it would at this many bytes per ms.
 */
const LIMITS = { statMs: 30_000, copyMs: 60_000 };
const SLOWEST = 500;

type Outcome = { stat: BlobStat | null } | { error: unknown };

/** An upload that's being copied, or was, for the calls that confirm it. `outcome.stat` is null when there was nothing to copy. */
type Copy = { users: number; running?: Promise<void>; outcome?: Outcome };

async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OnebaseError(`confirmUpload(): ${what} took longer than ${Math.round(ms / 1000)}s.`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The copies being made now. Calls that confirm the same upload at the same time share one: a second copy could replace
 * the file once the first has been checked and saved, with whatever the client has sent since.
 */
export class UploadCopies {
  private readonly copies = new Map<string, Copy>();
  private readonly small = new Semaphore(SMALL_AT_ONCE);
  private readonly large = new Semaphore(LARGE_AT_ONCE);
  /** By connection: until when its next mutation has to wait. See Confirming.begin(). */
  readonly lines = new WeakMap<object, Promise<void>>();

  constructor(
    private readonly backend: BlobBackend,
    private readonly limits = LIMITS,
  ) {}

  /**
   * Runs a call that may confirm uploads, again once those it lacked are copied. `owner`: the connection it came from, if any,
   * whose mutations are saved in the order they came.
   */
  async run<T>(owner: object | undefined, once: (confirming: Confirming) => Promise<T>): Promise<T> {
    const confirming = new Confirming(this, owner);
    try {
      for (;;) {
        try {
          return await once(confirming);
        } catch (err) {
          if (!(await confirming.again(err))) throw err;
        }
      }
    } finally {
      confirming.end();
    }
  }

  use(id: string): Copy {
    let copy = this.copies.get(id);
    if (!copy) this.copies.set(id, (copy = { users: 0 }));
    copy.users++;
    return copy;
  }

  /** Nobody else may start a copy before every call that uses this one is over. */
  drop(id: string, copy: Copy) {
    if (!--copy.users && this.copies.get(id) === copy) this.copies.delete(id);
  }

  /** Makes the copy, if nobody does or did. Never rejects. */
  make(id: string, copy: Copy): Promise<void> {
    return (copy.running ??= this.copy(id, copy).then(
      (stat) => void (copy.outcome ??= { stat }),
      (error) => void (copy.outcome ??= { error }),
    ));
  }

  /** For a write that wasn't started with run(), as when a table hook of the dashboard's edit confirms something: it waits for S3 with the lock held. */
  async now(id: string): Promise<BlobStat | null> {
    const copy = this.use(id);
    try {
      await this.make(id, copy);
      return result(copy.outcome!);
    } finally {
      this.drop(id, copy);
    }
  }

  /** Deletes an upload that was refused, wherever its bytes are. Nobody may confirm it with the copy made before. */
  async remove(id: string) {
    const copy = this.use(id);
    copy.outcome = { stat: null };
    const removing = [this.backend.direct?.remove(id), this.backend.remove(id)];
    // The call may be over before S3 has answered both. Until then nobody may copy the upload again: the new copy would be
    // deleted. If S3 never answers, that's until the URL expires, since the request may still arrive.
    void Promise.allSettled(removing).then(() => this.drop(id, copy));
    await Promise.all(removing);
  }

  /**
   * Copies an upload's staged bytes to the file's own key and returns what is there now (null: nothing was staged). The copy
   * is what gets checked, not the staged object: the client can PUT to that again at any time, but only the server writes
   * the file's key.
   */
  private async copy(id: string, copy: Copy): Promise<BlobStat | null> {
    const direct = this.backend.direct!;
    const staged = await within(this.limits.statMs, direct.stat(id), "looking for the upload");
    if (!staged) return null;
    await (staged.size > LARGE ? this.large : this.small).run(() => {
      const work = direct.promote(id, staged.contentType);
      // One that takes too long goes on all the same: until it's over, nobody may start another.
      copy.users++;
      const over = () => this.drop(id, copy);
      work.then(over, over);
      return within(this.limits.copyMs + staged.size / SLOWEST, work, "copying the upload");
    });
    const copied = await within(this.limits.statMs, this.backend.stat(id), "looking for the copy");
    // The size is the copy's; the type is the one the copy was written with (the store may add a
    // charset to what it reports, and downloads are served with the recorded type anyway).
    return copied && { size: copied.size, contentType: staged.contentType };
  }
}

function result(outcome: Outcome): BlobStat | null {
  if ("error" in outcome) throw outcome.error;
  return outcome.stat;
}

/** One call that may confirm uploads, however often it runs. */
export class Confirming {
  private readonly held = new Map<string, Copy>();
  /** This run needs something first, so it may not be saved. */
  early: OnebaseError | null = null;
  private times = 0;
  /** The mutation before this one in its connection's line, while it isn't over. */
  private ahead: Promise<void> | null = null;
  /** Lets the next one in line go. Null: not in line. */
  private leave: (() => void) | null = null;
  private over = false;

  constructor(
    private readonly copies: UploadCopies,
    private readonly owner?: object,
  ) {}

  /** At the start of every run. Without S3, a connection's mutations are saved in the order they came: one that came later doesn't overtake one that waits for S3. */
  begin() {
    this.early = null;
    if (this.owner && !this.leave) {
      this.ahead = this.copies.lines.get(this.owner) ?? null;
      if (this.ahead) this.join();
    }
    if (this.ahead) throw this.giveUp("an earlier mutation of this connection isn't done yet");
  }

  /** What was copied for an upload that isn't confirmed yet. Throws when it hasn't been, and the call runs again. */
  async copied(id: string): Promise<BlobStat | null> {
    if (this.over) throw alreadyFinished(); // its time was up while it asked the database
    let copy = this.held.get(id);
    // From now on, while it can't have been confirmed by anyone else: see UploadCopies.drop().
    if (!copy) this.held.set(id, (copy = this.copies.use(id)));
    if (!copy.outcome) {
      if (this.times < MAX_AGAIN) {
        if (this.owner && !this.leave) this.join();
        throw this.giveUp(`upload "${id}" has to be copied first`);
      }
      await this.copies.make(id, copy);
    }
    return result(copy.outcome!);
  }

  /** At the end of every run: one whose function caught the error isn't saved either. */
  check() {
    if (this.early) throw this.early;
  }

  /** After a run that failed: waits for what it lacked. False when that isn't why it failed. */
  async again(err: unknown): Promise<boolean> {
    if (!this.early || err instanceof TimeLimitError) return false;
    if (this.ahead) {
      await this.ahead;
      this.ahead = null;
      return true;
    }
    this.times++;
    await Promise.all([...this.held].map(([id, copy]) => this.copies.make(id, copy)));
    return true;
  }

  end() {
    this.over = true;
    for (const [id, copy] of this.held) this.copies.drop(id, copy);
    this.leave?.();
  }

  private giveUp(why: string): OnebaseError {
    this.early = new OnebaseError(`This mutation runs again: ${why}.`);
    repeatedErrors.add(this.early);
    return this.early;
  }

  private join() {
    const { lines } = this.copies;
    const owner = this.owner!;
    const over = new Promise<void>((resolve) => (this.leave = resolve)).then(() => {
      if (lines.get(owner) === over) lines.delete(owner);
    });
    lines.set(owner, over);
  }
}

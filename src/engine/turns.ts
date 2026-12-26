// Turn-taking inside a mutation. Its transaction is one line of statements, and a nested mutation
// is a savepoint in that line: undoing one undoes every statement after it, whoever sent them, and
// ending one ends those that began later. So while a nested mutation runs, everything else its
// caller started waits: other nested mutations, and the caller's own reads and writes.
//
// Each running mutation has its own Turns, and what a nested one does goes through its own, never
// through its caller's. So a nested mutation can call others without waiting for itself.

import { alreadyFinished } from "./guard";

export class Turns {
  /** The function's own writes running now. */
  private writing = 0;
  /** Whether a nested mutation (or a table hook) has its turn. */
  private nesting = false;
  private readonly queue: { nested: boolean; start: () => void }[] = [];
  /** The function has returned or thrown: it may start nothing more. */
  private closed = false;
  /** Its writes are being undone: what it started may not go on either. */
  private failed = false;
  private reason: unknown;
  private inner: Turns | null = null;
  private idle: (() => void) | null = null;

  /** One of the function's own writes, however many statements it takes. */
  async write<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw this.refusal();
    if (this.nesting || this.queue.length) await this.turn(false);
    else this.writing++;
    try {
      if (this.failed) throw this.refusal();
      return await fn();
    } finally {
      this.writing--;
      this.next();
    }
  }

  /** One statement that reads: it runs right away unless a nested mutation is ahead of it, half done. */
  read<T>(fn: () => Promise<T>): Promise<T> {
    return this.closed || this.nesting || this.queue.length ? this.write(fn) : fn();
  }

  /** Something that uses savepoints: it has the transaction to itself. */
  async nest<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw this.refusal();
    if (this.nesting || this.writing || this.queue.length) await this.turn(true);
    else this.nesting = true;
    try {
      if (this.failed) throw this.refusal();
      return await fn();
    } finally {
      this.nesting = false;
      this.next();
    }
  }

  /** The turns of a mutation nested in this one, which has its turn now. */
  begin(): Turns {
    if (this.failed) throw this.refusal();
    return (this.inner = new Turns());
  }

  /** The function returned. What it started without awaiting still finishes; nothing new may start. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.writing || this.nesting) await new Promise<void>((resolve) => (this.idle = resolve));
  }

  /** The function failed: everything it still has going is refused, down to the mutations nested in it. */
  abort(reason?: unknown): void {
    this.closed = this.failed = true;
    this.reason ??= reason;
    this.inner?.abort(reason);
  }

  private refusal(): unknown {
    return this.reason ?? alreadyFinished();
  }

  private turn(nested: boolean): Promise<void> {
    return new Promise((start) => this.queue.push({ nested, start }));
  }

  /** Starts whoever is next: a nested mutation by itself, or all the reads and writes ahead of one. */
  private next() {
    while (this.queue.length && !this.nesting && !(this.queue[0]!.nested && this.writing)) {
      const { nested, start } = this.queue.shift()!;
      if (nested) this.nesting = true;
      else this.writing++;
      start();
    }
    if (!this.writing && !this.nesting) this.idle?.();
  }
}

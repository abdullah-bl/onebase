/** What engines/quickjs.c does for the script. The names are explained there. */
export type Native = {
  /** `kind`: 0 changes something, 1 gets a row, 2 all of them. With 4 added, it reads what has been committed. */
  sql(kind: number, statement: number, sql: string | null, params: unknown[]): any;
  /** The `doc` in each row. */
  documents(rows: any[]): any[];
  /** A message to the Blood half: `about` is JSON, `value` anything, or bytes that go as they are. */
  emit(about: string, value: unknown): void;
  /** newId() in ids.ts. */
  id(table?: string): string;
  /** Whether validate() in values.ts finds nothing wrong. false: it does, or it has to look. `tables`: its idTable, or null if a table's name is its own. */
  fits(validator: unknown, value: unknown, tables: ((table: string) => string) | null | undefined): boolean;
  /** The text a document is stored as. undefined: onebase's own code has to look at it. */
  stored(document: unknown): string | undefined;
  /** The same properties again, getters included, but `value` in the last one. */
  copy<T extends object>(object: T, value: unknown): T;
  /**
   * A promise for the value, after as many rounds of the queue of jobs as onebase's functions would have taken. What runs side by
   * side in an app depends on that.
   */
  soon<T>(rounds: number, value: T): Promise<T>;
  /** The same, but it calls `over` after those rounds, and answers `left` rounds later. `failed`: the value is an error. */
  soon<T>(rounds: number, value: T, over: () => void, left: number, failed?: boolean): Promise<T>;
  /** Calls `fn` after some rounds, and answers with what it returned after some more. `over` is called just before the answer. */
  after<T>(rounds: number, fn: () => T, more: number, over?: () => void): Promise<T>;
  /** The errors that nobody has handled, each followed by what native.context() was then. undefined: there are none. */
  strays(): unknown[] | undefined;
  /** Calls `fn` after some rounds, or returns false: nothing else is queued, so there's nothing to wait for. */
  wait(rounds: number, fn: () => void): boolean;
  /** Calls `fn` once nothing else is queued, or returns false: that's now. */
  last(fn: () => void): boolean;
  /** promise.then(ok, failed). false: it isn't a promise. */
  settled(promise: unknown, ok: (value: any) => void, failed: (err: unknown) => void): boolean;
  /** Runs a module, whose import.meta is `meta`. `modules` returns the exports of what it imports. */
  module(code: string, name: string, meta: object, modules: (name: string) => object): Promise<unknown>;
  /** The exports of a module that has run, or undefined. The engine lets go of it. */
  moduleOver(name: string): { default?: unknown } | undefined;
  /** What runs now may go on for this many ms from now, or with 0 without end. Returns how long it could have before. */
  patience(ms: number): number;
  /** What runs now is stopped after this many ms if anybody waits for the engine, and stopped() is told 5. With 0 it isn't. `others`: somebody does wait. */
  hurry(ms: number, others: boolean): void;
  /** ctx.db.query() of a table by its number: see engines/hot.c. */
  query(db: object, table: number): unknown;
  /** The app's tables, as JSON, and what those queries need from fast.ts. false: the engine can't take queries of them. */
  tables(json: string, limits: object, ...hosts: ((...args: any[]) => unknown)[]): boolean;
  /** Whether it's a plain object without an id or a creation time. */
  plain(value: unknown): boolean;
  /**
   * The text a write stores: 0, a new document; 1, `before` with the fields of `value`; 2, `value` in its place. null for 3, nothing any more.
   * undefined: onebase's own code has to look at it.
   */
  change(how: 0 | 1 | 2 | 3, table: number, id: string, before: object | null, value: unknown, validator: unknown): string | null | undefined;
  /** What that changes, as keys: see Change in fast.ts. */
  written(): string;
  /** CallBudget.write() for the document change() saw last. false: that has to be asked itself. */
  spend(budget: object): boolean;
  /** A document's row. undefined: it can't be read this way. `on`: as `kind` in sql(). */
  row(on: number, id: string): any;
  /** Inserts, updates or deletes a document: see PUTS in driver.ts. */
  put(which: 1 | 2 | 3, params: unknown[]): void;
  /** change(), spend() and the UPDATE in one. undefined: nothing has happened, and these have to say why. */
  rewrite(how: 1 | 2, table: number, id: string, before: object, value: unknown, validator: unknown, budget: object): string | undefined;
  /** Rejects a promise of the engine's with an error, after some rounds. */
  settle(rounds: number, promise: Promise<unknown>, err: unknown): void;
  /** A promise that fulfil() settles, right away. `failed`: with an error. */
  promise(): Promise<any>;
  fulfil(promise: Promise<unknown>, value: unknown, failed: boolean): void;
  /**
   * From now on the engine runs ordinary queries and mutations of clients itself: see engines/call.c. With what it needs for that, in the order there.
   * A `call` is such a query or mutation, for as long as nothing about it is out of the ordinary.
   */
  runs(needs: unknown[]): void;
  /** The code is another, with these tables: for each its name, its number, whether its documents can be written there, and what they have to be. */
  knows(none: null, generation: number, tables: unknown[]): void;
  /** One of its functions. `slow`: when it takes longer than that. `type`: 0, a mutation that can run there; 1, such a query; 2, any other. `inside`: no client can call it. */
  knows(known: object, name: string, fn: object, handler: unknown, args: object | null | undefined, returns: boolean, slow: number, type: 0 | 1 | 2, inside: boolean): void;
  /** Notes that the app has read the clock or a random number. false: it's no call of the engine's. */
  impure(): boolean;
  /** What a mutation inside another still did is over: see closeInside() in fast.ts. */
  nested(call: object): void;
  /** What such a call is from now on: a Query or Mutation. */
  full(call: object): object;
  /** The getter for a part of ctx, by its number there. */
  part(which: number): () => unknown;
  /** How much more may be noted of what the transaction has done, if the engine has written since the last time. If not, -1. It asks before it does so again. */
  yields(): number;
  /** How many statements it has noted. */
  noted(): number;
  /** Does those that it noted again, from one to before another. */
  redo(from: number, to: number): void;
  /** The transaction is over: it needn't know them any more. */
  forget(): void;
  /** Another write comes after those it has kept. The next ones it keeps are a batch of their own. */
  cut(): void;
  /** Answers a batch, which has been saved. Returns how many there were that nobody else has counted. */
  answer(): number;
  /** A batch, each as a Mutation. */
  kept(): object[];
  /** What it has counted of queries or of mutations for the call log: the second, functions, and some of the calls. undefined: nothing. */
  counts(queries: boolean): [second: number, functions: any[], calls: any[]] | undefined;
  /** A header's name in small letters. undefined: the name or the value is out of the ordinary. */
  header(name: string, value: string): string | undefined;
  /** What a URL is made of, if it's for http or https and reads as it would be printed. undefined: only the script can tell. */
  url(text: string): [scheme: string, host: string, port: string, path: string, query: string] | undefined;
  random<T extends ArrayBufferView>(into: T): T;
  byteLength(text: string): number;
  /** What AsyncLocalStorage holds. With a value, sets it and returns the old one. */
  context(value?: unknown): any;
  /** When the next timer is due, by `now()`. */
  wakeAt(ms: number): void;
  now(): number;
  encode(text: string): Uint8Array<ArrayBuffer>;
  decode(bytes: ArrayBufferView): string;
  writeFile(path: string, bytes: ArrayBufferView, mode?: number): void;
  readFile(path: string, from?: number, to?: number): Uint8Array<ArrayBuffer>;
  /** Adds to a file that comes in pieces, on another thread. It's there once file(path, 5) says that was all. */
  append(id: number, path: string, bytes: ArrayBufferView, first: boolean): void;
  /** 0: its size, or -1. 1: remove it. 2: make a folder. 3, 4: how much the disk has left, and in all. 5, 6: append() is over, or nobody wants what it made. 7: a folder where a server that was killed may have left some. */
  file(path: string, what: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7): number;
  env(): Record<string, string>;
  log(line: string, isError: boolean): void;
  fetch(id: number, method?: string, url?: string, headers?: string, body?: Uint8Array | null, redirects?: boolean): void;
  password(id: number, password: Uint8Array, hash?: string): void;
  /**
   * 0: another connection, whose number it returns. 1: a query; it returns 1 if that's when the statement is prepared. 2: the next
   * notification. 3: closes it. 4: borrows one, of `conn` at most; it returns its number, -1 for a place to open one in, or 0 if
   * there's none, and then the request gets that as its answer. 5: gives it back, or with 0 its place. 6: closes all that nobody
   * uses. 7: forgets a statement. The answers come from finished(). `seconds`: how long the database may take, 0 for as long as it needs.
   */
  postgres(id: number, what: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7, conn: number, sql?: string, params?: (string | null)[], seconds?: number): number;
  /** Waits for the answer, as JSON. null: this server has no Postgres database. undefined: it didn't work. */
  postgresNow(sql: string): string | null | undefined;
  /** Status 2: rows() has the answer. 3: message() has it. */
  finished(): [id: number, status: number, head: string, body: Uint8Array<ArrayBuffer>] | undefined;
  /** The rows that finished() has just told of. As from sql(), `doc` is the whole document if there's an `id` and a `ct` before it. */
  rows(): any[] & { count: number };
  /**
   * A copy of the value for what listen() called `id` in the engine `owner`. false: it can't go as it is, see workers.ts. With a
   * list of large bytes to go with it, it doesn't look, but throws.
   */
  post(owner: number, id: number, about: string, value: unknown, large?: Uint8Array[]): boolean;
  /** The message that finished() has just told of, and the large bytes. */
  message(): [value: any, ...large: Uint8Array<ArrayBuffer>[]];
  /** What this engine is called there. The first is 0. */
  owner(): number;
  digest(name: string, data: ArrayBufferView): Uint8Array<ArrayBuffer>;
  /** Nothing: a new hash. With bytes, adds them. With null, ends it. */
  sha256(): Uint8Array<ArrayBuffer>;
  sha256(state: Uint8Array, data: ArrayBufferView): void;
  sha256(state: Uint8Array, data: null): Uint8Array<ArrayBuffer>;
  hmac(key: ArrayBufferView, data: ArrayBufferView): Uint8Array<ArrayBuffer>;
  verify(digest: string | null, pss: boolean, key: Uint8Array, signature: Uint8Array, data: Uint8Array): boolean;
  sign(digest: string | null, key: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer>;
  aes(seal: boolean, key: Uint8Array, iv: Uint8Array, more: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> | null;
};

export const native: Native = (globalThis as any).onebaseNative;
delete (globalThis as any).onebaseNative; // not for the app

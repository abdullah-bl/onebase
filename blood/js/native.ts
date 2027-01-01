/** What a formatter has written: the text and, for each part of it, ICU's category and field and where it begins and ends. */
type Written = [text: string, ...fields: number[]];
/** What engines/intl.c asks ICU. The names are explained there. What it opens closes when nobody has it any more. */
export type Icu = {
  number(locale: string, skeleton: string): object;
  formatNumber(number: object, value: number | string, parts: boolean): string | Written;
  numbers(locale: string, skeleton: string): object;
  formatNumbers(numbers: object, from: number | string, to: number | string, parts: true): Written;
  digits(currency: string): number;
  plurals(locale: string, ordinal: boolean): object;
  plural(plurals: object, number: object, value: number | string, to?: number | string): string;
  patterns(locale: string): object;
  pattern(patterns: object, skeleton: string): string;
  skeleton(pattern: string): string;
  stylePattern(locale: string, date: number, time: number): string;
  date(locale: string, pattern: string, zone: string): object;
  formatDate(date: object, ms: number, parts: true): Written;
  formatDate(date: object, ms: number, parts: false): string;
  dates(locale: string, skeleton: string, zone: string): object;
  formatDates(dates: object, from: number, to: number, locale: string, zone: string): Written;
  zone(name?: string): string | undefined;
  summer(zone: string, ms: number): boolean;
  zoneName(locale: string, zone: string, summer: boolean): string;
  separator(locale: string, numbering: string): string;
  collator(locale: string, strength: number, level: number, numeric: number, punctuation: number, first: number): object;
  shifted(collator: object): boolean;
  comparer(collator: object): (a: unknown, b: unknown) => number;
  comparing(collators: (locales: any, options: any) => object): (that: string) => number;
  list(locale: string, type: number, width: number): object;
  formatList(list: object, texts: string[], parts: boolean): string | Written;
  relative(locale: string, style: number): object;
  formatRelative(relative: object, value: number, unit: number, always: boolean, parts: boolean): string | Written;
  names(locale: string, dialects: boolean, short: boolean): object;
  name(names: object, what: number, code: string): string | undefined;
  currency(locale: string, code: string, style: number): string | undefined;
  fieldName(patterns: object, field: number, width: number): string;
  locale(what: 0 | 1 | 2 | 3, tag: string): string | undefined;
  keyword(key: string, value: string, legacy: boolean): string | undefined;
  tags(sorts: boolean): string[];
  values(what: number, of: string | object): string[];
  numbering(of: string, byName: boolean): [name: string, digits: string, simple: boolean] | undefined;
  week(locale: string): number[];
  backwards(locale: string): boolean;
  cased(text: string, locale: string, large: boolean): string;
  breaks(locale: string, by: number, text: string): object;
  breakAt(breaks: object, place: number): number[];
  formatter(formatter: object, otherwise: (value: any) => string): (value: any) => string;
  key(options: unknown): string | undefined;
  version(): string;
};

/** What engines/quickjs.c does for the script. The names are explained there. */
export type Native = {
  icu: Icu;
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
  /** The same properties again, getters included, but `value` in the last one. */
  copy<T extends object>(object: T, value: unknown): T;
  /**
   * A promise for the value, after as many rounds of the queue of jobs as onebase's functions would have taken. What runs side by
   * side in an app depends on that.
   */
  soon<T>(rounds: number, value: T): Promise<T>;
  /** The same, but it fails with this error. */
  soon(rounds: number, err: unknown, failed: true): Promise<never>;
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
  /** Values as text that sorts as the database sorts them. undefined: one can't be told. For an `edge` of a part of an index, it's as far as that can be. */
  order(values: unknown[], edge: false, postgres: boolean): string | undefined;
  order(values: unknown[], edge: true, postgres: boolean): string;
  /** An index's name in the keys of what's read and written, for a text with all that makes it another one. */
  token(name: string): string;
  /** Whether a live query has read a part of this index, by its token. Without one, of any. */
  asks(token?: string): boolean;
  /** The app's tables, as JSON, and what those queries need from fast.ts. false: the engine can't take queries of them. */
  tables(json: string, limits: object, ...hosts: ((...args: any[]) => unknown)[]): boolean;
  /** Rejects a promise of the engine's with an error, after some rounds. */
  settle(rounds: number, promise: Promise<unknown>, err: unknown): void;
  /** A promise that fulfil() settles, right away. `failed`: with an error. */
  promise(): Promise<any>;
  fulfil(promise: Promise<unknown>, value: unknown, failed: boolean): void;
  /**
   * From now on the engine runs ordinary queries and mutations of clients itself: see engines/call.c. With what it needs for that, in the order there.
   * A `call` is such a query or mutation, for as long as nothing about it is out of the ordinary.
   */
  /** `tries`: the database is Postgres, and it only tries mutations. */
  runs(needs: unknown[], tries: boolean): void;
  /** The code is another, with these tables: for each its name, its number, whether its documents can be written there, and what they have to be. */
  knows(none: null, generation: number, tables: unknown[]): void;
  /** One of its functions. `slow`: when it takes longer than that. `type`: 0, a mutation that can run there; 1, such a query; 2, any other. `inside`: no client can call it. */
  knows(known: object, name: string, fn: object, handler: unknown, args: object | null | undefined, returns: boolean, slow: number, type: 0 | 1 | 2, inside: boolean): void;
  /** Notes that the app has read the clock or a random number. false: it's no call of the engine's. */
  impure(): boolean;
  /** Runs a query or mutation that an action calls, and tells its `asked`. false: it can't, and nothing has happened. */
  begin(call: object): 0 | 1 | 2;
  /**
   * With Postgres: tries a client's mutation with the documents that are here, a Map of what held.ts keeps. false: it can't. Otherwise a host hears in the
   * same turn if it could, or gets the call itself: then that waits for something, and resume() goes on with it. `look`: took() is to say which documents it asked for.
   */
  attempt(call: object, there: Map<string, unknown>, look: boolean): boolean;
  /** For the one that's tried, something that it waits for. */
  pause(): Promise<void>;
  /** What one waited for is here. As attempt(). */
  resume(call: object, there: Map<string, unknown>): boolean;
  /** The ids of the documents that it waits for. */
  awaited(call: object): string[];
  /** One that waits won't go on. */
  drop(call: object): void;
  /** What that has done: what it wrote as onebase tells other servers, the ids, and then for each change what it is, the id, the table, the creation time and the text. */
  took(): [wrote: string, ids: string[] | undefined, ...changes: any[]];
  /**
   * What the one that's tried has written in this table so far: for each document the id, the creation time, and its fields as text, or null if it's gone.
   * The last counts. undefined: nothing. false: it can't search there.
   */
  own(table: string): unknown[] | undefined | false;
  /** Stops the one that's tried: it needs something that isn't here. */
  leave(): never;
  /** The id of the document that the last one that was tried asked for and that wasn't here, if that's why it left. */
  missed(): string | undefined;
  /** How many documents the one that's tried has got so far: as many as took() would say. */
  loads(): number;
  /** Those that were tried since the last answer() weren't saved, and run again. */
  dropped(): void;
  /** The mutation that it runs, if there's one, goes on in the script: something else wants to write. */
  rests(): void;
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
  /** A process that runs actions which compute for long: see heavy.ts. 0 starts it with the command `text`, 1 tells it a line, 2 stops it. What it says comes to `id` of listen(), with the status 1. 0: it has ended. */
  helper(what: 0 | 1 | 2, id?: number, text?: string): boolean;
  /** How long this turn has taken so far, in ms, if the script itself had a lot to do in it, or else 0. */
  worked(): number;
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
  /** src/temporal.blood's: its numbers, and those of lists, go in and come out in `registers`. Returns 0, or what's wrong below zero. */
  temporal(what: number, ...values: (number | string | number[])[]): number;
  temporalText(what: number, ...values: (number | number[])[]): string;
  temporalZone(name: string): number;
  registers: Float64Array;
  aes(seal: boolean, key: Uint8Array, iv: Uint8Array, more: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> | null;
};

export const native: Native = (globalThis as any).onebaseNative;
delete (globalThis as any).onebaseNative; // not for the app

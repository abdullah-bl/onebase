// Who's online, per room: sessions heartbeat, and the component marks them offline when the
// heartbeats stop. Rooms are live queries, so clients see people come and go.
//
//   // onebase/components.ts
//   export default defineComponents({ here: presence({ auth: true, expose: ["heartbeat", "list"] }) });
//
//   // client, every few seconds, signed in: the user is the caller's identity
//   api.components.here.heartbeat({ room: "lobby", sessionId });
//   // live query
//   useQuery(api.components.here.list, { room: "lobby" }) // [{ id, user, online, lastActive }]

import { componentServer, defineComponent, splitMountOptions, type ComponentFn, type Mount, type MountOptions } from "..";
import { CLEANUP_MS, deletePortion, PORTION_PAUSE_MS } from "../portions";
import { defineSchema, defineTable, type DataModelFromSchema } from "../../schema";
import { OneBaseError, v } from "../../values";

type Config = {
  /** How long after a heartbeat a session is still counted online (default 10_000 ms). */
  heartbeatInterval?: number;
  /** Extra grace before the scheduled check gives up on a session (default 5_000 ms). */
  heartbeatTimer?: number;
  /** How long an offline session stays in `list` before it's forgotten (default 1 hour). */
  offlineRetentionMs?: number;
  /**
   * Brings the listed `lastActive` of a session up to date with every heartbeat, not once a minute
   * (default false). Each heartbeat then sends the room's list to everyone watching it.
   */
  exactLastActive?: boolean;
};

/** Set from the mount's `auth: true`: heartbeats then need a signed-in caller, who is the user. */
type InternalConfig = Config & { userFromAuth?: boolean };

const schema = defineSchema({
  presence: defineTable({
    room: v.string(),
    user: v.string(),
    sessionId: v.string(),
    online: v.boolean(),
    lastActive: v.number(),
    disconnectedAt: v.optional(v.number()),
    /** The heartbeat interval this session last asked for. */
    interval: v.number(),
    /**
     * The session's one live check; a check with any other `at` does nothing. It's the millisecond in
     * which the session's document in `beats` was created (before there was `beats`: when the check is due).
     */
    checkAt: v.optional(v.number()),
  })
    .index("by_room", ["room", "online", "lastActive"])
    .index("by_session", ["sessionId"])
    .index("by_online_disconnectedAt", ["online", "disconnectedAt"]),
  /**
   * The last heartbeat of each online session. Apart from `presence`, which `list` reads: there,
   * every heartbeat would send the whole room to everyone in it.
   */
  beats: defineTable({
    sessionId: v.string(),
    at: v.number(),
    /** When the live check runs next. */
    checkDue: v.number(),
    // As in the session's row, so that its check needn't read that.
    room: v.string(),
    interval: v.number(),
  }).index("by_room", ["room"]),
});

const { query, mutation, internalQuery, internalMutation, internalAction } = componentServer<DataModelFromSchema<typeof schema>, InternalConfig>();

/** The longest `interval` a heartbeat may ask for, so a client can't stay online long after it's gone. */
const MAX_SESSION_INTERVAL = 5 * 60_000;

const intervalFor = (config: Config, override?: number) =>
  Math.max(1_000, override === undefined ? (config.heartbeatInterval ?? 10_000) : Math.min(override, MAX_SESSION_INTERVAL));
const staleAfter = (config: Config, interval: number) => interval + (config.heartbeatTimer ?? 5_000);

/** Online sessions whose `lastActive` one transaction of `refresh` brings up to date. Each sends the room again, so most rooms should fit in one; other writes wait for it (up to 40 ms on SQLite). */
const REFRESH_BATCH = 500;
/** The pause between two of them, so that other writes get their turn. */
const REFRESH_PAUSE_MS = 100;

const rowOf = (db: any, sessionId: string) => db.query("presence").withIndex("by_session", (q: any) => q.eq("sessionId", sessionId)).unique();

/** Ids of beats this server has read lately, by what beatOf looks for. Only a shortcut: what's found by one is checked. */
const beatIds = new Map<string, string>();
const MAX_BEAT_IDS = 50_000;
const beatKey = (sessionId: string, checkAt: number) => `${checkAt} ${sessionId}`;
const rememberBeat = (beat: any) => {
  if (beatIds.size >= MAX_BEAT_IDS) beatIds.clear();
  beatIds.set(beatKey(beat.sessionId, checkOf(beat)), beat._id);
};

/**
 * The session's beat, by the `checkAt` its row has. By its id if this server knows that: ids are random,
 * while beats made one after another are neighbours in an index by time, where on Postgres the heartbeats
 * of several instances would conflict. Otherwise by creation time, because every database looks that up
 * directly: Postgres reads all of a table that's too new to have statistics rather than use an index of its own.
 */
const beatOf = async (db: any, sessionId: string, checkAt: number | undefined) => {
  if (checkAt === undefined) return null;
  const known = beatIds.get(beatKey(sessionId, checkAt));
  let beat = known ? await db.get(known) : null;
  if (beat?.sessionId !== sessionId || checkOf(beat) !== checkAt)
    beat = await db
      .query("beats")
      .withIndex("by_creation_time", (q: any) => q.gte("_creationTime", checkAt).lt("_creationTime", checkAt + 1))
      .filter((q: any) => q.eq(q.field("sessionId"), sessionId))
      .first();
  if (!beat) beatIds.delete(beatKey(sessionId, checkAt));
  else if (beat._id !== known) rememberBeat(beat);
  return beat;
};
/** The `checkAt` that finds this beat. In whole milliseconds: MySQL rounds a stored number's last digits. */
const checkOf = (beat: any) => Math.floor(beat._creationTime);

/**
 * Records a heartbeat, making sure a check is due to mark the session offline if it goes quiet.
 * Mounted with `auth: true`, the user is the caller's identity (`subject`, the user id with
 * built-in auth), and a `user` argument, if any, must match it: otherwise anyone could appear as
 * anyone. Without it, `user` is whatever the caller passes, so only the app's own functions,
 * which set it themselves, should call heartbeat.
 */
const heartbeat = mutation({
  args: { room: v.string(), user: v.optional(v.string()), sessionId: v.string(), interval: v.optional(v.number()) },
  handler: async (ctx, input) => {
    const identity = await ctx.auth.getUserIdentity();
    let user = input.user;
    if (identity) {
      if (user !== undefined && user !== identity.subject) throw new OneBaseError("presence.heartbeat: `user` must be the signed-in user; leave it out.");
      user = identity.subject;
    } else if (ctx.config.userFromAuth) {
      throw new OneBaseError("presence.heartbeat: sign in first (this presence is mounted with auth: true).");
    }
    if (user === undefined) throw new OneBaseError("presence.heartbeat: pass `user`, or mount with auth: true to take it from the caller's identity.");
    const args = { ...input, user };
    const now = Date.now();
    const interval = intervalFor(ctx.config, args.interval);
    const window = staleAfter(ctx.config, interval);
    const row = await rowOf(ctx.db, args.sessionId);
    let beat = await beatOf(ctx.db, args.sessionId, row?.checkAt);
    // A live check re-arms itself, so it covers this heartbeat too. Start a new one only if there's
    // none, the last one is overdue, or a shorter interval needs an earlier one.
    const covered = beat && beat.checkDue > now && beat.checkDue <= now + window;
    if (covered) await ctx.db.patch(beat._id, { at: now, room: args.room, interval });
    else {
      if (beat) await ctx.db.delete(beat._id);
      beat = await ctx.db.get(await ctx.db.insert("beats", { sessionId: args.sessionId, at: now, checkDue: now + window, room: args.room, interval }));
      rememberBeat(beat);
      await ctx.scheduler.runAfter(window, checkSession, { sessionId: args.sessionId, at: checkOf(beat) });
    }
    const session = { room: args.room, user: args.user, online: true, lastActive: now, interval, checkAt: checkOf(beat) };
    if (!row) await ctx.db.insert("presence", { ...session, sessionId: args.sessionId });
    // Written only if it changes, because everyone watching the room is sent the change.
    else if (ctx.config.exactLastActive || !covered || !row.online || row.room !== args.room || row.user !== args.user || row.interval !== interval)
      await ctx.db.patch(row._id, { ...session, disconnectedAt: undefined });
    return null;
  },
});

/** Marks the session offline if it hasn't heartbeat within its window; otherwise checks again when it would go stale. */
const checkSession = internalMutation({
  args: { sessionId: v.string(), at: v.number() },
  handler: async (ctx, { sessionId, at }) => {
    const now = Date.now();
    // Checks again under the same `at`, so the listed row needn't change.
    const again = (delayMs: number) => ctx.scheduler.runAfter(delayMs, checkSession, { sessionId, at });
    const beat = await beatOf(ctx.db, sessionId, at);
    if (beat) {
      const left = beat.at + staleAfter(ctx.config, beat.interval) - now;
      if (left >= 0) {
        await again(left);
        await ctx.db.patch(beat._id, { checkDue: now + left });
        return null;
      }
      await ctx.db.delete(beat._id);
    }
    const row = await rowOf(ctx.db, sessionId);
    if (!row || row.checkAt !== at) return null; // a newer check took over
    if (row.online && !beat) {
      // A session from before there was `beats`: its row has its last heartbeat.
      const left = row.lastActive + staleAfter(ctx.config, row.interval) - now;
      if (left >= 0) {
        await again(left);
        return null;
      }
    }
    await ctx.db.patch(row._id, { checkAt: undefined, ...(row.online ? offline(row, beat, now) : {}) });
    return null;
  },
});

/** What going offline changes in a session's row: its last heartbeat, exactly, and when it was given up on. */
const offline = (row: any, beat: any, now: number) => ({ online: false, lastActive: Math.max(row.lastActive, beat?.at ?? 0), disconnectedAt: now });

/** A listed row to bring up to `at`, or, without that, a beat to forget. */
const late = v.object({ id: v.string(), at: v.optional(v.number()), checkAt: v.optional(v.number()) });
type Late = { id: string; at?: number; checkAt?: number };

/** One page of `refresh`: the rows of online sessions with an older `lastActive` than their beat, and beats no row has. */
const behind = internalQuery({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    const now = Date.now();
    const { page, isDone, continueCursor } = await ctx.db.query("beats").withIndex("by_room").paginate({ cursor: cursor ?? null, numItems: REFRESH_BATCH });
    const found: Late[] = [];
    await Promise.all(
      page.map(async (beat: any) => {
        const row = await rowOf(ctx.db, beat.sessionId);
        if (row?.online && row.checkAt === checkOf(beat)) {
          if (beat.at > row.lastActive) found.push({ id: row._id, at: beat.at, checkAt: row.checkAt });
        } else if (beat.checkDue < now) found.push({ id: beat._id }); // no check did: an older onebase ran in between
      }),
    );
    return { found, cursor: isDone ? undefined : continueCursor };
  },
});

/** Writes what `behind` found, where it still holds. */
const catchUp = internalMutation({
  args: { found: v.array(late) },
  handler: async (ctx, { found }) => {
    const now = Date.now();
    await Promise.all(
      found.map(async ({ id, at, checkAt }) => {
        const doc: any = await ctx.db.get(id as any);
        if (at === undefined) {
          if (doc && doc.checkDue < now) await ctx.db.delete(doc._id);
        } else if (doc?.online && doc.checkAt === checkAt && at > doc.lastActive) await ctx.db.patch(doc._id, { lastActive: at });
      }),
    );
    return null;
  },
});

/**
 * Every minute: brings the listed `lastActive` of online sessions up to their last heartbeat, a
 * room at a time, so a live list hears of all of its sessions' heartbeats once a minute. The beats
 * are read in a query: a mutation that reads what every heartbeat writes would, on a shared
 * database, conflict with them until it gives up.
 */
const refresh = internalAction({
  args: {},
  handler: async (ctx) => {
    const write = async (found: Late[]): Promise<void> => {
      try {
        if (found.length) await ctx.runMutation(catchUp as any, { found });
      } catch (err) {
        // Too many conflicts even so. Half as many documents have fewer than half of them.
        if (found.length < 2) throw err;
        await write(found.slice(0, found.length >> 1));
        await write(found.slice(found.length >> 1));
      }
    };
    let cursor: string | undefined;
    do {
      const page: { found: Late[]; cursor?: string } = await ctx.runQuery(behind as any, { cursor });
      await write(page.found);
      cursor = page.cursor;
      if (cursor) await new Promise((done) => setTimeout(done, REFRESH_PAUSE_MS));
    } while (cursor);
    return null;
  },
});

/** Marks one session offline right away (the tab closed, the user signed out). */
const disconnect = mutation({
  args: { sessionId: v.string() },
  handler: async (ctx, { sessionId }) => {
    const row = await rowOf(ctx.db, sessionId);
    if (!row || !row.online) return false;
    await ctx.db.patch(row._id, offline(row, await beatOf(ctx.db, sessionId, row.checkAt), Date.now()));
    return true;
  },
});

/** A room's sessions, online ones first then most recently active; a live query. */
const list = query({
  args: { room: v.string() },
  handler: async (ctx, { room }) => {
    const rows = await ctx.db.query("presence").withIndex("by_room", (q: any) => q.eq("room", room)).collect();
    return rows
      .sort((a: any, b: any) => Number(b.online) - Number(a.online) || b.lastActive - a.lastActive)
      // Never the sessionId: holding one is what lets a client heartbeat or disconnect that session.
      .map((row: any) => ({ id: row._id as string, user: row.user as string, online: row.online as boolean, lastActive: row.lastActive as number, disconnectedAt: row.disconnectedAt ?? null }));
  },
});

/** Every minute: forgets sessions that have been offline past the retention window, a portion at a time (`until`: a later one). */
const prune = internalMutation({
  args: { until: v.optional(v.number()) },
  handler: async (ctx, { until = Date.now() + CLEANUP_MS }) => {
    const before = Date.now() - (ctx.config.offlineRetentionMs ?? 3_600_000);
    const old = () => ctx.db.query("presence").withIndex("by_online_disconnectedAt", (q: any) => q.eq("online", false).lt("disconnectedAt", before));
    if (Date.now() < until && (await deletePortion(ctx.db, (n) => old().take(n)))) await ctx.scheduler.runAfter(PORTION_PAUSE_MS, prune, { until });
    return null;
  },
});

export const definition = defineComponent({
  name: "presence",
  schema,
  functions: { heartbeat, list, disconnect, checkSession, behind, catchUp, refresh, prune },
  crons: () => [
    { name: "refresh", schedule: { minutes: 1 }, fn: refresh },
    { name: "prune", schedule: { minutes: 1 }, fn: prune },
  ],
});

// ---- Types for the app ----

export type PresenceEntry = { id: string; user: string; online: boolean; lastActive: number; disconnectedAt: number | null };

export type PresenceApi = {
  /** `user` comes from the caller's identity when mounted with `auth: true`; otherwise pass it. */
  heartbeat: ComponentFn<"mutation", (args: { room: string; user?: string; sessionId: string; interval?: number }) => Promise<null>>;
  list: ComponentFn<"query", (args: { room: string }) => Promise<PresenceEntry[]>>;
  disconnect: ComponentFn<"mutation", (args: { sessionId: string }) => Promise<boolean>>;
};

/** Mounts presence: `presence({ heartbeatInterval: 10_000 })`. */
export function presence<const E extends keyof PresenceApi = never>(opts: Config & MountOptions<E> = {}): Mount<PresenceApi, E> {
  const { config, options } = splitMountOptions(opts);
  const internal: InternalConfig = options.auth ? { ...config, userFromAuth: true } : config;
  return definition.mount(internal, options) as unknown as Mount<PresenceApi, E>;
}

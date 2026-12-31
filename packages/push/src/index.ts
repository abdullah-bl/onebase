// Push notifications: a device registry plus APNs and FCM routing. Devices are
// registered by the client (a token follows whoever signed in last — device
// tokens outlive accounts), sends go out from app actions, and dead tokens are
// forgotten the moment a provider reports them.
//
//   // onebase/components.ts
//   export default defineComponents({
//     push: push({
//       apns: { keyId, teamId, privateKey, topic: "com.example.app" },
//       fcm: fcmConfigFromJson(serviceAccountJson),
//     }),
//   });
//
//   // client (exposed)
//   api.components.push.register({ token, subject: userId, platform: "ios", environment: "production" });
//
//   // in an app action
//   await ctx.components.push.sendToUser({ subject: userId, payload: { title, body } });

import { componentServer, defineComponent, splitMountOptions, type ComponentFn, type Mount, type MountOptions } from "onebase/components";
import { OneBaseError, defineSchema, defineTable, type DataModelFromSchema } from "onebase/server";
import { v } from "onebase/values";
import { createApnsClient, type ApnsConfig, type ApnsEnvironment } from "./apns";
import { createFcmClient, type FcmConfig, type FcmMessage } from "./fcm";

export { apnsConfigFromEnv, createApnsClient } from "./apns";
export type { ApnsConfig, ApnsEnvironment, ApnsResult, ApnsSendOptions } from "./apns";
export { createFcmClient, fcmConfigFromJson } from "./fcm";
export type { FcmConfig, FcmMessage, FcmResult, FcmServiceAccount } from "./fcm";

export type PushConfig = {
  apns?: ApnsConfig;
  fcm?: FcmConfig;
};

export type PushPayload = {
  title?: string;
  body?: string;
  sound?: string;
  /** Custom keys delivered alongside the alert. */
  data?: Record<string, string>;
};

const schema = defineSchema({
  devices: defineTable({
    token: v.string(),
    subject: v.string(),
    platform: v.string(),
    environment: v.optional(v.string()),
    locale: v.optional(v.string()),
    createdAtMs: v.number(),
    lastSentAtMs: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_subject", ["subject"]),
});

const { action, internalMutation, mutation, query } = componentServer<DataModelFromSchema<typeof schema>, PushConfig>();

const findDevice = async (ctx: any, token: string) =>
  ctx.db.query("devices").withIndex("by_token", (q: any) => q.eq("token", token)).unique();

const register = mutation({
  args: {
    token: v.string(),
    subject: v.string(),
    platform: v.string(),
    environment: v.optional(v.string()),
    locale: v.optional(v.string()),
  },
  handler: async (ctx, { token, subject, platform, environment, locale }) => {
    if (token.length < 32 || token.length > 512) throw new OneBaseError("That does not look like a device token.");
    if (!["ios", "android", "web"].includes(platform)) throw new OneBaseError(`Unknown platform "${platform}".`);
    const row = await findDevice(ctx, token);
    const patch = { token, subject, platform, environment, locale, createdAtMs: row?.createdAtMs ?? Date.now() };
    if (row) await ctx.db.patch(row._id, patch);
    else await ctx.db.insert("devices", patch);
    return null;
  },
});

const unregister = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const row = await findDevice(ctx, token);
    if (row) await ctx.db.delete(row._id);
    return null;
  },
});

/** A subject's devices; a live query. */
const listDevices = query({
  args: { subject: v.string() },
  handler: async (ctx, { subject }) => {
    const rows = await ctx.db.query("devices").withIndex("by_subject", (q: any) => q.eq("subject", subject)).collect();
    return rows.map((row: any) => ({
      token: row.token as string,
      platform: row.platform as string,
      environment: (row.environment as string | undefined) ?? "production",
      locale: (row.locale as string | undefined) ?? null,
    }));
  },
});

const forget = internalMutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const row = await findDevice(ctx, token);
    if (row) await ctx.db.delete(row._id);
    return null;
  },
});

function apnsPayload(payload: PushPayload): object {
  return {
    aps: {
      ...(payload.title || payload.body ? { alert: { ...(payload.title ? { title: payload.title } : {}), ...(payload.body ? { body: payload.body } : {}) } } : {}),
      sound: payload.sound ?? "default",
    },
    ...(payload.data ?? {}),
  };
}

function fcmMessage(token: string, payload: PushPayload): FcmMessage {
  return {
    token,
    ...(payload.title || payload.body ? { notification: { ...(payload.title ? { title: payload.title } : {}), ...(payload.body ? { body: payload.body } : {}) } } : {}),
    ...(payload.data ? { data: payload.data } : {}),
  };
}

const MAX_SUBJECTS = 100;

type Device = { token: string; platform: string; environment: string };
type SendResult = { ok: boolean; status?: number; reason?: string; dead?: boolean; retryAfterMs?: number };

type Clients = {
  /** The config they were made from, to see when it changes. */
  madeFrom: string;
  apns: ReturnType<typeof createApnsClient> | null;
  fcm: ReturnType<typeof createFcmClient> | null;
  /** How many more sends may run at once, over the one each call always has. */
  spare: number;
  /** How fast Google takes them, for all calls together. */
  pace: Pace;
};

/** Sends that run at the same time over the first of each call, for all calls with one config together. */
const SPARE_SENDS = 49;

/** The first wait after FCM's 429, unless `Retry-After` asks for more. It doubles while nothing gets through. */
const FIRST_WAIT_MS = 1_000;
/** The most a call waits for FCM in all. After that, what is refused is reported. */
const MAX_WAIT_MS = 15_000;
/** Without a 429 for this long, sends run at the same time again: a few at first, twice as many each second. */
const CALM_MS = 5_000;
/** While sends go one after another, one that takes longer than this doesn't hold up the next. */
const TURN_MS = 2_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What FCM's 429s ask of all calls with one config: a pause, then one send after another until it's calm. */
class Pace {
  /** Milliseconds of pauses so far. */
  waited = 0;
  private refusedAt = -Infinity;
  private resumeAt = -Infinity;
  private wait = FIRST_WAIT_MS;
  private last: Promise<void> = Promise.resolve();

  get slow() {
    return performance.now() < this.resumeAt + CALM_MS;
  }

  /** How many of the spare sends may be in use. */
  get spare() {
    return this.slow ? 0 : 2 ** Math.min(10, (performance.now() - this.resumeAt - CALM_MS) / 1000);
  }

  /** Runs `send` when it's its turn, over all calls, and the pause is over. */
  async turn<T>(send: () => Promise<T>): Promise<T> {
    const before = this.last;
    let done = () => {};
    this.last = new Promise((resolve) => (done = resolve));
    await before;
    for (let ms; (ms = this.resumeAt - performance.now()) > 0; ) await sleep(ms);
    const late = setTimeout(done, TURN_MS);
    try {
      return await send();
    } finally {
      clearTimeout(late);
      done();
    }
  }

  /** A send that started at `startedAt` got a 429. False when the wait is more than `most`. */
  refused(startedAt: number, retryAfterMs: number, most: number): boolean {
    if (startedAt < this.refusedAt) return true; // Sent before the pause that is on already.
    const wait = Math.max(this.wait, retryAfterMs);
    if (wait > most) return false;
    this.refusedAt = performance.now();
    this.resumeAt = this.refusedAt + wait;
    this.waited += wait;
    this.wait = Math.min(this.wait * 2, 8 * FIRST_WAIT_MS);
    return true;
  }

  accepted(startedAt: number) {
    if (startedAt > this.refusedAt) this.wait = FIRST_WAIT_MS;
  }
}

/** One set of clients per mount, kept so that sends share the providers' access tokens. */
const kept = new WeakMap<PushConfig, Clients>();

function clientsFor(config: PushConfig): Clients {
  if (!config.apns && !config.fcm) throw new OneBaseError("No push provider configured.");
  // New code brings a new config object; a key changed inside the same one also gets new clients.
  const madeFrom = JSON.stringify([config.apns, config.fcm]);
  let clients = kept.get(config);
  if (clients?.madeFrom !== madeFrom) {
    clients = {
      madeFrom,
      apns: config.apns ? createApnsClient({ ...config.apns }) : null,
      fcm: config.fcm ? createFcmClient({ ...config.fcm, credentials: { ...config.fcm.credentials } }) : null,
      spare: SPARE_SENDS,
      pace: new Pace(),
    };
    kept.set(config, clients);
  }
  return clients;
}

/** Sends to the devices, several at once, routing by platform and forgetting dead tokens. */
async function sendToDevices(ctx: any, devices: Device[], payload: PushPayload): Promise<SendReport> {
  const clients = clientsFor(ctx.config as PushConfig);
  const results = new Map<Device, SendResult>();
  const errors: unknown[] = [];

  const send = async (device: Device): Promise<SendResult> => {
    const { apns, fcm } = clients;
    try {
      if (device.platform === "ios") {
        if (!apns) return { ok: false, status: 0, reason: "no apns configured" };
        return await apns.send(device.token, (device.environment as ApnsEnvironment) ?? "production", apnsPayload(payload));
      }
      if (!fcm) return { ok: false, status: 0, reason: "no fcm configured" };
      return await fcm.send(fcmMessage(device.token, payload));
    } catch (err) {
      // The network, or signing in with Google. It mustn't stop or hide the other sends.
      errors.push(err);
      return { ok: false, status: 0, reason: err instanceof Error ? err.message : String(err) };
    }
  };

  const record = async (device: Device, result: SendResult) => {
    results.set(device, result);
    // A token that couldn't be forgotten now is found dead again by the next send.
    if (result.dead) await ctx.runMutation(forget, { token: device.token }).catch(() => {});
  };

  const { pace } = clients;
  const waitedBefore = pace.waited;
  let patient = true;

  /** A send to FCM; null when it was refused for the pace and is to be tried again. */
  const sendPaced = async (device: Device): Promise<SendResult | null> => {
    let startedAt = 0;
    const start = () => ((startedAt = performance.now()), send(device));
    const result = await (patient && pace.slow ? pace.turn(start) : start());
    if (result.ok) pace.accepted(startedAt);
    // "Device message rate exceeded" is about one phone, and waiting would hold up all others.
    if (result.status !== 429 || /device/i.test(result.reason!) || !patient) return result;
    patient = pace.refused(startedAt, result.retryAfterMs ?? 0, MAX_WAIT_MS - (pace.waited - waitedBefore));
    return patient ? null : result;
  };

  /** Sends to all in `queue`: one at a time, plus as many as there are spare sends. */
  const work = async (queue: Device[], google: boolean, helper = false): Promise<void> => {
    const helpers: Promise<void>[] = [];
    while (queue.length && !(helper && google && (pace.slow || !patient))) {
      const device = queue.shift()!;
      if (queue.length && clients.spare > 0 && (!google || (patient && SPARE_SENDS - clients.spare < pace.spare))) {
        clients.spare--;
        helpers.push(work(queue, google, true).finally(() => clients.spare++));
      }
      const result = await (google ? sendPaced(device) : send(device));
      if (result) await record(device, result);
      else queue.push(device);
    }
    await Promise.all(helpers);
    // What a helper had refused after this one was through.
    if (!helper && queue.length) await work(queue, google);
  };
  // Apart, so that Google's pace doesn't hold up what goes to Apple.
  const ios = devices.filter((device) => device.platform === "ios");
  await Promise.all([work(ios, false), work(devices.filter((device) => device.platform !== "ios"), true)]);

  const failures = devices.flatMap((device) => {
    const result = results.get(device)!;
    return result.ok ? [] : [{ token: device.token, reason: result.reason! }];
  });
  const sent = devices.length - failures.length;
  // Nothing went out and a provider couldn't be reached: an error, so the caller can simply try again.
  if (sent === 0 && errors.length) throw errors[0];
  return { sent, failures };
}

/** Sends to every device of one subject. */
const sendToUser = action({
  args: { subject: v.string(), payload: v.any() },
  handler: async (ctx, { subject, payload }) => sendToDevices(ctx, (await ctx.runQuery(listDevices, { subject })) as Device[], payload),
});

/** Sends to many subjects at once; at most 100 per call. */
const sendToUsers = action({
  args: { subjects: v.array(v.string()), payload: v.any() },
  handler: async (ctx, { subjects, payload }) => {
    if (subjects.length > MAX_SUBJECTS) throw new OneBaseError(`At most ${MAX_SUBJECTS} subjects per call.`);
    const devices = await Promise.all([...new Set(subjects)].map((subject) => ctx.runQuery(listDevices, { subject })));
    return sendToDevices(ctx, devices.flat() as Device[], payload);
  },
});

export const definition = defineComponent({
  name: "push",
  schema,
  functions: { register, unregister, listDevices, sendToUser, sendToUsers, forget },
  checkConfig: (config: PushConfig) => {
    if (!config?.apns && !config?.fcm) throw new Error("push() needs at least one of apns or fcm credentials.");
  },
});

// ---- Types for the app ----

export type DeviceView = { token: string; platform: string; environment: string; locale: string | null };
export type SendReport = { sent: number; failures: { token: string; reason: string }[] };

export type PushApi = {
  register: ComponentFn<"mutation", (args: { token: string; subject: string; platform: string; environment?: string; locale?: string }) => Promise<null>>;
  unregister: ComponentFn<"mutation", (args: { token: string }) => Promise<null>>;
  listDevices: ComponentFn<"query", (args: { subject: string }) => Promise<DeviceView[]>>;
  sendToUser: ComponentFn<"action", (args: { subject: string; payload: PushPayload }) => Promise<SendReport>>;
  sendToUsers: ComponentFn<"action", (args: { subjects: string[]; payload: PushPayload }) => Promise<SendReport>>;
};

/** Mounts push: `push({ apns: {...}, fcm: fcmConfigFromJson(json) })`. */
export function push<const E extends keyof PushApi = never>(opts: PushConfig & MountOptions<E>): Mount<PushApi, E> {
  const { config, options } = splitMountOptions(opts);
  return definition.mount(config, options) as unknown as Mount<PushApi, E>;
}

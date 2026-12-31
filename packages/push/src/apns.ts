// Apple Push Notification service over HTTP/2, signed with a .p8 key (ES256 JWT).
// Zero dependencies — WebCrypto, plus node:http2 where it exists (Bun, Node) and
// fetch elsewhere — so it runs on Bun and Workers. APNs only accepts HTTP/2, which
// Bun's fetch does not speak.
// Ported from the ShaSha app's `lib/apns.ts`; the module-level token cache became
// a per-client cache so several apps can sign in one process.

export type ApnsEnvironment = "sandbox" | "production";

export type ApnsConfig = {
  keyId: string;
  teamId: string;
  /** PKCS#8 PEM contents of the AuthKey_XXXX.p8 file. */
  privateKey: string;
  /** The app's bundle id. */
  topic: string;
};

export type ApnsSendOptions = {
  /** 10 sends immediately, 5 conserves battery (default 10). */
  priority?: number;
  /** A newer push with the same id replaces the one still on the lock screen. */
  collapseId?: string;
  /** When Apple may discard the push (default one hour out). */
  expirationAtMs?: number;
  pushType?: "alert" | "background";
};

import { hasHttp2, http2Fetch } from "./http2";

export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string; dead: boolean };

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** Builds the config from the usual environment variables, or null when they are absent. */
export function apnsConfigFromEnv(env: Record<string, string | undefined> = process.env): ApnsConfig | null {
  const keyId = env.APNS_KEY_ID;
  const teamId = env.APNS_TEAM_ID;
  const privateKey = env.APNS_PRIVATE_KEY;
  if (!keyId || !teamId || !privateKey) return null;
  return {
    keyId,
    teamId,
    // Secrets are often stored with literal "\n" sequences.
    privateKey: privateKey.replace(/\\n/g, "\n"),
    topic: env.APNS_TOPIC ?? "",
  };
}

function base64url(input: ArrayBuffer | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** A token refused sooner than this wasn't refused for its age, and the next one would be refused too. */
const MIN_TOKEN_AGE_MS = 60_000;

export function createApnsClient(config: ApnsConfig, options: { fetchImpl?: typeof fetch } = {}) {
  const fetchImpl = options.fetchImpl ?? (hasHttp2() ? (http2Fetch as typeof fetch) : fetch);
  let cached: { token: string; issuedAt: number } | null = null;
  let signing: Promise<string> | null = null;

  /**
   * Apple rejects provider tokens older than 60 minutes, and ones refreshed more than every 20.
   * Sends that need a new one at the same time share it.
   */
  async function providerToken(now = Date.now()): Promise<string> {
    if (cached && now - cached.issuedAt < 40 * 60 * 1000) return cached.token;
    return (signing ??= sign(now).finally(() => (signing = null)));
  }

  /** Drops a provider token Apple called expired (the clock was set); false when a new one wouldn't help. */
  function dropToken(token: string): boolean {
    if (cached?.token !== token) return true; // Replaced already, by another send.
    if (Math.abs(Date.now() - cached.issuedAt) < MIN_TOKEN_AGE_MS) return false;
    cached = null;
    return true;
  }

  async function sign(now: number): Promise<string> {
    const issuedAt = Math.floor(now / 1000);
    const header = base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }));
    const claims = base64url(JSON.stringify({ iss: config.teamId, iat: issuedAt }));
    const key = await crypto.subtle.importKey("pkcs8", pemToDer(config.privateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    // WebCrypto returns the raw r||s form that JWT ES256 expects.
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${header}.${claims}`));
    const token = `${header}.${claims}.${base64url(signature)}`;
    cached = { token, issuedAt: now };
    return token;
  }

  /** Sends one push. `dead` on a failed result means the token should be forgotten. */
  async function send(deviceToken: string, environment: ApnsEnvironment, payload: object, sendOpts: ApnsSendOptions = {}): Promise<ApnsResult> {
    let response: Response;
    let token = "";
    try {
      token = await providerToken();
      response = await fetchImpl(`${HOSTS[environment]}/3/device/${deviceToken}`, {
        method: "POST",
        headers: {
          authorization: `bearer ${token}`,
          "apns-topic": config.topic,
          "apns-push-type": sendOpts.pushType ?? "alert",
          "apns-priority": String(sendOpts.priority ?? 10),
          ...(sendOpts.collapseId ? { "apns-collapse-id": sendOpts.collapseId.slice(0, 64) } : {}),
          "apns-expiration": String(Math.floor((sendOpts.expirationAtMs ?? Date.now() + 60 * 60_000) / 1000)),
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      // A network failure is not the token's fault: report it and keep the token.
      return { ok: false, status: 0, reason: err instanceof Error ? err.message : String(err), dead: false };
    }
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { reason?: string } | null;
    const reason = body?.reason ?? "Unknown";
    // Once more with a new token; that one is too young to be dropped, so there is no third time.
    if (reason === "ExpiredProviderToken" && dropToken(token)) return send(deviceToken, environment, payload, sendOpts);
    // 410 = token no longer active. BadDeviceToken / DeviceTokenNotForTopic = wrong environment or app.
    const dead = response.status === 410 || response.status === 404 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic";
    return { ok: false, status: response.status, reason, dead };
  }

  return { send, providerToken, resetProviderTokenCache: () => (cached = null) };
}

export type ApnsClient = ReturnType<typeof createApnsClient>;

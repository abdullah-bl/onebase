// Firebase Cloud Messaging over HTTP v1: an RS256 service-account JWT buys an
// OAuth token, the token authorizes sends against one project. Same zero-
// dependency shape as the APNs client, so the two route interchangeably.

export type FcmServiceAccount = {
  project_id?: string;
  client_email: string;
  private_key: string;
};

export type FcmConfig = {
  credentials: FcmServiceAccount;
  /** Defaults to the credentials' `project_id`. */
  projectId?: string;
};

export type FcmMessage = {
  token: string;
  notification?: { title?: string; body?: string };
  /** Custom keys; values are stringified, as FCM requires. */
  data?: Record<string, string>;
  android?: { priority?: "normal" | "high"; collapseKey?: string };
  apns?: { payload?: object };
};

/** `retryAfterMs` is there when FCM said how long to wait (`Retry-After`), as it does with a 429. */
export type FcmResult = { ok: true } | { ok: false; status: number; reason: string; dead: boolean; retryAfterMs?: number };

const OAUTH_URL = "https://oauth2.googleapis.com/token";
/** A token refused sooner than this wasn't refused for its age, and the next one would be refused too. */
const MIN_TOKEN_AGE_MS = 60_000;
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/** Parses and validates the service-account JSON file's contents. */
export function fcmConfigFromJson(json: string): FcmConfig {
  let parsed: FcmServiceAccount;
  try {
    parsed = JSON.parse(json) as FcmServiceAccount;
  } catch {
    throw new Error("fcm credentials are not valid JSON.");
  }
  if (typeof parsed?.client_email !== "string" || typeof parsed?.private_key !== "string") {
    throw new Error("fcm credentials need client_email and private_key.");
  }
  return { credentials: parsed };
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

/** The `Retry-After` header, seconds or a date, in milliseconds from now. */
function retryAfter(response: Response): { retryAfterMs?: number } {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return {};
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? { retryAfterMs: Math.max(0, ms) } : {};
}

export function createFcmClient(config: FcmConfig, options: { fetchImpl?: typeof fetch } = {}) {
  // Looked up at each call: a client lives long, and tests swap the global fetch.
  const fetchImpl = options.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  const projectId = config.projectId ?? config.credentials.project_id ?? "";
  let cached: { token: string; issuedAt: number } | null = null;
  let signingIn: Promise<string> | null = null;

  /** The access token in use, or a new one: sends that need it at the same time share one sign-in. */
  async function accessToken(now = Date.now()): Promise<string> {
    if (cached && now - cached.issuedAt < 50 * 60 * 1000) return cached.token;
    return (signingIn ??= signIn(now).finally(() => (signingIn = null)));
  }

  /** Drops an access token Google refused; false when a new one wouldn't help. */
  function dropToken(token: string): boolean {
    if (cached?.token !== token) return true; // Replaced already, by another send.
    if (Math.abs(Date.now() - cached.issuedAt) < MIN_TOKEN_AGE_MS) return false;
    cached = null;
    return true;
  }

  /** Exchanges a signed JWT assertion for an access token; Google allows the JWT for an hour. */
  async function signIn(now: number): Promise<string> {
    const issuedAt = Math.floor(now / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(
      JSON.stringify({
        iss: config.credentials.client_email,
        scope: SCOPE,
        aud: OAUTH_URL,
        iat: issuedAt,
        exp: issuedAt + 3600,
      }),
    );
    const key = await crypto.subtle.importKey("pkcs8", pemToDer(config.credentials.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
      "sign",
    ]);
    const assertion = `${header}.${claims}.${base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`)))}`;
    const response = await fetchImpl(OAUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    const body = (await response.json().catch(() => null)) as { access_token?: string; error_description?: string } | null;
    if (!response.ok || !body?.access_token) {
      throw new Error(`fcm auth failed: ${body?.error_description ?? response.status}`);
    }
    cached = { token: body.access_token, issuedAt: now };
    return body.access_token;
  }

  /** Sends one message. `dead` on a failed result means the token should be forgotten. */
  async function send(message: FcmMessage): Promise<FcmResult> {
    if (!projectId) return { ok: false, status: 0, reason: "no fcm project id", dead: false };
    const token = await accessToken();
    let response = await post(message, token);
    // The token ran out or was revoked before its time: once more with a new one.
    if (response.status === 401 && dropToken(token)) response = await post(message, await accessToken());
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    const reason = body?.error?.message ?? `HTTP ${response.status}`;
    const dead = response.status === 404 || response.status === 410 || /not.*(registered|valid)|unregistered|invalid registration/i.test(reason);
    return { ok: false, status: response.status, reason, dead, ...retryAfter(response) };
  }

  function post(message: FcmMessage, token: string): Promise<Response> {
    return fetchImpl(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: {
          token: message.token,
          ...(message.notification ? { notification: message.notification } : {}),
          ...(message.data ? { data: Object.fromEntries(Object.entries(message.data).map(([k, v]) => [k, String(v)])) } : {}),
          ...(message.android ? { android: message.android } : {}),
          ...(message.apns ? { apns: message.apns } : {}),
        },
      }),
    });
  }

  return { send, resetAccessTokenCache: () => (cached = null) };
}

export type FcmClient = ReturnType<typeof createFcmClient>;

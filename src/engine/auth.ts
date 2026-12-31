// Built-in auth: email/password, OAuth and sessions, served at /api/auth/*.
// Users are documents in the app's "users" table, so functions can read and extend them.
// Password hashes, OAuth account links, sessions and one-time codes live in system tables
// that functions can't reach. Tokens and codes are stored as SHA-256 hashes only.

import type { FunctionLike } from "../api";
import type { AuthMethod, EmailCodeMethod, IdTokenMethod, NewUserProfile, OAuthMethod, OAuthProfile, OAuthTokens, PasswordMethod, SendCodeCtx } from "../auth";
import type { UserIdentity } from "../server";
import { validate, type AnyValidator } from "../values";
import { OnebaseError, type DatabaseImpl } from "./database";
import { newId } from "./dialect";
import type { Exec, Row } from "./driver";
import type { AuthConfig } from "./jwt";
import type { Runtime } from "./runtime";
import { forgetSql, type Forget } from "./scheduler";

/** Session tokens start with this, so they're told apart from JWTs and custom tokens. */
export const SESSION_PREFIX = "ob_s_";

const DAY = 86_400_000;
const STATE_TTL = 10 * 60_000;
const LOGIN_CODE_TTL = 2 * 60_000;
const MAX_FAILURES = 10;

/**
 * Hashing a password takes about 64 MB and a core for a moment, and anyone can ask for it by
 * posting to sign-in. Only a few run at once and a bounded number wait; past that the request is
 * turned away, so a flood of sign-ins can slow sign-in down but can't take the server's memory.
 */
class HashGate {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly parallel: number, private readonly queue: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.parallel) {
      if (this.waiting.length >= this.queue) throw new AuthError("Sign-in is busy right now. Try again in a moment.", 503);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running++;
    }
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next in line, or free it.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
const hashing = new HashGate(4, 200);
/**
 * Failures for one email across every network. Per-network counts alone let someone with many
 * addresses guess without limit; this caps that, high enough that one network can't reach it.
 */
const MAX_EMAIL_FAILURES = 100;
const FAILURE_WINDOW = 3_600_000;
const MAX_PASSWORD = 1024;
const EMAIL_CODE_TTL = 15 * 60_000;
/** Codes sent for one email to one network an hour, and to all networks together. */
const MAX_CODES_SENT = 5;
const MAX_CODES_SENT_PER_EMAIL = 20;
/** Wrong guesses at one emailed sign-in code before it stops working. */
const MAX_CODE_TRIES = 5;
/** How long a network that signed in to an address with a code is remembered. */
const KNOWN_NETWORK_TTL = 90 * DAY;
const MAX_EMAIL = 254;
// Domain labels can't contain dots, so no input can make the matcher backtrack.
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/**
 * Deletes expired sessions and codes, and attempts outside the window. Any number of them may have
 * expired and still be there, so whoever reads one of these rows checks its time.
 */
export function expired(now = Date.now()): Forget[] {
  return [
    { sql: forgetSql("_auth_sessions", "id", "expires"), params: [now] },
    { sql: forgetSql("_auth_codes", "code_hash", "expires"), params: [now] },
    { sql: forgetSql("_auth_attempts", '"key"', "window_start"), params: [now - FAILURE_WINDOW] },
  ];
}

/** An error for the person signing in, with the HTTP status to send. */
export class AuthError extends OnebaseError {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("base64url");
export const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** A code of 8 digits (or 6), easy to type from an email. */
function randomCode(length: 6 | 8 = 8): string {
  const n = new Uint32Array(1);
  const modulus = 10 ** length;
  const limit = Math.floor(4_294_967_296 / modulus) * modulus; // a multiple of 10^length, so every code is equally likely
  do crypto.getRandomValues(n);
  while (n[0]! >= limit);
  return String(n[0]! % modulus).padStart(length, "0");
}
/** What the client sent, minus the secrets: profile hooks see this, so a careless `({ ...params })` can't store a password. */
const SECRET_PARAMS = new Set(["password", "newPassword", "code", "idToken", "nonce"]);
const publicParams = (params: Record<string, unknown>) => Object.fromEntries(Object.entries(params).filter(([k]) => !SECRET_PARAMS.has(k)));
const normalizeEmail = (email: unknown) => (typeof email === "string" ? email.trim().toLowerCase() : "");
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

function isUniqueViolation(err: unknown): boolean {
  const e = err as { errno?: unknown; code?: unknown; message?: unknown };
  return e?.errno === "23505" || /UNIQUE constraint|SQLITE_CONSTRAINT|duplicate key/i.test(String(e?.code ?? "") + String(e?.message ?? ""));
}

export function identityFor(user: Record<string, any>, sessionId: string): UserIdentity {
  return defined({
    subject: user._id,
    issuer: "onebase",
    tokenIdentifier: `onebase|${user._id}`,
    sessionId,
    email: user.email,
    name: user.name,
    pictureUrl: user.image,
    emailVerified: typeof user.emailVerificationTime === "number" ? true : undefined,
  }) as UserIdentity;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function page(status: number, message: string): Response {
  const text = message.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(`<!doctype html><meta charset="utf-8"><title>Sign-in</title><p style="font:16px system-ui;margin:3em auto;max-width:32em">${text}</p>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function withParams(url: string, params: Record<string, string>): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/** A session, a redirect to an OAuth provider, or "check your email for a code". */
type SignInResult = { token: string; userId: string } | { redirect: string } | { codeSent: true; challenge?: string };

export class AuthService {
  readonly methods: AuthMethod[];
  private readonly password: PasswordMethod | null;
  private readonly emailCode: EmailCodeMethod | null;
  private readonly idTokens = new Map<string, IdTokenMethod>();
  private readonly oauth = new Map<string, OAuthMethod>();
  private readonly sessionMs: number;
  private readonly redirects: string[];
  /** auth.config.ts's deviceUrl: where users approve devices (null: device sign-in is off). */
  readonly deviceUrl: string | null;
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly runtime: Runtime,
    config: AuthConfig,
  ) {
    this.methods = config.methods ?? [];
    let password: PasswordMethod | null = null;
    let emailCode: EmailCodeMethod | null = null;
    const seen = new Set<string>();
    for (const m of this.methods) {
      if (!m || !["password", "oauth", "idToken", "emailCode"].includes(m.kind)) {
        throw new Error(`auth.config.ts: methods must come from "onebase/auth", e.g. methods: [password(), github(), apple()].`);
      }
      if (seen.has(m.id)) throw new Error(`auth.config.ts: sign-in method "${m.id}" is listed twice.`);
      seen.add(m.id);
      if (m.kind === "password") password = m;
      else if (m.kind === "emailCode") emailCode = m;
      else if (m.kind === "idToken") {
        this.idTokens.set(m.id, m);
        // Its browser sign-in shares the id, so the callback and the accounts are the same.
        if (m.web) this.oauth.set(m.id, { ...m.web, id: m.id });
      } else this.oauth.set(m.id, m);
    }
    this.password = password;
    this.emailCode = emailCode;
    this.sessionMs = (config.sessionDays ?? 30) * DAY;
    this.redirects = config.redirects ?? [];
    if (config.deviceUrl !== undefined && (typeof config.deviceUrl !== "string" || !/^(\/|https?:\/\/)/.test(config.deviceUrl))) {
      throw new Error('auth.config.ts: deviceUrl must be a path like "/device" or a full https:// URL.');
    }
    this.deviceUrl = config.deviceUrl ?? null;
  }

  get ids(): string[] {
    return this.methods.map((m) => m.id);
  }

  /** Startup (and deploy) check: sign-in creates documents in "users", so the schema must accept them. */
  check(schema = this.runtime.schema) {
    if (!schema) return;
    const users = schema.tables.users as { validator: AnyValidator } | undefined;
    if (!users) {
      throw new Error(
        `Built-in auth keeps users in a "users" table, and schema.ts doesn't have one. ` +
          `Add it with defineSchema({ ...authTables, ... }) (import { authTables } from "onebase/server").`,
      );
    }
    if (this.password?.verifyEmail && users.validator.kind === "object" && !("emailVerificationTime" in users.validator.fields!)) {
      throw new Error(`password({ verifyEmail: true }) records verification in users.emailVerificationTime: add it to the users table (it's in authTables).`);
    }
    // Every method that can create a user without its own profile hook must be able to insert just { email }.
    const bare = this.methods.some((m) => m.kind === "oauth" || !m.profile);
    const errors = bare ? validate(users.validator, { email: "someone@example.com" }, "user") : [];
    if (errors.length) {
      throw new Error(
        `The "users" table must accept new users created at sign-up, like { email }:\n  - ${errors.join("\n  - ")}\n` +
          `Make the other fields v.optional(...), or set them with profile on your sign-in methods, e.g. apple({ profile: (info) => ({ ... }) }).`,
      );
    }
  }

  // ---- Sessions ----

  /** The identity for a session token; throws if it's expired, signed out or its user is gone. */
  async identifySession(token: string): Promise<UserIdentity> {
    // After a restart thousands of clients come back at once, each with its session.
    const found = await this.runtime.adminReadShared("auth sessions", (db) =>
      db.rowAndUser("_auth_sessions", ["id AS session", "user_id", "expires", "last_used"], "token_hash = ?", [sha256(token)]),
    );
    const now = Date.now();
    if (!found || Number(found.row.expires) < now) throw new AuthError("Your session has expired or you were signed out. Sign in again.", 401);
    const { row, user } = found;
    if (!user) {
      await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_sessions WHERE user_id = ?", [row.user_id]));
      throw new AuthError("This account no longer exists.", 401);
    }
    // Sessions last `sessionDays` from their last use; extending once a day keeps writes rare.
    if (now - Number(row.last_used) > DAY) {
      void this.runtime
        .withWriter((tx) => tx.run("UPDATE _auth_sessions SET last_used = ?, expires = ? WHERE id = ?", [now, now + this.sessionMs, row.session]))
        .catch(() => {});
    }
    return identityFor(user, row.session);
  }

  /** A new session for a user, e.g. a device that was just approved. */
  sessionFor(userId: string): Promise<string> {
    return this.runtime.withWriter((tx) => this.createSession(tx, userId));
  }

  private async createSession(tx: Exec, userId: string): Promise<string> {
    const token = SESSION_PREFIX + randomToken();
    const now = Date.now();
    await tx.run("INSERT INTO _auth_sessions (id, token_hash, user_id, created, expires, last_used) VALUES (?, ?, ?, ?, ?, ?)", [
      newId(),
      sha256(token),
      userId,
      now,
      now + this.sessionMs,
      now,
    ]);
    if (Math.random() < AuthService.cleanupChance) this.runtime.forgetExpired();
    return token;
  }

  /**
   * Ends the user's MCP connections and API keys. Whoever got into an account could have made
   * one, and they never expire, so they go wherever every session goes.
   */
  private async endMcpConnections(tx: Exec, userId: string) {
    await tx.run("DELETE FROM _mcp_tokens WHERE connection_id IN (SELECT id FROM _mcp_connections WHERE user_id = ?)", [userId]);
    await tx.run("DELETE FROM _mcp_connections WHERE user_id = ?", [userId]);
  }

  /** Ends every session of a user (but `except`), and their MCP connections and API keys. */
  private async endAll(tx: Exec, revoke: (sessionIds: string[]) => void, userId: string, except?: string) {
    const ended = (await tx.all("SELECT id FROM _auth_sessions WHERE user_id = ?", [userId])).map((r) => r.id as string).filter((id) => id !== except);
    revoke(ended);
    if (except) await tx.run("DELETE FROM _auth_sessions WHERE user_id = ? AND id <> ?", [userId, except]);
    else await tx.run("DELETE FROM _auth_sessions WHERE user_id = ?", [userId]);
    await this.endMcpConnections(tx, userId);
  }

  private async signOut(token: string | null, everywhere: boolean) {
    if (!token?.startsWith(SESSION_PREFIX)) throw new AuthError("Signing out needs the session token: Authorization: Bearer <token>.", 401);
    await this.runtime.authWrite(async ({ tx, revoke }) => {
      const row = await tx.get("SELECT id, user_id FROM _auth_sessions WHERE token_hash = ?", [sha256(token)]);
      if (!row) return; // already signed out
      if (everywhere) {
        await this.endAll(tx, revoke, row.user_id as string);
      } else {
        revoke([row.id]);
        await tx.run("DELETE FROM _auth_sessions WHERE id = ?", [row.id]);
      }
    });
  }

  // ---- One-time codes (OAuth state, login codes) ----

  private async saveCode(code: string, kind: string, data: Record<string, unknown>, ttl: number) {
    await this.runtime.withWriter(async (tx) => {
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, ?, ?, ?)", [sha256(code), kind, JSON.stringify(data), Date.now() + ttl]);
      if (Math.random() < AuthService.cleanupChance) this.runtime.forgetExpired();
    });
  }

  /** Returns a code's data and deletes it: each code works once. */
  private takeCode(code: string, kind: string): Promise<Record<string, any> | null> {
    return this.runtime.withWriter(async (tx) => {
      const hash = sha256(code);
      const row = await tx.get("SELECT data, expires FROM _auth_codes WHERE code_hash = ? AND kind = ?", [hash, kind]);
      if (!row) return null;
      await tx.run("DELETE FROM _auth_codes WHERE code_hash = ?", [hash]);
      return Number(row.expires) >= Date.now() ? JSON.parse(row.data) : null;
    });
  }

  // ---- HTTP ----

  /** Handles /api/auth/*; returns null for unknown paths. `origins` are the --cors origins (null: any). */
  async handle(req: Request, url: URL, origins: Set<string> | null, client = "unknown"): Promise<Response | null> {
    const path = url.pathname.slice("/api/auth/".length);
    try {
      if (path === "methods" && req.method === "GET") {
        const label = (m: AuthMethod) => (m.kind === "oauth" || m.kind === "idToken" ? m.name : m.kind === "emailCode" ? "Email code" : "Password");
        return json({ methods: this.methods.map((m) => ({ id: m.id, kind: m.kind, name: label(m), ...(m.kind === "password" && m.signUp === false ? { signUp: false } : {}) })) });
      }
      if (path === "signin" && req.method === "POST") return json(await this.signIn(await this.body(req), origins, client));
      if (path === "signout" && req.method === "POST") {
        const header = req.headers.get("Authorization");
        await this.signOut(header?.startsWith("Bearer ") ? header.slice(7) : null, (await this.body(req)).everywhere === true);
        return json({ ok: true });
      }
      const callback = /^callback\/([a-z0-9_-]+)$/.exec(path);
      // Most providers come back with a GET; Apple posts the result as a form (response_mode=form_post).
      if (callback && req.method === "GET") return await this.callback(callback[1]!, url.searchParams);
      if (callback && req.method === "POST") return await this.callback(callback[1]!, await this.form(req));
      return null;
    } catch (err) {
      if (err instanceof AuthError) return json({ error: err.message }, err.status);
      if (err instanceof OnebaseError) return json({ error: err.message }, 400);
      const message = err instanceof Error ? err.message : String(err);
      this.runtime.log.error(`Auth: ${message}`);
      return json({ error: this.runtime.dev ? message : "Sign-in failed. Try again." }, 500);
    }
  }

  private async body(req: Request): Promise<Record<string, any>> {
    const text = await req.text();
    if (!text) return {};
    try {
      const body = JSON.parse(text);
      if (body && typeof body === "object" && !Array.isArray(body)) return body;
    } catch {}
    throw new AuthError("The request body must be a JSON object.");
  }

  private async form(req: Request): Promise<URLSearchParams> {
    const type = req.headers.get("Content-Type") ?? "";
    if (!type.includes("application/x-www-form-urlencoded")) return new URLSearchParams();
    const text = await req.text();
    return new URLSearchParams(text.length > 64_000 ? "" : text);
  }

  private async signIn(body: Record<string, any>, origins: Set<string> | null, client: string): Promise<SignInResult> {
    if (typeof body.code === "string") return this.redeemCode(body.code, body.verifier);
    const provider = body.provider;
    if (provider === "password" && this.password) return this.signInPassword(this.password, body.params ?? {}, client);
    if (provider === "email" && this.emailCode) return this.signInEmailCode(this.emailCode, body.params ?? {}, client);
    const idToken = typeof provider === "string" ? this.idTokens.get(provider) : undefined;
    // With no idToken, a provider that also signs in on the web (Apple) redirects like any OAuth provider.
    if (idToken && body.params?.idToken === undefined && this.oauth.has(idToken.id)) {
      return { redirect: await this.startOAuth(this.oauth.get(idToken.id)!, body.redirectTo, body.challenge, origins) };
    }
    if (idToken) return this.signInIdToken(idToken, body.params ?? {}, client);
    const method = typeof provider === "string" ? this.oauth.get(provider) : undefined;
    if (method) return { redirect: await this.startOAuth(method, body.redirectTo, body.challenge, origins) };
    throw new AuthError(`Unknown sign-in method ${JSON.stringify(provider)}. Enabled: ${this.ids.join(", ") || "none"}.`);
  }

  // ---- Password ----

  private async signInPassword(method: PasswordMethod, params: Record<string, unknown>, client: string): Promise<SignInResult> {
    const email = normalizeEmail(params.email);
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new AuthError("Enter a valid email address.");
    const flow = params.flow ?? "signIn";
    switch (flow) {
      case "signIn":
        return this.passwordSignIn(method, email, this.checkPassword(params.password, 1), client);
      case "signUp":
        // Refused before anything is hashed or counted: with sign-up closed, accounts come from your own code.
        if (method.signUp === false) throw new AuthError("Sign-up is closed. Ask an administrator for an account.", 403);
        return this.signUp(method, email, this.checkPassword(params.password, method.minLength), params, client);
      case "reset":
        return this.requestReset(method, email, client);
      case "reset-verification":
        return this.resetPassword(method, email, params.code, this.checkPassword(params.newPassword, method.minLength), client);
      case "email-verification":
        return this.confirmEmail(email, params.code, this.checkPassword(params.password, 1), client);
      default:
        throw new AuthError(`flow must be one of signIn, signUp, reset, reset-verification, email-verification; got ${JSON.stringify(flow)}.`);
    }
  }

  private checkPassword(password: unknown, minLength: number): string {
    if (typeof password !== "string" || password.length === 0) throw new AuthError("Enter a password.");
    if (password.length > MAX_PASSWORD) throw new AuthError("That password is too long.");
    if (password.length < minLength) throw new AuthError(`Use a password with at least ${minLength} characters.`);
    return password;
  }

  /** The user behind an email's password account, or null. */
  private async passwordUser(email: string): Promise<{ user: Record<string, any>; secret: string } | null> {
    const found = await this.runtime.adminRead((db) => db.rowAndUser("_auth_accounts", ["user_id", "secret"], "provider = 'password' AND account_id = ?", [email]));
    return found?.user ? { user: found.user, secret: found.row.secret } : null;
  }

  private async passwordSignIn(method: PasswordMethod, email: string, password: string, client: string): Promise<SignInResult> {
    // Wrong passwords are counted per email and network, so nobody can lock someone else out by
    // guessing at their address from elsewhere.
    const key = `password:${email}|${client}`;
    // And per email across every network, so many addresses don't buy unlimited guesses.
    await this.countAttempts([[key, MAX_FAILURES], [`password:${email}`, MAX_EMAIL_FAILURES]], "failed sign-in attempts");
    const found = await this.passwordUser(email);
    // Verify against a dummy hash for unknown emails, so timing doesn't reveal which emails have accounts.
    const valid = found ? await hashing.run(() => Bun.password.verify(password, found.secret)) : (await hashing.run(async () => Bun.password.verify(password, await this.dummy())), false);
    if (!valid) throw new AuthError("Invalid email or password.", 401);
    const user = found!.user;
    const forget = (tx: Exec) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ?", [key]);
    if (method.verifyEmail && typeof user.emailVerificationTime !== "number") {
      await this.runtime.withWriter(forget);
      await this.sendEmailCode(method, email, "verify", client, false, found!.secret);
      return { codeSent: true };
    }
    return this.runtime.withWriter(async (tx) => {
      await forget(tx);
      return { userId: user._id, token: await this.createSession(tx, user._id) };
    });
  }

  private async signUp(method: PasswordMethod, email: string, password: string, params: Record<string, unknown>, client: string): Promise<SignInResult> {
    const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
    // Only a confirmed code marks an email verified (OAuth sign-ins join users by verified email).
    const fields = method.profile ? { ...method.profile(publicParams(params)), email, emailVerificationTime: undefined } : defined({ email, name });
    // Hashed either way, so the time a sign-up takes doesn't reveal whether the email is taken.
    const secret = await hashing.run(() => Bun.password.hash(password));
    let existing = false;
    let created: SignInResult | null = null;
    try {
      created = await this.runtime.authWrite(async ({ db, tx }) => {
        const account = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]);
        if (account) {
          if (await db.get(account.user_id)) {
            existing = true;
            return null;
          }
          await tx.run("DELETE FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]); // its user was deleted
        }
        const userId = await db.insert("users", fields);
        await tx.run("INSERT INTO _auth_accounts (provider, account_id, user_id, secret, created) VALUES ('password', ?, ?, ?, ?)", [
          email,
          userId,
          secret,
          Date.now(),
        ]);
        // With verifyEmail, the session comes once the emailed code is confirmed.
        return method.verifyEmail ? { codeSent: true as const } : { userId, token: await this.createSession(tx, userId) };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      existing = true; // signed up twice at once; the account is there now
    }
    if (!existing) {
      if ("codeSent" in created!) await this.sendEmailCode(method, email, "verify", client, false, secret);
      return created!;
    }
    // The email already has an account, but the answer must read exactly like a fresh sign-up's,
    // so sign-up never reveals which emails are registered.
    if (method.verifyEmail) {
      // A code is sent either way; confirming it signs the owner into their existing account. If
      // that account was never confirmed, someone else may have created it, so confirming also
      // makes this sign-up's password the account's password.
      await this.sendEmailCode(method, email, "verify", client, false, secret);
      return { codeSent: true };
    }
    // Without emailed codes there's nothing to answer a fresh sign-up's token with: the right
    // password signs in (the same reply a new account gets), a wrong one fails exactly like sign-in.
    return this.passwordSignIn(method, email, password, client);
  }

  // ---- Passwordless email code ----

  private async signInEmailCode(method: EmailCodeMethod, params: Record<string, unknown>, client: string): Promise<SignInResult> {
    const email = normalizeEmail(params.email);
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new AuthError("Enter a valid email address.");
    const flow = params.flow ?? "start";
    if (flow === "start") return { codeSent: true, challenge: await this.sendSignInCode(method, email, client) };
    if (flow !== "verify") throw new AuthError(`flow must be start or verify; got ${JSON.stringify(flow)}.`);
    await this.takeSignInCode(email, params.code, params.challenge, client, method.codeLength);
    await this.clearCodesSent(email, client);
    await this.rememberNetwork(email, client);
    const name = this.cleanName(params.name);
    // The code proves the inbox, so the address is verified.
    const userId = await this.userForProvider(method.id, { id: email, email, emailVerified: true, name }, method.profile, params);
    return this.runtime.withWriter(async (tx) => ({ userId, token: await this.createSession(tx, userId) }));
  }

  /**
   * Emails a sign-in code and returns the challenge that goes back with it. The code only works with
   * its challenge, so each request has its own code and its own tries: someone else asking for codes
   * for this address, or guessing at it, uses up nothing of the owner's.
   */
  private async sendSignInCode(method: EmailCodeMethod, email: string, client: string): Promise<string> {
    const over = await this.signInCodesLeft(email, client);
    if (over) throw new AuthError(`Too many codes requested. Use the last one sent, or try again in ${over} minute${over === 1 ? "" : "s"}.`, 429);
    const code = randomCode(method.codeLength ?? 8);
    const challenge = randomToken();
    await this.runtime.withWriter(async (tx) => {
      // Strictly after the ones before it, so "the newest" is never a tie (see takeSignInCode).
      const last = await tx.get("SELECT MAX(expires) AS expires FROM _auth_codes WHERE kind = ?", [`signin:${email}`]);
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, ?, ?, ?)", [
        sha256(`signin|${challenge}`),
        `signin:${email}`,
        JSON.stringify({ code: sha256(`signin|${email}|${code}`), tries: 0 }),
        Math.max(Date.now() + EMAIL_CODE_TTL, Number(last?.expires ?? 0) + 1),
      ]);
    });
    await this.deliverCode(method, email, code, "signin");
    return challenge;
  }

  /**
   * Counts a sign-in code requested from `client`: 0 when it may be sent, else the minutes to wait.
   * A network that has signed in to this address before has its own allowance only, so requests from
   * strangers' networks can't use up the owner's.
   */
  private async signInCodesLeft(email: string, client: string): Promise<number> {
    const wait = (start: number) => Math.max(1, Math.ceil((start + FAILURE_WINDOW - Date.now()) / 60_000));
    const mine = await this.bump(`send:${email}|${client}`);
    if (mine.count > MAX_CODES_SENT) return wait(mine.start);
    if (await this.knownNetwork(email, client)) return 0;
    const all = await this.bump(`send:${email}`);
    return all.count > MAX_CODES_SENT_PER_EMAIL ? wait(all.start) : 0;
  }

  private networkKey(email: string, client: string) {
    return sha256(`known|${email}|${client}`);
  }

  private async knownNetwork(email: string, client: string): Promise<boolean> {
    const row = await this.runtime.withReader((tx) =>
      tx.get("SELECT expires FROM _auth_codes WHERE code_hash = ? AND kind = ?", [this.networkKey(email, client), `known:${email}`]),
    );
    return !!row && Number(row.expires) >= Date.now();
  }

  private async rememberNetwork(email: string, client: string) {
    const key = this.networkKey(email, client);
    await this.runtime.withWriter(async (tx) => {
      await tx.run("DELETE FROM _auth_codes WHERE code_hash = ?", [key]);
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, ?, '{}', ?)", [key, `known:${email}`, Date.now() + KNOWN_NETWORK_TTL]);
    });
  }

  /**
   * Uses up a sign-in code. With its challenge, only that code's own tries and the caller's network
   * are counted, never the address: a count anyone can add to is a way to lock the owner out.
   * Clients from before challenges send none: they get the newest code, and share the address's limit.
   */
  private async takeSignInCode(email: string, code: unknown, challenge: unknown, client: string, length: 6 | 8 = 8) {
    const kind = `signin:${email}`;
    const mine = `code:${email}|${client}`;
    await this.countAttempt(mine, MAX_FAILURES, "wrong codes");
    const withChallenge = typeof challenge === "string" && challenge !== "";
    if (!withChallenge) await this.countAttempt(`code:${email}`, length < 8 ? MAX_FAILURES * 3 : MAX_EMAIL_FAILURES, "wrong codes");
    const entered = typeof code === "string" ? code.replace(/\s/g, "") : "";
    const hash = sha256(`signin|${email}|${entered}`);
    const ok = await this.runtime.withWriter(async (tx) => {
      const row = withChallenge
        ? await tx.get("SELECT code_hash, data, expires FROM _auth_codes WHERE code_hash = ? AND kind = ?", [sha256(`signin|${challenge}`), kind])
        : await tx.get("SELECT code_hash, data, expires FROM _auth_codes WHERE kind = ? ORDER BY expires DESC LIMIT 1", [kind]);
      if (!row || Number(row.expires) < Date.now()) return false;
      const data = JSON.parse(row.data as string) as { code: string; tries: number };
      if (data.tries >= MAX_CODE_TRIES) return false;
      // `data` in the WHERE: of two at once, only one gets this try.
      if (data.code === hash) {
        const { changes } = await tx.run("DELETE FROM _auth_codes WHERE code_hash = ? AND data = ?", [row.code_hash, row.data]);
        return changes === 1;
      }
      // Without the challenge the guess is on the address's limit instead, so a stranger can't spend these tries.
      if (withChallenge)
        await tx.run("UPDATE _auth_codes SET data = ? WHERE code_hash = ? AND data = ?", [
          JSON.stringify({ ...data, tries: data.tries + 1 }),
          row.code_hash,
          row.data,
        ]);
      return false;
    });
    if (!ok) throw new AuthError("That code is wrong or has expired. Request a new one.", 401);
    await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ? OR \"key\" = ?", [mine, `code:${email}`]));
  }

  // ---- ID tokens (Sign in with Apple) ----

  private async signInIdToken(method: IdTokenMethod, params: Record<string, unknown>, client: string): Promise<SignInResult> {
    // Only failures count, so a whole office signing in from one network is never held back.
    const key = `idtoken:${method.id}|${client}`;
    await this.countAttempt(key, MAX_FAILURES * 3, `failed ${method.name} sign-ins`);
    let verified;
    try {
      verified = await method.verify(params);
    } catch (err) {
      if (err instanceof AuthError) throw err;
      throw new AuthError(`${method.name} sign-in failed: ${err instanceof Error ? err.message : "the token isn't valid."}`, 401);
    }
    if (!verified.id) throw new AuthError(`${method.name} didn't return an account id.`, 401);
    await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ?", [key]));
    // Find or create the user first, so a failure there (say, the users schema rejects the profile) doesn't burn the token.
    const userId = await this.userForProvider(method.id, { ...verified, name: verified.name }, method.profile, params);
    await this.useOnce(verified.once.key, verified.once.until);
    return this.runtime.withWriter(async (tx) => ({ userId, token: await this.createSession(tx, userId) }));
  }

  /** Marks a token as used; a second sign-in with the same token is refused. */
  private async useOnce(key: string, until: number) {
    try {
      await this.runtime.withWriter((tx) => tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, 'used', '{}', ?)", [sha256(key), until]));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      throw new AuthError("This sign-in was already used. Sign in again.", 401);
    }
  }

  private cleanName(name: unknown): string | undefined {
    return typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : undefined;
  }

  // ---- Email codes: verification and password reset ----

  /** Context for sendCode: call your functions, e.g. an internal action that sends email. */
  private readonly sendCtx = {
    runQuery: async (fn: FunctionLike, args?: Record<string, unknown>) =>
      (await this.runtime.runQuery(fn, args ?? {}, { allowInternal: true, source: "auth" })).value,
    runMutation: (fn: FunctionLike, args?: Record<string, unknown>) => this.runtime.runMutation(fn, args ?? {}, { allowInternal: true, source: "auth", settle: "none" }),
    runAction: (fn: FunctionLike, args?: Record<string, unknown>) => this.runtime.runAction(fn, args ?? {}, { allowInternal: true, source: "auth" }),
  };

  /**
   * Counts a code requested for `email` from `client`, and says whether it may be sent: at most
   * MAX_CODES_SENT an hour per network and MAX_CODES_SENT_PER_EMAIL overall, so nobody can flood an
   * inbox. Over the limit the request still succeeds, it just sends nothing (and leaves the code the
   * owner may already have in place): a refusal would let anyone lock a chosen address out of
   * sign-in, reset and verification by asking for codes for it.
   */
  private async countCodeSent(email: string, client: string): Promise<boolean> {
    const mine = await this.bump(`send:${email}|${client}`);
    if (mine.count > MAX_CODES_SENT) return false;
    return (await this.bump(`send:${email}`)).count <= MAX_CODES_SENT_PER_EMAIL;
  }

  /** After a sign-in with a code, that network may ask for codes again. */
  private async clearCodesSent(email: string, client: string) {
    await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ?", [`send:${email}|${client}`]));
  }

  /**
   * Creates a code (replacing earlier ones for the same email and purpose) and hands it to sendCode.
   * A verify code carries the password hash of whoever asked for it; confirming the code makes that
   * the account's password, so an unconfirmed account's earlier password never survives confirmation.
   */
  private async sendEmailCode(
    method: { sendCode?: (message: any, ctx: SendCodeCtx) => Promise<void> | void; codeLength?: 6 | 8 },
    email: string,
    purpose: "verify" | "reset",
    client: string,
    counted = false,
    secret?: string,
  ) {
    if (!method.sendCode) throw new AuthError("Email codes aren't set up: add sendCode to password() in auth.config.ts.");
    if (!counted && !(await this.countCodeSent(email, client))) return;
    const code = randomCode(method.codeLength ?? 8);
    await this.runtime.withWriter(async (tx) => {
      await tx.run("DELETE FROM _auth_codes WHERE kind = ?", [`${purpose}:${email}`]);
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, ?, ?, ?)", [
        sha256(`${purpose}|${email}|${code}`),
        `${purpose}:${email}`,
        JSON.stringify(defined({ email, secret })),
        Date.now() + EMAIL_CODE_TTL,
      ]);
    });
    await this.deliverCode(method, email, code, purpose);
  }

  private async deliverCode(
    method: { sendCode?: (message: any, ctx: SendCodeCtx) => Promise<void> | void },
    email: string,
    code: string,
    purpose: "verify" | "reset" | "signin",
  ) {
    try {
      await method.sendCode!({ email, code, purpose }, this.sendCtx);
    } catch (err) {
      this.runtime.log.error(`sendCode failed for ${purpose}: ${err instanceof Error ? err.message : String(err)}`);
      throw new AuthError("The code couldn't be sent. Try again in a moment.", 502);
    }
  }

  /**
   * Uses up an emailed code. `password`, when given, must be the one the code carries: whoever
   * asked for a verify code chose the password confirming it applies, and that may not be the
   * inbox owner, so the person confirming has to know it too.
   */
  private async takeEmailCode(
    purpose: "verify" | "reset",
    email: string,
    code: unknown,
    client: string,
    password?: string,
  ): Promise<{ secret?: string }> {
    const key = `code:${email}|${client}`;
    await this.countAttempt(key, MAX_FAILURES, "wrong codes");
    // Wrong guesses for the address are also counted across every network.
    await this.countAttempt(`code:${email}`, MAX_EMAIL_FAILURES, "wrong codes");
    const entered = typeof code === "string" ? code.replace(/\s/g, "") : "";
    const hash = sha256(`${purpose}|${email}|${entered}`);
    const row = /^\d{8}$/.test(entered)
      ? await this.runtime.withReader((tx) => tx.get("SELECT data, expires FROM _auth_codes WHERE code_hash = ? AND kind = ?", [hash, `${purpose}:${email}`]))
      : null;
    const data = row && Number(row.expires) >= Date.now() ? (JSON.parse(row.data as string) as { secret?: string }) : null;
    if (!data) throw new AuthError("That code is wrong or has expired. Request a new one.", 401);
    if (password !== undefined && !(data.secret && (await hashing.run(() => Bun.password.verify(password, data.secret!))))) {
      throw new AuthError("Enter the code together with the password you signed up with.", 401);
    }
    const { changes } = await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_codes WHERE code_hash = ?", [hash]));
    if (changes !== 1) throw new AuthError("That code is wrong or has expired. Request a new one.", 401); // used just now
    await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ? OR \"key\" = ?", [key, `code:${email}`]));
    return data;
  }

  /** Step 1 of a reset. The answer is the same whether or not the email has an account. */
  private async requestReset(method: PasswordMethod, email: string, client: string): Promise<SignInResult> {
    if (!method.sendCode) throw new AuthError("Password reset isn't set up: add sendCode to password() in auth.config.ts.");
    // Counted (and limited) the same way for unknown emails; over the limit, nothing is sent.
    if ((await this.countCodeSent(email, client)) && (await this.passwordUser(email))) {
      // Sent in the background, so the response time doesn't reveal that the account exists either.
      void this.sendEmailCode(method, email, "reset", client, true).catch(() => {});
    }
    return { codeSent: true };
  }

  /** Step 2 of a reset: a new password, signed in, and every other session ended. */
  private async resetPassword(method: PasswordMethod, email: string, code: unknown, newPassword: string, client: string): Promise<SignInResult> {
    await this.takeEmailCode("reset", email, code, client);
    await this.clearCodesSent(email, client);
    const secret = await hashing.run(() => Bun.password.hash(newPassword));
    return this.runtime.authWrite(async ({ db, tx, revoke }) => {
      const account = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]);
      const user = account ? await db.get(account.user_id) : null;
      if (!user) throw new AuthError("This account no longer exists.", 401);
      await tx.run("UPDATE _auth_accounts SET secret = ? WHERE provider = 'password' AND account_id = ?", [secret, email]);
      await this.endAll(tx, revoke, user._id);
      // The owner has proven the inbox: their failed-password count ends, on every network.
      await this.clearFailures(tx, email, user._id);
      // The code proves they read this inbox.
      // (Unless another user already holds the address verified: that one stays the only verified user for it.)
      if (
        typeof user.emailVerificationTime !== "number" &&
        "emailVerificationTime" in this.fitUsers({ emailVerificationTime: 1 }) &&
        !(await this.verifiedUser(db, email, user._id))
      ) {
        await db.patch(user._id, { emailVerificationTime: Date.now() });
      }
      return { userId: user._id, token: await this.createSession(tx, user._id) };
    });
  }

  /** Confirms the email of a new account (verifyEmail) and signs in. */
  private async confirmEmail(email: string, code: unknown, password: string, client: string): Promise<SignInResult> {
    const { secret } = await this.takeEmailCode("verify", email, code, client, password);
    await this.clearCodesSent(email, client);
    return this.runtime.authWrite(async ({ db, tx, revoke }) => {
      const account = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]);
      const user = account ? await db.get(account.user_id) : null;
      if (!user) throw new AuthError("This account no longer exists.", 401);
      if (typeof user.emailVerificationTime !== "number") {
        // Someone else already proved this inbox (an email code, Google, Apple...): that is the same
        // person, so the password joins their account, and this unconfirmed duplicate, which never had
        // a session, goes. Each address then has at most one verified user.
        const owner = await this.verifiedUser(db, email, user._id);
        if (owner) {
          await tx.run("UPDATE _auth_accounts SET user_id = ?, secret = COALESCE(?, secret) WHERE provider = 'password' AND account_id = ?", [
            owner._id,
            secret ?? null,
            email,
          ]);
          await db.delete(user._id);
          return { userId: owner._id, token: await this.createSession(tx, owner._id) };
        }
        await db.patch(user._id, { emailVerificationTime: Date.now() });
        // Until now anyone could have created this account. The inbox owner keeps the password they
        // just chose (takeEmailCode checked they know it), and nothing from before confirmation (an
        // earlier password, a session) survives.
        if (secret) await tx.run("UPDATE _auth_accounts SET secret = ? WHERE provider = 'password' AND account_id = ?", [secret, email]);
        await this.endAll(tx, revoke, user._id);
      }
      return { userId: user._id, token: await this.createSession(tx, user._id) };
    });
  }

  // ---- From your functions: ctx.auth.setPassword, verifyPassword, endSessions ----

  private passwordMethod(call: string): PasswordMethod {
    if (!this.password) throw new AuthError(`ctx.auth.${call} needs password sign-in: add password() to methods in auth.config.ts.`);
    return this.password;
  }

  private userId(call: string, userId: unknown): string {
    if (typeof userId !== "string" || !userId || userId.length > 64) throw new AuthError(`ctx.auth.${call}: the first argument is the user's id in the users table.`);
    return userId;
  }

  /** Forgets wrong passwords counted against an email (on every network) and a user. */
  private async clearFailures(tx: Exec, email: string, userId: string) {
    await tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ? OR \"key\" = ? OR \"key\" LIKE ? ESCAPE '!'", [
      `password:${email}`,
      `verify:${userId}`,
      `password:${email.replace(/[!%_]/g, "!$&")}|%`,
    ]);
  }

  /**
   * ctx.auth.setPassword: gives a user a new password, whoever is asking (the app decides who may).
   * A user who had no password gets one for their email. Every session of theirs ends except
   * `keepSession` (the caller's own, when they change their own password), and so do their MCP
   * connections and API keys: whoever knew the old password is out.
   */
  async setPassword(userId: unknown, newPassword: unknown, keepSession?: string): Promise<void> {
    const method = this.passwordMethod("setPassword");
    const id = this.userId("setPassword", userId);
    const password = this.checkPassword(newPassword, method.minLength);
    const secret = await hashing.run(() => Bun.password.hash(password));
    await this.runtime.authWrite(async ({ db, tx, revoke }) => {
      const user = db.normalizeId("users", id) ? await db.get(id) : null;
      if (!user) throw new AuthError("ctx.auth.setPassword: there is no user with that id.");
      const accounts = await tx.all("SELECT account_id FROM _auth_accounts WHERE provider = 'password' AND user_id = ?", [id]);
      let emails = accounts.map((a) => a.account_id as string);
      if (emails.length) {
        await tx.run("UPDATE _auth_accounts SET secret = ? WHERE provider = 'password' AND user_id = ?", [secret, id]);
      } else {
        // No password yet (created by your own code, or signs in another way): they sign in with their email.
        const email = normalizeEmail(user.email);
        if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new AuthError("ctx.auth.setPassword: this user has no email address to sign in with. Set users.email first.");
        const taken = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]);
        if (taken && (await db.get(taken.user_id))) throw new AuthError(`ctx.auth.setPassword: another user already signs in with ${email}.`);
        if (taken) await tx.run("DELETE FROM _auth_accounts WHERE provider = 'password' AND account_id = ?", [email]); // its user was deleted
        await tx.run("INSERT INTO _auth_accounts (provider, account_id, user_id, secret, created) VALUES ('password', ?, ?, ?, ?)", [email, id, secret, Date.now()]);
        emails = [email];
      }
      await this.endAll(tx, revoke, id, keepSession);
      // A fresh start: someone locked out by wrong guesses can sign in with the new password.
      for (const email of emails) await this.clearFailures(tx, email, id);
    });
  }

  /**
   * ctx.auth.verifyPassword: whether this is the user's password. Wrong answers are counted per
   * user, and after MAX_FAILURES in an hour it throws instead of answering, so a stolen session
   * can't be used to guess the password behind it.
   */
  async verifyPassword(userId: unknown, password: unknown): Promise<boolean> {
    this.passwordMethod("verifyPassword");
    const id = this.userId("verifyPassword", userId);
    if (typeof password !== "string") throw new AuthError("ctx.auth.verifyPassword: the second argument is the password to check.");
    const key = `verify:${id}`;
    await this.countAttempt(key, MAX_FAILURES, "wrong passwords");
    if (password.length === 0 || password.length > MAX_PASSWORD) return false;
    const accounts = await this.runtime.withReader((tx) => tx.all("SELECT secret FROM _auth_accounts WHERE provider = 'password' AND user_id = ?", [id]));
    let valid = false;
    // A user without a password takes as long to answer as one with.
    if (!accounts.length) await hashing.run(async () => Bun.password.verify(password, await this.dummy()));
    for (const account of accounts) valid ||= await hashing.run(() => Bun.password.verify(password, account.secret as string));
    if (valid) await this.runtime.withWriter((tx) => tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ?", [key]));
    return valid;
  }

  /**
   * ctx.auth.sendEmailChangeCode, step 1 of moving a user to another email: emails a code to the
   * new address (sendCode with purpose "email-change"). Nothing changes until the code comes back.
   * Whether the address is taken isn't checked here, so the answer never tells anyone that an
   * address has an account; changeEmail refuses it, once the code proves the inbox.
   */
  async sendEmailChangeCode(userId: unknown, newEmail: unknown): Promise<void> {
    const id = this.userId("sendEmailChangeCode", userId);
    const method = this.codeMethod("sendEmailChangeCode");
    const email = normalizeEmail(newEmail);
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new AuthError("Enter a valid email address.");
    const user = await this.runtime.adminRead(async (db: DatabaseImpl) => (db.normalizeId("users", id) ? db.get(id) : null));
    if (!user) throw new AuthError("ctx.auth.sendEmailChangeCode: there is no user with that id.");
    if (normalizeEmail(user.email) === email) throw new AuthError("That is already your email address.");
    // Counted per user and per address, like sign-in codes, but said out loud: the caller is signed in.
    const sends = await this.bump(`send-change:${id}`);
    if (sends.count > MAX_CODES_SENT || (await this.bump(`send:${email}`)).count > MAX_CODES_SENT_PER_EMAIL) {
      throw new AuthError("Too many codes sent. Try again in an hour.", 429);
    }
    const code = randomCode(method.codeLength ?? 8);
    await this.runtime.withWriter(async (tx) => {
      // One pending change per user: asking for another address cancels the code sent to the first.
      await tx.run("DELETE FROM _auth_codes WHERE kind = ?", [`email-change:${id}`]);
      await tx.run("INSERT INTO _auth_codes (code_hash, kind, data, expires) VALUES (?, ?, ?, ?)", [
        sha256(`email-change|${id}|${email}|${code}`),
        `email-change:${id}`,
        JSON.stringify({ email }),
        Date.now() + EMAIL_CODE_TTL,
      ]);
    });
    try {
      await method.sendCode!({ email, code, purpose: "email-change" } as any, this.sendCtx);
    } catch (err) {
      this.runtime.log.error(`sendCode failed for email-change: ${err instanceof Error ? err.message : String(err)}`);
      throw new AuthError("The code couldn't be sent. Try again in a moment.", 502);
    }
  }

  /**
   * ctx.auth.changeEmail, step 2: with the code sendEmailChangeCode sent, the user signs in with the
   * new address from now on (their password and email-code sign-ins move to it), and users.email
   * becomes it, verified. Sessions stay signed in. Throws if another user signs in with the address
   * or holds it verified.
   */
  async changeEmail(userId: unknown, newEmail: unknown, code: unknown): Promise<void> {
    const id = this.userId("changeEmail", userId);
    const method = this.codeMethod("changeEmail");
    const email = normalizeEmail(newEmail);
    const key = `code-change:${id}`;
    await this.countAttempt(key, MAX_FAILURES, "wrong codes");
    const length = method.codeLength ?? 8;
    const entered = typeof code === "string" ? code.replace(/\s/g, "") : "";
    const hash = sha256(`email-change|${id}|${email}|${entered}`);
    const row = new RegExp(`^\\d{${length}}$`).test(entered)
      ? await this.runtime.withReader((tx) => tx.get("SELECT expires FROM _auth_codes WHERE code_hash = ? AND kind = ?", [hash, `email-change:${id}`]))
      : null;
    if (!row || Number(row.expires) < Date.now()) throw new AuthError("That code is wrong or has expired. Request a new one.", 401);
    await this.runtime.authWrite(async ({ db, tx }) => {
      const { changes } = await tx.run("DELETE FROM _auth_codes WHERE code_hash = ?", [hash]);
      if (changes !== 1) throw new AuthError("That code is wrong or has expired. Request a new one.", 401); // used just now
      const user = db.normalizeId("users", id) ? await db.get(id) : null;
      if (!user) throw new AuthError("ctx.auth.changeEmail: there is no user with that id.");
      for (const provider of ["password", "email"]) {
        const taken = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = ? AND account_id = ?", [provider, email]);
        if (taken && taken.user_id !== id && (await db.get(taken.user_id))) throw new AuthError(`Another account already signs in with ${email}.`, 409);
        if (taken && taken.user_id !== id) await tx.run("DELETE FROM _auth_accounts WHERE provider = ? AND account_id = ?", [provider, email]); // its user was deleted
        await tx.run("UPDATE _auth_accounts SET account_id = ? WHERE provider = ? AND user_id = ?", [email, provider, id]);
      }
      if (await this.verifiedUser(db, email, id)) throw new AuthError(`Another account already signs in with ${email}.`, 409);
      const old = normalizeEmail(user.email);
      await db.patch(id, this.fitUsers({ email, emailVerificationTime: Date.now() }));
      // Codes sent to the old address (a reset, a sign-in) no longer lead anywhere.
      if (old) await tx.run("DELETE FROM _auth_codes WHERE kind IN (?, ?, ?)", [`reset:${old}`, `signin:${old}`, `verify:${old}`]);
      await tx.run("DELETE FROM _auth_attempts WHERE \"key\" = ?", [key]);
    });
  }

  /** The sign-in method whose sendCode emails a change of address: password(), else emailCode(). */
  private codeMethod(call: string): { sendCode?: (message: any, ctx: SendCodeCtx) => Promise<void> | void; codeLength?: 6 | 8 } {
    const method = this.password?.sendCode ? this.password : this.emailCode;
    if (!method?.sendCode) throw new AuthError(`ctx.auth.${call} emails a code: add sendCode to password() (or emailCode()) in auth.config.ts.`);
    return method;
  }

  /**
   * ctx.auth.endSessions: signs a user out everywhere, at once (open connections too), and ends
   * their MCP connections and API keys. `within`: a mutation's transaction, so it commits with
   * whatever else the mutation did, like marking the account disabled.
   */
  async endSessions(userId: unknown, within?: { tx: Exec; revoke(sessionIds: string[]): void }): Promise<void> {
    const id = this.userId("endSessions", userId);
    if (within) await this.endAll(within.tx, within.revoke, id);
    else await this.runtime.authWrite(({ tx, revoke }) => this.endAll(tx, revoke, id));
  }

  private dummy(): Promise<string> {
    return (this.dummyHash ??= Bun.password.hash(randomToken()));
  }

  /** Chance any auth write also starts deleting expired rows, so the tables stay small without a timer. */
  static cleanupChance = 0.05;

  /**
   * Counts an attempt before it's made and throws once `key` has been counted more than `max` times
   * within the hour. Counting first, in one write, means parallel requests can't all slip under the
   * limit. A success clears the count.
   */
  private countAttempt(key: string, max: number, what: string) {
    return this.countAttempts([[key, max]], what);
  }

  /** countAttempt() for several keys, in one transaction. One over its limit isn't counted for the keys after it. */
  private async countAttempts(limits: [key: string, max: number][], what: string) {
    const now = Date.now();
    const over = await this.runtime.withWriter(async (tx) => {
      const rows = await Promise.all(limits.map(([key]) => this.attempts(tx, key)));
      let begun = false;
      for (const [i, [key, max]] of limits.entries()) {
        const { count, start } = await this.bumpIn(tx, key, rows[i]!);
        if (count > max) return { start }; // returned, not thrown: the count has to be saved
        begun ||= count === 1;
      }
      if (begun && Math.random() < AuthService.cleanupChance) this.runtime.forgetExpired();
    });
    if (over) {
      const minutes = Math.max(1, Math.ceil((over.start + FAILURE_WINDOW - now) / 60_000));
      throw new AuthError(`Too many ${what}. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, 429);
    }
  }

  private attempts(tx: Exec, key: string) {
    return tx.get("SELECT count, window_start FROM _auth_attempts WHERE \"key\" = ?", [key]);
  }

  /** Adds one to `key`'s count for the current hour-long window and returns the count. */
  private bump(key: string): Promise<{ count: number; start: number }> {
    return this.runtime.withWriter(async (tx) => {
      const counted = await this.bumpIn(tx, key, await this.attempts(tx, key));
      if (counted.count === 1 && Math.random() < AuthService.cleanupChance) this.runtime.forgetExpired();
      return counted;
    });
  }

  /** bump() in a transaction that has read `row`, the attempts so far. */
  private async bumpIn(tx: Exec, key: string, row: Row | null): Promise<{ count: number; start: number }> {
    const now = Date.now();
    if (!row) {
      await tx.run("INSERT INTO _auth_attempts (\"key\", count, window_start) VALUES (?, 1, ?)", [key, now]);
      return { count: 1, start: now };
    }
    if (Number(row.window_start) < now - FAILURE_WINDOW) {
      await tx.run("UPDATE _auth_attempts SET count = 1, window_start = ? WHERE \"key\" = ?", [now, key]);
      return { count: 1, start: now };
    }
    await tx.run("UPDATE _auth_attempts SET count = count + 1 WHERE \"key\" = ?", [key]);
    return { count: Number(row.count) + 1, start: Number(row.window_start) };
  }

  // ---- OAuth ----

  private callbackUrl(method: OAuthMethod) {
    return `${this.runtime.siteUrl}/api/auth/callback/${method.id}`;
  }

  /** Where sign-in may send people back to: the site, --cors origins, auth.config.ts redirects, and localhost in dev. */
  private redirectAllowed(target: string, origins: Set<string> | null): boolean {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return false;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (this.runtime.dev && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return true;
    return [this.runtime.siteUrl, ...(origins ?? []), ...this.redirects].some((allowed) => {
      try {
        // Compare parsed URLs, never the raw text: "https://App.example.com" must not allow
        // "https://App.example.com.evil.test". An origin allows any page on it; a longer URL allows pages under its path.
        const a = new URL(allowed);
        if (a.origin !== url.origin) return false;
        const path = a.pathname.replace(/\/+$/, "");
        return path === "" || url.pathname === path || url.pathname.startsWith(`${path}/`);
      } catch {
        return false;
      }
    });
  }

  private async startOAuth(method: OAuthMethod, redirectTo: unknown, challenge: unknown, origins: Set<string> | null): Promise<string> {
    if (typeof redirectTo !== "string" || !this.redirectAllowed(redirectTo, origins)) {
      throw new AuthError(
        `redirectTo ${JSON.stringify(redirectTo)} isn't allowed. Sign-in can return to ${this.runtime.siteUrl}, ` +
          `your --cors origins, or URLs listed in redirects in auth.config.ts.`,
      );
    }
    if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      throw new AuthError("Missing challenge: send the SHA-256 (base64url) of a random verifier the client keeps until sign-in completes.");
    }
    const { authorizationUrl } = await method.endpoints();
    const state = randomToken();
    const verifier = randomToken();
    await this.saveCode(state, "oauth_state", { provider: method.id, verifier, redirectTo, challenge }, STATE_TTL);
    const url = new URL(authorizationUrl);
    const params: Record<string, string> = {
      response_type: "code",
      client_id: method.clientId,
      redirect_uri: this.callbackUrl(method),
      state,
      ...(method.pkce === false ? {} : { code_challenge: sha256(verifier), code_challenge_method: "S256" }),
      ...(method.scopes.length ? { scope: method.scopes.join(method.scopeSeparator ?? " ") } : {}),
      ...method.authorizationParams,
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  }

  private async callback(id: string, query: URLSearchParams): Promise<Response> {
    const method = this.oauth.get(id);
    if (!method) return page(404, `Unknown sign-in method "${id}".`);
    const stateParam = query.get("state");
    const state = stateParam ? await this.takeCode(stateParam, "oauth_state") : null;
    if (!state || state.provider !== id) return page(400, "This sign-in link has expired or was already used. Go back and try again.");
    const back = (params: Record<string, string>) => Response.redirect(withParams(state.redirectTo, params), 302);
    const error = query.get("error");
    if (error) return back({ auth_error: query.get("error_description") ?? (error === "user_cancelled_authorize" ? "Sign-in was cancelled." : error) });
    const code = query.get("code");
    if (!code) return back({ auth_error: `${method.name} didn't send a sign-in code.` });
    try {
      const params = Object.fromEntries([...query].filter(([k]) => k !== "code" && k !== "state"));
      const profile = await method.profile(await this.exchange(method, code, state.verifier), { params });
      if (!profile?.id) throw new Error(`${method.name} didn't return an account id.`);
      const userId = await this.userForOAuth(method, profile);
      const loginCode = randomToken();
      await this.saveCode(loginCode, "login", { userId, challenge: state.challenge }, LOGIN_CODE_TTL);
      return back({ onebase_code: loginCode });
    } catch (err) {
      this.runtime.log.error(`Sign-in with ${method.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      return back({ auth_error: err instanceof AuthError ? err.message : `Sign-in with ${method.name} failed. Try again.` });
    }
  }

  private async exchange(method: OAuthMethod, code: string, verifier: string): Promise<OAuthTokens> {
    const { tokenUrl } = await method.endpoints();
    const secret = typeof method.clientSecret === "function" ? await method.clientSecret() : method.clientSecret;
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.callbackUrl(method) });
    if (method.pkce !== false) form.set("code_verifier", verifier);
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
    if (method.tokenAuth === "basic") {
      // RFC 6749 2.3.1: each part is form-encoded before joining.
      headers.Authorization = `Basic ${btoa(`${encodeURIComponent(method.clientId)}:${encodeURIComponent(secret)}`)}`;
    } else {
      form.set("client_id", method.clientId);
      form.set("client_secret", secret);
    }
    const res = await fetch(tokenUrl, { method: "POST", headers, body: form });
    // Some providers answer with a form-encoded body even when asked for JSON.
    const text = await res.text();
    let body: OAuthTokens | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      const parsed = Object.fromEntries(new URLSearchParams(text));
      if (parsed.access_token) body = parsed as OAuthTokens;
    }
    if (!res.ok || typeof body?.access_token !== "string") {
      throw new Error(`the token endpoint returned ${res.status}: ${JSON.stringify(body)?.slice(0, 200)}`);
    }
    return body;
  }

  /** Finds or creates the user for an OAuth account. */
  private userForOAuth(method: OAuthMethod, profile: OAuthProfile): Promise<string> {
    return this.userForProvider(method.id, profile);
  }

  /**
   * Finds or creates the user for an account at a provider (OAuth, ID token or email code).
   * `profile` (the method's) adds fields to a new user's document, but can't set email or its verification.
   */
  private userForProvider(
    providerId: string,
    profile: OAuthProfile,
    newUser?: NewUserProfile,
    params: Record<string, unknown> = {},
  ): Promise<string> {
    return this.runtime.authWrite(async ({ db, tx }) => {
      const account = await tx.get("SELECT user_id FROM _auth_accounts WHERE provider = ? AND account_id = ?", [providerId, profile.id]);
      if (account && (await db.get(account.user_id))) return account.user_id as string;
      if (account) await tx.run("DELETE FROM _auth_accounts WHERE provider = ? AND account_id = ?", [providerId, profile.id]);
      const email = profile.email ? normalizeEmail(profile.email) : undefined;
      const verified = Boolean(email && profile.emailVerified);
      // Join an existing user only if both sides verified the email: otherwise someone could
      // sign up with another person's address first and share their account later.
      let userId: string | null = verified ? ((await this.verifiedUser(db, email!))?._id ?? null) : null;
      userId ??= await db.insert("users", {
        ...(newUser?.({ provider: providerId, accountId: profile.id, email, emailVerified: verified, name: profile.name, params: publicParams(params) }) ?? {}),
        ...this.fitUsers({ email, name: profile.name, image: profile.image, emailVerificationTime: verified ? Date.now() : undefined }),
      });
      await tx.run("INSERT INTO _auth_accounts (provider, account_id, user_id, secret, created) VALUES (?, ?, ?, NULL, ?)", [
        providerId,
        profile.id,
        userId,
        Date.now(),
      ]);
      return userId;
    });
  }

  /**
   * The verified user with this email, if any (besides `except`). Only verified users are looked at, so
   * unverified ones with the same address can't crowd out the real owner, and the users table's email
   * index is used when it has one, so sign-in doesn't scan the table.
   */
  private async verifiedUser(db: DatabaseImpl, email: string, except?: string): Promise<Record<string, any> | null> {
    const def = this.runtime.schema?.tables.users as { indexes?: { name: string; fields: string[] }[] } | undefined;
    const index = def?.indexes?.find((i) => i.fields[0] === "email");
    const byEmail: any = index ? db.query("users").withIndex(index.name, (q: any) => q.eq("email", email)) : db.query("users").filter({ email });
    const rows: Record<string, any>[] = await byEmail.filter((q: any) => q.neq(q.field("emailVerificationTime"), undefined)).take(10);
    return rows.find((u) => typeof u.emailVerificationTime === "number" && u._id !== except) ?? null;
  }

  /** Drops profile fields the users table doesn't declare, so a custom users table still works. */
  private fitUsers(fields: Record<string, unknown>): Record<string, unknown> {
    const validator = (this.runtime.schema?.tables.users as { validator: AnyValidator } | undefined)?.validator;
    const known = validator?.kind === "object" ? validator.fields! : null;
    return defined(Object.fromEntries(Object.entries(fields).filter(([k]) => !known || k in known)));
  }

  private async redeemCode(code: string, verifier: unknown): Promise<SignInResult> {
    const data = await this.takeCode(code, "login");
    if (!data) throw new AuthError("This sign-in code has expired or was already used. Sign in again.", 401);
    if (typeof verifier !== "string" || sha256(verifier) !== data.challenge) {
      throw new AuthError("This sign-in was started in a different browser. Sign in again here.", 401);
    }
    const user = await this.runtime.adminRead((db: DatabaseImpl) => db.get(data.userId));
    if (!user) throw new AuthError("This account no longer exists.", 401);
    return this.runtime.withWriter(async (tx) => ({ userId: user._id, token: await this.createSession(tx, user._id) }));
  }
}

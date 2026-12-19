// The mounted component: sending against a fake SNDR API, suppression handling,
// webhook event application (dedupe, status ordering), and the signed HTTP route.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "onebase/components";
import { defineSchema } from "onebase/server";
import { signSndrWebhook, sndr, toSndrEvent, type SndrWebhookPayload } from "../src/index";
import { call, callMutation, openRuntime, startApp, type TestApp } from "../../../test/app";

const appSchema = defineSchema({});
const SECRET = "whsec_test";
const EXPOSE = ["send", "refreshEmail", "getEmail", "listEmails", "isSuppressed", "addSuppression", "removeSuppression"] as const;

type Call = { method: string; path: string; body: any; headers: Record<string, string> };

function fakeApi(handlers: { send?: (body: any) => Response | object; get?: (id: string) => Response | object } = {}) {
  const calls: Call[] = [];
  let n = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/v1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", path, body, headers: (init.headers ?? {}) as Record<string, string> });
    let out: Response | object;
    if (init.method === "POST" && path === "/send") {
      out = handlers.send?.(body) ?? { id: `em_${++n}`, status: "queued", from: body.from, to: body.to, subject: body.subject, created_at: new Date().toISOString() };
    } else if (init.method === "GET" && path.startsWith("/emails/")) {
      out = handlers.get?.(path.slice("/emails/".length)) ?? Response.json({ error: { code: "not_found", message: "No such email" } }, { status: 404 });
    } else {
      out = Response.json({ error: { code: "not_found", message: "no route" } }, { status: 404 });
    }
    return out instanceof Response ? out : Response.json(out, { status: 202 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function components(fetchImpl: typeof fetch, extra: object = {}) {
  return defineComponents({
    mail: sndr({ apiKey: "sndr_live_test", webhookSecret: SECRET, from: "App <no-reply@app.test>", fetchImpl, expose: EXPOSE as any, ...extra }) as any,
  });
}

async function open(handlers: Parameters<typeof fakeApi>[0] = {}, extra: object = {}) {
  const api = fakeApi(handlers);
  const app = await openRuntime({ schema: appSchema, modules: {}, components: components(api.fetchImpl, extra) });
  return { app, api };
}

const action = (app: TestApp, fn: string, args: object) => app.runtime.runAction(`components/mail:${fn}`, args) as Promise<any>;
const q = (app: TestApp, fn: string, args: object) => call(app, `mail:${fn}`, args).then((r) => r.value as any);
const m = (app: TestApp, fn: string, args: object) => callMutation(app, `mail:${fn}`, args) as Promise<any>;
const apply = (app: TestApp, payload: SndrWebhookPayload) =>
  app.runtime.runMutation("components/mail:applyEvent", { event: toSndrEvent(payload) }, { allowInternal: true, source: "dashboard" }) as Promise<any>;

let seq = 0;
const evt = (type: string, emailId: string, to: string[] = ["ada@x.com"], extra: object = {}): SndrWebhookPayload => ({
  id: `evt_${++seq}`,
  type,
  created_at: "2026-01-15T10:30:04Z",
  data: { email_id: emailId, to, ...extra },
});

const hello = { to: "ada@x.com", subject: "Hello", text: "Hi Ada" };

describe("send", () => {
  test("sends with the default sender and records the email against the subject", async () => {
    const { app, api } = await open();
    try {
      const result = await action(app, "send", { subject: "u1", message: hello, metadata: { kind: "welcome" }, idempotencyKey: "welcome:u1" });
      expect(result).toEqual({ emailId: "em_1", status: "queued", suppressed: [] });
      expect(api.calls[0]!.body).toEqual({ from: "App <no-reply@app.test>", to: ["ada@x.com"], subject: "Hello", text: "Hi Ada" });
      expect(api.calls[0]!.headers["idempotency-key"]).toBe("welcome:u1");
      expect(await q(app, "getEmail", { emailId: "em_1" })).toMatchObject({
        subject: "u1",
        to: ["ada@x.com"],
        title: "Hello",
        status: "queued",
        final: false,
        metadata: { kind: "welcome" },
      });
      expect(await q(app, "listEmails", { subject: "u1" })).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  test("maps templates, replyTo and attachments to SNDR's fields", async () => {
    const { app, api } = await open();
    try {
      await action(app, "send", {
        message: {
          from: "billing@app.test",
          to: ["a@x.com", "b@x.com"],
          cc: "c@x.com",
          replyTo: "support@app.test",
          templateId: "tpl_1",
          variables: { name: "Ada" },
          attachments: [{ filename: "r.pdf", content: "AAAA", contentType: "application/pdf" }],
        },
      });
      expect(api.calls[0]!.body).toEqual({
        from: "billing@app.test",
        to: ["a@x.com", "b@x.com"],
        cc: ["c@x.com"],
        reply_to: "support@app.test",
        template_id: "tpl_1",
        variables: { name: "Ada" },
        attachments: [{ filename: "r.pdf", content: "AAAA", content_type: "application/pdf" }],
      });
    } finally {
      await app.close();
    }
  });

  test("validates the message and surfaces SNDR errors", async () => {
    const { app } = await open({ send: () => Response.json({ error: { code: "domain_not_verified", message: "Verify app.test first" } }, { status: 403 }) });
    try {
      await expect(action(app, "send", { message: { to: "a@x.com", text: "no subject" } })).rejects.toThrow("subject is required");
      await expect(action(app, "send", { message: { to: "a@x.com", subject: "s" } })).rejects.toThrow("html, text or a templateId");
      await expect(action(app, "send", { message: hello })).rejects.toThrow("SNDR: Verify app.test first (domain_not_verified)");
    } finally {
      await app.close();
    }
  });

  test("skips suppressed recipients, and sends nothing when none are left", async () => {
    const { app, api } = await open();
    try {
      await m(app, "addSuppression", { address: "Ada <ADA@x.com>" });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toMatchObject({ address: "ada@x.com", reason: "manual" });
      expect(await action(app, "send", { message: hello })).toEqual({ emailId: null, status: "suppressed", suppressed: ["ada@x.com"] });
      expect(api.calls).toHaveLength(0);

      const partial = await action(app, "send", { message: { ...hello, to: ["ada@x.com", "bob@x.com"] } });
      expect(partial).toMatchObject({ emailId: "em_1", suppressed: ["ada@x.com"] });
      expect(api.calls[0]!.body.to).toEqual(["bob@x.com"]);

      expect(await m(app, "removeSuppression", { address: "ada@x.com" })).toEqual({ removed: 1 });
      expect((await action(app, "send", { message: hello })).emailId).toBe("em_2");
    } finally {
      await app.close();
    }
  });

  test("respectSuppressions: false sends anyway", async () => {
    const { app, api } = await open({}, { respectSuppressions: false });
    try {
      await m(app, "addSuppression", { address: "ada@x.com" });
      expect((await action(app, "send", { message: hello })).emailId).toBe("em_1");
      expect(api.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describe("applyEvent", () => {
  test("delivery updates the email, once", async () => {
    const { app } = await open();
    try {
      const { emailId } = await action(app, "send", { subject: "u1", message: hello });
      const delivered = evt("email.delivered", emailId);
      expect(await apply(app, delivered)).toMatchObject({ applied: "email.delivered", status: "delivered" });
      expect(await apply(app, delivered)).toMatchObject({ duplicate: true });
      expect(await q(app, "getEmail", { emailId })).toMatchObject({ status: "delivered", final: true, deliveredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4) });
    } finally {
      await app.close();
    }
  });

  test("a bounce suppresses the address, and a late delivery doesn't hide it", async () => {
    const { app } = await open();
    try {
      const { emailId } = await action(app, "send", { message: hello });
      await apply(app, evt("email.bounced", emailId, ["ada@x.com"], { smtp_error: "550 no such user" }));
      await apply(app, evt("email.delivered", emailId));
      expect(await q(app, "getEmail", { emailId })).toMatchObject({ status: "bounced", error: { smtp_error: "550 no such user" } });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toMatchObject({ reason: "bounced" });
      expect(await action(app, "send", { message: hello })).toMatchObject({ emailId: null, status: "suppressed" });
    } finally {
      await app.close();
    }
  });

  test("an unsubscribe suppresses without changing delivery status", async () => {
    const { app } = await open();
    try {
      const { emailId } = await action(app, "send", { message: hello });
      await apply(app, evt("email.delivered", emailId));
      await apply(app, evt("email.unsubscribed", emailId));
      expect(await q(app, "getEmail", { emailId })).toMatchObject({ status: "delivered", unsubscribedAtMs: Date.UTC(2026, 0, 15, 10, 30, 4) });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toMatchObject({ reason: "unsubscribed" });
    } finally {
      await app.close();
    }
  });

  test("a webhook for an email we haven't recorded yet creates it; the send's write keeps the newer status", async () => {
    const { app } = await open();
    try {
      await apply(app, evt("email.delivered", "em_1"));
      expect(await q(app, "getEmail", { emailId: "em_1" })).toMatchObject({ status: "delivered", to: ["ada@x.com"] });
      await action(app, "send", { subject: "u1", message: hello });
      expect(await q(app, "getEmail", { emailId: "em_1" })).toMatchObject({ status: "delivered", subject: "u1", title: "Hello" });
    } finally {
      await app.close();
    }
  });

  test("ignores events without an email", async () => {
    const { app } = await open();
    try {
      expect(await apply(app, { id: "evt_x", type: "domain.verified", data: {} })).toMatchObject({ ignored: true });
    } finally {
      await app.close();
    }
  });
});

describe("refreshEmail", () => {
  test("reads the email from SNDR and moves its status forward", async () => {
    const { app } = await open({
      get: (id) => ({ id, status: "delivered", from: "App <no-reply@app.test>", to: ["ada@x.com"], subject: "Hello", created_at: "2026-01-15T10:30:00Z", delivered_at: "2026-01-15T10:30:04Z" }),
    });
    try {
      const { emailId } = await action(app, "send", { message: hello });
      expect(await action(app, "refreshEmail", { emailId })).toMatchObject({ status: "delivered", deliveredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4) });
    } finally {
      await app.close();
    }
  });
});

describe("webhook route", () => {
  test("verifies signatures and applies events", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "onebase-sndr-http-"));
    const api = fakeApi();
    const app = await startApp({ schema: appSchema, modules: {}, components: components(api.fetchImpl), dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    const base = `http://127.0.0.1:${app.server.port}`;
    const post = async (payload: object, secret = SECRET) => {
      const raw = JSON.stringify(payload);
      const t = String(Math.floor(Date.now() / 1000));
      return fetch(`${base}/mail/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sndr-signature": `t=${t},v1=${await signSndrWebhook(secret, t, raw)}` },
        body: raw,
      });
    };
    try {
      const payload = evt("email.delivered", "em_h");
      expect((await post(payload, "wrong")).status).toBe(401);
      const ok = await post(payload);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, applied: "email.delivered", status: "delivered" });
      expect(await (await post(payload)).json()).toMatchObject({ ok: true, duplicate: true });
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("config", () => {
  test("requires the API key and webhook secret", () => {
    expect(() => defineComponents({ mail: sndr({ apiKey: "", webhookSecret: SECRET }) as any })).toThrow("apiKey");
    expect(() => defineComponents({ mail: sndr({ apiKey: "k", webhookSecret: "" }) as any })).toThrow("webhookSecret");
    expect(() => defineComponents({ mail: sndr({ apiKey: "k", webhookSecret: [] }) as any })).toThrow("webhookSecret");
  });
});

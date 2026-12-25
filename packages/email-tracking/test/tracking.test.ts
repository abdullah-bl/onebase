// The mounted component: sending through a fake transport, suppressions,
// applying normalized events (dedupe, status ordering), recordSent, and the
// per-provider HTTP routes.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "onebase/components";
import { defineSchema } from "onebase/server";
import { emailTracking, signResendWebhook, signSndrWebhook, toBase64, type EmailMessage, type TrackedEvent, type Transport } from "../src/index";
import { call, callMutation, openRuntime, startApp, type TestApp } from "../../../tests/components-harness";

const appSchema = defineSchema({});
const EXPOSE = ["send", "recordSent", "getEmail", "listEmails", "isSuppressed", "addSuppression", "removeSuppression"] as const;
const RESEND_SECRET = `whsec_${toBase64(new TextEncoder().encode("a-test-signing-key-24byte"))}`;

function fakeTransport(name = "resend") {
  const sent: EmailMessage[] = [];
  let n = 0;
  const transport: Transport = {
    name,
    send: async (message) => {
      sent.push(message);
      return { id: `${name}_${++n}` };
    },
  };
  return { transport, sent };
}

function mount(config: object) {
  return defineComponents({ email: emailTracking({ expose: EXPOSE as any, ...config }) as any });
}

async function open(config: object = {}) {
  const fake = fakeTransport();
  const app = await openRuntime({ schema: appSchema, modules: {}, components: mount({ transport: fake.transport, ...config }) });
  return { app, sent: fake.sent };
}

const action = (app: TestApp, fn: string, args: object) => app.runtime.runAction(`components/email:${fn}`, args) as Promise<any>;
const q = (app: TestApp, fn: string, args: object) => call(app, `email:${fn}`, args).then((r) => r.value as any);
const m = (app: TestApp, fn: string, args: object) => callMutation(app, `email:${fn}`, args) as Promise<any>;
const apply = (app: TestApp, events: TrackedEvent[]) =>
  app.runtime.runMutation("components/email:applyEvents", { events }, { allowInternal: true, source: "dashboard" }) as Promise<any>;

let seq = 0;
const evt = (type: TrackedEvent["type"], emailId: string, fields: Partial<TrackedEvent> = {}): TrackedEvent => ({
  id: `evt_${++seq}`,
  provider: "resend",
  type,
  emailId,
  recipients: ["ada@x.com"],
  occurredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4),
  providerType: `email.${type}`,
  detail: null,
  ...fields,
});

const hello: EmailMessage = { from: "App <no-reply@app.test>", to: "ada@x.com", subject: "Hello", text: "Hi Ada" };

describe("send", () => {
  test("sends through the transport and records the email for the subject", async () => {
    const { app, sent } = await open();
    try {
      expect(await action(app, "send", { subject: "u1", message: hello, metadata: { kind: "welcome" } })).toEqual({ provider: "resend", emailId: "resend_1", status: "sent", suppressed: [] });
      expect(sent).toEqual([{ ...hello, to: ["ada@x.com"] }]);
      expect(await q(app, "getEmail", { provider: "resend", emailId: "resend_1" })).toMatchObject({ subject: "u1", to: ["ada@x.com"], title: "Hello", status: "sent", final: false, metadata: { kind: "welcome" } });
      expect(await q(app, "listEmails", { subject: "u1" })).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  test("skips suppressed recipients, and sends nothing when none are left", async () => {
    const { app, sent } = await open();
    try {
      await m(app, "addSuppression", { address: "Ada <ADA@x.com>" });
      expect(await action(app, "send", { message: hello })).toEqual({ provider: "resend", emailId: null, status: "suppressed", suppressed: ["ada@x.com"] });
      expect(sent).toHaveLength(0);
      expect(await action(app, "send", { message: { ...hello, to: ["ada@x.com", "bob@x.com"] } })).toMatchObject({ emailId: "resend_1", suppressed: ["ada@x.com"] });
      expect(sent[0]!.to).toEqual(["bob@x.com"]);
      expect(await m(app, "removeSuppression", { address: "ada@x.com" })).toEqual({ removed: 1 });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toBeNull();
    } finally {
      await app.close();
    }
  });

  test("without a transport, send explains recordSent", async () => {
    const app = await openRuntime({ schema: appSchema, modules: {}, components: mount({}) });
    try {
      await expect(action(app, "send", { message: hello })).rejects.toThrow("recordSent");
    } finally {
      await app.close();
    }
  });

  test("transport errors surface", async () => {
    const failing: Transport = { name: "sndr", send: async () => Promise.reject(new Error("sndr: Verify the domain first (domain_not_verified)")) };
    const app = await openRuntime({ schema: appSchema, modules: {}, components: mount({ transport: failing }) });
    try {
      await expect(action(app, "send", { message: hello })).rejects.toThrow("domain_not_verified");
    } finally {
      await app.close();
    }
  });
});

describe("applyEvents", () => {
  test("delivery updates the email, once per event id", async () => {
    const { app } = await open();
    try {
      await action(app, "send", { subject: "u1", message: hello });
      const delivered = evt("delivered", "resend_1");
      expect(await apply(app, [delivered])).toEqual({ applied: 1, duplicates: 0 });
      expect(await apply(app, [delivered])).toEqual({ applied: 0, duplicates: 1 });
      expect(await q(app, "getEmail", { provider: "resend", emailId: "resend_1" })).toMatchObject({ status: "delivered", final: true, deliveredAtMs: Date.UTC(2026, 0, 15, 10, 30, 4) });
    } finally {
      await app.close();
    }
  });

  test("the same event id from two providers is two events", async () => {
    const { app } = await open();
    try {
      expect(await apply(app, [evt("delivered", "a", { id: "same" }), evt("delivered", "b", { id: "same", provider: "sndr" })])).toEqual({ applied: 2, duplicates: 0 });
    } finally {
      await app.close();
    }
  });

  test("status only moves forward; a bounce suppresses the address", async () => {
    const { app } = await open();
    try {
      await action(app, "send", { message: hello });
      await apply(app, [evt("delayed", "resend_1"), evt("bounced", "resend_1", { detail: { reason: "550" } }), evt("delivered", "resend_1")]);
      expect(await q(app, "getEmail", { provider: "resend", emailId: "resend_1" })).toMatchObject({ status: "bounced", detail: { reason: "550" } });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toMatchObject({ reason: "bounced", provider: "resend" });
      expect((await action(app, "send", { message: hello })).status).toBe("suppressed");
    } finally {
      await app.close();
    }
  });

  test("complaints, unsubscribes, opens and clicks keep the delivery status", async () => {
    const { app } = await open();
    try {
      await action(app, "send", { message: hello });
      await apply(app, [evt("delivered", "resend_1"), evt("opened", "resend_1"), evt("clicked", "resend_1"), evt("complained", "resend_1")]);
      expect(await q(app, "getEmail", { provider: "resend", emailId: "resend_1" })).toMatchObject({
        status: "delivered",
        openedAtMs: Date.UTC(2026, 0, 15, 10, 30, 4),
        clickedAtMs: Date.UTC(2026, 0, 15, 10, 30, 4),
        complainedAtMs: Date.UTC(2026, 0, 15, 10, 30, 4),
      });
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toMatchObject({ reason: "complained" });
    } finally {
      await app.close();
    }
  });

  test("suppressOn narrows what suppresses", async () => {
    const { app } = await open({ suppressOn: ["bounced"] });
    try {
      await apply(app, [evt("complained", "x")]);
      expect(await q(app, "isSuppressed", { address: "ada@x.com" })).toBeNull();
    } finally {
      await app.close();
    }
  });

  test("a webhook before the send's write creates the row; recordSent fills it in", async () => {
    const { app } = await open();
    try {
      await apply(app, [evt("delivered", "ext_1", { provider: "postmark" })]);
      expect(await q(app, "getEmail", { provider: "postmark", emailId: "ext_1" })).toMatchObject({ status: "delivered", subject: null });
      await m(app, "recordSent", { provider: "postmark", emailId: "ext_1", to: "ada@x.com", subject: "u2", title: "Receipt" });
      expect(await q(app, "getEmail", { provider: "postmark", emailId: "ext_1" })).toMatchObject({ status: "delivered", subject: "u2", title: "Receipt" });
      expect(await q(app, "listEmails", { subject: "u2" })).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describe("webhook routes", () => {
  test("each configured provider gets its own verified route", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "onebase-email-tracking-http-"));
    const fake = fakeTransport();
    const app = await startApp({
      schema: appSchema,
      modules: {},
      components: mount({ transport: fake.transport, webhooks: { resend: { secret: RESEND_SECRET }, sndr: { secret: "sndr_secret" } } }),
      dataDir,
      port: 0,
      hostname: "127.0.0.1",
      dev: false,
      quiet: true,
    });
    const base = `http://127.0.0.1:${app.server.port}`;
    const t = () => String(Math.floor(Date.now() / 1000));
    const postResend = async (payload: object, id: string, secret = RESEND_SECRET) => {
      const raw = JSON.stringify(payload);
      const ts = t();
      return fetch(`${base}/email/webhook/resend`, {
        method: "POST",
        headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${await signResendWebhook(secret, id, ts, raw)}` },
        body: raw,
      });
    };
    try {
      const delivered = { type: "email.delivered", created_at: new Date().toISOString(), data: { email_id: "re_h", to: ["a@x.com"] } };
      expect((await postResend(delivered, "msg_1", `whsec_${toBase64(new TextEncoder().encode("wrong"))}`)).status).toBe(401);
      const ok = await postResend(delivered, "msg_1");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, applied: 1, duplicates: 0 });
      expect(await (await postResend(delivered, "msg_1")).json()).toEqual({ ok: true, applied: 0, duplicates: 1 });
      expect(await (await postResend({ type: "contact.created", data: {} }, "msg_2")).json()).toEqual({ ok: true, applied: 0, duplicates: 0 });

      const raw = JSON.stringify({ id: "evt_s", type: "email.bounced", data: { email_id: "em_h", to: ["b@x.com"] } });
      const ts = t();
      const sndr = await fetch(`${base}/email/webhook/sndr`, { method: "POST", headers: { "x-sndr-signature": `t=${ts},v1=${await signSndrWebhook("sndr_secret", ts, raw)}` }, body: raw });
      expect(await sndr.json()).toEqual({ ok: true, applied: 1, duplicates: 0 });

      expect((await fetch(`${base}/email/webhook/sendgrid`, { method: "POST", body: "[]" })).status).toBe(404);
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("config", () => {
  test("checks transports and webhook settings", () => {
    expect(() => mount({ transport: { name: "x" } })).toThrow("transport");
    expect(() => mount({ webhooks: { resend: { secret: "" } } })).toThrow("resend: { secret }");
    expect(() => mount({ webhooks: { sndr: { secret: [] } } })).toThrow("sndr: { secret }");
    expect(() => mount({ webhooks: { sendgrid: {} } })).toThrow("sendgrid: { publicKey }");
    expect(() => mount({ webhooks: { postmark: { username: "u" } } })).toThrow("postmark: { username, password }");
    expect(() => mount({ webhooks: { resend: { secret: RESEND_SECRET } }, adapters: [{ provider: "resend", verify: async () => [] }] })).toThrow('two webhook adapters for "resend"');
  });
});

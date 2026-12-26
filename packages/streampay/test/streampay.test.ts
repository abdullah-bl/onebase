// The mounted component: checkouts against a fake StreamPay API, webhook event
// application (dedupe, ordering, subject resolution), and the signed HTTP route.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "onebase/components";
import { defineSchema } from "onebase/server";
import { signStreamPayWebhook, streampay, toStreamPayEvent, type StreamPayWebhookPayload } from "../src/index";
import { call, openRuntime, startApp, type TestApp } from "../../../tests/components-harness";

const appSchema = defineSchema({});
const SECRET = "whsec_test";
const EXPOSE = ["createCheckout", "confirmCheckout", "refundPayment", "cancelSubscription", "getCheckout", "listCheckouts", "listPayments", "listSubscriptions", "getSubscription"] as const;

type Call = { method: string; path: string; body: any };

/** A fake StreamPay API: records calls, answers from `routes`. */
function fakeApi(routes: Record<string, (body: any, path: string) => unknown> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v2", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", path, body });
    const key = Object.keys(routes).find((k) => {
      const [m, p] = k.split(" ") as [string, string];
      return m === init.method && new RegExp(`^${p.replace(/:\w+/g, "[^/]+")}$`).test(path);
    });
    if (!key) return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
    const out = routes[key]!(body, path);
    return out instanceof Response ? out : Response.json(out);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const defaultRoutes = {
  "POST /consumers": (b: any) => ({ id: "con_1", name: b.name }),
  "POST /payment_links": (b: any) => ({ id: "pl_1", name: b.name, url: "https://streampay.sa/s/pl_1", status: "ACTIVE", amount: "100.00", currency: "SAR", custom_metadata: b.custom_metadata }),
};

function components(fetchImpl: typeof fetch) {
  return defineComponents({
    pay: streampay({ apiKey: "k", apiSecret: "s", webhookSecret: SECRET, fetchImpl, successUrl: "https://app.test/ok", expose: EXPOSE as any }) as any,
  });
}

async function open(routes: Record<string, (body: any, path: string) => unknown> = defaultRoutes) {
  const api = fakeApi(routes);
  const app = await openRuntime({ schema: appSchema, modules: {}, components: components(api.fetchImpl) });
  return { app, api };
}

const action = (app: TestApp, fn: string, args: object) => app.runtime.runAction(`components/pay:${fn}`, args) as Promise<any>;
const q = (app: TestApp, fn: string, args: object) => call(app, `pay:${fn}`, args).then((r) => r.value as any);
const apply = (app: TestApp, payload: StreamPayWebhookPayload) =>
  app.runtime.runMutation("components/pay:applyEvent", { event: toStreamPayEvent(payload) }, { allowInternal: true, source: "dashboard" }) as Promise<any>;

let seq = 0;
const evt = (type: string, fields: Partial<StreamPayWebhookPayload> = {}): StreamPayWebhookPayload => ({
  event_type: type,
  event_idempotency_id: `evt_${++seq}`,
  ...fields,
});

async function checkout(app: TestApp, extra: object = {}) {
  return action(app, "createCheckout", { subject: "u1", items: [{ productId: "prod_1" }], ...extra });
}

describe("createCheckout", () => {
  test("creates a single-use link tagged with the subject and records it", async () => {
    const { app, api } = await open();
    try {
      const result = await checkout(app, { metadata: { plan: "pro" } });
      expect(result).toMatchObject({ url: "https://streampay.sa/s/pl_1", paymentLinkId: "pl_1", amount: "100.00", currency: "SAR" });
      const sent = api.calls.find((c) => c.path === "/payment_links")!.body;
      expect(sent).toMatchObject({
        items: [{ product_id: "prod_1", quantity: 1 }],
        max_number_of_payments: 1,
        success_redirect_url: "https://app.test/ok",
        custom_metadata: { plan: "pro", onebase_subject: "u1", onebase_checkout: result.checkoutId },
      });
      expect(sent.organization_consumer_id).toBeUndefined();
      expect(await q(app, "getCheckout", { checkoutId: result.checkoutId })).toMatchObject({ status: "pending", subject: "u1", metadata: { plan: "pro" } });
    } finally {
      await app.close();
    }
  });

  test("creates the StreamPay consumer once per subject", async () => {
    const { app, api } = await open();
    try {
      await checkout(app, { customer: { name: "Sara", phone: "+966500000000" } });
      await checkout(app, { customer: { name: "Sara", phone: "+966500000000" } });
      expect(api.calls.filter((c) => c.path === "/consumers")).toHaveLength(1);
      expect(api.calls.filter((c) => c.path === "/payment_links").every((c) => c.body.organization_consumer_id === "con_1")).toBe(true);
    } finally {
      await app.close();
    }
  });

  test("a duplicate consumer falls back to the checkout form; other API errors surface", async () => {
    const { app, api } = await open({
      ...defaultRoutes,
      "POST /consumers": () => Response.json({ error: { code: "DUPLICATE_CONSUMER", message: "exists" } }, { status: 400 }),
    });
    try {
      await checkout(app, { customer: { name: "Sara" } });
      expect(api.calls.find((c) => c.path === "/payment_links")!.body.organization_consumer_id).toBeUndefined();
    } finally {
      await app.close();
    }
    const failing = await open({ "POST /payment_links": () => Response.json({ error: { code: "INVALID_PARAMETERS", message: "bad product" } }, { status: 400 }) });
    try {
      await expect(checkout(failing.app)).rejects.toThrow("StreamPay: bad product (INVALID_PARAMETERS)");
    } finally {
      await failing.app.close();
    }
  });
});

describe("applyEvent", () => {
  test("a successful payment pays the checkout, once", async () => {
    const { app } = await open();
    try {
      const { checkoutId } = await checkout(app);
      const paid = evt("PAYMENT_SUCCEEDED", {
        entity_type: "PAYMENT",
        entity_id: "pay_1",
        status: "SUCCEEDED",
        event_sorting_order: 2,
        data: { payment_link: { id: "pl_1" }, invoice: { id: "inv_1" }, metadata: { onebase_subject: "u1", onebase_checkout: checkoutId } },
      });
      expect(await apply(app, paid)).toMatchObject({ applied: "payment", status: "succeeded" });
      expect(await apply(app, paid)).toMatchObject({ duplicate: true });
      expect(await q(app, "getCheckout", { checkoutId })).toMatchObject({ status: "paid", paymentId: "pay_1", invoiceId: "inv_1" });
      expect(await q(app, "listPayments", { subject: "u1" })).toMatchObject([{ paymentId: "pay_1", status: "succeeded", invoiceId: "inv_1" }]);
    } finally {
      await app.close();
    }
  });

  test("a late, older status doesn't undo a newer one", async () => {
    const { app } = await open();
    try {
      await apply(app, evt("PAYMENT_REFUNDED", { entity_type: "PAYMENT", entity_id: "pay_9", status: "REFUNDED", event_sorting_order: 5, data: { metadata: { onebase_subject: "u1" } } }));
      expect(await apply(app, evt("PAYMENT_SUCCEEDED", { entity_type: "PAYMENT", entity_id: "pay_9", status: "SUCCEEDED", event_sorting_order: 3 }))).toMatchObject({ ignored: true });
      expect((await q(app, "listPayments", { subject: "u1" }))[0].status).toBe("refunded");
    } finally {
      await app.close();
    }
  });

  test("a failed link attempt leaves the checkout pending and notes it", async () => {
    const { app } = await open();
    try {
      const { checkoutId } = await checkout(app);
      await apply(app, evt("PAYMENT_LINK_PAY_ATTEMPT_FAILED", { entity_type: "PAYMENT_LINK", entity_id: "pl_1" }));
      const view = await q(app, "getCheckout", { checkoutId });
      expect(view.status).toBe("pending");
      expect(typeof view.lastAttemptFailedAtMs).toBe("number");
    } finally {
      await app.close();
    }
  });

  test("subscriptions: activation, renewal by subscription id, cancel at period end", async () => {
    const { app } = await open();
    try {
      await checkout(app);
      // Created before we know whose it is; the link ties it to the checkout's subject.
      await apply(app, evt("SUBSCRIPTION_CREATED", { entity_type: "SUBSCRIPTION", entity_id: "sub_1", status: "INACTIVE", event_sorting_order: 1, data: { payment_link: { id: "pl_1" } } }));
      await apply(app, evt("SUBSCRIPTION_ACTIVATED", { entity_type: "SUBSCRIPTION", entity_id: "sub_1", status: "ACTIVE", event_sorting_order: 2 }));
      expect(await q(app, "getSubscription", { subject: "u1" })).toMatchObject({ subscriptionId: "sub_1", status: "active", active: true, cancelAtPeriodEnd: false });

      // A renewal payment carries the subscription, not our metadata.
      await apply(app, evt("PAYMENT_SUCCEEDED", { entity_type: "PAYMENT", entity_id: "pay_2", status: "SUCCEEDED", data: { invoice: { id: "inv_2", subscription_id: "sub_1" } } }));
      expect((await q(app, "listPayments", { subject: "u1" })).map((p: any) => p.paymentId)).toEqual(["pay_2"]);

      await apply(app, evt("SUBSCRIPTION_CANCEL_AT_PERIOD_END", { entity_type: "SUBSCRIPTION", entity_id: "sub_1", status: "ACTIVE", event_sorting_order: 3 }));
      expect(await q(app, "getSubscription", { subject: "u1" })).toMatchObject({ active: true, cancelAtPeriodEnd: true });
      await apply(app, evt("SUBSCRIPTION_CANCELED", { entity_type: "SUBSCRIPTION", entity_id: "sub_1", status: "CANCELED", event_sorting_order: 4 }));
      expect(await q(app, "getSubscription", { subject: "u1" })).toMatchObject({ status: "canceled", active: false });
    } finally {
      await app.close();
    }
  });
});

describe("confirmCheckout, refunds, cancellation", () => {
  test("confirms from a completed invoice of the same link only", async () => {
    let invoice: any = { id: "inv_1", status: "COMPLETED", payment_link_id: "pl_other" };
    const { app } = await open({ ...defaultRoutes, "GET /invoices/:id": () => invoice });
    try {
      const { checkoutId } = await checkout(app);
      await expect(action(app, "confirmCheckout", { checkoutId, invoiceId: "inv_1" })).rejects.toThrow("another checkout");
      invoice = { id: "inv_1", status: "SENT", payment_link_id: "pl_1" };
      expect((await action(app, "confirmCheckout", { checkoutId, invoiceId: "inv_1" })).status).toBe("pending");
      invoice = { id: "inv_1", status: "COMPLETED", payment_link_id: "pl_1" };
      expect(await action(app, "confirmCheckout", { checkoutId, invoiceId: "inv_1" })).toMatchObject({ status: "paid", invoiceId: "inv_1" });
    } finally {
      await app.close();
    }
  });

  test("refundPayment and cancelSubscription call StreamPay and update the rows", async () => {
    const { app, api } = await open({
      "POST /payments/:id/refund": () => ({ id: "pay_1", amount: "100.00", currency: "SAR", current_status: "PARTIALLY_REFUNDED", amount_refunded: "40.00" }),
      "POST /subscriptions/:id/cancel": () => ({ id: "sub_1", status: "ACTIVE", cancel_at_period_end: true }),
    });
    try {
      await apply(app, evt("PAYMENT_SUCCEEDED", { entity_type: "PAYMENT", entity_id: "pay_1", status: "SUCCEEDED", data: { metadata: { onebase_subject: "u1" } } }));
      await expect(action(app, "refundPayment", { paymentId: "pay_1", reason: "NOPE" })).rejects.toThrow("reason must be");
      expect(await action(app, "refundPayment", { paymentId: "pay_1", reason: "REQUESTED_BY_CUSTOMER", amount: "40.00" })).toEqual({
        paymentId: "pay_1",
        status: "partially_refunded",
        amountRefunded: "40.00",
      });
      expect(api.calls.at(-1)!.body).toEqual({ refund_reason: "REQUESTED_BY_CUSTOMER", amount: "40.00" });
      expect((await q(app, "listPayments", { subject: "u1" }))[0]).toMatchObject({ status: "partially_refunded", amountRefunded: "40.00" });

      await apply(app, evt("SUBSCRIPTION_ACTIVATED", { entity_type: "SUBSCRIPTION", entity_id: "sub_1", status: "ACTIVE", data: { metadata: { onebase_subject: "u1" } } }));
      expect(await action(app, "cancelSubscription", { subscriptionId: "sub_1" })).toEqual({ subscriptionId: "sub_1", status: "active", cancelAtPeriodEnd: true });
      expect(await q(app, "getSubscription", { subject: "u1" })).toMatchObject({ cancelAtPeriodEnd: true, active: true });
    } finally {
      await app.close();
    }
  });
});

describe("webhook route", () => {
  test("verifies signatures and applies events", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "onebase-streampay-http-"));
    const api = fakeApi(defaultRoutes);
    const app = await startApp({ schema: appSchema, modules: {}, components: components(api.fetchImpl), dataDir, port: 0, hostname: "127.0.0.1", dev: false, quiet: true });
    const base = `http://127.0.0.1:${app.server.port}`;
    const post = async (payload: object, secret = SECRET) => {
      const raw = JSON.stringify(payload);
      const t = String(Math.floor(Date.now() / 1000));
      return fetch(`${base}/pay/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-signature": `t=${t},v1=${await signStreamPayWebhook(secret, t, raw)}`, "x-webhook-timestamp": t },
        body: raw,
      });
    };
    try {
      const payload = evt("PAYMENT_SUCCEEDED", { entity_type: "PAYMENT", entity_id: "pay_h", status: "SUCCEEDED", data: { metadata: { onebase_subject: "u7" } } });
      expect((await post(payload, "wrong")).status).toBe(401);
      const ok = await post(payload);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, applied: "payment" });
      expect(await (await post(payload)).json()).toMatchObject({ ok: true, duplicate: true });
      expect((await post(evt("INVOICE_SENT", { entity_type: "INVOICE", entity_id: "inv_x" }))).status).toBe(200);
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("config", () => {
  test("requires credentials and the webhook secret", () => {
    expect(() => defineComponents({ pay: streampay({ apiKey: "k", apiSecret: "s", webhookSecret: "" }) as any })).toThrow("webhookSecret");
  });
});

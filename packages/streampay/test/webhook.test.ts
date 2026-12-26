// Webhook signature verification and payload reduction, plus the REST client's
// request shape and error parsing against a fake fetch.

import { describe, expect, test } from "bun:test";
import {
  StreamPayError,
  StreamPayWebhookError,
  createStreamPayClient,
  parseSignatureHeader,
  signStreamPayWebhook,
  streamPayApiKeyHeader,
  toStreamPayEvent,
  verifyStreamPayWebhook,
} from "../src/index";

const SECRET = "whsec_test";
const NOW = 1_800_000_000_000;
const body = JSON.stringify({ event_type: "PAYMENT_SUCCEEDED", entity_type: "PAYMENT", entity_id: "pay_1", status: "SUCCEEDED" });

async function headersFor(raw: string, t = String(NOW / 1000), secret = SECRET) {
  return { "X-Webhook-Signature": `t=${t},v1=${await signStreamPayWebhook(secret, t, raw)}`, "X-Webhook-Timestamp": t };
}

describe("webhook signatures", () => {
  test("accepts a correctly signed, fresh delivery", async () => {
    const payload = await verifyStreamPayWebhook(body, await headersFor(body), SECRET, { now: NOW });
    expect(payload.event_type).toBe("PAYMENT_SUCCEEDED");
  });

  test("accepts Headers and millisecond timestamps", async () => {
    const h = new Headers(await headersFor(body, String(NOW)));
    await expect(verifyStreamPayWebhook(body, h, SECRET, { now: NOW + 1000 })).resolves.toBeTruthy();
  });

  test("rejects a wrong secret, a tampered body and a missing header", async () => {
    await expect(verifyStreamPayWebhook(body, await headersFor(body, undefined, "other"), SECRET, { now: NOW })).rejects.toThrow("bad signature");
    await expect(verifyStreamPayWebhook(body.replace("pay_1", "pay_2"), await headersFor(body), SECRET, { now: NOW })).rejects.toThrow("bad signature");
    await expect(verifyStreamPayWebhook(body, {}, SECRET, { now: NOW })).rejects.toThrow(StreamPayWebhookError);
  });

  test("rejects deliveries outside the tolerance window", async () => {
    const h = await headersFor(body);
    await expect(verifyStreamPayWebhook(body, h, SECRET, { now: NOW + 301_000 })).rejects.toThrow("outside tolerance");
    await expect(verifyStreamPayWebhook(body, h, SECRET, { now: NOW + 301_000, toleranceSeconds: 600 })).resolves.toBeTruthy();
  });

  test("rejects a timestamp header that disagrees with the signed one", async () => {
    const h = { ...(await headersFor(body)), "X-Webhook-Timestamp": "1" };
    await expect(verifyStreamPayWebhook(body, h, SECRET, { now: NOW })).rejects.toThrow("disagree");
  });

  test("parses signature headers with extra parts", () => {
    expect(parseSignatureHeader("t=1, v1=AB, v0=zz, v1=cd")).toEqual({ t: "1", v1: ["ab", "cd"] });
  });
});

describe("toStreamPayEvent", () => {
  test("pulls ids out of data and the entity", () => {
    const event = toStreamPayEvent({
      event_type: "PAYMENT_SUCCEEDED",
      entity_type: "PAYMENT",
      entity_id: "pay_1",
      status: "SUCCEEDED",
      previous_status: "PROCESSING",
      event_idempotency_id: "evt_1",
      event_sorting_order: 7,
      event_occurred_at: "2025-07-22T14:40:31.485576",
      data: { invoice: { id: "inv_1", subscription_id: "sub_1" }, payment_link: { id: "pl_1" }, metadata: { onebase_subject: "u1" } },
    });
    expect(event).toMatchObject({
      id: "evt_1",
      entityType: "payment",
      paymentId: "pay_1",
      invoiceId: "inv_1",
      paymentLinkId: "pl_1",
      subscriptionId: "sub_1",
      sortOrder: 7,
      occurredAtMs: Date.UTC(2025, 6, 22, 14, 40, 31, 485),
      metadata: { onebase_subject: "u1" },
    });
  });

  test("classifies payment-link events apart from payments", () => {
    expect(toStreamPayEvent({ event_type: "PAYMENT_LINK_PAY_ATTEMPT_FAILED", entity_id: "pl_1" }).entityType).toBe("payment_link");
    expect(toStreamPayEvent({ event_type: "SUBSCRIPTION_ACTIVATED", entity_id: "sub_1" }).subscriptionId).toBe("sub_1");
  });
});

describe("client", () => {
  function fakeFetch(respond: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return respond(url, init);
    }) as unknown as typeof fetch;
    return { calls, impl };
  }

  test("sends base64(key:secret), the branch, and repeated array params", async () => {
    const f = fakeFetch(() => Response.json({ data: [], pagination: {} }));
    const client = createStreamPayClient({ apiKey: "k", apiSecret: "s", branchId: "b1", baseUrl: "https://x.test/api/v2/", fetchImpl: f.impl });
    await client.listPayments({ statuses: ["PENDING", "FAILED"], page: 2 });
    expect(f.calls[0]!.url).toBe("https://x.test/api/v2/payments?statuses=PENDING&statuses=FAILED&page=2");
    const headers = f.calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(streamPayApiKeyHeader("k", "s"));
    expect(Buffer.from(headers["x-api-key"]!, "base64").toString()).toBe("k:s");
    expect(headers["x-branch-id"]).toBe("b1");
  });

  test("turns StreamPay error bodies into StreamPayError", async () => {
    const coded = fakeFetch(() => Response.json({ error: { code: "DUPLICATE_CONSUMER", message: "exists" } }, { status: 400 }));
    const err = await createStreamPayClient({ apiKey: "k", apiSecret: "s", fetchImpl: coded.impl })
      .createConsumer({ name: "A" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(StreamPayError);
    expect(err).toMatchObject({ status: 400, code: "DUPLICATE_CONSUMER", message: "exists" });

    const validation = fakeFetch(() => Response.json({ detail: [{ loc: ["body", "name"], msg: "field required" }] }, { status: 422 }));
    const err2 = await createStreamPayClient({ apiKey: "k", apiSecret: "s", fetchImpl: validation.impl })
      .createConsumer({ name: "" })
      .catch((e) => e);
    expect(err2).toMatchObject({ status: 422, code: "VALIDATION_ERROR", message: "body.name: field required" });
  });
});

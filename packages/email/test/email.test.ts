// Transports against fake fetches, and the sendCode helper end to end. SMTP is
// covered by its guard: nodemailer is an optional dependency and is not installed
// here, so the helpful error is the contract.

import { describe, expect, test } from "bun:test";
import { createSendCode, createPostmark, createResend, createSendGrid, createSmtp, createSndr, render } from "../src/index";
import type { EmailMessage, Transport } from "../src/types";

function fakeTransport(): { transport: Transport; sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    sent,
    transport: {
      name: "fake",
      send: async (message) => {
        sent.push(message);
        return { id: "fake-1" };
      },
    },
  };
}

describe("transports", () => {
  test("resend posts to the API with a bearer token", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const resend = createResend({
      apiKey: "re_test",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url, headers: init.headers, body: init.body as string });
        return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const result = await resend.send({
      from: "App <no-reply@app.com>",
      to: ["a@x.com", "b@x.com"],
      subject: "Hi",
      html: "<p>Hi</p>",
      replyTo: "support@app.com",
    });
    expect(result).toEqual({ id: "email-1" });
    expect(calls[0]?.url).toBe("https://api.resend.com/emails");
    expect(calls[0]?.headers.authorization).toBe("Bearer re_test");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      from: "App <no-reply@app.com>",
      to: ["a@x.com", "b@x.com"],
      subject: "Hi",
      html: "<p>Hi</p>",
      reply_to: "support@app.com",
    });

    const failing = createResend({
      apiKey: "re_test",
      fetchImpl: (async () => new Response(JSON.stringify({ message: "invalid from" }), { status: 422 })) as unknown as typeof fetch,
    });
    await expect(failing.send({ from: "x", to: "y", subject: "s" })).rejects.toThrow("invalid from");
  });

  test("postmark posts with its token header and reports API errors", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const postmark = createPostmark({
      serverToken: "pm_test",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url, headers: init.headers, body: init.body as string });
        return new Response(JSON.stringify({ MessageID: "pm-1", ErrorCode: 0 }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const result = await postmark.send({ from: "App <no-reply@app.com>", to: ["a@x.com", "b@x.com"], subject: "Hi", text: "Hi" });
    expect(result).toEqual({ id: "pm-1" });
    expect(calls[0]?.url).toBe("https://api.postmarkapp.com/email");
    expect(calls[0]?.headers["X-Postmark-Server-Token"]).toBe("pm_test");
    const body = JSON.parse(calls[0]?.body ?? "{}");
    expect(body.To).toBe("a@x.com, b@x.com");
    expect(body.TextBody).toBe("Hi");

    const failing = createPostmark({
      serverToken: "pm_test",
      fetchImpl: (async () => new Response(JSON.stringify({ ErrorCode: 300, Message: "Invalid API token" }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(failing.send({ from: "x", to: "y", subject: "s" })).rejects.toThrow("Invalid API token");
  });

  test("sndr posts to /v1/send with a bearer token and reports API errors", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const sndr = createSndr({
      apiKey: "sndr_live_test",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url, headers: init.headers, body: init.body as string });
        return new Response(JSON.stringify({ id: "em_1", status: "queued" }), { status: 202 });
      }) as unknown as typeof fetch,
    });
    const result = await sndr.send({ from: "App <no-reply@app.com>", to: "a@x.com", subject: "Hi", text: "Hi", replyTo: "support@app.com" });
    expect(result).toEqual({ id: "em_1" });
    expect(calls[0]?.url).toBe("https://api.sndr.sh/v1/send");
    expect(calls[0]?.headers.authorization).toBe("Bearer sndr_live_test");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ from: "App <no-reply@app.com>", to: ["a@x.com"], subject: "Hi", text: "Hi", reply_to: "support@app.com" });

    const failing = createSndr({
      apiKey: "sndr_live_test",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: "domain_not_verified", message: "Verify the domain first", request_id: "req_1" } }), { status: 403 })) as unknown as typeof fetch,
    });
    await expect(failing.send({ from: "x", to: "y", subject: "s" })).rejects.toThrow("sndr: Verify the domain first (domain_not_verified)");
  });

  test("sendgrid posts personalizations and reads the id from X-Message-Id", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const sendgrid = createSendGrid({
      apiKey: "SG.test",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url, headers: init.headers, body: init.body as string });
        return new Response(null, { status: 202, headers: { "x-message-id": "sg-1" } });
      }) as unknown as typeof fetch,
    });
    const result = await sendgrid.send({
      from: "My App <no-reply@app.com>",
      to: ["a@x.com", "Bob <b@x.com>"],
      subject: "Hi",
      text: "Hi",
      html: "<p>Hi</p>",
      replyTo: "support@app.com",
    });
    expect(result).toEqual({ id: "sg-1" });
    expect(calls[0]?.url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(calls[0]?.headers.authorization).toBe("Bearer SG.test");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      personalizations: [{ to: [{ email: "a@x.com" }, { email: "b@x.com", name: "Bob" }] }],
      from: { email: "no-reply@app.com", name: "My App" },
      subject: "Hi",
      content: [
        { type: "text/plain", value: "Hi" },
        { type: "text/html", value: "<p>Hi</p>" },
      ],
      reply_to: { email: "support@app.com" },
    });

    const failing = createSendGrid({
      apiKey: "SG.test",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ errors: [{ message: "The from address does not match a verified Sender Identity." }] }), { status: 403 })) as unknown as typeof fetch,
    });
    await expect(failing.send({ from: "x@y.com", to: "y@z.com", subject: "s", text: "t" })).rejects.toThrow("sendgrid: The from address does not match");
  });

  test("every HTTP transport is interchangeable behind Transport", async () => {
    const ok = (async () => new Response(JSON.stringify({ id: "1" }), { status: 200 })) as unknown as typeof fetch;
    const transports = [
      createResend({ apiKey: "k", fetchImpl: ok }),
      createPostmark({ serverToken: "k", fetchImpl: ok }),
      createSendGrid({ apiKey: "k", fetchImpl: ok }),
      createSndr({ apiKey: "k", fetchImpl: ok }),
    ];
    expect(transports.map((t) => t.name)).toEqual(["resend", "postmark", "sendgrid", "sndr"]);
    for (const t of transports) await expect(t.send({ from: "a@app.com", to: "b@x.com", subject: "s", text: "t" })).resolves.toBeDefined();
  });

  test("smtp explains the optional dependency when nodemailer is missing", async () => {
    const smtp = createSmtp({ host: "smtp.app.com", auth: { user: "u", pass: "p" } });
    await expect(smtp.send({ from: "a", to: "b", subject: "s" })).rejects.toThrow("bun add nodemailer");
  });
});

describe("sendCode", () => {
  test("renders the default templates and sends through the transport", async () => {
    const { transport, sent } = fakeTransport();
    const sendCode = createSendCode({ transport, from: "App <no-reply@app.com>" });
    await sendCode({ email: "user@x.com", code: "12345678", purpose: "verify" });
    await sendCode({ email: "user@x.com", code: "87654321", purpose: "reset" });
    expect(sent[0]).toMatchObject({
      from: "App <no-reply@app.com>",
      to: "user@x.com",
      subject: "Confirm your email",
      text: "Your confirmation code is 12345678. It expires in 15 minutes.",
    });
    expect(sent[1]?.subject).toBe("Reset your password");
    expect(sent[1]?.html).toContain("87654321");
  });

  test("custom templates interpolate", async () => {
    const { transport, sent } = fakeTransport();
    const sendCode = createSendCode({
      transport,
      from: "x@app.com",
      templates: { verify: { subject: "{{ code }} is your code" } },
    });
    await sendCode({ email: "a@x.com", code: "99999999", purpose: "verify" });
    expect(sent[0]?.subject).toBe("99999999 is your code");
    expect(sent[0]?.text).toBeUndefined();
  });

  test("render fills known keys and drops unknown ones", () => {
    expect(render("Hi {{ name }}, {{ nope }}!", { name: "Ada" })).toBe("Hi Ada, !");
  });
});

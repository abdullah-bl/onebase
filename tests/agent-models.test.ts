// The ready-made chat fns (onebase/components/agent/models) against a fake model server that
// speaks the Anthropic Messages API, streamed: the tool loop with a caller, thinking kept across
// steps, attachments, usage, and what goes to Anthropic versus OpenRouter.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponents } from "../src/components";
import { agent } from "../src/components/agent";
import { anthropicChat, chatFromEnv, openRouterChat, settingsFromEnv, toAnthropicMessages, toAnthropicTool } from "../src/components/agent/models";
import type { Runtime } from "../src/engine/runtime";
import { action, anyApi, defineSchema, defineTable, internalMutation, mutation, query } from "../src/server";
import { v } from "../src/values";
import { SqliteDriver, type Driver } from "../src/engine/driver";
import { openRuntime } from "./helpers";

const internal = anyApi;

// ---- The fake model server ----

type Reply = { content: any[]; stop_reason?: string; usage?: Record<string, number>; deltaUsage?: Record<string, unknown> };
type Seen = { path: string; headers: Record<string, string>; body: any };
let replies: Reply[] = [];
let seen: Seen[] = [];

/** The reply as the SSE events of a streamed Messages response. */
function sse(reply: Reply, model: string): string {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...reply.usage };
  const events: [string, unknown][] = [["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } }]];
  reply.content.forEach((b, index) => {
    if (b.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } }]);
    } else if (b.type === "thinking") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }]);
      if (b.thinking) events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } }]);
    } else if (b.type === "tool_use") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: reply.stop_reason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens, ...reply.deltaUsage } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.json();
    seen.push({ path: url.pathname + url.search, headers: Object.fromEntries(req.headers), body });
    const reply = replies.shift();
    if (!reply) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "no reply scripted" } }, { status: 400 });
    return new Response(sse(reply, body.model), { headers: { "content-type": "text/event-stream" } });
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

// ---- The app ----

const components = defineComponents({ bot: agent({ instructions: "be brief" }) });
const schema = defineSchema({ log: defineTable({ text: v.string() }) });
const generateArgs = {
  threadId: v.string(),
  prompt: v.optional(v.string()),
  attachments: v.optional(v.array(v.any())),
  caller: v.optional(v.any()),
  userId: v.optional(v.string()),
  model: v.optional(v.string()),
  instructions: v.optional(v.string()),
};

const modules = {
  ai: {
    anthropic: anthropicChat({ apiKey: "sk-test", baseURL: base, maxRetries: 0 }),
    router: openRouterChat({ apiKey: "or-test", baseURL: `${base}/api`, maxRetries: 0 }),
    fromEnv: chatFromEnv({ maxRetries: 0 }),
  },
  tools: {
    run: internalMutation({
      args: { command: v.string(), note: v.optional(v.string()), caller: v.optional(v.any()) },
      handler: async (ctx, { command, note, caller }) => {
        await ctx.db.insert("log", { text: `${caller?.userId ?? "nobody"} ran ${command}${note ? ` (${note})` : ""}` });
        return { ok: true };
      },
    }),
    price: internalMutation({
      args: { item: v.string(), caller: v.optional(v.object({ kind: v.literal("user"), userId: v.string() })) },
      handler: async (ctx, { item, caller }) => {
        if (item === "secret") throw new Error("not allowed for this person");
        await ctx.db.insert("log", { text: `${caller?.userId ?? "nobody"} asked for ${item}` });
        return { item, price: 12 };
      },
    }),
  },
  admin: {
    use: mutation({ args: { fn: v.string() }, handler: (ctx: any, { fn }) => ctx.components.bot.setChat({ chat: (internal.ai as any)[fn] }) }),
    createThread: mutation({ args: { userId: v.optional(v.string()) }, handler: (ctx: any, args) => ctx.components.bot.createThread(args) }),
    generate: action({
      args: generateArgs,
      handler: (ctx: any, args) =>
        ctx.components.bot.generateText({
          ...args,
          tools: [{ name: "price", kind: "mutation", fn: internal.tools.price, description: "The price of a menu item", schema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } }],
        }),
    }),
    generateBound: action({
      args: { threadId: v.string(), prompt: v.string() },
      handler: (ctx: any, args) =>
        ctx.components.bot.generateText({
          ...args,
          caller: { kind: "user", userId: "u1" },
          tools: [
            { name: "pause", kind: "mutation", fn: internal.tools.run, args: { command: "product.pause" }, schema: { type: "object", properties: { note: { type: "string" } } } },
            { name: "resume", kind: "mutation", fn: internal.tools.run, args: { command: "product.resume" } },
          ],
        }),
    }),
    messages: query({ args: { threadId: v.string(), userId: v.optional(v.string()) }, handler: (ctx: any, args) => ctx.components.bot.listMessages({ ...args, paginationOpts: { numItems: 50, cursor: null } }) }),
    log: query({ args: {}, handler: async (ctx) => (await ctx.db.query("log").collect()).map((r) => r.text) }),
  },
};

describe("agent models", () => {
  let dir: string;
  let driver: Driver;
  let runtime: Runtime;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "onebase-agent-models-"));
    ({ driver, runtime } = await openRuntime(() => new SqliteDriver(`${dir}/db.sqlite`), { schema, modules, components: components as any }));
    replies = [];
    seen = [];
  });

  afterEach(async () => {
    runtime.stop();
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async (fn: string, userId = "u1") => {
    await runtime.runMutation("admin:use", { fn });
    return ((await runtime.runMutation("admin:createThread", { userId })) as { threadId: string }).threadId;
  };
  const generate = (args: Record<string, unknown>) => runtime.runAction("admin:generate", args) as Promise<any>;
  const log = async () => (await runtime.runQuery("admin:log", {})).value as string[];
  const messages = async (threadId: string) => ((await runtime.runQuery("admin:messages", { threadId })).value as any).page as any[];

  const askPrice = (input: Record<string, unknown>): Reply => ({
    content: [
      { type: "thinking", thinking: "", signature: "sig-1" },
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "toolu_1", name: "price", input },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 90 },
  });

  test("Anthropic: tools run as the caller, thinking goes back, usage adds up", async () => {
    const threadId = await start("anthropic");
    // The model tries to name someone else as the caller: the app's caller wins.
    replies = [askPrice({ item: "latte", caller: { kind: "user", userId: "mallory" } }), { content: [{ type: "text", text: "A latte is 12." }], usage: { input_tokens: 30, output_tokens: 8, cache_read_input_tokens: 90 } }];
    const result = await generate({ threadId, prompt: "How much is a latte?", caller: { kind: "user", userId: "u1" } });

    expect(result).toMatchObject({ text: "A latte is 12.", finishReason: "end_turn", steps: 2 });
    expect(result.usage).toEqual({ input: 130, output: 28, cacheRead: 90, cacheWrite: 90 });
    expect(await log()).toEqual(["u1 asked for latte"]);

    const [first, second] = seen;
    expect(first!.path).toBe("/v1/messages");
    expect(first!.headers.authorization).toBe("Bearer sk-test");
    expect(first!.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(first!.body).toMatchObject({
      model: "claude-opus-5-5",
      stream: true,
      system: "be brief",
      thinking: { type: "adaptive" },
      cache_control: { type: "ephemeral" },
      fallbacks: "default",
      messages: [{ role: "user", content: [{ type: "text", text: "How much is a latte?" }] }],
      tools: [{ name: "price", description: "The price of a menu item", input_schema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } }],
    });
    // The second call sends the first reply back whole, thinking and signature included.
    expect(second!.body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig-1" },
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_1", name: "price", input: { item: "latte", caller: { kind: "user", userId: "mallory" } } },
      ],
    });
    expect(second!.body.messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: '{"item":"latte","price":12}' }] });

    const stored = await messages(threadId);
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(stored[1].toolCalls).toEqual([{ id: "toolu_1", name: "price", args: { item: "latte", caller: { kind: "user", userId: "mallory" } } }]);
    expect(stored[2].toolResults).toEqual([{ id: "toolu_1", name: "price", result: { item: "latte", price: 12 } }]);
    expect(stored[3].usage).toEqual({ input: 30, output: 8, cacheRead: 90, cacheWrite: 0 });

    // The next turn still carries the earlier tool loop, thinking included.
    replies = [{ content: [{ type: "text", text: "You're welcome." }] }];
    await generate({ threadId, prompt: "thanks", caller: { kind: "user", userId: "u1" } });
    expect(seen[2]!.body.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(seen[2]!.body.messages[1].content[0]).toEqual({ type: "thinking", thinking: "", signature: "sig-1" });
  });

  test("without a caller, a tool gets none, even if the model writes one", async () => {
    const threadId = await start("anthropic");
    replies = [askPrice({ item: "tea", caller: { kind: "user", userId: "mallory" } }), { content: [{ type: "text", text: "ok" }] }];
    await generate({ threadId, prompt: "tea?" });
    expect(await log()).toEqual(["nobody asked for tea"]);
  });

  test("a tool that throws goes back to the model as an error result", async () => {
    const threadId = await start("anthropic");
    replies = [askPrice({ item: "secret" }), { content: [{ type: "text", text: "I can't see that." }] }];
    const result = await generate({ threadId, prompt: "secret?", caller: { kind: "user", userId: "u1" } });
    expect(result.text).toBe("I can't see that.");
    expect(seen[1]!.body.messages[2].content).toEqual([{ type: "tool_result", tool_use_id: "toolu_1", content: "not allowed for this person", is_error: true }]);
  });

  test("a reply cut off mid tool call ends the generation without running it", async () => {
    const threadId = await start("anthropic");
    replies = [{ ...askPrice({ item: "latte" }), stop_reason: "max_tokens" }];
    const result = await generate({ threadId, prompt: "latte?" });
    expect(result).toMatchObject({ text: "Let me check.", finishReason: "max_tokens", steps: 1 });
    expect(await log()).toEqual([]);
    const stored = await messages(threadId);
    expect(stored[1]).toMatchObject({ role: "assistant", text: "Let me check.", toolCalls: null, content: null });
  });

  test("a refusal is reported as the finish reason", async () => {
    const threadId = await start("anthropic");
    replies = [{ content: [], stop_reason: "refusal" }];
    expect(await generate({ threadId, prompt: "x" })).toMatchObject({ text: "", finishReason: "refusal" });
  });

  test("images and PDFs go to the model as base64 blocks and stay in the thread", async () => {
    const threadId = await start("anthropic");
    const attachments = [
      { type: "image", mediaType: "image/png", data: "aW1hZ2U=" },
      { type: "document", mediaType: "application/pdf", data: "cGRm", title: "menu.pdf" },
    ];
    replies = [{ content: [{ type: "text", text: "Three drinks." }] }, { content: [{ type: "text", text: "Yes." }] }];
    await generate({ threadId, prompt: "What's on this menu?", attachments });
    expect(seen[0]!.body.messages[0].content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "cGRm" }, title: "menu.pdf" },
      { type: "text", text: "What's on this menu?" },
    ]);
    expect((await messages(threadId))[0].attachments).toEqual(attachments);
    await generate({ threadId, prompt: "Is there tea?" });
    expect(seen[1]!.body.messages[0].content[0].type).toBe("image");
  });

  test("OpenRouter: its endpoint and key, thinking for Claude only, no Anthropic fallbacks, cost in usage", async () => {
    const threadId = await start("router");
    replies = [{ content: [{ type: "text", text: "hi" }], deltaUsage: { cost: 0.0123 } }];
    const result = await generate({ threadId, prompt: "hello" });
    expect(seen[0]!.path).toBe("/api/v1/messages");
    expect(seen[0]!.headers.authorization).toBe("Bearer or-test");
    expect(seen[0]!.headers["anthropic-beta"]).toBeUndefined();
    expect(seen[0]!.body).toMatchObject({ model: "anthropic/claude-opus-5.5", thinking: { type: "adaptive" }, cache_control: { type: "ephemeral" } });
    expect(seen[0]!.body.fallbacks).toBeUndefined();
    expect(result.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.0123 });

    replies = [{ content: [{ type: "text", text: "hey" }] }];
    await generate({ threadId, prompt: "again", model: "openai/gpt-5", instructions: "You are terse." });
    expect(seen[1]!.body.model).toBe("openai/gpt-5");
    expect(seen[1]!.body.system).toBe("You are terse.");
    expect(seen[1]!.body.thinking).toBeUndefined();
    expect(seen[1]!.body.cache_control).toBeUndefined();
  });

  test("chatFromEnv follows AI_PROVIDER, AI_API_KEY, AI_MODEL and AI_BASE_URL", async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { AI_PROVIDER: "openrouter", AI_API_KEY: "or-env", AI_MODEL: "openai/gpt-5", AI_BASE_URL: `${base}/api` });
      const threadId = await start("fromEnv");
      replies = [{ content: [{ type: "text", text: "ok" }] }];
      await generate({ threadId, prompt: "hi" });
      expect(seen[0]).toMatchObject({ path: "/api/v1/messages", headers: { authorization: "Bearer or-env" }, body: { model: "openai/gpt-5" } });

      Object.assign(process.env, { AI_PROVIDER: "anthropic", AI_API_KEY: "sk-env", AI_BASE_URL: base, AI_FALLBACKS: "off" });
      delete process.env.AI_MODEL;
      replies = [{ content: [{ type: "text", text: "ok" }] }];
      await generate({ threadId, prompt: "hi" });
      expect(seen[1]).toMatchObject({ path: "/v1/messages", headers: { authorization: "Bearer sk-env" }, body: { model: "claude-opus-5-5" } });
      expect(seen[1]!.body.fallbacks).toBeUndefined();
    } finally {
      for (const k of ["AI_PROVIDER", "AI_API_KEY", "AI_MODEL", "AI_BASE_URL", "AI_FALLBACKS"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test("a tool's fixed args let one function serve several tools, and the model can't change them", async () => {
    const threadId = await start("anthropic");
    replies = [
      { content: [{ type: "tool_use", id: "toolu_a", name: "pause", input: { note: "until 5", command: "staff.set_pin" } }, { type: "tool_use", id: "toolu_b", name: "resume", input: {} }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Done." }] },
    ];
    await runtime.runAction("admin:generateBound", { threadId, prompt: "pause one, resume the other" });
    expect(await log()).toEqual(["u1 ran product.pause (until 5)", "u1 ran product.resume"]);
    // The fixed args stay out of what the model is told about the tool.
    expect(seen[0]!.body.tools.map((t: any) => t.name)).toEqual(["pause", "resume"]);
    expect(JSON.stringify(seen[0]!.body.tools)).not.toContain("product.pause");
  });

  test("userId makes a thread private to its user", async () => {
    const threadId = await start("anthropic", "owner");
    await expect(generate({ threadId, prompt: "hi", userId: "someone-else" })).rejects.toThrow("belongs to someone else");
    await expect(runtime.runQuery("admin:messages", { threadId, userId: "someone-else" })).rejects.toThrow("belongs to someone else");
    expect(seen).toHaveLength(0);
    replies = [{ content: [{ type: "text", text: "hello owner" }] }];
    expect((await generate({ threadId, prompt: "hi", userId: "owner" })).text).toBe("hello owner");
  });
});

describe("toAnthropicMessages", () => {
  test("drops tool calls a crash left unanswered, and leading assistant turns", () => {
    const { messages } = toAnthropicMessages([
      { role: "assistant", text: "earlier" },
      { role: "user", text: "price?" },
      { role: "assistant", text: "checking", toolCalls: [{ id: "a", name: "price", args: {} }] },
      { role: "user", text: "hello?" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: [{ type: "text", text: "price?" }] },
      { role: "assistant", content: [{ type: "text", text: "checking" }] },
      { role: "user", content: [{ type: "text", text: "hello?" }] },
    ]);
  });

  test("calls without ids are paired with their results by position; system messages join the system prompt", () => {
    const { system, messages } = toAnthropicMessages([
      { role: "system", text: "Today is Friday." },
      { role: "user", text: "weather?" },
      { role: "assistant", text: null, toolCalls: [{ name: "weather", args: { city: "Riyadh" } }] },
      { role: "tool", text: null, toolResults: [{ name: "weather", result: "hot" }] },
    ]);
    expect(system).toEqual(["Today is Friday."]);
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "tool_use", id: "call_2_0", name: "weather", input: { city: "Riyadh" } }] });
    expect(messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "call_2_0", content: "hot" }] });
  });

  test("leaves thinking out for models that aren't Claude", () => {
    const { messages } = toAnthropicMessages(
      [
        { role: "user", text: "hi" },
        { role: "assistant", text: "hello", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "hello" }] },
        { role: "user", text: "again" },
      ],
      { keepThinking: false },
    );
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "hello" }] });
  });

  test("toolResultChars cuts long results and says so", () => {
    const { messages } = toAnthropicMessages(
      [
        { role: "user", text: "menu?" },
        { role: "assistant", text: null, toolCalls: [{ id: "t", name: "menu" }] },
        { role: "tool", text: null, toolResults: [{ id: "t", name: "menu", result: "x".repeat(50) }] },
      ],
      { toolResultChars: 10 },
    );
    expect(messages[2]!.content[0].content).toBe(`${"x".repeat(10)}\n[cut: 40 more characters]`);
  });

  test("tool schemas: JSON Schema as is, the shorthand expanded", () => {
    expect(toAnthropicTool({ name: "w", schema: { city: "string" } }).input_schema).toEqual({ type: "object", properties: { city: { type: "string" } }, required: ["city"] });
    expect(toAnthropicTool({ name: "w" }).input_schema).toEqual({ type: "object", properties: {} });
  });

  test("settingsFromEnv rejects an unknown provider", () => {
    expect(() => settingsFromEnv({ provider: "bedrock" as any })).toThrow('AI_PROVIDER must be "anthropic" or "openrouter"');
  });
});

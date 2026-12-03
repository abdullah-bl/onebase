---
title: Agent
description: AI agents with threads, tool calling, usage tracking and streamable output — over any model provider you bring.
---

# Agent

The agent component gives your AI features the plumbing around the model: threads with ordered message history, a tool-calling loop, per-message usage, and text streams your clients can follow while a generation is running. The model call is one action registered once with the component: use a ready-made one for Claude (through Anthropic) or any model (through OpenRouter), or write your own against any provider.

## Set it up

```ts
// onebase/components.ts
import { defineComponents } from "onebase/components";
import { agent } from "onebase/components/agent";

export default defineComponents({
  bot: agent({ instructions: "You are concise.", maxSteps: 10, embeddingDimensions: 1536 }),
});
```

`instructions` is prepended to every chat call; `embeddingDimensions` (optional) gives threads searchable history.

Register your chat fn once, from one of your functions. The quickest is a ready-made one (see [Ready-made model calls](#ready-made-model-calls)):

```ts
// onebase/ai.ts
import { chatFromEnv } from "onebase/components/agent/models";
export const chat = chatFromEnv(); // AI_PROVIDER, AI_API_KEY, AI_MODEL

// once (a setup mutation or the dashboard):
export const setup = mutation({
  args: {},
  handler: (ctx) => ctx.components.bot.setChat({ chat: internal.ai.chat }),
});
```

Or write your own: an action that takes the conversation and returns the model's answer:

```ts
// onebase/ai.ts
import { internalAction } from "onebase/server";
import { v } from "onebase/values";
import { generateText } from "ai"; // or your provider's SDK

export const chat = internalAction({
  args: { messages: v.array(v.any()), tools: v.optional(v.array(v.any())), instructions: v.optional(v.string()), model: v.optional(v.string()), maxTokens: v.optional(v.number()) },
  handler: async (_ctx, { messages, tools, instructions }) => {
    const { text, usage } = await myModelCall({ messages, tools, system: instructions });
    return { text, usage }; // or { toolCalls: [{ id, name, args }], usage, finishReason, content }
  },
});
```

What a chat fn gets and returns:

- **`messages`** — the thread's recent history, each `{ role, text, name?, toolCalls?, toolResults?, attachments?, content? }`. A user message's `attachments` are its images and PDFs; an assistant message's `content` is whatever your chat fn returned as `content` for it, to send back unchanged.
- **`tools`** — `{ name, description?, schema? }`, `schema` being a JSON Schema for the tool's input. **`instructions`**, **`model`**, **`maxTokens`** come from the mount or the `generateText` call (the last two only when the call gives them).
- **Return** `{ text?, toolCalls?, usage?, finishReason?, content? }`. `toolCalls` are `{ id?, name, args }`; give the provider's `id` and each tool result carries it back. A `finishReason` of `"refusal"` or `"max_tokens"` ends the generation without running tools (a cut-off call has partial arguments). `content` is stored with the reply and handed back on later calls — for providers whose replies must go back whole, like Claude's thinking blocks in a tool loop.

With `embeddingDimensions` set you can also register an embedder (`setEmbedder({ embed: internal.ai.embed })`) for `searchMessages`.

## Chat

```ts
// in an action
const { threadId } = await ctx.components.bot.createThread({ userId, title: "Support" });
const { text } = await ctx.components.bot.generateText({ threadId, prompt: "What's the weather in Paris?" });
```

`generateText` saves the prompt, sends the thread's recent history (the last `maxHistory`, default 50 messages) plus your tools to the chat fn, and saves the reply. If the model answers with tool calls, the component runs each tool — `kind` says whether it's a query, mutation or action — saves the results as a `tool` message, and calls the model again, up to `maxSteps` rounds. A tool that throws is reported to the model as an error result instead of failing the generation. Every assistant message keeps the response's `usage`.

```ts
const { text, usage, finishReason, steps } = await ctx.components.bot.generateText({
  threadId,
  prompt,
  tools: [{ name: "weather", kind: "mutation", fn: internal.tools.weather, description: "Current weather", schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }],
});
```

It returns `{ threadId, messageId, text, finishReason, usage, steps }`: `usage` is every step's usage added up key by key, `steps` the model calls it took. Per call you can also pass `instructions` (this call's system prompt, in place of the mount's — say, one that names the person and what they may do), `model` and `maxTokens` (handed to the chat fn).

### Tools run as the caller

Pass `caller` and every tool gets it as its `caller` argument, so a tool can check that person's permissions and record who acted. `caller` is yours to shape — `{ kind: "user", userId }`, a staff record, anything storable. The model never chooses it: a `caller` the model writes into a tool call is dropped before the tool runs, with or without one of yours.

```ts
// onebase/tools.ts
export const refund = internalMutation({
  args: { orderId: v.id("orders"), caller: v.object({ kind: v.literal("user"), userId: v.id("users") }) },
  handler: async (ctx, { orderId, caller }) => {
    await requirePermission(ctx, caller.userId, "orders.refund"); // throws: the model sees the error
    await ctx.db.patch(orderId, { status: "refunded", refundedBy: caller.userId });
    return { ok: true };
  },
});

// in an action, for a signed-in user
const userId = await requireUser(ctx);
await ctx.components.bot.generateText({
  threadId,
  userId,                              // refuses unless the thread was created for this user
  caller: { kind: "user", userId },   // every tool gets it
  prompt,
  tools: [{ name: "refund", kind: "mutation", fn: internal.tools.refund, description: "Refund an order", schema: refundSchema }],
});
```

A tool can also carry fixed `args`, merged in over what the model sent, so one function can serve several tools — say, one mutation behind every command:

```ts
tools: commands.map((c) => ({ name: c.toolName, kind: "mutation", fn: internal.agent.runCommand, args: { command: c.name }, description: c.description, schema: c.schema })),
```

The model doesn't see `args`, and can't override them or `caller`.

What a tool throws goes back to the model as an error result (`is_error` on Claude), so "you can't do that" reaches the conversation instead of failing it. Work that needs someone else's approval fits the same shape: the tool records a pending request as the caller and tells the model it's waiting.

### Images and PDFs

`attachments` sends images (`image/jpeg`, `image/png`, `image/gif`, `image/webp`) and PDFs with the prompt, base64-encoded:

```ts
await ctx.components.bot.generateText({
  threadId,
  prompt: "Add these items to the menu.",
  attachments: [
    { type: "image", mediaType: "image/jpeg", data: photoBase64 },
    { type: "document", mediaType: "application/pdf", data: pdfBase64, title: "menu.pdf" },
  ],
});
```

They're stored with the user message (a document holds up to 16 MB by default), so later turns can still refer to them. For a one-off read outside a thread, call the model directly with `callModel` (below).

Read a thread with `listMessages` (a live query — clients re-render as messages land) and search one with `searchMessages({ threadId, query })`, which embeds the query and matches message embeddings within that thread.

## Streams

To show text as it's produced, run the provider call in your own action and persist the pieces through the component's stream functions:

```ts
// in your streaming action
const { streamId } = await ctx.components.bot.createStream({ threadId });
for await (const delta of myStream) await ctx.components.bot.addDelta({ streamId, text: delta });
await ctx.components.bot.finishStream({ streamId });
```

Clients poll `getStreamChunks({ streamId, cursor })` (a live query — `{ text, cursor, done }`, a page at a time) and see the text grow. `cancelStream` marks a stream abandoned.

## Ready-made model calls

`onebase/components/agent/models` has chat fns built on the official Anthropic TypeScript SDK. Add it to your app first:

```sh
bun add @anthropic-ai/sdk
```

```ts
// onebase/ai.ts
import { anthropicChat, openRouterChat, chatFromEnv } from "onebase/components/agent/models";

export const claude = anthropicChat();   // ANTHROPIC_API_KEY, ANTHROPIC_MODEL (default claude-opus-5-5)
export const router = openRouterChat();  // OPENROUTER_API_KEY, OPENROUTER_MODEL (default anthropic/claude-opus-5.5)
export const chat = chatFromEnv();       // whichever AI_PROVIDER names, read on every call
```

Register one with `setChat({ chat: internal.ai.chat })`. Each reads its settings on every call, so changing the environment needs no redeploy of code; options passed to the factory win over the environment.

**Anthropic.** Claude directly, `claude-opus-5-5` unless `ANTHROPIC_MODEL` or `model` says otherwise. Each request asks for adaptive thinking (`thinking: { type: "adaptive" }`), caches automatically with a top-level `cache_control: { type: "ephemeral" }` (each step of a tool loop pays full price only for what's new), and is streamed and collected with `finalMessage()` so long replies don't time out. On the models that take it (Opus 5 and later, Fable, Sonnet 5.5), a policy refusal is rerun on a fallback model inside the same call (`fallbacks: "default"`); turn that off with `fallbacks: false` or `AI_FALLBACKS=off`.

**OpenRouter.** Any model OpenRouter serves, through its Anthropic-compatible endpoint (`https://openrouter.ai/api`), with your OpenRouter key passed explicitly. Use OpenRouter's ids:

```ts
export const chat = openRouterChat({ model: "openai/gpt-5" });
// or per call:
await ctx.components.bot.generateText({ threadId, prompt, model: "anthropic/claude-opus-5.5" });
```

Thinking and caching are sent only to `anthropic/` models, and Anthropic's `fallbacks: "default"` is never sent (OpenRouter's `fallbacks` is a different field). OpenRouter's cost for each request shows up as `usage.cost`.

**From the environment.** `chatFromEnv()` picks the provider per call:

| Variable | |
|---|---|
| `AI_PROVIDER` | `anthropic` (default) or `openrouter`. |
| `AI_API_KEY` | The provider's key. Unset: `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`. |
| `AI_MODEL` | The model. Unset: `ANTHROPIC_MODEL` / `OPENROUTER_MODEL`, then the default. |
| `AI_BASE_URL` | Another endpoint with the same API (a proxy, or a fake model in tests). |
| `AI_FALLBACKS` | `off` to stop Anthropic's server-side fallbacks. |

All three return the same shape to the component: `text`, `toolCalls` (with the provider's ids), `finishReason` (the API's `stop_reason`: `end_turn`, `tool_use`, `max_tokens`, `refusal`), `content` (the reply's blocks, thinking included, sent back unchanged on the next call so tool loops on Claude stay valid) and `usage`:

```ts
{ input: 1200, output: 340, cacheRead: 9800, cacheWrite: 0, cost: 0.0123 } // cost: OpenRouter only
```

Attachments become base64 `image` and `document` blocks, tool results become `tool_result` blocks paired by id (`is_error` when the tool threw; cut to `toolResultChars` when you set it), and a tool's `schema` is sent as its `input_schema` (JSON Schema; the `{ city: "string" }` shorthand is expanded).

For a one-off call outside a thread — reading a menu photo, writing a report — use `callModel` with the same settings:

```ts
import { callModel, settingsFromEnv } from "onebase/components/agent/models";

const { text, usage } = await callModel(settingsFromEnv({ maxTokens: 32000 }), {
  instructions: "Read the menu. Answer with JSON.",
  messages: [{ role: "user", text: "Here's our menu.", attachments: [{ type: "image", mediaType: "image/jpeg", data }] }],
});
```

## Functions

| | |
|---|---|
| `setChat({ chat })` | Mutation. Registers your chat fn (once per mount; call again to change it). |
| `setEmbedder({ embed })` | Mutation. Registers your embedder for searchable history. |
| `createThread({ userId?, title? })` | Mutation. Returns `{ threadId }`. |
| `getThread({ threadId })` / `listThreads({ userId?, status?, paginationOpts })` | Queries. `status` defaults to `"active"`. |
| `deleteThread({ threadId })` | Mutation. Removes the thread right away, and its messages and streams too; for a long thread, those finish in the background. |
| `saveMessage({ threadId, role, text?, ... })` | Mutation. Appends a message by hand. |
| `listMessages({ threadId, userId?, paginationOpts })` | Live query. With `userId`, refuses unless the thread is that user's. |
| `generateText({ threadId, prompt?, attachments?, tools?, caller?, userId?, instructions?, model?, maxTokens?, maxSteps? })` | Action. The chat loop; returns `{ threadId, messageId, text, finishReason, usage, steps }`. |
| `searchMessages({ threadId, query, limit? })` | Action. Semantic search over one thread's messages. |
| `createStream / addDelta / finishStream / cancelStream` | Mutations. Persist a generation's text as it's produced. |
| `streamStatus({ streamId })` / `getStreamChunks({ streamId, cursor?, maxSize? })` | Queries. |

## Rules to keep in mind

- **The chat fn and embedder are registered, not mounted.** onebase components call your functions only through handles the app hands them, so callbacks are registered once from your code rather than passed in mount config.
- **`generateText` is an action.** Each `saveMessage` commits on its own, so a failed generation leaves the messages it saved — history stays truthful.
- **Threads are private by convention.** The component doesn't know who is signed in. Pass `userId` to `generateText` and `listMessages` and they refuse a thread created for anyone else; otherwise check `getThread(...).userId` in your own functions before passing a threadId through.
- **`caller` is trusted, the model's arguments are not.** Tools get the model's arguments plus your `caller`; validate the arguments like any client input, and take identity only from `caller`.
- **Expose with care.** If you expose `getStreamChunks` or `listMessages` to clients, remember anyone can call them with any arguments — gate them behind your own functions unless a public read is what you want.

## Coming from Convex

The Convex component's `agent({...})` with AI-SDK models becomes `agent({ instructions })` plus a registered `chat` action — the model code moves from mount config into your own action, which is where onebase's capability model wants it. Threads, `generateText` with tools, message listing and usage tracking map one-to-one; streaming uses the component's own stream functions instead of a separate `persistent-text-streaming` mount (onebase components can't nest).

// Ready-made chat fns for the agent component, on the official Anthropic SDK: Claude through
// Anthropic directly, or any model through OpenRouter's Anthropic-compatible endpoint.
//
//   // onebase/ai.ts
//   import { chatFromEnv } from "onebase/components/agent/models";
//   export const chat = chatFromEnv(); // AI_PROVIDER, AI_API_KEY, AI_MODEL, AI_BASE_URL
//
//   // once, from a mutation: await ctx.components.bot.setChat({ chat: internal.ai.chat });
//
// Apps that use these add `@anthropic-ai/sdk` to their own dependencies.

import Anthropic from "@anthropic-ai/sdk";
import { internalAction } from "../../../server";
import { v } from "../../../values";
import type { Attachment, ChatArgs, ChatMessage, ChatResult, ChatTool } from "..";

export const ANTHROPIC_DEFAULT_MODEL = "claude-opus-5-5";
export const OPENROUTER_DEFAULT_MODEL = "anthropic/claude-opus-5.5";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export type Provider = "anthropic" | "openrouter";

export type ModelOptions = {
  /** Defaults to the provider's own environment variables (see each factory). */
  apiKey?: string;
  /** The model when a call names none. */
  model?: string;
  /** Another endpoint with the same API (a proxy, or a fake model in tests). */
  baseURL?: string;
  /** The reply's token limit when a call names none (default 16000). */
  maxTokens?: number;
  /** Adaptive thinking (default on). Through OpenRouter it's only ever sent to anthropic/ models. */
  thinking?: boolean;
  /**
   * Anthropic only: on a policy refusal, the API reruns the request on a fallback model in the
   * same call (`fallbacks: "default"`). On by default for the models that take it.
   */
  fallbacks?: boolean;
  /** Extra headers on every request (OpenRouter's HTTP-Referer / X-Title, say). */
  headers?: Record<string, string>;
  /** Retries on 408/409/429/5xx and connection errors (default 2). */
  maxRetries?: number;
  /** Longest tool result sent back to the model, in characters; longer ones are cut and say so. Default: no limit. */
  toolResultChars?: number;
};

/** What the ready-made chat fns put in `usage`: token counts, and OpenRouter's cost when it reports one. */
export type ModelUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };

type Settings = ModelOptions & { provider: Provider; model: string };

const env = (name: string) => process.env[name]?.trim() || undefined;

/** Claude, directly. Reads ANTHROPIC_API_KEY (or the SDK's other credentials), ANTHROPIC_MODEL and ANTHROPIC_BASE_URL. */
export function anthropicSettings(opts: ModelOptions = {}): Settings {
  return { ...opts, provider: "anthropic", apiKey: opts.apiKey ?? env("ANTHROPIC_API_KEY"), model: opts.model ?? env("ANTHROPIC_MODEL") ?? ANTHROPIC_DEFAULT_MODEL, baseURL: opts.baseURL ?? env("ANTHROPIC_BASE_URL") };
}

/** Any model, through OpenRouter. Reads OPENROUTER_API_KEY, OPENROUTER_MODEL and OPENROUTER_BASE_URL. */
export function openRouterSettings(opts: ModelOptions = {}): Settings {
  return { ...opts, provider: "openrouter", apiKey: opts.apiKey ?? env("OPENROUTER_API_KEY"), model: opts.model ?? env("OPENROUTER_MODEL") ?? OPENROUTER_DEFAULT_MODEL, baseURL: opts.baseURL ?? env("OPENROUTER_BASE_URL") ?? OPENROUTER_BASE_URL };
}

/**
 * The provider the environment picks: AI_PROVIDER ("anthropic", the default, or "openrouter"),
 * AI_API_KEY, AI_MODEL, AI_BASE_URL, and AI_FALLBACKS=off. Unset AI_* fall back to the
 * provider's own variables. Options passed here win over all of them.
 */
export function settingsFromEnv(opts: ModelOptions & { provider?: Provider } = {}): Settings {
  const named = opts.provider ?? env("AI_PROVIDER")?.toLowerCase();
  if (named !== undefined && named !== "anthropic" && named !== "openrouter") throw new Error(`AI_PROVIDER must be "anthropic" or "openrouter", not "${named}".`);
  const fromEnv: ModelOptions = { apiKey: env("AI_API_KEY"), model: env("AI_MODEL"), baseURL: env("AI_BASE_URL"), ...(env("AI_FALLBACKS")?.toLowerCase() === "off" ? { fallbacks: false } : {}) };
  const merged: ModelOptions = { ...fromEnv };
  for (const [k, val] of Object.entries(opts)) if (val !== undefined && k !== "provider") (merged as any)[k] = val;
  for (const k of ["apiKey", "model", "baseURL"] as const) if (merged[k] === undefined) delete merged[k];
  return named === "openrouter" ? openRouterSettings(merged) : anthropicSettings(merged);
}

const chatArgsValidator = {
  messages: v.array(v.any()),
  tools: v.optional(v.array(v.any())),
  instructions: v.optional(v.string()),
  model: v.optional(v.string()),
  maxTokens: v.optional(v.number()),
};

/** A chat fn for Claude through Anthropic: `export const chat = anthropicChat();`, then `setChat({ chat: internal.ai.chat })`. */
export function anthropicChat(opts: ModelOptions = {}) {
  return internalAction({ args: chatArgsValidator, handler: (_ctx, args) => callModel(anthropicSettings(opts), args as ChatArgs) });
}

/** A chat fn for any model through OpenRouter (ids like "anthropic/claude-opus-5.5" or "openai/gpt-5"). */
export function openRouterChat(opts: ModelOptions = {}) {
  return internalAction({ args: chatArgsValidator, handler: (_ctx, args) => callModel(openRouterSettings(opts), args as ChatArgs) });
}

/** A chat fn whose provider the environment picks (see settingsFromEnv), read on every call. */
export function chatFromEnv(opts: ModelOptions & { provider?: Provider } = {}) {
  return internalAction({ args: chatArgsValidator, handler: (_ctx, args) => callModel(settingsFromEnv(opts), args as ChatArgs) });
}

let cached: { key: string; client: Anthropic } | undefined;
function clientFor(s: Settings): Anthropic {
  if (s.provider === "openrouter" && !s.apiKey) throw new Error("OpenRouter needs an API key: set OPENROUTER_API_KEY (or AI_API_KEY).");
  const key = JSON.stringify([s.provider, s.apiKey ?? null, s.baseURL ?? null, s.headers ?? null, s.maxRetries ?? 2]);
  if (cached?.key !== key) {
    const client = new Anthropic({
      ...(s.apiKey ? { apiKey: s.apiKey } : {}),
      ...(s.baseURL ? { baseURL: s.baseURL } : {}),
      ...(s.headers ? { defaultHeaders: s.headers } : {}),
      maxRetries: s.maxRetries ?? 2,
    });
    cached = { key, client };
  }
  return cached.client;
}

/** Claude models: Anthropic's own ids, or OpenRouter's anthropic/ ones. */
export const isClaude = (provider: Provider, model: string) => provider === "anthropic" || /^~?anthropic\//.test(model);
/** Models that take `fallbacks: "default"` on the Anthropic API. */
const takesFallbacks = (model: string) => /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(model);

/**
 * One model call with the given settings: the conversation and tools in, `{ text, toolCalls,
 * usage, finishReason, content }` out. Streamed and collected, so long replies don't time out.
 * Use it directly for a one-off call outside a thread (reading a menu from a photo, say).
 */
export async function callModel(s: Settings, args: ChatArgs): Promise<ChatResult & { usage: ModelUsage; model: string }> {
  const model = args.model ?? s.model;
  const claude = isClaude(s.provider, model);
  const { system, messages } = toAnthropicMessages(args.messages, { keepThinking: claude, toolResultChars: s.toolResultChars });
  const instructions = [args.instructions, ...system].filter((x): x is string => !!x?.trim()).join("\n\n");
  const params: Record<string, unknown> = {
    model,
    max_tokens: args.maxTokens ?? s.maxTokens ?? 16000,
    messages,
    ...(instructions ? { system: instructions } : {}),
    ...(args.tools?.length ? { tools: args.tools.map(toAnthropicTool) } : {}),
    ...(claude && s.thinking !== false ? { thinking: { type: "adaptive" } } : {}),
    // Caches everything up to the last message, so each step of a tool loop pays full price only for what's new.
    ...(claude ? { cache_control: { type: "ephemeral" } } : {}),
  };
  const client = clientFor(s);
  // OpenRouter's `fallbacks` is a different field (a list of models): Anthropic's is never sent there.
  const fallbacks = s.provider === "anthropic" && s.fallbacks !== false && takesFallbacks(model);
  const stream = fallbacks
    ? client.beta.messages.stream({ ...params, betas: [FALLBACK_BETA], fallbacks: "default" } as any)
    : client.messages.stream(params as any);
  // OpenRouter reports the request's cost in the usage of its stream events, which the SDK's
  // collected message doesn't keep.
  let cost: number | undefined;
  (stream as any).on("streamEvent", (event: any) => {
    const c = event?.usage?.cost ?? event?.message?.usage?.cost;
    if (typeof c === "number") cost = c;
  });
  const reply = (await stream.finalMessage()) as any;
  const result = fromAnthropicMessage(reply);
  if (cost !== undefined) result.usage.cost = cost;
  return result;
}

/** A reply as the agent component wants it. */
export function fromAnthropicMessage(reply: any): ChatResult & { usage: ModelUsage; model: string } {
  const blocks: any[] = Array.isArray(reply?.content) ? reply.content : [];
  const u = reply?.usage ?? {};
  const usage: ModelUsage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
  if (typeof u.cost === "number") usage.cost = u.cost;
  const toolCalls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id as string, name: b.name as string, args: b.input ?? {} }));
  return {
    text: blocks.filter((b) => b.type === "text").map((b) => b.text as string).join(""),
    ...(toolCalls.length ? { toolCalls } : {}),
    usage,
    finishReason: reply?.stop_reason ?? null,
    content: blocks,
    model: reply?.model ?? "",
  };
}

const attachmentBlock = (a: Attachment) =>
  a.type === "image"
    ? { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } }
    : { type: "document", source: { type: "base64", media_type: a.mediaType, data: a.data }, ...(a.title ? { title: a.title } : {}) };

const resultContent = (r: { result?: unknown; error?: string } | undefined, max?: number) => {
  if (!r) return "The tool didn't run.";
  const out = r.error !== undefined ? r.error || "The tool failed." : typeof r.result === "string" ? r.result || "(empty)" : JSON.stringify(r.result ?? null);
  return max !== undefined && out.length > max ? `${out.slice(0, max)}\n[cut: ${out.length - max} more characters]` : out;
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * The agent's stored conversation as Anthropic messages. An assistant reply that came with
 * `content` goes back exactly as it was (thinking blocks included, which tool loops on Claude
 * need); tool results follow their calls by id; system messages join the system prompt; calls
 * a crash left without results are dropped so the conversation stays valid.
 */
export function toAnthropicMessages(history: ChatMessage[], opts: { keepThinking?: boolean; toolResultChars?: number } = {}): { system: string[]; messages: { role: "user" | "assistant"; content: any[] }[] } {
  const system: string[] = [];
  const out: { role: "user" | "assistant"; content: any[] }[] = [];
  const push = (role: "user" | "assistant", content: any[]) => {
    if (!content.length) return;
    const last = out[out.length - 1];
    if (last?.role === role) last.content.push(...content);
    else out.push({ role, content: [...content] });
  };
  const text = (t: string | null | undefined) => (t?.trim() ? [{ type: "text", text: t }] : []);

  for (let i = 0; i < history.length; i++) {
    const m = history[i]!;
    if (m.role === "system") {
      if (m.text?.trim()) system.push(m.text);
    } else if (m.role === "user") {
      push("user", [...(m.attachments ?? []).map(attachmentBlock), ...text(m.text)]);
    } else if (m.role === "assistant") {
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const next = history[i + 1];
      const results = next?.role === "tool" && Array.isArray(next.toolResults) ? next.toolResults : null;
      if (calls.length && !results) {
        push("assistant", text(m.text)); // a crash left these calls unanswered
        continue;
      }
      const ids = calls.map((c, j) => c.id ?? `call_${i}_${j}`);
      let blocks: any[] | null = null;
      if (Array.isArray(m.content)) {
        const raw = (m.content as any[]).filter((b) => isObject(b) && (opts.keepThinking !== false || (b.type !== "thinking" && b.type !== "redacted_thinking")));
        const rawIds = raw.filter((b) => b.type === "tool_use").map((b) => b.id);
        // Use the stored blocks only if they hold exactly the calls the results answer.
        if (rawIds.length === ids.length && rawIds.every((id, j) => id === ids[j])) blocks = raw;
      }
      blocks ??= [...text(m.text), ...calls.map((c, j) => ({ type: "tool_use", id: ids[j], name: c.name, input: isObject(c.args) ? c.args : {} }))];
      push("assistant", blocks);
      if (calls.length) {
        push(
          "user",
          calls.map((_c, j) => {
            const r = results!.find((x) => x.id !== undefined && x.id === ids[j]) ?? (results![j]?.id === undefined ? results![j] : undefined);
            return { type: "tool_result", tool_use_id: ids[j], content: resultContent(r, opts.toolResultChars), ...(r?.error !== undefined || !r ? { is_error: true } : {}) };
          }),
        );
        i++;
      }
    }
    // A tool message not right after its calls answers nothing the model can see: skipped.
  }
  while (out.length && out[0]!.role !== "user") out.shift();
  return { system, messages: out };
}

/** A tool's `schema` as the input_schema the API wants: JSON Schema as is, or the `{ city: "string" }` shorthand. */
export function toAnthropicTool(t: ChatTool): { name: string; description?: string; input_schema: Record<string, unknown> } {
  return { name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: inputSchema(t.schema) };
}

function inputSchema(s: unknown): Record<string, unknown> {
  if (!isObject(s)) return { type: "object", properties: {} };
  if (s.type === "object" || isObject(s.properties)) return { type: "object", ...s };
  const entries = Object.entries(s);
  if (entries.length && entries.every(([, val]) => typeof val === "string")) {
    return { type: "object", properties: Object.fromEntries(entries.map(([k, val]) => [k, { type: val }])), required: entries.map(([k]) => k) };
  }
  return { type: "object", ...s };
}

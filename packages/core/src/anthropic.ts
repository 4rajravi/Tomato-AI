import Anthropic from "@anthropic-ai/sdk";
import type { Provider, ProviderInfo } from "./providers";
import { sseEvent } from "./sse";

// Claude, behind the same OpenAI-shaped interface as every other provider.
//
// Claude's Messages API is not OpenAI's format, so this adapter translates:
//   OpenAI request  -> Messages request   (system prompt, messages, tools)
//   Messages reply  -> OpenAI reply       (text, tool_calls, finish_reason, usage)
//   Messages stream -> OpenAI SSE chunks  (text deltas, tool-call deltas, usage)
// The rest of the gateway never knows it is talking to Claude.
//
// Prices: US$ per 1M tokens from Anthropic's model table (cached 3 Nov 2026).

const PRICES: Record<string, { in: number; out: number }> = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

/** The slice of the SDK client we use; tests pass a fake. */
type Create = (body: any, options?: { signal?: AbortSignal }) => Promise<any>;
/** The slice of the Anthropic SDK client the adapter uses; tests pass a fake. */
export interface AnthropicLike {
  messages: { create: Create };
  beta: { messages: { create: Create } };
}

// Models that support server-side refusal fallbacks: if Claude declines a
// request on safety grounds, Anthropic re-runs it on a fallback model inside
// the same call. Haiku has no server-side fallback.
const FALLBACK_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"];

/**
 * The Claude provider: translates OpenAI-shaped requests to the Messages API and the replies back.
 * @param model - Claude model id, e.g. "claude-opus-5-5".
 * @param apiKey - Anthropic API key; undefined (and no client) marks the provider unavailable.
 * @param client - SDK client to use instead of building one; tests pass a fake.
 * @returns The provider.
 */
export function anthropicProvider(model: string, apiKey: string | undefined, client?: AnthropicLike): Provider {
  const price = PRICES[model] ?? PRICES["claude-opus-5-5"]!;
  const info: ProviderInfo = { name: "anthropic", model, usdPer1mIn: price.in, usdPer1mOut: price.out, quality: 10, speedRank: 4 };
  // maxRetries 0: the gateway does its own retries and fallback.
  const sdk: AnthropicLike | null = client ?? (apiKey ? (new Anthropic({ apiKey, maxRetries: 0 }) as unknown as AnthropicLike) : null);

  return {
    ...info,
    available: Boolean(sdk),
    /**
     * Sends one chat request to Claude, with server-side refusal fallback on models that support it.
     * @param body - OpenAI-shaped chat body.
     * @param signal - Abort signal.
     * @returns An OpenAI-shaped JSON response or SSE stream; SDK errors come back as HTTP error responses.
     */
    async chat(body, signal) {
      const req = toMessagesRequest(body, model);
      const create: Create = FALLBACK_MODELS.includes(model)
        ? (b, o) => sdk!.beta.messages.create({ ...b, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, o)
        : (b, o) => sdk!.messages.create(b, o);
      try {
        if (!body.stream) {
          const msg = await create(req, { signal });
          return Response.json(toChatCompletion(msg, model));
        }
        const events = await create({ ...req, stream: true }, { signal });
        return new Response(toSseStream(events, model), { headers: { "content-type": "text/event-stream" } });
      } catch (e) {
        // Turn SDK errors back into HTTP responses so the gateway's
        // fallback logic treats Claude exactly like the other providers.
        if (e instanceof Anthropic.APIError && typeof e.status === "number") {
          return new Response(JSON.stringify({ error: { message: e.message } }), {
            status: e.status,
            headers: { "content-type": "application/json", ...(e.headers?.get?.("retry-after") ? { "retry-after": e.headers.get("retry-after")! } : {}) },
          });
        }
        throw e; // network error or abort: the gateway counts it as a failure
      }
    },
  };
}

// ---------- request: OpenAI -> Messages ----------

/**
 * The text of OpenAI message content (a string, or an array of parts).
 * @param content - The content.
 * @returns Its text parts joined, or "".
 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p: any) => (p?.type === "text" ? p.text : "")).join("");
  return "";
}

/**
 * Converts user content to Claude blocks: text parts, and images given by http(s) URL.
 * @param content - OpenAI user content.
 * @returns A string, or an array of Claude content blocks.
 */
function userContent(content: unknown): any {
  if (!Array.isArray(content)) return textOf(content);
  return content.flatMap((p: any): any[] => {
    if (p?.type === "text") return [{ type: "text", text: p.text }];
    if (p?.type === "image_url" && typeof p.image_url?.url === "string" && p.image_url.url.startsWith("http")) {
      return [{ type: "image", source: { type: "url", url: p.image_url.url } }];
    }
    return [];
  });
}

/**
 * Translates an OpenAI chat body into a Claude Messages request.
 * System messages become the system prompt, tool calls and results become tool_use and tool_result blocks,
 * a JSON schema becomes an instruction, and reasoning_effort sets the effort (default "low").
 * @param body - OpenAI-shaped chat body.
 * @param model - Claude model id.
 * @returns The Messages API request body.
 */
export function toMessagesRequest(body: Record<string, any>, model: string) {
  const system: string[] = [];
  const messages: any[] = [];
  /**
   * Adds blocks as a turn, merging with the previous turn when it has the same role.
   * @param role - "user" or "assistant".
   * @param blocks - Claude content blocks.
   * @returns Nothing.
   */
  const push = (role: "user" | "assistant", blocks: any[]) => {
    const last = messages.at(-1);
    // Merge consecutive same-role turns, e.g. several tool results in a row.
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };

  for (const m of body.messages ?? []) {
    if (m.role === "system" || m.role === "developer") {
      system.push(textOf(m.content));
    } else if (m.role === "user") {
      const c = userContent(m.content);
      push("user", typeof c === "string" ? [{ type: "text", text: c }] : c);
    } else if (m.role === "assistant") {
      const blocks: any[] = [];
      const text = textOf(m.content);
      if (text) blocks.push({ type: "text", text });
      for (const tc of m.tool_calls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input });
      }
      if (blocks.length) push("assistant", blocks);
    } else if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) }]);
    }
  }

  const req: Record<string, any> = {
    model,
    // Generous by default: max_tokens is a ceiling, we only pay for tokens used.
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? 16000,
    messages,
  };
  // response_format has no direct twin here, so the schema becomes an
  // instruction; the gateway then validates the reply (guardrails.ts) and asks
  // for one repair if it does not match.
  const rf = body.response_format;
  if (rf?.type === "json_schema") {
    system.push(`Reply with only a JSON value that matches this JSON schema. No prose, no code fences.\n${JSON.stringify(rf.json_schema?.schema ?? {})}`);
  } else if (rf?.type === "json_object") {
    system.push("Reply with only a JSON object. No prose, no code fences.");
  }
  if (system.length) req.system = system.join("\n\n");
  // Thinking is always on for current Claude models; effort controls how much.
  // "low" keeps gateway latency and cost down; callers can ask for more with
  // the OpenAI field reasoning_effort ("low" | "medium" | "high").
  const effort = ["low", "medium", "high"].includes(body.reasoning_effort) ? body.reasoning_effort : "low";
  req.output_config = { effort };
  if (body.stop) req.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Array.isArray(body.tools) && body.tools.length) {
    req.tools = body.tools
      .filter((t: any) => t?.type === "function" && t.function?.name)
      .map((t: any) => ({
        name: t.function.name,
        description: t.function.description ?? "",
        input_schema: t.function.parameters ?? { type: "object", properties: {} },
      }));
    // Current Claude models reject forced tool choice, so "required" and a
    // named function become "auto"; "none" is passed through.
    req.tool_choice = body.tool_choice === "none" ? { type: "none" } : { type: "auto" };
    if (body.parallel_tool_calls === false && req.tool_choice.type === "auto") req.tool_choice.disable_parallel_tool_use = true;
  }
  // temperature / top_p are not sent: current Claude models reject them.
  return req;
}

// ---------- response: Messages -> OpenAI ----------

const FINISH: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
  pause_turn: "stop",
};

/**
 * Converts Claude usage to OpenAI usage. Cached input tokens count as prompt tokens.
 * @param u - Claude's usage object.
 * @returns prompt_tokens, completion_tokens and total_tokens.
 */
function usageOf(u: any) {
  const prompt = (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
  const completion = u?.output_tokens ?? 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/**
 * Translates a Claude message into an OpenAI chat.completion. Thinking blocks are left out.
 * @param msg - The Claude message.
 * @param model - Model id to report.
 * @returns The chat completion.
 */
export function toChatCompletion(msg: any, model: string) {
  let text = "";
  const toolCalls: any[] = [];
  for (const b of msg.content ?? []) {
    if (b.type === "text") text += b.text;
    else if (b.type === "tool_use") toolCalls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
    // thinking blocks are internal reasoning; not part of the OpenAI reply
  }
  const message: Record<string, unknown> = { role: "assistant", content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: `chatcmpl-${msg.id}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: FINISH[msg.stop_reason] ?? "stop" }],
    usage: usageOf(msg.usage),
  };
}

/**
 * Translates Claude stream events into OpenAI chat.completion.chunk SSE, ending with a usage chunk and [DONE].
 * @param events - Claude's stream events.
 * @param model - Model id to report.
 * @returns The SSE byte stream.
 */
export function toSseStream(events: AsyncIterable<any>, model: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const created = Math.floor(Date.now() / 1000);
  let id = "chatcmpl-claude";
  let inputUsage: any = {};
  let outputTokens = 0;
  let finish: string | null = null;
  // Claude numbers every content block; OpenAI numbers only tool calls.
  const toolIndex = new Map<number, number>();

  return new ReadableStream<Uint8Array>({
    /**
     * Reads every Claude event and writes the matching OpenAI chunks.
     * @param c - The stream controller.
     */
    async start(c) {
      /**
       * Writes one chunk with a delta.
       * @param delta - The OpenAI delta (role, content or tool_calls).
       * @param finishReason - Set on the last chunk, otherwise null.
       * @returns Nothing.
       */
      const send = (delta: object, finishReason: string | null = null) =>
        c.enqueue(enc.encode(sseEvent({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })));
      try {
        for await (const ev of events) {
          switch (ev.type) {
            case "message_start":
              id = `chatcmpl-${ev.message.id}`;
              inputUsage = ev.message.usage ?? {};
              send({ role: "assistant", content: "" });
              break;
            case "content_block_start":
              if (ev.content_block.type === "tool_use") {
                const i = toolIndex.size;
                toolIndex.set(ev.index, i);
                send({ tool_calls: [{ index: i, id: ev.content_block.id, type: "function", function: { name: ev.content_block.name, arguments: "" } }] });
              }
              break;
            case "content_block_delta":
              if (ev.delta.type === "text_delta") send({ content: ev.delta.text });
              else if (ev.delta.type === "input_json_delta" && toolIndex.has(ev.index)) {
                send({ tool_calls: [{ index: toolIndex.get(ev.index), function: { arguments: ev.delta.partial_json } }] });
              }
              break;
            case "message_delta":
              finish = FINISH[ev.delta?.stop_reason] ?? "stop";
              outputTokens = ev.usage?.output_tokens ?? outputTokens;
              break;
          }
        }
        send({}, finish ?? "stop");
        c.enqueue(enc.encode(sseEvent({ id, object: "chat.completion.chunk", created, model, choices: [], usage: usageOf({ ...inputUsage, output_tokens: outputTokens }) })));
        c.enqueue(enc.encode(sseEvent("[DONE]")));
        c.close();
      } catch (e) {
        c.error(e);
      }
    },
  });
}

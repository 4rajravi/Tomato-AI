import { beforeEach, describe, expect, it } from "vitest";
import { toMessagesRequest } from "../src/anthropic";
import { clearAuthCache } from "../src/auth";
import { handleChatCompletion } from "../src/gateway";
import { setup } from "./helpers";

beforeEach(() => clearAuthCache());

async function* events(list: any[]) {
  for (const e of list) yield e;
}

function fakeClaude(reply: { message?: any; events?: any[] }) {
  const calls: any[] = [];
  const create = async (body: any) => {
    calls.push(body);
    return body.stream ? events(reply.events!) : reply.message;
  };
  return { client: { messages: { create }, beta: { messages: { create } } }, calls };
}

describe("OpenAI -> Claude request translation", () => {
  it("moves system prompts out, turns tool calls and tool results into Claude blocks", () => {
    const req = toMessagesRequest(
      {
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Refund order 123" },
          { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "lookup_order", arguments: '{"id":"123"}' } }] },
          { role: "tool", tool_call_id: "t1", content: '{"status":"delivered"}' },
        ],
        tools: [{ type: "function", function: { name: "lookup_order", description: "Find an order", parameters: { type: "object", properties: { id: { type: "string" } } } } }],
        tool_choice: "required",
        temperature: 0.2,
        max_tokens: 500,
      },
      "claude-opus-5-5",
    );
    expect(req.system).toBe("Be brief.");
    expect(req.max_tokens).toBe(500);
    expect(req.temperature).toBeUndefined();
    expect(req.tool_choice).toEqual({ type: "auto" });
    expect(req.tools[0]).toMatchObject({ name: "lookup_order", input_schema: { type: "object" } });
    expect(req.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Refund order 123" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "lookup_order", input: { id: "123" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: '{"status":"delivered"}' }] },
    ]);
  });
});

describe("Claude through the gateway", () => {
  it("returns tool calls in OpenAI format with Claude's token counts", async () => {
    const { client, calls } = fakeClaude({
      message: {
        id: "msg_1",
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "tu_1", name: "lookup_order", input: { id: "123" } },
        ],
        usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 10 },
      },
    });
    const { deps, chat, queue, flush } = await setup({}, {}, { anthropic: client });
    const res = await handleChatCompletion(chat({ model: "anthropic", messages: [{ role: "user", content: "order 123?" }] }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("anthropic");
    const json = (await res.json()) as any;
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.content).toBe("Let me check.");
    expect(json.choices[0].message.tool_calls[0]).toEqual({ id: "tu_1", type: "function", function: { name: "lookup_order", arguments: '{"id":"123"}' } });
    expect(json.usage).toEqual({ prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 });
    expect(calls[0].fallbacks).toBe("default"); // refusal fallback on for Opus 5.5
    await flush();
    // Opus 5.5: (60 * 4 + 20 * 20) / 1e6 USD * 85 = ₹0.0544
    expect(queue.items[0]!.costInrMicro).toBe(54400);
  });

  it("streams text and tool-call deltas as OpenAI chunks, ending with usage and [DONE]", async () => {
    const { client } = fakeClaude({
      events: [
        { type: "message_start", message: { id: "msg_2", usage: { input_tokens: 30, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking" } },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_9", name: "lookup_order", input: {} } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"id":' } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"7"}' } },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } },
        { type: "message_stop" },
      ],
    });
    const { deps, chat, queue, flush } = await setup({}, {}, { anthropic: client });
    const res = await handleChatCompletion(chat({ model: "anthropic", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "x" }] }), deps);
    const chunks = (await res.text()).trim().split("\n\n").map((l) => l.slice(6));
    expect(chunks.at(-1)).toBe("[DONE]");
    const parsed = chunks.slice(0, -1).map((c) => JSON.parse(c));
    const text = parsed.map((c) => c.choices[0]?.delta?.content ?? "").join("");
    const args = parsed.map((c) => c.choices[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? "").join("");
    expect(text).toBe("Checking");
    expect(args).toBe('{"id":"7"}');
    expect(parsed.find((c) => c.choices[0]?.delta?.tool_calls?.[0]?.id)?.choices[0].delta.tool_calls[0]).toMatchObject({ index: 0, id: "tu_9", function: { name: "lookup_order" } });
    expect(parsed.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe("tool_calls");
    expect(parsed.at(-1).usage).toEqual({ prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 });
    await flush();
    expect(queue.items[0]).toMatchObject({ provider: "anthropic", promptTokens: 30, completionTokens: 15, usageSource: "provider" });
  });

  it("an Anthropic 529 overload counts as a failure and falls back", async () => {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const create = async () => {
      throw new Anthropic.APIError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", new Headers());
    };
    const client = { messages: { create }, beta: { messages: { create } } };
    const { deps, chat } = await setup({ groq: () => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "groq" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) }, {}, { anthropic: client });
    const res = await handleChatCompletion(chat({ model: "anthropic", messages: [{ role: "user", content: "x" }] }), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-provider")).toBe("groq");
  });
});

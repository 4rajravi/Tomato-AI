import { beforeEach, describe, expect, it } from "vitest";
import { clearAuthCache } from "../src/auth";
import { handleChatCompletion } from "../src/gateway";
import { handleEvalProviders, handleEvalTeam } from "../src/hooks";
import { buildProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { ENV, okJson, setup, sse } from "./helpers";

beforeEach(() => clearAuthCache());
const msgs = [{ role: "user", content: "hi" }];

describe("test hooks", () => {
  it("creates a team and returns an api_key", async () => {
    const res = await handleEvalTeam(new Request("http://x", { method: "POST", body: JSON.stringify({ rpm: 5, budget_inr: 10, blocked_topics: ["crypto"] }) }), new MemoryStore(), ENV);
    expect(res.status).toBe(201);
    const json = (await res.json()) as any;
    expect(json.api_key).toMatch(/^tmt_/);
  });
  it("accepts an empty body", async () => {
    const res = await handleEvalTeam(new Request("http://x", { method: "POST" }), new MemoryStore(), ENV);
    expect(res.status).toBe(201);
  });
  it("is hidden without the env flag", async () => {
    expect((await handleEvalTeam(new Request("http://x", { method: "POST" }), new MemoryStore(), {})).status).toBe(404);
    expect(handleEvalProviders({}, buildProviders(ENV)).status).toBe(404);
  });
  it("lists the configured provider names (the ones chaos can target)", async () => {
    expect(await handleEvalProviders(ENV, buildProviders(ENV)).json()).toEqual({ providers: ["groq", "gemini", "cerebras"] });
    const withClaude = buildProviders({ ...ENV, ANTHROPIC_API_KEY: "k", MOCK_PROVIDER_ENABLED: "true" });
    expect(await handleEvalProviders(ENV, withClaude).json()).toEqual({ providers: ["groq", "gemini", "cerebras", "anthropic"] });
  });
});

describe("auth", () => {
  it("rejects a missing or wrong key with 401", async () => {
    const { deps } = await setup({});
    const r1 = await handleChatCompletion(new Request("http://x", { method: "POST", body: "{}" }), deps);
    expect(r1.status).toBe(401);
    const r2 = await handleChatCompletion(new Request("http://x", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" }), deps);
    expect(r2.status).toBe(401);
    expect(((await r2.json()) as any).error.code).toBe("invalid_api_key");
  });
});

describe("chat completions", () => {
  it("routes model 'auto' by the team's default policy (cheapest -> groq)", async () => {
    const { deps, chat, calls, queue, flush } = await setup({ groq: () => okJson("hello") });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-provider")).toBe("groq");
    expect(((await res.json()) as any).choices[0].message.content).toBe("hello");
    expect(calls[0]!.body.model).toBe("openai/gpt-oss-120b");
    await flush();
    expect(queue.items[0]).toMatchObject({ provider: "groq", promptTokens: 12, completionTokens: 5, usageSource: "provider", fallback: false });
    expect(queue.items[0]!.costInrMicro).toBeGreaterThan(0);
  });

  it("falls back to the next provider on 5xx and 429", async () => {
    const { deps, chat, queue, flush } = await setup({
      groq: () => new Response("busy", { status: 429 }),
      cerebras: () => new Response("boom", { status: 500 }),
      gemini: () => okJson("from gemini"),
    });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-provider")).toBe("gemini");
    expect(res.headers.get("x-tomato-fallback")).toBe("true");
    await flush();
    // groq and cerebras are each tried twice (one retry), then gemini answers
    expect(queue.items[0]!.attempts.map((a) => `${a.provider}:${a.status}`)).toEqual([
      "groq:error", "groq:error", "cerebras:error", "cerebras:error", "gemini:ok",
    ]);
  });

  it("returns 502 with an OpenAI-style error when every provider fails", async () => {
    const { deps, chat } = await setup({}, {}, { maxRetries: 0 });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe("all_providers_failed");
  });

  it("passes a caller error (400) straight back without fallback", async () => {
    const { deps, chat, calls } = await setup({ groq: () => new Response("bad tools", { status: 400 }) });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.status).toBe(400);
    expect(calls.length).toBe(1);
  });

  it("forwards tools and returns tool calls", async () => {
    const toolCall = { id: "c1", type: "function", function: { name: "lookup_order", arguments: '{"id":"123"}' } };
    const { deps, chat, calls } = await setup({ groq: () => okJson("", { tool_calls: [toolCall] }) });
    const tools = [{ type: "function", function: { name: "lookup_order", parameters: { type: "object" } } }];
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs, tools, tool_choice: "auto", foo: "dropped" }), deps);
    expect(calls[0]!.body.tools).toEqual(tools);
    expect(calls[0]!.body.foo).toBeUndefined();
    expect(((await res.json()) as any).choices[0].message.tool_calls[0].function.name).toBe("lookup_order");
  });

  it("pins a provider by name and still falls back", async () => {
    const { deps, chat } = await setup({ gemini: () => new Response("x", { status: 503 }), groq: () => okJson("g") });
    const res = await handleChatCompletion(chat({ model: "gemini/whatever", messages: msgs }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("groq");
  });

  it("streams SSE and records provider usage", async () => {
    const { deps, chat, calls, queue, flush } = await setup({
      groq: () =>
        sse([
          { id: "1", choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }] },
          { id: "1", choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
          { id: "1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
        ]),
    });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs, stream: true }), deps);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(calls[0]!.body.stream_options).toEqual({ include_usage: true });
    const text = await res.text();
    const events = text.trim().split("\n\n").map((l) => l.slice(6));
    expect(events.at(-1)).toBe("[DONE]");
    // the usage-only chunk is hidden because the caller didn't ask for it
    expect(events.length).toBe(3);
    await flush();
    expect(queue.items[0]).toMatchObject({ promptTokens: 7, completionTokens: 2, usageSource: "provider", stream: true });
    expect(queue.items[0]!.ttftMs).not.toBeNull();
  });

  it("streams tool-call deltas", async () => {
    const { deps, chat } = await setup({
      groq: () =>
        sse([
          { id: "1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "" } }] } }] },
          { id: "1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
        ]),
    });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs, stream: true, stream_options: { include_usage: true } }), deps);
    const text = await res.text();
    expect(text).toContain('"tool_calls"');
    expect(text).toContain("[DONE]");
  });

  it("rejects a body without messages", async () => {
    const { deps, chat } = await setup({});
    const res = await handleChatCompletion(chat({ model: "auto" }), deps);
    expect(res.status).toBe(400);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { clearAuthCache } from "../src/auth";
import { backoffMs, handleChatCompletion, parseChaos } from "../src/gateway";
import { okJson, setup, sse } from "./helpers";

beforeEach(() => clearAuthCache());
const msgs = [{ role: "user", content: "hi" }];

describe("chaos header", () => {
  it("parses one or several provider names", () => {
    expect([...parseChaos("fail-provider=groq")]).toEqual(["groq"]);
    expect([...parseChaos("fail-provider=groq,gemini")]).toEqual(["groq", "gemini"]);
    expect([...parseChaos(null)]).toEqual([]);
  });

  it("treats the named provider as failing and still succeeds through fallback", async () => {
    const { deps, chat, calls, queue, flush } = await setup({ groq: () => okJson("groq"), cerebras: () => okJson("cerebras") });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }, { "X-Tomato-Chaos": "fail-provider=groq" }), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
    expect(res.headers.get("x-tomato-fallback")).toBe("true");
    expect(calls.some((c) => c.host.includes("groq"))).toBe(false); // groq was never called
    await flush();
    expect(queue.items[0]!.attempts[0]).toMatchObject({ provider: "groq", status: "error", error: "chaos: fail-provider" });
  });

  it("chaos failures count toward the breaker, so it opens", async () => {
    const { deps, chat, flush, breaker } = await setup({ groq: () => okJson("groq"), cerebras: () => okJson("c") }, { rpm: 100 });
    for (let i = 0; i < 5; i++) {
      await handleChatCompletion(chat({ model: "auto", messages: msgs }, { "X-Tomato-Chaos": "fail-provider=groq" }), deps);
      await flush();
    }
    expect(await breaker.status("groq")).toBe("open");
    // Now even without the chaos header, groq is skipped while open.
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
  });
});

describe("retries and backoff", () => {
  it("retries the same provider once before falling back", async () => {
    let n = 0;
    const { deps, chat, queue, flush } = await setup({ groq: () => (n++ === 0 ? new Response("busy", { status: 503 }) : okJson("second try")) });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("groq");
    expect(res.headers.get("x-tomato-fallback")).toBe("false");
    await flush();
    expect(queue.items[0]!.attempts.map((a) => a.status)).toEqual(["error", "ok"]);
  });

  it("does not retry a 401 from a provider (bad key won't fix itself)", async () => {
    const { deps, chat, calls } = await setup({ groq: () => new Response("bad key", { status: 401 }), cerebras: () => okJson("c") });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
    expect(calls.filter((c) => c.host.includes("groq")).length).toBe(1);
  });

  it("falls back instead of waiting when Retry-After is long", async () => {
    const { deps, chat, calls } = await setup({ groq: () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }), cerebras: () => okJson("c") });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
    expect(calls.filter((c) => c.host.includes("groq")).length).toBe(1);
  });

  it("backoff grows exponentially with jitter and is capped", () => {
    for (let i = 0; i < 50; i++) {
      expect(backoffMs(0, 250)).toBeLessThanOrEqual(250);
      expect(backoffMs(2, 250)).toBeLessThanOrEqual(1000);
      expect(backoffMs(10, 250)).toBeLessThanOrEqual(2000);
    }
  });

  it("falls back when a stream dies before its first chunk", async () => {
    const broken = () => new Response(new ReadableStream({ start: (c) => c.error(new Error("reset")) }), { headers: { "content-type": "text/event-stream" } });
    const { deps, chat } = await setup({
      groq: broken,
      cerebras: () => sse([{ id: "1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
    });
    const res = await handleChatCompletion(chat({ model: "auto", messages: msgs, stream: true }), deps);
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
    expect(await res.text()).toContain('"content":"ok"');
  });

  it("strips the non-standard reasoning field", async () => {
    const { deps, chat } = await setup({ groq: () => okJson("hi", { reasoning: "thinking..." }) });
    const json = (await (await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps)).json()) as any;
    expect(json.choices[0].message.reasoning).toBeUndefined();
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { clearAuthCache } from "../src/auth";
import { handleChatCompletion } from "../src/gateway";
import { handleUsage } from "../src/usage";
import { okJson, setup } from "./helpers";

beforeEach(() => clearAuthCache());
const msgs = [{ role: "user", content: "hi" }];

describe("rate limits", () => {
  it("allows rpm requests per minute, then returns 429 with Retry-After", async () => {
    const { deps, chat } = await setup({ groq: () => okJson("hi") }, { rpm: 2 });
    expect((await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps)).status).toBe(200);
    const second = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(second.headers.get("x-ratelimit-remaining-requests")).toBe("0");
    const third = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect(((await third.json()) as any).error.code).toBe("rate_limit_exceeded");
  });
});

describe("budgets", () => {
  it("charges provider usage after each request and blocks once the ₹ budget is spent", async () => {
    // okJson reports 12 prompt + 5 completion tokens on groq.
    // Cost = (12 * 0.33 + 5 * 0.71) / 1e6 USD * 85 = ₹0.00063835 -> 638 micro-rupees.
    const { deps, chat, flush, limits, queue } = await setup({ groq: () => okJson("hi") }, { budget_inr: 0.001 });
    expect((await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps)).status).toBe(200);
    await flush();
    expect(queue.items[0]!.costInrMicro).toBe(638);
    expect(await limits.getSpend(queue.items[0]!.teamId)).toEqual({ inrMicro: 638, tokens: 17 });
    expect((await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps)).status).toBe(200); // 638 < 1000
    await flush();
    const blocked = await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps); // 1276 >= 1000
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as any).error.code).toBe("budget_exceeded");
  });

  it("a zero budget blocks the first request", async () => {
    const { deps, chat } = await setup({ groq: () => okJson("hi") }, { budget_inr: 0 });
    expect((await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps)).status).toBe(429);
  });

  it("reports month-to-date usage that matches the provider's token counts", async () => {
    const { deps, chat, flush, apiKey, store, limits } = await setup({ groq: () => okJson("hi") });
    for (let i = 0; i < 3; i++) await handleChatCompletion(chat({ model: "auto", messages: msgs }), deps);
    await flush();
    const res = await handleUsage(new Request("http://x/v1/usage", { headers: { authorization: `Bearer ${apiKey}` } }), store, limits);
    const u = (await res.json()) as any;
    expect(u.tokens).toBe(3 * 17);
    expect(u.spent_inr).toBeCloseTo(3 * 0.000638, 6);
  });
});

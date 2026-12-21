import { describe, expect, it } from "vitest";
import { buildProviders } from "../src/providers";
import { resolveRoute } from "../src/router";
import { DEFAULT_CACHE, type Team } from "../src/types";
import { ENV } from "./helpers";

const team: Team = { id: "t", name: "t", budgetInrMicro: null, budgetTokens: null, blockedTopics: [], defaultPolicy: "cheapest", cache: DEFAULT_CACHE, shadowProvider: null, ab: null };
const providers = buildProviders({ ...ENV, MOCK_PROVIDER_ENABLED: "true" });
const names = (model: string, t = team) => resolveRoute(model, t, providers).candidates.map((p) => p.name);

describe("router", () => {
  it("orders by each policy", () => {
    expect(names("cheapest")).toEqual(["groq", "cerebras", "gemini", "anthropic"]);
    expect(names("fastest")).toEqual(["groq", "cerebras", "gemini", "anthropic"]);
    expect(names("quality")).toEqual(["anthropic", "gemini", "cerebras", "groq"]);
  });
  it("sends unknown models, including auto, to the team's default policy", () => {
    expect(names("auto", { ...team, defaultPolicy: "quality" })).toEqual(["anthropic", "gemini", "cerebras", "groq"]);
    expect(names("gpt-4o", { ...team, defaultPolicy: "quality" })).toEqual(["anthropic", "gemini", "cerebras", "groq"]);
  });
  it("never picks the mock provider unless asked", () => {
    expect(names("auto")).not.toContain("mock");
    expect(names("mock")).toEqual(["mock"]);
  });
});

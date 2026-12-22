import { describe, expect, it } from "vitest";
import { handleChatCompletion } from "../src/gateway";
import { patchTeam } from "../src/store";
import { drainTraces, overview, recentTraces, spendByTeam } from "../src/traces";
import { okJson, setup, sse, testDb } from "./helpers";

const ask = (content: string, extra: object = {}) => ({ model: "auto", messages: [{ role: "user", content }], ...extra });

describe("guardrails in the gateway", () => {
  it("refuses blocked topics with 400 content_blocked and never calls a provider", async () => {
    const s = await setup({ groq: () => okJson("hi") }, { blocked_topics: ["crypto"] });
    const res = await handleChatCompletion(s.chat(ask("best cryptocurrency to buy?")), s.deps);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("content_blocked");
    expect(s.calls).toHaveLength(0);
    await s.flush();
    expect(s.queue.items[0]!.guardrails?.blockedTopic).toBe("crypto");
  });

  it("redacts PII before the provider sees it, and in the trace", async () => {
    const s = await setup({ groq: () => okJson("noted") });
    const res = await handleChatCompletion(s.chat(ask("my email is a.b@c.com and phone 9876543210")), s.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tomato-pii-redacted")).toBe("email=1,phone=1");
    expect(s.calls[0]!.body.messages[0].content).toBe("my email is [EMAIL] and phone [PHONE]");
    await s.flush();
    expect(s.queue.items[0]!.requestPreview).toBe("my email is [EMAIL] and phone [PHONE]");
  });

  const schemaReq = ask("give me a person", {
    response_format: { type: "json_schema", json_schema: { name: "p", schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
  });

  it("repairs an invalid JSON reply once", async () => {
    let n = 0;
    const s = await setup({ groq: () => okJson(n++ === 0 ? "Sure! Ravi" : '{"name":"Ravi"}') });
    const res = await handleChatCompletion(s.chat(schemaReq), s.deps);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).choices[0].message.content).toBe('{"name":"Ravi"}');
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.body.messages.at(-1).content).toMatch(/did not match/);
    await s.flush();
    expect(s.queue.items[0]!.guardrails?.schema).toBe("repaired");
    expect(s.queue.items[0]!.promptTokens).toBe(24); // both calls are billed
  });

  it("returns 502 schema_validation_failed when the repair is still wrong", async () => {
    const s = await setup({ groq: () => okJson("nope") });
    const res = await handleChatCompletion(s.chat(schemaReq), s.deps);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe("schema_validation_failed");
  });
});

describe("semantic cache", () => {
  it("serves an exact repeat from cache without calling the provider", async () => {
    const s = await setup({ groq: () => okJson("Paris") }, {}, { withDb: true });
    const q = ask("What is the capital of France?", { temperature: 0 });
    expect((await handleChatCompletion(s.chat(q), s.deps)).headers.get("x-tomato-cache")).toBe("miss");
    await s.flush();
    const res = await handleChatCompletion(s.chat(ask("what is the capital of france", { temperature: 0 })), s.deps);
    expect(res.headers.get("x-tomato-cache")).toBe("exact");
    expect(((await res.json()) as any).choices[0].message.content).toBe("Paris");
    expect(s.calls).toHaveLength(1);
    await s.flush();
    expect(s.queue.items[1]).toMatchObject({ cache: "exact", costInrMicro: 0, provider: "cache" });
  });

  it("serves a reworded question semantically", async () => {
    const s = await setup({ groq: () => okJson("Use the reset link on the login page.") }, {}, { withDb: true });
    await handleChatCompletion(s.chat(ask("How do I reset my account password?")), s.deps);
    await s.flush();
    const res = await handleChatCompletion(s.chat(ask("how can I reset my password for my account")), s.deps);
    expect(res.headers.get("x-tomato-cache")).toBe("semantic");
    expect(Number(res.headers.get("x-tomato-cache-similarity"))).toBeGreaterThan(0.9);
  });

  it("never mixes up different order numbers, negations or teams", async () => {
    const s = await setup({ groq: (b) => okJson(`answer to ${b.messages.at(-1).content}`) }, {}, { withDb: true });
    await handleChatCompletion(s.chat(ask("What is the status of order 1042?")), s.deps);
    await s.flush();
    const other = await handleChatCompletion(s.chat(ask("What is the status of order 1043?")), s.deps);
    expect(other.headers.get("x-tomato-cache")).toBe("miss");
    await handleChatCompletion(s.chat(ask("Is this product safe for kids?")), s.deps);
    await s.flush();
    const neg = await handleChatCompletion(s.chat(ask("Is this product not safe for kids?")), s.deps);
    expect(neg.headers.get("x-tomato-cache")).toBe("miss");

    // Another team asking the exact same thing gets its own answer.
    const t2 = await setup({ groq: () => okJson("team 2") }, {}, { withDb: true });
    const res = await handleChatCompletion(t2.chat(ask("What is the status of order 1042?")), t2.deps);
    expect(res.headers.get("x-tomato-cache")).toBe("miss");
  });

  it("skips streams, tools, high temperature and X-Tomato-Cache: off", async () => {
    const s = await setup({ groq: (b) => (b.stream ? sse([{ choices: [{ delta: { content: "x" } }] }]) : okJson("x")) }, {}, { withDb: true });
    for (const [body, headers] of [
      [ask("q", { stream: true }), {}],
      [ask("q", { tools: [{ type: "function", function: { name: "f" } }] }), {}],
      [ask("q", { temperature: 0.9 }), {}],
      [ask("q"), { "x-tomato-cache": "off" }],
    ] as const) {
      const res = await handleChatCompletion(s.chat(body, headers), s.deps);
      expect(res.headers.get("x-tomato-cache")).toBe("skip");
      await res.text();
    }
  });
});

describe("prompt registry", () => {
  it("renders the live version, and a promotion takes effect on the next request", async () => {
    const s = await setup({ groq: () => okJson("ok") }, {}, { withDb: true });
    const id = `p-${Date.now()}`;
    await s.deps.prompts!.create(id, "You help {{shop}} customers.");
    await s.deps.prompts!.addVersion(id, "v2 for {{shop}}.");
    const body = { model: "auto", prompt: { id, variables: { shop: "Tomato" } }, messages: [{ role: "user", content: "hi" }] };

    let res = await handleChatCompletion(s.chat(body, { "x-tomato-cache": "off" }), s.deps);
    expect(res.headers.get("x-tomato-prompt")).toBe(`${id}@v1`);
    expect(s.calls[0]!.body.messages[0]).toEqual({ role: "system", content: "You help Tomato customers." });

    await s.deps.prompts!.promote(id, 2);
    res = await handleChatCompletion(s.chat(body, { "x-tomato-cache": "off" }), s.deps);
    expect(res.headers.get("x-tomato-prompt")).toBe(`${id}@v2`);
    expect(s.calls[1]!.body.messages[0].content).toBe("v2 for Tomato.");

    const missing = await handleChatCompletion(s.chat({ ...body, prompt: { id } }), s.deps);
    expect(((await missing.json()) as any).error.code).toBe("prompt_variables_missing");
  });
});

describe("shadow traffic and A/B routing", () => {
  it("copies the request to the shadow provider after responding", async () => {
    const s = await setup({ groq: () => okJson("primary"), gemini: () => okJson("shadow") });
    patchTeam(s.store, s.teamId, { shadowProvider: "gemini" });
    const res = await handleChatCompletion(s.chat(ask("hello")), s.deps);
    expect(((await res.json()) as any).choices[0].message.content).toBe("primary");
    await s.flush();
    const shadow = s.queue.items.find((t) => t.shadow)!;
    expect(shadow).toMatchObject({ provider: "gemini", responsePreview: "shadow", status: 200 });
    expect(shadow.requestId.endsWith(":shadow")).toBe(true);
  });

  it("sends the B share of auto traffic to the A/B provider", async () => {
    const s = await setup({ groq: () => okJson("a"), cerebras: () => okJson("b") }, {}, { random: () => 0.05 });
    patchTeam(s.store, s.teamId, { ab: { provider: "cerebras", percent: 10 } });
    const res = await handleChatCompletion(s.chat(ask("hi")), s.deps);
    expect(res.headers.get("x-tomato-ab")).toBe("B");
    expect(res.headers.get("x-tomato-provider")).toBe("cerebras");
  });
});

describe("trace store", () => {
  it("drains queued traces into Postgres and computes the dashboard numbers", async () => {
    const s = await setup({ groq: () => okJson("hi") }, {}, { withDb: true });
    for (let i = 0; i < 3; i++) await handleChatCompletion(s.chat(ask(`question ${i}`)), s.deps);
    await s.flush();
    const db = testDb();
    expect(await drainTraces(s.queue, db)).toBe(3);
    expect(await drainTraces(s.queue, db)).toBe(0); // nothing left
    const rows = await recentTraces(db, { teamId: s.teamId });
    expect(rows).toHaveLength(3);
    const o = await overview(db, 24, s.teamId);
    expect(o).toMatchObject({ requests: 3, errors: 0 });
    expect(o.p95Ms).not.toBeNull();
    const byTeam = await spendByTeam(db);
    expect(byTeam.find((t) => t.teamId === s.teamId)?.requests).toBe(3);
  });

  it("releases the drain lock so the next drain runs at once, even after a failure", async () => {
    const s = await setup({ groq: () => okJson("hi") }, {}, { withDb: true });
    const queue = s.queue;
    await handleChatCompletion(s.chat(ask("first")), s.deps);
    await s.flush();
    expect(await drainTraces(queue, testDb())).toBe(1);
    expect(queue.locked).toBe(false);

    await handleChatCompletion(s.chat(ask("second")), s.deps);
    await s.flush();
    const broken = { query: async () => { throw new Error("db down"); } };
    await expect(drainTraces(queue, broken)).rejects.toThrow("db down");
    expect(queue.locked).toBe(false); // released in finally
    expect(await drainTraces(queue, testDb())).toBe(1); // the trace was not lost
  });

  it("skips draining while another instance holds the lock", async () => {
    const s = await setup({ groq: () => okJson("hi") }, {}, { withDb: true });
    const queue = s.queue;
    await handleChatCompletion(s.chat(ask("x")), s.deps);
    await s.flush();
    await queue.lock();
    expect(await drainTraces(queue, testDb())).toBe(0);
    await queue.unlock();
    expect(await drainTraces(queue, testDb())).toBe(1);
  });
});

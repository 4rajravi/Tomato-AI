import type { AnthropicLike } from "../src/anthropic";
import { CircuitBreaker, MemoryBreakerStore } from "../src/breaker";
import { MemoryLimits } from "../src/limits";
import { buildProviders, type FetchLike } from "../src/providers";
import { MemoryTraceQueue } from "../src/queue";
import { MemoryStore } from "../src/store";
import { handleEvalTeam } from "../src/hooks";
import type { GatewayDeps } from "../src/gateway";
import { hashEmbedder, memoryKv, SemanticCache } from "../src/cache";
import { pgliteDb, type Db } from "../src/db";
import { PromptRegistry } from "../src/prompts";

let sharedDb: Db | null = null;
/** One in-process Postgres per test file (PGlite takes ~1 s to start). */
export function testDb(): Db {
  return (sharedDb ??= pgliteDb());
}

export const ENV = { GROQ_API_KEY: "g", GEMINI_API_KEY: "m", CEREBRAS_API_KEY: "c", EVAL_HOOKS_ENABLED: "true" };

/** A fake fetch whose behaviour is chosen per provider host. */
export function fakeFetch(handlers: Record<string, (body: any) => Response | Promise<Response>>) {
  const calls: { host: string; body: any }[] = [];
  const f: FetchLike = async (url, init) => {
    const host = new URL(url).host;
    const body = JSON.parse(String(init?.body));
    calls.push({ host, body });
    const name = host.includes("groq") ? "groq" : host.includes("googleapis") ? "gemini" : "cerebras";
    const h = handlers[name];
    if (!h) return new Response("down", { status: 503 });
    return h(body);
  };
  return { f, calls };
}

export function okJson(content: string, extra: object = {}) {
  return Response.json({
    id: "x", object: "chat.completion", created: 1, model: "m",
    choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  });
}

export function sse(chunks: object[]) {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

export interface SetupOptions {
  anthropic?: AnthropicLike;
  maxRetries?: number;
  now?: () => number;
  /** Adds Postgres-backed parts: semantic cache and prompt registry. */
  withDb?: boolean;
  random?: () => number;
}

export async function setup(handlers: Parameters<typeof fakeFetch>[0], body: object = {}, opts: SetupOptions = {}) {
  const store = new MemoryStore();
  const queue = new MemoryTraceQueue();
  const limits = new MemoryLimits();
  const breaker = new CircuitBreaker(new MemoryBreakerStore(), opts.now);
  const { f, calls } = fakeFetch(handlers);
  const deferred: Promise<unknown>[] = [];
  const deps: GatewayDeps = {
    store, queue, limits, breaker, providers: buildProviders(ENV, f, opts.anthropic), usdToInr: 85, timeoutMs: 1000,
    maxRetries: opts.maxRetries ?? 1, backoffBaseMs: 1, sleep: async () => {},
    defer: (p) => void deferred.push(p),
    random: opts.random,
  };
  if (opts.withDb) {
    const db = testDb();
    deps.cache = new SemanticCache(db, memoryKv(), hashEmbedder);
    deps.prompts = new PromptRegistry(db, () => limits.bumpConfigVersion());
  }
  const res = await handleEvalTeam(new Request("http://x/api/eval/team", { method: "POST", body: JSON.stringify(body) }), store, ENV);
  const { api_key } = (await res.json()) as { api_key: string };
  const chat = (payload: object, headers: Record<string, string> = {}) =>
    new Request("http://x/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${api_key}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
    });
  const flush = () => Promise.all(deferred.splice(0));
  return { deps, queue, calls, chat, apiKey: api_key, flush, limits, breaker, store, teamId: ((await store.findKeyByHash((await import("../src/keys")).hashKey(api_key)))!.team.id) };
}

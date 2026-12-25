import { anthropicProvider, type AnthropicLike } from "./anthropic";

// The LLM providers behind the gateway.
//
// Groq, Gemini and Cerebras all expose OpenAI-compatible chat endpoints, so one
// adapter (`openAICompatible`) talks to all three; only the base URL, key and
// model differ. Model ids can be changed with env vars without a code change.
//
// Prices are list prices in US$ per 1M tokens, converted to rupees at
// USD_TO_INR. We charge them even on free tiers so budgets mean something.

export interface ProviderInfo {
  name: string; // the name the X-Tomato-Chaos header uses
  model: string; // provider's model id
  usdPer1mIn: number;
  usdPer1mOut: number;
  quality: number; // 1-10, our own rough ranking for the "quality" policy
  speedRank: number; // 1 = fastest; our own ranking, used by the "fastest" policy
}

export interface Provider extends ProviderInfo {
  /** False when the provider has no API key configured. */
  available: boolean;
  /**
   * Sends one chat request to the provider.
   * @param body - An OpenAI-shaped chat body (the model is filled in by the provider).
   * @param signal - Aborts the call, e.g. on timeout.
   * @returns The raw upstream response: JSON, or an SSE stream when body.stream is true.
   */
  chat(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

/**
 * Builds every provider the gateway knows: Groq, Gemini, Cerebras, Claude, plus the mock one when enabled.
 * @param env - Environment variables (API keys, model overrides, MOCK_PROVIDER_ENABLED).
 * @param fetchImpl - fetch to use; tests pass a fake.
 * @param anthropicClient - Claude SDK client; tests pass a fake.
 * @returns The providers. Those without a key have available = false.
 */
export function buildProviders(env: Env, fetchImpl: FetchLike = fetch, anthropicClient?: AnthropicLike): Provider[] {
  const list: Provider[] = [
    openAICompatible(
      {
        name: "groq",
        // llama-3.3-70b-versatile returned 404 for free accounts on 21 Dec 2026.
        model: env.GROQ_MODEL ?? "openai/gpt-oss-120b",
        usdPer1mIn: 0.33, // Groq price page, 21 Dec 2026
        usdPer1mOut: 0.71,
        quality: 7,
        speedRank: 1,
      },
      "https://api.groq.com/openai/v1",
      env.GROQ_API_KEY,
      fetchImpl,
    ),
    openAICompatible(
      {
        name: "gemini",
        model: env.GEMINI_MODEL ?? "gemini-3.8-flash",
        usdPer1mIn: 0.5, // guess: confirm against Google's price page
        usdPer1mOut: 3.0,
        quality: 9,
        speedRank: 3,
      },
      "https://generativelanguage.googleapis.com/v1beta/openai",
      env.GEMINI_API_KEY,
      fetchImpl,
    ),
    openAICompatible(
      {
        name: "cerebras",
        model: env.CEREBRAS_MODEL ?? "qwen-3.8-27b",
        usdPer1mIn: 0.6, // guess: confirm against Cerebras' price page
        usdPer1mOut: 1.2,
        quality: 8,
        speedRank: 2,
      },
      "https://api.cerebras.ai/v1",
      env.CEREBRAS_API_KEY,
      fetchImpl,
    ),
    // Claude: not OpenAI-compatible, so it has its own translating adapter.
    anthropicProvider(env.ANTHROPIC_MODEL ?? "claude-opus-5-5", env.ANTHROPIC_API_KEY, anthropicClient),
  ];
  if (env.MOCK_PROVIDER_ENABLED === "true") {
    list.push(mockProvider(Number(env.MOCK_DELAY_MS ?? 300)));
  }
  return list;
}

/**
 * One adapter for any OpenAI-compatible chat API (Groq, Gemini, Cerebras).
 * @param info - Name, model, prices and rankings.
 * @param baseUrl - The API's base URL, without /chat/completions.
 * @param apiKey - The API key; undefined marks the provider unavailable.
 * @param fetchImpl - fetch to use.
 * @returns The provider.
 */
function openAICompatible(
  info: ProviderInfo,
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: FetchLike,
): Provider {
  return {
    ...info,
    available: Boolean(apiKey),
    /**
     * POSTs the body to {baseUrl}/chat/completions with this provider's model and key.
     * @param body - OpenAI-shaped chat body.
     * @param signal - Abort signal.
     * @returns The upstream response.
     */
    chat(body, signal) {
      return fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ ...body, model: info.model }),
        signal,
      });
    },
  };
}

/**
 * A fake provider for the load test (G2) and local development: waits, then sends a canned reply, streamed or not.
 * Only used when a caller asks for model "mock"; "auto" never picks it.
 * @param delayMs - How long to wait before answering, standing in for model time.
 * @returns The provider.
 */
export function mockProvider(delayMs: number): Provider {
  return {
    name: "mock",
    model: "mock-1",
    usdPer1mIn: 0,
    usdPer1mOut: 0,
    quality: 1,
    speedRank: 0,
    available: true,
    /**
     * Returns the canned reply after the delay.
     * @param body - The chat body; only body.stream is read.
     * @returns A JSON completion, or an SSE stream ending with a usage chunk and [DONE].
     */
    async chat(body) {
      await new Promise((r) => setTimeout(r, delayMs));
      const words = "This is a canned reply from the Tomato mock provider.".split(" ");
      const usage = { prompt_tokens: 10, completion_tokens: words.length, total_tokens: 10 + words.length };
      const id = `chatcmpl-mock-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      if (!body.stream) {
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model: "mock-1",
          choices: [{ index: 0, message: { role: "assistant", content: words.join(" ") }, finish_reason: "stop" }],
          usage,
        });
      }
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        /**
         * Writes all chunks of the canned reply, then closes the stream.
         * @param c - The stream controller.
         */
        start(c) {
          /**
           * Writes one SSE data line.
           * @param o - The chunk to send as JSON.
           * @returns Nothing.
           */
          const send = (o: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
          words.forEach((w, i) =>
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model: "mock-1",
              choices: [{ index: 0, delta: i === 0 ? { role: "assistant", content: w } : { content: " " + w }, finish_reason: null }],
            }),
          );
          send({ id, object: "chat.completion.chunk", created, model: "mock-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          send({ id, object: "chat.completion.chunk", created, model: "mock-1", choices: [], usage });
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  };
}

/**
 * Cost of one call in millionths of a rupee, from the provider's list prices.
 * @param p - The provider (its US$ per 1M token prices).
 * @param promptTokens - Input tokens.
 * @param completionTokens - Output tokens.
 * @param usdToInr - Exchange rate.
 * @returns The cost as a whole number of micro-rupees.
 */
export function costInrMicro(p: ProviderInfo, promptTokens: number, completionTokens: number, usdToInr: number): number {
  const usd = (promptTokens * p.usdPer1mIn + completionTokens * p.usdPer1mOut) / 1_000_000;
  return Math.round(usd * usdToInr * 1_000_000);
}

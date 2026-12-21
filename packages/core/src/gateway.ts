import { authenticate } from "./auth";
import { errorResponse, GatewayError } from "./errors";
import { newId } from "./keys";
import { costInrMicro, type Provider } from "./providers";
import type { TraceQueue } from "./queue";
import { resolveRoute } from "./router";
import { readSseData, sseEvent } from "./sse";
import type { Store } from "./store";
import type { Attempt, ChatRequest, Trace, Usage } from "./types";

// POST /v1/chat/completions: the hot path.
//
//   1. authenticate the key              (auth.ts)
//   2. validate the body
//   3. resolve the route to providers    (router.ts)
//   4. try each provider in order, falling back on 429, 5xx, timeouts
//   5. return JSON, or pipe the SSE stream through while counting usage
//   6. AFTER the last byte: push the trace to the queue (inside `defer`)
//
// Coming next: retries with backoff, circuit breaker and the chaos header
// (day 2), budgets and rate limits (day 2), guardrails (day 3), cache (day 4).

export interface GatewayDeps {
  store: Store;
  queue: TraceQueue;
  providers: Provider[];
  usdToInr: number;
  timeoutMs: number;
  /** Runs work after the response is sent (Vercel's waitUntil). */
  defer: (p: Promise<unknown>) => void;
}

// Only standard OpenAI fields are forwarded. Providers reject fields they do
// not know, so anything else in the request is dropped here.
const FORWARDED_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p",
  "max_tokens", "max_completion_tokens", "stop", "seed", "response_format",
  "presence_penalty", "frequency_penalty", "n", "user",
] as const;

// Statuses that mean "this provider can't serve us right now, try another".
// 400/413/422 are the caller's fault, so they go straight back to the caller.
function shouldFallback(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 429 || status >= 500;
}

export async function handleChatCompletion(req: Request, deps: GatewayDeps): Promise<Response> {
  const t0 = performance.now();
  const requestId = newId("req");
  const baseHeaders: Record<string, string> = { "x-request-id": requestId };

  try {
    const { key, team } = await authenticate(req, deps.store);

    let body: ChatRequest;
    try {
      body = (await req.json()) as ChatRequest;
    } catch {
      throw new GatewayError(400, "Request body must be JSON.");
    }
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      throw new GatewayError(400, "'messages' must be a non-empty array.", "invalid_request_error", "invalid_messages");
    }

    const route = resolveRoute(String(body.model ?? "auto"), team, deps.providers);
    const stream = body.stream === true;
    const clientWantsUsage = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;

    const upstreamBody: Record<string, unknown> = { stream };
    for (const f of FORWARDED_FIELDS) if (body[f] !== undefined) upstreamBody[f] = body[f];
    // Always ask for usage on streams: budgets need real token counts.
    if (stream) upstreamBody.stream_options = { include_usage: true };

    const attempts: Attempt[] = [];
    let providerMs = 0;

    const trace = (fields: Partial<Trace>): Trace => ({
      requestId, teamId: team.id, keyId: key.id, route: route.route, policy: route.policy,
      provider: null, model: null, attempts, fallback: false, stream, cache: "miss",
      promptTokens: 0, completionTokens: 0, usageSource: "none", costInrMicro: 0,
      latencyMs: 0, providerMs, overheadMs: 0, ttftMs: null, status: 200,
      createdAt: new Date().toISOString(), ...fields,
    });
    const finish = (fields: Partial<Trace>) => {
      const latencyMs = Math.round(performance.now() - t0);
      const t = trace({ latencyMs, providerMs: Math.round(providerMs), overheadMs: Math.max(0, Math.round(latencyMs - providerMs)), ...fields });
      return deps.queue.push(t).catch((e) => console.error("trace push failed", e));
    };

    for (const [i, provider] of route.candidates.entries()) {
      if (!provider.available) {
        attempts.push({ provider: provider.name, model: provider.model, status: "skipped", error: "no API key configured", latencyMs: 0 });
        continue;
      }
      const aStart = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs);
      let res: Response;
      try {
        res = await provider.chat(upstreamBody, ctrl.signal);
      } catch (e) {
        clearTimeout(timer);
        const ms = performance.now() - aStart;
        providerMs += ms;
        attempts.push({ provider: provider.name, model: provider.model, status: "error", error: ctrl.signal.aborted ? "timeout" : String(e), latencyMs: Math.round(ms) });
        continue;
      }

      if (!res.ok) {
        clearTimeout(timer);
        const text = await res.text().catch(() => "");
        const ms = performance.now() - aStart;
        providerMs += ms;
        attempts.push({ provider: provider.name, model: provider.model, status: "error", httpStatus: res.status, error: text.slice(0, 300), latencyMs: Math.round(ms) });
        if (shouldFallback(res.status)) continue;
        // The caller sent something the provider rejects: pass the error back.
        deps.defer(finish({ status: res.status, error: text.slice(0, 300) }));
        return errorResponse(new GatewayError(res.status, `Provider ${provider.name} rejected the request: ${text.slice(0, 500)}`, "invalid_request_error", "provider_rejected"), baseHeaders);
      }

      const headers = {
        ...baseHeaders,
        "x-tomato-provider": provider.name,
        "x-tomato-model": provider.model,
        "x-tomato-policy": route.policy,
        "x-tomato-fallback": String(i > 0 && attempts.some((a) => a.status === "error")),
      };
      const fallback = headers["x-tomato-fallback"] === "true";

      if (!stream) {
        const json = (await res.json()) as { usage?: Usage };
        clearTimeout(timer);
        const ms = performance.now() - aStart;
        providerMs += ms;
        attempts.push({ provider: provider.name, model: provider.model, status: "ok", httpStatus: res.status, latencyMs: Math.round(ms) });
        const usage = json.usage ?? estimateUsage(body, json);
        deps.defer(finish({
          provider: provider.name, model: provider.model, fallback,
          promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
          usageSource: json.usage ? "provider" : "estimate",
          costInrMicro: costInrMicro(provider, usage.prompt_tokens, usage.completion_tokens, deps.usdToInr),
        }));
        return Response.json(json, { headers });
      }

      // Streaming: headers are in, so the timeout no longer applies.
      clearTimeout(timer);
      const out = pipeStream(res.body!, clientWantsUsage);
      let resolveDone!: () => void;
      deps.defer(new Promise<void>((r) => (resolveDone = r)));
      out.done.then(async (s) => {
        const ms = performance.now() - aStart;
        providerMs += ms;
        attempts.push({ provider: provider.name, model: provider.model, status: s.error ? "error" : "ok", httpStatus: res.status, error: s.error, latencyMs: Math.round(ms) });
        const usage = s.usage ?? { prompt_tokens: estimateTokens(JSON.stringify(body.messages)), completion_tokens: estimateTokens(s.text), total_tokens: 0 };
        await finish({
          provider: provider.name, model: provider.model, fallback,
          promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
          usageSource: s.usage ? "provider" : "estimate",
          costInrMicro: costInrMicro(provider, usage.prompt_tokens, usage.completion_tokens, deps.usdToInr),
          ttftMs: s.firstTokenAt === null ? null : Math.round(s.firstTokenAt - t0),
          error: s.error,
        });
        resolveDone();
      });
      return new Response(out.stream, {
        headers: { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
      });
    }

    // Every candidate failed.
    deps.defer(finish({ status: 502, error: "all providers failed" }));
    const summary = attempts.map((a) => `${a.provider}: ${a.status}${a.httpStatus ? ` ${a.httpStatus}` : ""}${a.error ? ` (${a.error.slice(0, 80)})` : ""}`).join("; ");
    return errorResponse(new GatewayError(502, `All providers failed. ${summary}`, "api_error", "all_providers_failed"), baseHeaders);
  } catch (e) {
    if (e instanceof GatewayError) return errorResponse(e, baseHeaders);
    console.error("gateway error", e);
    return errorResponse(new GatewayError(500, "Internal gateway error.", "api_error", "internal_error"), baseHeaders);
  }
}

interface StreamSummary {
  usage: Usage | null;
  text: string;
  firstTokenAt: number | null;
  error?: string;
}

/**
 * Re-emits the provider's SSE stream to the caller, chunk by chunk, while
 * collecting token usage and the time of the first token. If the caller did
 * not ask for usage, the extra usage-only chunk is dropped so strict OpenAI
 * clients see exactly what they expect.
 */
function pipeStream(upstream: ReadableStream<Uint8Array>, clientWantsUsage: boolean) {
  const enc = new TextEncoder();
  const summary: StreamSummary = { usage: null, text: "", firstTokenAt: null };
  let resolve!: (s: StreamSummary) => void;
  const done = new Promise<StreamSummary>((r) => (resolve = r));

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const data of readSseData(upstream)) {
          if (data === "[DONE]") break;
          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          const usage: Usage | undefined = chunk.usage ?? chunk.x_groq?.usage;
          if (usage) summary.usage = usage;
          const delta = chunk.choices?.[0]?.delta;
          if (delta && (delta.content || delta.tool_calls)) {
            summary.firstTokenAt ??= performance.now();
            if (typeof delta.content === "string") summary.text += delta.content;
            if (delta.tool_calls) summary.text += JSON.stringify(delta.tool_calls);
          }
          const usageOnly = !chunk.choices?.length && usage;
          if (usageOnly && !clientWantsUsage) continue;
          if (!clientWantsUsage) delete chunk.usage;
          delete chunk.x_groq;
          controller.enqueue(enc.encode(sseEvent(chunk)));
        }
        controller.enqueue(enc.encode(sseEvent("[DONE]")));
      } catch (e) {
        // The stream broke after it started. We can't switch provider now
        // (the caller already has partial output), so end with an error event.
        summary.error = String(e);
        try {
          controller.enqueue(enc.encode(sseEvent({ error: { message: "Upstream stream failed.", type: "api_error", code: "stream_interrupted" } })));
        } catch {
          // caller already disconnected
        }
      } finally {
        try {
          controller.close();
        } catch {
          // already closed or cancelled by the caller
        }
        resolve(summary);
      }
    },
  });
  return { stream, done };
}

// Rough fallback when a provider returns no usage: ~4 characters per token.
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function estimateUsage(req: ChatRequest, res: any): Usage {
  const prompt = estimateTokens(JSON.stringify(req.messages));
  const completion = estimateTokens(JSON.stringify(res?.choices?.[0]?.message ?? ""));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

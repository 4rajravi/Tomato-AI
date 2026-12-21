import { authenticate } from "./auth";
import type { CircuitBreaker } from "./breaker";
import { errorResponse, GatewayError } from "./errors";
import { newId } from "./keys";
import type { Limits } from "./limits";
import { costInrMicro, type Provider } from "./providers";
import type { TraceQueue } from "./queue";
import { resolveRoute } from "./router";
import { readSseData, sseEvent } from "./sse";
import type { Store } from "./store";
import type { Attempt, ChatRequest, Team, Trace, Usage } from "./types";

// POST /v1/chat/completions: the hot path.
//
//   1. authenticate the key                          (auth.ts)
//   2. rate limit + budget check, one Redis trip     (limits.ts)
//   3. validate the body
//   4. resolve the route to an ordered provider list (router.ts)
//   5. for each provider:
//        - skip it if X-Tomato-Chaos names it (counted as a failure)
//        - skip it if its circuit breaker is open   (breaker.ts)
//        - call it; retry 429/5xx/timeouts with jittered backoff
//        - still failing -> fall back to the next provider
//   6. return JSON, or pipe the SSE stream through while counting usage
//   7. AFTER the last byte (inside `defer`): add real usage to the budget,
//      update the breakers, push the trace to the queue.
//
// Coming next: guardrails (day 3), cache (day 4).

export interface GatewayDeps {
  store: Store;
  queue: TraceQueue;
  limits: Limits;
  breaker: CircuitBreaker;
  providers: Provider[];
  usdToInr: number;
  timeoutMs: number;
  maxRetries: number; // retries per provider before falling back
  backoffBaseMs: number;
  /** Runs work after the response is sent (Vercel's waitUntil). */
  defer: (p: Promise<unknown>) => void;
  sleep?: (ms: number) => Promise<void>;
}

// Only standard OpenAI fields are forwarded. Providers reject fields they do
// not know, so anything else in the request is dropped here.
const FORWARDED_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p",
  "max_tokens", "max_completion_tokens", "stop", "seed", "response_format",
  "presence_penalty", "frequency_penalty", "n", "user",
] as const;

type Outcome =
  | { kind: "ok"; res: Response; first?: IteratorResult<string>; it?: AsyncIterator<string> }
  | { kind: "retry"; status?: number; error: string; retryAfterMs?: number } // worth retrying
  | { kind: "next"; status: number; error: string } // provider unusable (401/403/404): no retry, fall back
  | { kind: "caller"; status: number; error: string }; // the caller's fault: return it

function classify(status: number): "retry" | "next" | "caller" {
  if (status === 408 || status === 429 || status >= 500) return "retry";
  if (status === 401 || status === 403 || status === 404) return "next";
  return "caller";
}

/** Parses `X-Tomato-Chaos: fail-provider=groq` (comma-separated names allowed). */
export function parseChaos(header: string | null): Set<string> {
  const out = new Set<string>();
  for (const part of (header ?? "").split(";")) {
    const [k, v] = part.split("=").map((s) => s?.trim());
    if (k?.toLowerCase() === "fail-provider" && v) v.split(",").forEach((n) => out.add(n.trim().toLowerCase()));
  }
  return out;
}

/** Exponential backoff with full jitter: random in [0, base * 2^attempt], capped at 2 s. */
export function backoffMs(attempt: number, baseMs: number, retryAfterMs?: number): number {
  const exp = Math.min(2000, baseMs * 2 ** attempt);
  return Math.max(retryAfterMs ?? 0, Math.round(Math.random() * exp));
}

function checkLimits(team: Team, rpm: number, check: { requestsThisMinute: number; resetSeconds: number; spend: { inrMicro: number; tokens: number } }) {
  const headers = {
    "x-ratelimit-limit-requests": String(rpm),
    "x-ratelimit-remaining-requests": String(Math.max(0, rpm - check.requestsThisMinute)),
    "x-ratelimit-reset-requests": `${check.resetSeconds}s`,
  };
  if (check.requestsThisMinute > rpm) {
    throw new GatewayError(429, `Rate limit reached: ${rpm} requests per minute for this key. Try again in ${check.resetSeconds}s.`, "rate_limit_error", "rate_limit_exceeded", { ...headers, "retry-after": String(check.resetSeconds) });
  }
  if (team.budgetInrMicro !== null && check.spend.inrMicro >= team.budgetInrMicro) {
    const spent = (check.spend.inrMicro / 1e6).toFixed(4);
    const budget = (team.budgetInrMicro / 1e6).toFixed(4);
    throw new GatewayError(429, `Monthly budget exhausted: spent ₹${spent} of ₹${budget}.`, "insufficient_quota", "budget_exceeded", headers);
  }
  if (team.budgetTokens !== null && check.spend.tokens >= team.budgetTokens) {
    throw new GatewayError(429, `Monthly token budget exhausted: used ${check.spend.tokens} of ${team.budgetTokens} tokens.`, "insufficient_quota", "token_budget_exceeded", headers);
  }
  return headers;
}

export async function handleChatCompletion(req: Request, deps: GatewayDeps): Promise<Response> {
  const t0 = performance.now();
  const requestId = newId("req");
  let baseHeaders: Record<string, string> = { "x-request-id": requestId };
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  try {
    const { key, team } = await authenticate(req, deps.store);
    const limitHeaders = checkLimits(team, key.rpm, await deps.limits.check(key.id, team.id));
    baseHeaders = { ...baseHeaders, ...limitHeaders };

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
    const chaos = parseChaos(req.headers.get("x-tomato-chaos"));
    const stream = body.stream === true;
    const clientWantsUsage = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;

    const upstreamBody: Record<string, unknown> = { stream };
    for (const f of FORWARDED_FIELDS) if (body[f] !== undefined) upstreamBody[f] = body[f];
    // Always ask for usage on streams: budgets need real token counts.
    if (stream) upstreamBody.stream_options = { include_usage: true };

    const attempts: Attempt[] = [];
    const breakerEvents: { provider: string; ok: boolean; probe: boolean }[] = [];
    let providerMs = 0;

    /** Everything that happens after the response: breakers, budget, trace. */
    const finish = async (fields: Partial<Trace>) => {
      const latencyMs = Math.round(performance.now() - t0);
      const t: Trace = {
        requestId, teamId: team.id, keyId: key.id, route: route.route, policy: route.policy,
        provider: null, model: null, attempts, fallback: false, stream, cache: "miss",
        promptTokens: 0, completionTokens: 0, usageSource: "none", costInrMicro: 0,
        latencyMs, providerMs: Math.round(providerMs), overheadMs: Math.max(0, Math.round(latencyMs - providerMs)),
        ttftMs: null, status: 200, createdAt: new Date().toISOString(), ...fields,
      };
      const results = await Promise.allSettled([
        ...breakerEvents.map((b) => deps.breaker.record(b.provider, b.ok, b.probe)),
        t.costInrMicro || t.promptTokens ? deps.limits.addSpend(team.id, t.costInrMicro, t.promptTokens + t.completionTokens) : Promise.resolve(),
        deps.queue.push(t),
      ]);
      for (const r of results) if (r.status === "rejected") console.error("after-response work failed", r.reason);
    };

    /** One call to one provider, with a timeout. For streams, waits for the first chunk. */
    const callOnce = async (provider: Provider): Promise<Outcome> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs);
      try {
        const res = await provider.chat(upstreamBody, ctrl.signal);
        if (!res.ok) {
          const text = (await res.text().catch(() => "")).slice(0, 300);
          const ra = Number(res.headers.get("retry-after"));
          const kind = classify(res.status);
          if (kind === "retry") return { kind, status: res.status, error: text, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined };
          return { kind, status: res.status, error: text };
        }
        if (!stream) {
          // Read the body inside the timeout too.
          const json = await res.json();
          return { kind: "ok", res: Response.json(json, { status: res.status }) };
        }
        // A stream that dies before its first chunk is a failed attempt, so we
        // can still fall back. After the first chunk, we are committed.
        const it = readSseData(res.body!)[Symbol.asyncIterator]();
        const first = await it.next();
        return { kind: "ok", res, first, it };
      } catch (e) {
        return { kind: "retry", error: ctrl.signal.aborted ? "timeout" : String(e) };
      } finally {
        clearTimeout(timer);
      }
    };

    for (const [i, provider] of route.candidates.entries()) {
      if (!provider.available) {
        attempts.push({ provider: provider.name, model: provider.model, status: "skipped", error: "no API key configured", latencyMs: 0 });
        continue;
      }
      if (chaos.has(provider.name)) {
        // Chaos: treat the provider as failing, exactly like a real 503.
        attempts.push({ provider: provider.name, model: provider.model, status: "error", httpStatus: 503, error: "chaos: fail-provider", latencyMs: 0 });
        breakerEvents.push({ provider: provider.name, ok: false, probe: false });
        continue;
      }
      const gate = await deps.breaker.check(provider.name);
      if (gate === "open") {
        attempts.push({ provider: provider.name, model: provider.model, status: "skipped", error: "circuit open", latencyMs: 0 });
        continue;
      }
      const probe = gate === "probe";
      let retryAfterMs: number | undefined;

      for (let attempt = 0; attempt <= (probe ? 0 : deps.maxRetries); attempt++) {
        if (attempt > 0) {
          const wait = backoffMs(attempt - 1, deps.backoffBaseMs, retryAfterMs);
          if (wait > 2000) break; // provider asked us to wait too long: fall back instead
          await sleep(wait);
        }
        const aStart = performance.now();
        const out = await callOnce(provider);
        const ms = performance.now() - aStart;

        if (out.kind !== "ok") {
          providerMs += ms;
          attempts.push({ provider: provider.name, model: provider.model, status: "error", httpStatus: out.status, error: out.error, latencyMs: Math.round(ms) });
          if (out.kind === "caller") {
            // The caller sent something the provider rejects: pass it back, no fallback.
            deps.defer(finish({ status: out.status, error: out.error }));
            return errorResponse(new GatewayError(out.status, `Provider ${provider.name} rejected the request: ${out.error}`, "invalid_request_error", "provider_rejected"), baseHeaders);
          }
          breakerEvents.push({ provider: provider.name, ok: false, probe });
          if (out.kind === "next") break;
          retryAfterMs = out.retryAfterMs;
          continue;
        }

        // Success.
        breakerEvents.push({ provider: provider.name, ok: true, probe });
        const fallback = i > 0 && attempts.some((a) => a.status === "error" || a.error === "circuit open");
        const headers = {
          ...baseHeaders,
          "x-tomato-provider": provider.name,
          "x-tomato-model": provider.model,
          "x-tomato-policy": route.policy,
          "x-tomato-fallback": String(fallback),
          "x-tomato-attempts": String(attempts.length + 1),
        };

        if (!stream) {
          providerMs += ms;
          attempts.push({ provider: provider.name, model: provider.model, status: "ok", httpStatus: 200, latencyMs: Math.round(ms) });
          const json = (await out.res.json()) as { usage?: Usage; choices?: any[] };
          for (const c of json.choices ?? []) delete c?.message?.reasoning; // non-standard field some models add
          const usage = json.usage ?? estimateUsage(body, json);
          deps.defer(finish({
            provider: provider.name, model: provider.model, fallback,
            promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
            usageSource: json.usage ? "provider" : "estimate",
            costInrMicro: costInrMicro(provider, usage.prompt_tokens, usage.completion_tokens, deps.usdToInr),
          }));
          return Response.json(json, { headers });
        }

        const piped = pipeStream(out.first!, out.it!, clientWantsUsage);
        let resolveDone!: () => void;
        deps.defer(new Promise<void>((r) => (resolveDone = r)));
        piped.done.then(async (s) => {
          providerMs += performance.now() - aStart;
          attempts.push({ provider: provider.name, model: provider.model, status: s.error ? "error" : "ok", httpStatus: 200, error: s.error, latencyMs: Math.round(performance.now() - aStart) });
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
        return new Response(piped.stream, {
          headers: { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
        });
      }
    }

    // Every candidate failed or was skipped.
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
function pipeStream(first: IteratorResult<string>, it: AsyncIterator<string>, clientWantsUsage: boolean) {
  const enc = new TextEncoder();
  const summary: StreamSummary = { usage: null, text: "", firstTokenAt: null };
  let resolve!: (s: StreamSummary) => void;
  const done = new Promise<StreamSummary>((r) => (resolve = r));

  const handle = (data: string): string | null => {
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      return null;
    }
    const usage: Usage | undefined = chunk.usage ?? chunk.x_groq?.usage;
    if (usage) summary.usage = usage;
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta && (delta.content || delta.tool_calls)) {
      summary.firstTokenAt ??= performance.now();
      if (typeof delta.content === "string") summary.text += delta.content;
      if (delta.tool_calls) summary.text += JSON.stringify(delta.tool_calls);
    }
    if (!chunk.choices?.length && usage && !clientWantsUsage) return null; // usage-only chunk
    if (!clientWantsUsage) delete chunk.usage;
    delete chunk.x_groq;
    if (delta && "reasoning" in delta) {
      delete delta.reasoning; // non-standard field some models stream
      if (Object.keys(delta).length === 0 && !choice.finish_reason) return null;
    }
    return sseEvent(chunk);
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        let r = first;
        while (!r.done && r.value !== "[DONE]") {
          const out = handle(r.value);
          if (out) controller.enqueue(enc.encode(out));
          r = await it.next();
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

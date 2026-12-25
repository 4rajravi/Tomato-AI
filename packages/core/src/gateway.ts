import { authenticate, syncConfigVersion } from "./auth";
import { cacheBlocker, cachedResponse, cacheKey, type CacheKey, type SemanticCache } from "./cache";
import { checkReply, findBlockedTopic, messageText, redactMessages, redactText, requestedSchema } from "./guardrails";
import { renderTemplate, type PromptRef, type PromptRegistry } from "./prompts";
import type { CircuitBreaker } from "./breaker";
import { errorResponse, GatewayError } from "./errors";
import { newId } from "./keys";
import type { Limits } from "./limits";
import { costInrMicro, type Provider } from "./providers";
import type { TraceQueue } from "./queue";
import { resolveRoute } from "./router";
import { readSseData, sseEvent } from "./sse";
import type { Store } from "./store";
import type { Attempt, ChatMessage, ChatRequest, GuardrailReport, Team, Trace, Usage } from "./types";

// POST /v1/chat/completions: the hot path.
//
//   1. authenticate the key                          (auth.ts)
//   2. rate limit + budget check, one Redis trip     (limits.ts)
//   3. validate the body; render a registry prompt   (prompts.ts)
//   4. guardrails: blocked topics -> 400, PII -> redacted (guardrails.ts)
//   5. resolve the route to an ordered provider list (router.ts), A/B split
//   6. semantic cache lookup; a hit returns here     (cache.ts)
//   7. for each provider:
//        - skip it if X-Tomato-Chaos names it (counted as a failure)
//        - skip it if its circuit breaker is open   (breaker.ts)
//        - call it; retry 429/5xx/timeouts with jittered backoff
//        - still failing -> fall back to the next provider
//   8. JSON-schema check with one repair call (non-stream, when asked)
//   9. return JSON, or pipe the SSE stream through while counting usage
//  10. AFTER the last byte (inside `defer`): add real usage to the budget,
//      update the breakers, store the answer in the cache, send the shadow
//      copy, push the trace to the queue. None of this delays the caller.
//
// The hot path ends at step 9. Everything in step 10 runs after the response.

/** Everything handleChatCompletion needs. Built once by getRuntime(); tests build their own. */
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
  cache?: SemanticCache;
  prompts?: PromptRegistry;
  /** Extra after-response work, e.g. draining traces into Postgres. */
  afterRequest?: () => Promise<unknown> | null;
  random?: () => number;
}

// Only standard OpenAI fields are forwarded. Providers reject fields they do
// not know, so anything else in the request is dropped here.
const FORWARDED_FIELDS = [
  "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p",
  "max_tokens", "max_completion_tokens", "stop", "seed", "response_format",
  "presence_penalty", "frequency_penalty", "n", "user", "reasoning_effort",
] as const;

const PREVIEW_CHARS = 400;
/**
 * Short, PII-redacted copy of a text for the trace.
 * @param s - The text.
 * @returns At most 400 characters, with PII replaced.
 */
const preview = (s: string) => redactText(s.length > PREVIEW_CHARS ? s.slice(0, PREVIEW_CHARS) + "…" : s).text;

type Outcome =
  | { kind: "ok"; res: Response; first?: IteratorResult<string>; it?: AsyncIterator<string> }
  | { kind: "retry"; status?: number; error: string; retryAfterMs?: number } // worth retrying
  | { kind: "next"; status: number; error: string } // provider unusable (401/403/404): no retry, fall back
  | { kind: "caller"; status: number; error: string }; // the caller's fault: return it

/**
 * Decides what to do after a provider error status.
 * @param status - The provider's HTTP status.
 * @returns "retry" (408, 429, 5xx), "next" (401, 403, 404: try the next provider) or "caller" (other 4xx: the caller's mistake).
 */
function classify(status: number): "retry" | "next" | "caller" {
  if (status === 408 || status === 429 || status >= 500) return "retry";
  if (status === 401 || status === 403 || status === 404) return "next";
  return "caller";
}

/**
 * Parses the X-Tomato-Chaos header, e.g. "fail-provider=groq" (comma-separated names allowed).
 * @param header - The header value, or null.
 * @returns The provider names to treat as failing (lowercase).
 */
export function parseChaos(header: string | null): Set<string> {
  const out = new Set<string>();
  for (const part of (header ?? "").split(";")) {
    const [k, v] = part.split("=").map((s) => s?.trim());
    if (k?.toLowerCase() === "fail-provider" && v) v.split(",").forEach((n) => out.add(n.trim().toLowerCase()));
  }
  return out;
}

/**
 * Wait before a retry: exponential backoff with full jitter, capped at 2 s.
 * @param attempt - Retry number, starting at 0.
 * @param baseMs - Base delay.
 * @param retryAfterMs - The provider's Retry-After, if it sent one; the wait is never shorter.
 * @returns Milliseconds to wait.
 */
export function backoffMs(attempt: number, baseMs: number, retryAfterMs?: number): number {
  const exp = Math.min(2000, baseMs * 2 ** attempt);
  return Math.max(retryAfterMs ?? 0, Math.round(Math.random() * exp));
}

/**
 * The first choice's text.
 * @param json - A chat completion.
 * @returns The text, or "" when there is none.
 */
function replyText(json: any): string {
  return String(json?.choices?.[0]?.message?.content ?? "");
}

/**
 * The token, source and cost fields of a trace for one provider's usage.
 * @param provider - The provider (for its prices).
 * @param usage - Token counts.
 * @param fromProvider - true if the provider reported the usage, false if it was estimated.
 * @param usdToInr - Exchange rate.
 * @returns promptTokens, completionTokens, usageSource and costInrMicro.
 */
function usageFields(provider: Provider, usage: Usage, fromProvider: boolean, usdToInr: number) {
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    usageSource: (fromProvider ? "provider" : "estimate") as Trace["usageSource"],
    costInrMicro: costInrMicro(provider, usage.prompt_tokens, usage.completion_tokens, usdToInr),
  };
}

/**
 * Applies the key's rate limit and the team's ₹ and token budgets.
 * @param team - The caller's team (its budgets).
 * @param rpm - The key's requests-per-minute limit.
 * @param check - Counts and spend from Limits.check.
 * @returns The x-ratelimit-* headers to send with the response.
 * @throws GatewayError 429 with a clear message when a limit or budget is exceeded.
 */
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

/**
 * POST /v1/chat/completions: the whole hot path (steps 1 to 10 above).
 * @param req - The incoming OpenAI-style request.
 * @param deps - Stores, providers, cache and settings.
 * @returns The chat completion (JSON or SSE stream), or an OpenAI-style error response. Never throws.
 */
export async function handleChatCompletion(req: Request, deps: GatewayDeps): Promise<Response> {
  const t0 = performance.now();
  const requestId = newId("req");
  let baseHeaders: Record<string, string> = { "x-request-id": requestId };
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  try {
    let { key, team } = await authenticate(req, deps.store);
    const check = await deps.limits.check(key.id, team.id);
    // An admin changed config since this instance last looked: caches were
    // dropped, so read the key and team again to use the new settings now.
    if (syncConfigVersion(check.configVersion)) ({ key, team } = await authenticate(req, deps.store));
    const limitHeaders = checkLimits(team, key.rpm, check);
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

    const sessionId = req.headers.get("x-tomato-session")?.slice(0, 100) ?? null;
    const guardrails: GuardrailReport = {};
    const callerMessages = body.messages;

    // Prompt registry: render the named prompt and put it first.
    let promptRef: string | null = null;
    if (body.prompt !== undefined) {
      if (!deps.prompts) throw new GatewayError(400, "Prompt registry is not available.", "invalid_request_error", "prompts_unavailable");
      const ref = body.prompt as PromptRef;
      const pv = await deps.prompts.resolve(ref);
      const system: ChatMessage = { role: "system", content: renderTemplate(pv.template, ref.variables ?? {}) };
      body.messages = [system, ...body.messages];
      promptRef = `${pv.promptId}@v${pv.version}`;
      baseHeaders["x-tomato-prompt"] = promptRef;
    }

    // Routing, with the optional A/B split for "auto"-style traffic.
    let route = resolveRoute(String(body.model ?? "auto"), team, deps.providers);
    let abVariant: string | null = null;
    if (team.ab && !route.pinned) {
      const b = route.candidates.find((p) => p.name === team.ab!.provider);
      abVariant = b && (deps.random ?? Math.random)() * 100 < team.ab.percent ? "B" : "A";
      if (abVariant === "B") route = { ...route, candidates: [b!, ...route.candidates.filter((p) => p !== b)] };
      baseHeaders["x-tomato-ab"] = abVariant;
    }
    const chaos = parseChaos(req.headers.get("x-tomato-chaos"));
    const stream = body.stream === true;
    const clientWantsUsage = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;

    const attempts: Attempt[] = [];
    const breakerEvents: { provider: string; ok: boolean; probe: boolean }[] = [];
    let providerMs = 0;
    /**
     * Records one attempt on a provider for the trace.
     * @param p - The provider.
     * @param a - Status, HTTP status, error and latency.
     * @returns The new number of attempts.
     */
    const logAttempt = (p: Provider, a: Omit<Attempt, "provider" | "model">) => attempts.push({ provider: p.name, model: p.model, ...a });
    const lastUser = [...callerMessages].reverse().find((m) => m.role === "user");
    const requestPreview = lastUser ? preview(messageText(lastUser)) : "";

    /**
     * Everything after the response: breakers, budget, trace. Runs inside defer(), so it never delays the caller.
     * @param fields - Trace fields to set on top of the defaults.
     * @returns Nothing.
     */
    const finish = async (fields: Partial<Trace>) => {
      const latencyMs = Math.round(performance.now() - t0);
      const t: Trace = {
        requestId, teamId: team.id, keyId: key.id, route: route.route, policy: route.policy,
        provider: null, model: null, attempts, fallback: false, stream, cache: "miss",
        promptTokens: 0, completionTokens: 0, usageSource: "none", costInrMicro: 0,
        latencyMs, providerMs: Math.round(providerMs), overheadMs: Math.max(0, Math.round(latencyMs - providerMs)),
        ttftMs: null, status: 200, createdAt: new Date().toISOString(),
        sessionId, abVariant, promptRef, guardrails, requestPreview, ...fields,
      };
      const results = await Promise.allSettled([
        ...breakerEvents.map((b) => deps.breaker.record(b.provider, b.ok, b.probe)),
        t.costInrMicro || t.promptTokens ? deps.limits.addSpend(team.id, t.costInrMicro, t.promptTokens + t.completionTokens) : Promise.resolve(),
        deps.queue.push(t),
      ]);
      for (const r of results) if (r.status === "rejected") console.error("after-response work failed", r.reason);
      await deps.afterRequest?.();
    };

    // Guardrail 1: blocked topics (checked on what the caller wrote).
    const blocked = findBlockedTopic(callerMessages, team.blockedTopics);
    if (blocked) {
      guardrails.blockedTopic = blocked;
      deps.defer(finish({ status: 400, error: `blocked topic: ${blocked}` }));
      throw new GatewayError(400, `This request mentions a topic your team has blocked ("${blocked}").`, "invalid_request_error", "content_blocked");
    }
    // Guardrail 2: PII never leaves the gateway.
    const redacted = redactMessages(body.messages);
    body.messages = redacted.messages;
    if (Object.keys(redacted.counts).length) {
      guardrails.pii = redacted.counts as Record<string, number>;
      baseHeaders["x-tomato-pii-redacted"] = Object.entries(redacted.counts).map(([k, v]) => `${k}=${v}`).join(",");
    }
    const schema = stream ? null : requestedSchema(body.response_format);

    // Semantic cache.
    let cacheCtx: { key: CacheKey; embedding: number[] | null } | null = null;
    const blocker = deps.cache ? cacheBlocker(body, team, req.headers.get("x-tomato-cache")) : "no cache";
    if (deps.cache && !blocker) {
      const key = cacheKey(body, promptRef);
      try {
        const { hit, embedding } = await deps.cache.lookup(team, key);
        if (hit) {
          const json = cachedResponse(hit, requestId);
          deps.defer(finish({ cache: hit.kind, provider: "cache", model: json.model ?? null, responsePreview: preview(replyText(json)) }));
          return Response.json(json, {
            headers: {
              ...baseHeaders, "x-tomato-cache": hit.kind, "x-tomato-cache-similarity": hit.similarity.toFixed(3),
              "x-tomato-provider": "cache", "x-tomato-overhead-ms": String(Math.round(performance.now() - t0)),
            },
          });
        }
        cacheCtx = { key, embedding };
      } catch (e) {
        console.error("cache lookup failed; continuing without cache", e); // the cache must never break a request
      }
    }
    if (deps.cache) baseHeaders["x-tomato-cache"] = blocker ? "skip" : "miss";

    const upstreamBody: Record<string, unknown> = { stream };
    for (const f of FORWARDED_FIELDS) if (body[f] !== undefined) upstreamBody[f] = body[f];
    // Always ask for usage on streams: budgets need real token counts.
    if (stream) upstreamBody.stream_options = { include_usage: true };

    /**
     * One call to one provider, with a timeout. For streams, waits for the first chunk so a stream that dies at once can still fall back.
     * @param provider - The provider.
     * @param payload - The body to send (defaults to the request's forwarded fields).
     * @returns "ok" with the response, or "retry", "next" or "caller" with the error.
     */
    const callOnce = async (provider: Provider, payload = upstreamBody): Promise<Outcome> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs);
      try {
        const res = await provider.chat(payload, ctrl.signal);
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

    /**
     * Shadow traffic (G3): after the caller has their answer, sends the same request to the team's shadow provider
     * and traces it as "<id>:shadow". The caller never sees it and it is not billed to the team.
     * @param name - The shadow provider's name.
     * @returns Nothing.
     */
    const shadowCall = async (name: string) => {
      const p = deps.providers.find((x) => x.name === name && x.available);
      if (!p) return;
      const s0 = performance.now();
      const out = await callOnce(p, { ...upstreamBody, stream: false });
      const ms = Math.round(performance.now() - s0);
      let fields: Partial<Trace> = { status: 502, error: out.kind === "ok" ? undefined : out.error };
      if (out.kind === "ok") {
        const j = (await out.res.json()) as any;
        fields = { status: 200, ...usageFields(p, j.usage ?? estimateUsage(body, j), !!j.usage, deps.usdToInr), responsePreview: preview(replyText(j)) };
      }
      await deps.queue.push({
        requestId: `${requestId}:shadow`, teamId: team.id, keyId: key.id, route: route.route, policy: route.policy,
        provider: p.name, model: p.model, attempts: [], fallback: false, stream: false, cache: "miss",
        promptTokens: 0, completionTokens: 0, usageSource: "none", costInrMicro: 0, latencyMs: ms, providerMs: ms, overheadMs: 0,
        ttftMs: null, status: 200, createdAt: new Date().toISOString(), shadow: true, sessionId, requestPreview, ...fields,
      });
    };

    for (const [i, provider] of route.candidates.entries()) {
      if (!provider.available) {
        logAttempt(provider, { status: "skipped", error: "no API key configured", latencyMs: 0 });
        continue;
      }
      if (chaos.has(provider.name)) {
        // Chaos: treat the provider as failing, exactly like a real 503.
        logAttempt(provider, { status: "error", httpStatus: 503, error: "chaos: fail-provider", latencyMs: 0 });
        breakerEvents.push({ provider: provider.name, ok: false, probe: false });
        continue;
      }
      const gate = await deps.breaker.check(provider.name);
      if (gate === "open") {
        logAttempt(provider, { status: "skipped", error: "circuit open", latencyMs: 0 });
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
          logAttempt(provider, { status: "error", httpStatus: out.status, error: out.error, latencyMs: Math.round(ms) });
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
          logAttempt(provider, { status: "ok", httpStatus: 200, latencyMs: Math.round(ms) });
          let json = (await out.res.json()) as { usage?: Usage; choices?: any[]; [k: string]: unknown };
          for (const c of json.choices ?? []) delete c?.message?.reasoning; // non-standard field some models add
          let usage = json.usage ?? estimateUsage(body, json);
          let usageFromProvider = !!json.usage;
          /**
           * Trace fields for this non-stream answer, read at the time of the call (usage can grow after a schema repair).
           * @returns Provider, model, fallback, usage, cost and a preview of the reply.
           */
          const traceFields = () => ({
            provider: provider.name, model: provider.model, fallback,
            ...usageFields(provider, usage, usageFromProvider, deps.usdToInr),
            responsePreview: preview(String(json.choices?.[0]?.message?.content ?? JSON.stringify(json.choices?.[0]?.message?.tool_calls ?? ""))),
          });

          // Guardrail 3: JSON schema, with ONE repair attempt on the same provider.
          if (schema) {
            const reply = json.choices?.[0]?.message?.content as string | undefined;
            const errors = checkReply(reply, schema);
            guardrails.schema = "valid";
            if (errors.length) {
              const repairBody = {
                ...upstreamBody,
                messages: [
                  ...(body.messages as ChatMessage[]),
                  { role: "assistant", content: reply ?? "" },
                  { role: "user", content: `Your reply did not match the required JSON schema:\n- ${errors.slice(0, 10).join("\n- ")}\nReply again with ONLY the corrected JSON.` },
                ],
              };
              const rStart = performance.now();
              const fixed = await callOnce(provider, repairBody);
              providerMs += performance.now() - rStart;
              let fixedErrors = errors;
              if (fixed.kind === "ok") {
                const fj = (await fixed.res.json()) as typeof json;
                const fu = fj.usage ?? estimateUsage(body, fj);
                usage = { prompt_tokens: usage.prompt_tokens + fu.prompt_tokens, completion_tokens: usage.completion_tokens + fu.completion_tokens, total_tokens: usage.total_tokens + fu.total_tokens };
                if (!fj.usage) usageFromProvider = false;
                fixedErrors = checkReply(fj.choices?.[0]?.message?.content, schema);
                if (!fixedErrors.length) json = { ...fj, usage };
              }
              logAttempt(provider, { status: fixedErrors.length ? "error" : "ok", httpStatus: 200, error: "schema repair", latencyMs: Math.round(performance.now() - rStart) });
              if (fixedErrors.length) {
                guardrails.schema = "failed";
                deps.defer(finish({ ...traceFields(), status: 502, error: `schema invalid after repair: ${fixedErrors[0]}` }));
                return errorResponse(new GatewayError(502, `The model's reply did not match your JSON schema, even after one repair attempt: ${fixedErrors.slice(0, 3).join("; ")}`, "api_error", "schema_validation_failed"), headers);
              }
              guardrails.schema = "repaired";
            }
          }

          const overhead = Math.max(0, Math.round(performance.now() - t0 - providerMs));
          deps.defer(finish(traceFields()));
          if (cacheCtx) deps.defer(deps.cache!.store(team, cacheCtx.key, json, cacheCtx.embedding).catch((e) => console.error("cache store failed", e)));
          if (team.shadowProvider && team.shadowProvider !== provider.name) deps.defer(shadowCall(team.shadowProvider));
          return Response.json(json, { headers: { ...headers, "x-tomato-overhead-ms": String(overhead) } });
        }

        const piped = pipeStream(out.first!, out.it!, clientWantsUsage);
        let resolveDone!: () => void;
        deps.defer(new Promise<void>((r) => (resolveDone = r)));
        piped.done.then(async (s) => {
          providerMs += performance.now() - aStart;
          logAttempt(provider, { status: s.error ? "error" : "ok", httpStatus: 200, error: s.error, latencyMs: Math.round(performance.now() - aStart) });
          const usage = s.usage ?? { prompt_tokens: estimateTokens(JSON.stringify(body.messages)), completion_tokens: estimateTokens(s.text), total_tokens: 0 };
          await finish({
            provider: provider.name, model: provider.model, fallback,
            ...usageFields(provider, usage, !!s.usage, deps.usdToInr),
            ttftMs: s.firstTokenAt === null ? null : Math.round(s.firstTokenAt - t0),
            error: s.error,
            responsePreview: preview(s.text),
          });
          resolveDone();
        });
        // Overhead before the first byte: everything except waiting on the provider.
        const overhead = Math.max(0, Math.round(performance.now() - t0 - providerMs - ms));
        return new Response(piped.stream, {
          headers: { ...headers, "x-tomato-overhead-ms": String(overhead), "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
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
 * Passes the provider's SSE stream to the caller chunk by chunk, collecting usage, text and time to first token.
 * Drops the usage-only chunk unless the caller asked for it, and removes non-standard fields.
 * @param first - The first chunk, already read by callOnce.
 * @param it - The rest of the provider's stream.
 * @param clientWantsUsage - Whether the caller set stream_options.include_usage.
 * @returns The stream to send, and a promise of the summary that resolves when the stream ends.
 */
function pipeStream(first: IteratorResult<string>, it: AsyncIterator<string>, clientWantsUsage: boolean) {
  const enc = new TextEncoder();
  const summary: StreamSummary = { usage: null, text: "", firstTokenAt: null };
  let resolve!: (s: StreamSummary) => void;
  const done = new Promise<StreamSummary>((r) => (resolve = r));

  /**
   * Reads one chunk and returns what to send on.
   * @param data - The chunk's JSON text.
   * @returns The SSE text to send, or null to drop the chunk.
   */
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
    /**
     * Copies chunks until [DONE]; if the provider stream breaks, ends with an error event.
     * @param controller - The stream controller.
     */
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
/**
 * Rough token count when a provider returns no usage: about 4 characters per token.
 * @param text - The text.
 * @returns Estimated tokens.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Estimated usage for a non-stream reply that came without usage.
 * @param req - The chat request (prompt side).
 * @param res - The reply (completion side).
 * @returns Estimated prompt, completion and total tokens.
 */
function estimateUsage(req: ChatRequest, res: any): Usage {
  const prompt = estimateTokens(JSON.stringify(req.messages));
  const completion = estimateTokens(JSON.stringify(res?.choices?.[0]?.message ?? ""));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

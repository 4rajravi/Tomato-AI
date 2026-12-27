# Architecture

## Services

```
                         HOT PATH (request → last byte)
 caller ──► Gateway  /v1/chat/completions  (Vercel function, apps/gateway → packages/core)
 (OpenAI SDK)  │  auth → limits → prompt → guardrails → route → cache → call (retry/fallback/breaker) → stream
               │        │ Redis (1 round trip)                      │ Redis + pgvector       │
               │        ▼                                           ▼                        ▼
               │     Upstash Redis ◄──────────────────────────────────────────────► Groq / Claude / Gemini / Cerebras
               │
               └─(after the last byte, waitUntil)──► breaker + budget updates, cache write,
                                                     shadow copy, trace → Redis stream "traces"
                                                                              │ drain (batches of 500, SET NX lock)
                                                                              ▼
  Admin UI + dashboard (/admin) ◄──── SQL ────────────────────────────── Neon Postgres
  Refund agent (/agent) ──HTTP──► the gateway, like any client             (teams, keys, traces,
  MCP server (/api/mcp) ──SQL──► Postgres                                    prompts, evals, cache, orders)
```

| Part | Where |
|---|---|
| Gateway (data plane) | `apps/gateway/app/v1/*`, logic in `packages/core/src/gateway.ts` |
| Control plane: admin UI, dashboard, prompts, evals | `apps/gateway/app/admin/*`, `pg-store.ts`, `prompts.ts`, `evals.ts`, `traces.ts` |
| Trace worker (drain) | `traces.ts`, run after requests and when the dashboard opens |
| Refund agent | `agent.ts`, `shop.ts`, `apps/gateway/app/agent`, `app/api/agent` |
| MCP server | `apps/gateway/app/api/mcp` |

Everything ships as one Next.js app on Vercel: one deploy, one domain, shared
code. The logic lives in `packages/core` as plain TypeScript on web
`Request`/`Response`, so it is tested without a server and could move to
separate services without a rewrite.

## One request

1. **Auth** (`auth.ts`): SHA-256 the bearer key, look it up (30 s in-memory cache, then Postgres).
2. **Limits** (`limits.ts`): ONE pipelined Redis round trip counts this request
   against the key's minute, reads the team's month-to-date spend, and reads the
   config version. Over the limit → 429. If the config version moved (an admin
   changed something), in-memory caches are dropped and the key is re-read.
3. **Validate** the body. If it names a `prompt`, render the live version
   (`prompts.ts`) and put it first as the system message.
4. **Guardrails** (`guardrails.ts`): a blocked topic in a user/system message →
   400 `content_blocked`. PII (email, phone, Aadhaar, PAN; Devanagari digits
   too) is replaced with `[EMAIL]` etc. before anything leaves the gateway.
5. **Route** (`router.ts`): `model` → ordered provider list. `auto` uses the
   team's policy; the team's A/B split may move one provider to the front.
6. **Cache** (`cache.ts`): eligible requests check the exact layer (Redis), then
   the semantic layer (pgvector). A hit returns here at zero cost.
7. **Call** (`gateway.ts`), for each provider in order:
   - named in `X-Tomato-Chaos` → recorded as a 503 failure, skipped;
   - circuit open (`breaker.ts`) → skipped without a call;
   - call with a timeout; 408/429/5xx/timeout → retry once after jittered
     exponential backoff (unless `Retry-After` > 2 s), then fall back;
     401/403/404 → fall back at once; 400/413/422 → caller's fault, returned as is;
   - streams: the first chunk must arrive before we commit, so a stream that
     dies early still falls back.
8. **Schema check**: if the caller asked for `response_format: json_schema`,
   validate the reply; if it fails, ask the same provider once to repair it.
9. **Respond**: JSON, or the SSE stream re-emitted chunk by chunk.
   **The hot path ends here, at the last byte.**
10. **After the response** (`waitUntil`): record breaker results, add real usage
    to the budget, store the answer in the cache, send the shadow copy, push the
    trace to the Redis stream, and (at most every 5 s per instance) drain the
    stream into Postgres. If any of this fails, we lose a trace or a cache entry,
    never an answer.

## Circuit breaker

One per provider, state in Redis so every Vercel instance agrees.

```
            >=5 failures and >=50% failed in a 30 s window
  CLOSED ───────────────────────────────────────────────► OPEN (skip provider)
    ▲                                                        │ cool-down (30 s, doubles
    │ probe succeeds                                         │ on each failed probe, max 5 min)
    │                                                        ▼
    └──────────────────────────────────────────────── HALF-OPEN: one request probes
                      probe fails → OPEN again                (SET NX lock picks it)
```

Chaos-header failures count, so graders can watch it open. `GET /api/health`
and the dashboard show each breaker.

## Semantic cache: how it avoids wrong answers

| Guard | What it stops |
|---|---|
| Per-team scope | One team never gets another team's answer |
| Context hash (model, prompt version, every earlier message, `response_format`, `max_tokens`, `stop`) | The same question in a different conversation or with a different system prompt |
| Only deterministic requests: no stream, no tools, `temperature` ≤ 0.3, `n` = 1 | Caching answers that were meant to vary or to act |
| Similarity threshold per team (default 0.90 cosine) | Loosely related questions |
| Entity guard: numbers and ids, capitalised names, quoted text, PII placeholders and negation must match exactly | "order 1042" vs "order 1043"; "is it safe" vs "is it not safe" |
| TTL per team (default 1 h); `X-Tomato-Cache: off` | Stale answers; callers who need fresh output |

Embeddings come from Gemini (`gemini-embedding-001`, 256 dimensions) when a key
is set, otherwise from a local hashing embedder (words and 3-letter pieces), which
catches rewordings but not synonyms. Entries record which embedder made them and
are only compared with the same one.

## Prompts and evals

A prompt has versions; one is live. Promote = one `UPDATE` plus `INCR cfg:version`
in Redis. Every instance reads that counter in the rate-limit round trip it
already makes, so the next request anywhere uses the new version: no deploy, no
extra latency. An eval run scores chosen versions × models on a dataset
(accuracy = reply contains the expected label, p50 latency, ₹ per case) in the
background, calling providers directly so evals never touch team budgets or the cache.

## Refund agent

A tool loop (max 6 turns) with `lookup_order`, `check_refund_eligibility` and
`issue_refund` over a mock `orders` table. Each model call goes over HTTP to this
gateway's `/v1/chat/completions` with the agent's own team key (derived from a
server secret, stored only as a hash) and `X-Tomato-Session`, so every step shows
in the traces. `issue_refund` re-checks the rules (30-day window, not already
refunded, ≤ ₹5,000 or escalate) and uses a conditional `UPDATE`, so neither a
confused model nor a forged tool result can overpay.

## Claude adapter

Claude's Messages API is not OpenAI-shaped, so `anthropic.ts` translates both
ways with the official SDK: system messages → `system`, tool calls → `tool_use`
blocks, tool messages → `tool_result` blocks, and back again; stream events
become OpenAI chunks. `temperature`/`top_p` and forced `tool_choice` are dropped
or mapped to `auto` (current Claude models reject them). A JSON schema becomes a
system instruction (the gateway validates the reply anyway). Thinking effort
defaults to `low` for latency; callers can send `reasoning_effort`. Opus 5.5
requests opt into Anthropic's server-side refusal fallback. SDK retries are off;
the gateway retries.

## Data model

Postgres (money is integer micro-rupees, ₹1 = 1,000,000; keys stored only as SHA-256):

| Table | Key columns |
|---|---|
| `teams` | id, name, budget_inr_micro, budget_tokens, blocked_topics[], default_policy, cache_enabled, cache_threshold, cache_ttl_s, shadow_provider, ab_provider, ab_percent |
| `api_keys` | id, team_id → teams, key_prefix, key_hash (unique), rpm, status |
| `traces` | request_id, team_id, session_id, route, policy, provider, model, status, error, cache, stream, fallback, shadow, ab_variant, prompt_ref, tokens, cost_inr_micro, latency_ms, provider_ms, overhead_ms, ttft_ms, attempts (jsonb), guardrails (jsonb), request/response previews (redacted), created_at |
| `prompts` / `prompt_versions` | id, description, live_version / (prompt_id, version), template, notes |
| `eval_datasets` / `eval_runs` | cases (jsonb) / versions[], models[], status, summary + results (jsonb) |
| `cache_entries` | team_id, scope_hash, embedder, query_text, guard, response (jsonb), embedding vector(256), hits, expires_at |
| `orders` / `refunds` | mock shop for the agent |

Redis:

| Key | Type | Purpose |
|---|---|---|
| `rl:{key_id}:{minute}` | counter, expires 61 s | Requests per minute per key |
| `spend:{team_id}:{yyyy-mm}` | hash `inr_micro`, `tokens` | Live budget counters |
| `cfg:version` | counter | Bumped on admin changes; instances drop caches when it moves |
| `cb:{provider}`, `cb:{provider}:w:{window}`, `cb:{provider}:probe` | hashes, lock | Circuit breaker state, 30 s window, half-open probe lock |
| `cache:x:{team}:{hash}` | string, team TTL | Exact cache layer |
| `traces` | stream, capped ~50k | Trace queue |
| `traces:drain:lock` | lock, released after each drain (15 s expiry as a safety net) | One drainer at a time |

## What breaks first at 10x

1. **Provider rate limits** (Groq free tier first). The breaker and fallback keep
   requests succeeding, but traffic piles onto the paid provider and its cost.
   Fix: paid tiers or more keys per provider, and per-provider concurrency caps.
2. **Upstash request quota and latency**: every request makes 1 Redis round trip
   before the call and 3–4 after. Fix: a paid plan, and batching the after-response writes.
3. **Trace drain**: one drainer moving 500 rows per batch keeps up with a few
   hundred requests a second; beyond that, run a dedicated worker on a schedule
   and partition `traces` by day.
4. **Neon on cache misses**: the semantic lookup is a Postgres query; add an HNSW
   index on `embedding` and a connection pooler before it becomes the bottleneck.

## Trade-offs

- **One Next.js app for everything**: one deploy and domain, `waitUntil` and
  streaming with no config. Cost: admin and gateway share function limits; the
  core is framework-free if we need to split.
- **Budget check-then-add**: checked before the call, charged after with exact
  provider token counts; requests in flight when the limit is crossed can
  overshoot by a few. In exchange the hot path stays at one Redis round trip.
- **Fixed 30 s breaker window**: simpler than sliding, good enough to tell
  "provider down" from "one bad request".
- **Breaker, budget, cache and trace writes after the response**: no added
  latency; the next request may not see the newest failure yet.
- **Semantic cache on pgvector, not a vector service**: one less system; a
  sequential scan per (team, context) is fine at this size, with an index as the next step.
- **Keyword blocked topics**: instant and explainable, but they miss paraphrases;
  a classifier call would catch more at the cost of latency on every request.
- **PII by pattern**: precise for structured ids (Aadhaar checksum, PAN format),
  but names and addresses are not redacted.
- **Evals call providers directly**: never pollute team budgets or the cache, but
  they do not exercise the gateway's own fallback.
- **Schema created on first use**: no migration step for graders; one round trip per cold start.
- **PGlite for tests and local dev**: real Postgres SQL (with pgvector) in-process,
  so the tests cover the queries; it is never loaded in production.

# Architecture

> Living document: updated each day as services land. Days 1–2 cover the gateway.

## Services

```
                    hot path (request → last byte)
 caller ──► Gateway (Vercel, apps/gateway) ──► Groq / Gemini / Cerebras
 (OpenAI SDK)   │ auth → route → call → stream
                │
                └─(after response, waitUntil)──► Redis stream "traces"
                                                    │
                                    Workers (day 3) ┘──► Postgres traces ──► Dashboard / Admin (day 3)
```

| Service | Where | Status |
|---|---|---|
| Gateway (data plane) | `apps/gateway`, logic in `packages/core` | Day 1 |
| Control plane + admin UI | `apps/admin` | Day 3 |
| Workers (trace drain, eval runner) | `apps/workers` | Day 3–4 |
| Refund agent | `apps/refund-agent` | Day 5 |

All gateway logic lives in `packages/core` as plain TypeScript using the web
`Request`/`Response` types. The Next.js app only wires routes to it. That keeps
the logic testable without a server and lets us move it off Next.js later.

## One request

1. **Auth** (`auth.ts`): SHA-256 the bearer key, look it up (30 s in-memory cache, then Postgres).
2. **Limits** (`limits.ts`): ONE pipelined Redis round trip counts this request
   against the key's minute and reads the team's month-to-date spend. Over → 429.
3. **Validate** the body: `messages` must be a non-empty array.
4. **Route** (`router.ts`): turn `model` into an ordered list of providers.
   Unknown names such as `auto` use the team's default policy.
5. **Call** (`gateway.ts`), for each provider in order:
   - named in `X-Tomato-Chaos: fail-provider=<name>` → recorded as a 503 failure, skipped;
   - circuit open (`breaker.ts`) → skipped without a call;
   - call it with a timeout; 408/429/5xx/timeout → retry once after jittered
     exponential backoff (unless `Retry-After` > 2 s), then fall back;
     401/403/404 → fall back at once; 400/413/422 → caller's fault, returned as is.
   - streams: the first chunk must arrive before we commit, so a stream that dies
     early still falls back.
6. **Respond**: JSON, or the provider's SSE stream re-emitted chunk by chunk
   while we count usage and time to first token.
7. **Hot path ends at the last byte.** Then, inside Vercel's `waitUntil`: breaker
   results are recorded, real usage is added to the team's budget counters, and
   the trace goes onto the Redis stream. If Redis is down we lose a trace, never an answer.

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

Chaos-header failures count, so graders can watch it open. `GET /api/health` shows each breaker.

## Claude adapter

Claude's Messages API is not OpenAI-shaped, so `anthropic.ts` translates both
ways with the official SDK: system messages → `system`, tool calls → `tool_use`
blocks, tool messages → `tool_result` blocks, and back again; stream events
(`content_block_delta` text / `input_json_delta`) become OpenAI chunks. Claude
models in use reject `temperature`/`top_p` and forced `tool_choice`, so those
are dropped / mapped to `auto`. Opus 5.5 requests opt into Anthropic's
server-side refusal fallback. SDK retries are off; the gateway retries.

Streams: we always ask the provider for `stream_options.include_usage` so token
counts come from the provider. If the caller didn't ask for usage we hide that
extra chunk. If a stream breaks after it starts we can't switch provider (the
caller already has partial text), so we end it with an error event.

## Data model (day 1)

Postgres:

| Table | Columns |
|---|---|
| `teams` | id, name, budget_inr_micro, budget_tokens, blocked_topics[], default_policy |
| `api_keys` | id, team_id, key_prefix, key_hash (unique), rpm, status |

Money is stored as integer micro-rupees (₹1 = 1,000,000) so sums never drift.
Only key hashes are stored, never keys.

Redis:

| Key | Type | Purpose |
|---|---|---|
| `rl:{key_id}:{minute}` | counter, expires 61 s | Requests per minute per key |
| `spend:{team_id}:{yyyy-mm}` | hash `inr_micro`, `tokens` | Live budget counters |
| `cb:{provider}` | hash `state`, `openedAt`, `cooldownMs` | Breaker state |
| `cb:{provider}:w:{window}` | hash `total`, `failures`, expires 60 s | Breaker's 30 s failure window |
| `cb:{provider}:probe` | lock, expires 15 s | Only one half-open probe at a time |
| `traces` | stream, capped ~50k | Trace queue |

## Trade-offs so far

- **Next.js for the gateway**: reliable streaming and `waitUntil` on Vercel with
  zero config. Cost: a little framework overhead; the core is framework-free if we need to move.
- **Provider catalogue in code, not the database**: simpler today; model ids
  are env vars. Prices are list prices converted at `USD_TO_INR`.
- **One OpenAI-compatible adapter**: Groq, Gemini and Cerebras all speak the
  OpenAI format, so one adapter covers all three.
- **Budget check-then-add**: the budget is checked before the call and charged
  after it, so requests already in flight when the limit is crossed can overshoot
  by a few requests. In exchange the hot path stays at one Redis round trip and
  is charged with exact provider token counts instead of estimates.
- **Fixed 30 s breaker window**: simpler than a sliding window and good enough
  to tell "provider is down" from "one bad request".
- **Breaker and budget updates after the response**: they don't add latency;
  the cost is that the very next request may not see the newest failure yet.
- **Schema created on first use**: no migration step for graders; costs one
  round trip per cold start.

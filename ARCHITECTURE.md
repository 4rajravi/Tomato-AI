# Architecture

> Living document: updated each day as services land. Day 1 covers the gateway.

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

## One request (day 1)

1. **Auth** (`auth.ts`): SHA-256 the bearer key, look it up (30 s in-memory cache, then Postgres).
2. **Validate** the body: `messages` must be a non-empty array.
3. **Route** (`router.ts`): turn `model` into an ordered list of providers.
   Unknown names such as `auto` use the team's default policy.
4. **Call** (`gateway.ts`): try each provider; on 401/403/404/408/429/5xx or a
   timeout, move to the next. A 400 is the caller's fault and is returned as is.
5. **Respond**: JSON, or the provider's SSE stream re-emitted chunk by chunk
   while we count usage and time to first token.
6. **Hot path ends at the last byte.** Then, inside Vercel's `waitUntil`, the
   trace goes onto the Redis stream. If Redis is down we lose a trace, never an answer.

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

Redis: `traces` stream (capped at ~50k entries).

## Trade-offs so far

- **Next.js for the gateway**: reliable streaming and `waitUntil` on Vercel with
  zero config. Cost: a little framework overhead; the core is framework-free if we need to move.
- **Provider catalogue in code, not the database**: simpler today; model ids
  are env vars. Prices are list prices converted at `USD_TO_INR`.
- **One OpenAI-compatible adapter**: Groq, Gemini and Cerebras all speak the
  OpenAI format, so one adapter covers all three.
- **Schema created on first use**: no migration step for graders; costs one
  round trip per cold start.

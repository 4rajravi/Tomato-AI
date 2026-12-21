# Tomato AI Platform

An OpenAI-compatible LLM gateway for Tomato's 40 product teams: one API in
front of several LLM providers, with routing, fallbacks, budgets, guardrails,
caching, a prompt registry, evals and tracing.

> Status: **day 1 of 5**. See [Feature status](#feature-status) for what works today.

- Live gateway: https://gateway-nine-self.vercel.app
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)

## Quick start (any OpenAI SDK)

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "https://<gateway-url>/v1", apiKey: "tmt_..." });
const res = await client.chat.completions.create({
  model: "auto", // or "cheapest" | "fastest" | "quality" | "groq" | "gemini" | "cerebras"
  messages: [{ role: "user", content: "Hello" }],
  stream: true,
});
```

### Get a test key

With `EVAL_HOOKS_ENABLED=true`:

```bash
curl -X POST https://<gateway-url>/api/eval/team \
  -H 'content-type: application/json' \
  -d '{"rpm": 60, "budget_inr": 100, "blocked_topics": ["crypto"]}'
# -> {"api_key": "tmt_...", "team_id": "team_..."}

curl https://<gateway-url>/api/eval/providers
# -> {"providers": ["groq", "gemini", "cerebras"]}
```

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible chat, `stream: true` (SSE) and `tools` supported. Key in `Authorization: Bearer`. |
| `GET /v1/models` | Model names the gateway accepts |
| `POST /api/eval/team` | Test hook: creates a team with one key, returns `{"api_key"}` |
| `GET /api/eval/providers` | Test hook: provider names the chaos header accepts |
| `GET /api/health` | Liveness check |

Response headers tell you what happened: `x-request-id`, `x-tomato-provider`,
`x-tomato-model`, `x-tomato-policy`, `x-tomato-fallback`.

## Model names and routing

| `model` you send | What happens |
|---|---|
| `cheapest`, `fastest`, `quality` | Providers ordered by that policy |
| `groq`, `gemini`, `cerebras` (or `groq/<anything>`) | That provider first, others as fallback |
| `mock` | Mock provider (only when `MOCK_PROVIDER_ENABLED=true`) |
| anything else, e.g. `auto` | The team's default policy |

## Setup

### Local

```bash
npm install
cp .env.example apps/gateway/.env.local   # fill in at least one provider key
npm run dev                                # http://localhost:3000
npm test                                   # unit tests (no network needed)
```

Without `DATABASE_URL` and Redis, the gateway keeps teams and traces in memory.
That is fine locally but not on Vercel.

### Vercel

1. Import this repo in Vercel and set **Root Directory** to `apps/gateway`.
2. In the project's **Storage** tab, add **Neon** (Postgres) and **Upstash for Redis**.
   They fill in `DATABASE_URL` and `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
3. Add `GROQ_API_KEY`, `GEMINI_API_KEY`, `CEREBRAS_API_KEY` and `EVAL_HOOKS_ENABLED=true`
   under **Settings → Environment Variables**.
4. Deploy. Tables are created on the first request.

Secrets live only in Vercel env vars. CI runs gitleaks over the full git history.

## Test logins

There are no user logins yet. Create a team key with `POST /api/eval/team` (above).
Admin UI logins will be listed here when the admin app ships (day 3).

## Feature status

| Area | Status |
|---|---|
| M1 Gateway: chat, SSE streaming, tool calls, per-team keys | ✅ Day 1 |
| Test hooks `/api/eval/team`, `/api/eval/providers` | ✅ Day 1 |
| `model: "auto"` routes by team policy | ✅ Day 1 |
| Fallback to the next provider on 429 / 5xx / timeout | ✅ Day 1 (basic) |
| Async traces: written to a Redis stream after the response | ✅ Day 1 (queue only; drain on day 3) |
| M2 Retries with backoff, circuit breaker, `X-Tomato-Chaos` | ⏳ Day 2 |
| M3 Budgets and rate limits | ⏳ Day 2 |
| M5 Guardrails (PII, blocked topics, JSON schema repair) | ⏳ Day 3 |
| M7 Dashboard, trace store | ⏳ Day 3 |
| G1 Admin UI | ⏳ Day 3 |
| M6 Prompt registry and evals | ⏳ Day 4 |
| M4 Semantic cache | ⏳ Day 4 |
| M8 Refund agent | ⏳ Day 5 |
| G2 Load test | ⏳ Day 5 |

## AI usage log

This project is built with Claude (Anthropic) as a coding assistant. Ravi owns
the design decisions and reviews every change.

| Date | What AI helped with | What a human decided or checked |
|---|---|---|
| 21 Dec 2026 | Build plan; day 1 code: monorepo, gateway core, provider adapter, router, test hooks, tests, docs | Stack (TypeScript on Vercel), providers, paid credit on one provider, chaos failures count toward the breaker |

# Tomato AI Platform

An OpenAI-compatible LLM gateway for Tomato's 40 product teams: one API in
front of several LLM providers, with routing, fallbacks, a circuit breaker,
budgets, guardrails, a semantic cache, a prompt registry with evals, async
tracing with a dashboard, and a refund agent built on top of it.

- Live gateway: https://gateway-nine-self.vercel.app
- Dashboard and admin: https://gateway-nine-self.vercel.app/admin
- Refund agent: https://gateway-nine-self.vercel.app/agent
- Architecture, data model and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md)

## Quick start (any OpenAI SDK)

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "https://<gateway-url>/v1", apiKey: "tmt_..." });
const res = await client.chat.completions.create({
  model: "auto", // or "cheapest" | "fastest" | "quality" | "groq" | "gemini" | "cerebras" | "anthropic"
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
# -> {"providers": ["groq", "anthropic"]}   (the configured providers)

# Make the gateway treat a provider as failing for one request:
curl https://<gateway-url>/v1/chat/completions -H "Authorization: Bearer tmt_..." \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'
# -> 200, answered by the next provider, header x-tomato-fallback: true
```

### Try each feature with curl

```bash
K="Authorization: Bearer tmt_..."; U=https://<gateway-url>/v1/chat/completions

# Guardrails: PII is redacted before any provider sees it (header shows what was found)
curl -si $U -H "$K" -d '{"model":"auto","messages":[{"role":"user","content":"Mail ravi@example.in or call 9876543210"}]}' | grep x-tomato-pii
# Blocked topic (team created with blocked_topics ["crypto"]) -> 400 content_blocked
curl -s $U -H "$K" -d '{"model":"auto","messages":[{"role":"user","content":"best cryptocurrency?"}]}'
# JSON schema output, validated, with one automatic repair
curl -s $U -H "$K" -d '{"model":"auto","messages":[{"role":"user","content":"A city and its country"}],
  "response_format":{"type":"json_schema","json_schema":{"name":"c","schema":{"type":"object","properties":{"city":{"type":"string"},"country":{"type":"string"}},"required":["city","country"]}}}}'

# Semantic cache: ask twice (temperature <= 0.3, no stream/tools); the second says x-tomato-cache: exact or semantic
curl -si $U -H "$K" -d '{"model":"auto","temperature":0,"messages":[{"role":"user","content":"How do I reset my account password?"}]}' | grep x-tomato-cache
curl -si $U -H "$K" -d '{"model":"auto","temperature":0,"messages":[{"role":"user","content":"how can I reset my password for my account"}]}' | grep x-tomato-cache

# Prompt registry: call a prompt by name; the live version becomes the system message
curl -si $U -H "$K" -d '{"model":"auto","prompt":{"id":"order-intent","variables":{"shop":"Tomato"}},
  "messages":[{"role":"user","content":"where is my parcel?"}]}' | grep x-tomato-prompt
```

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible chat: `stream: true` (SSE), `tools`, `response_format` (JSON schema), plus `prompt: {id, version?, variables}` |
| `GET /v1/models` | Model names the gateway accepts |
| `GET /v1/usage` | Month-to-date ₹ spend and tokens for the key's team |
| `POST /api/eval/team` | Test hook: creates a team with one key, returns `{"api_key"}` |
| `GET /api/eval/providers` | Test hook: provider names the chaos header accepts |
| `GET /api/health` | Liveness, plus each provider's circuit-breaker state |
| `POST /api/agent` | Refund agent: `{messages, session_id?}` → `{reply, steps, session_id}` |
| `POST /api/mcp` | MCP server (bonus): tools `spend_by_team`, `top_team_yesterday`, `gateway_overview`, `recent_errors` |

Request headers: `X-Tomato-Chaos: fail-provider=<name>[,<name>]`, `X-Tomato-Cache: off`,
`X-Tomato-Session: <id>` (groups calls in traces).

Response headers tell you what happened: `x-request-id`, `x-tomato-provider`,
`x-tomato-model`, `x-tomato-policy`, `x-tomato-fallback`, `x-tomato-attempts`,
`x-tomato-cache` (`miss` / `exact` / `semantic` / `skip`), `x-tomato-cache-similarity`,
`x-tomato-pii-redacted`, `x-tomato-prompt`, `x-tomato-ab`, `x-tomato-overhead-ms`,
and `x-ratelimit-limit-requests` / `x-ratelimit-remaining-requests` / `x-ratelimit-reset-requests`.

### Errors

| Status | `error.code` | When |
|---|---|---|
| 401 | `missing_api_key`, `invalid_api_key` | No key, unknown or revoked key |
| 429 | `rate_limit_exceeded` | Key is over its requests per minute (`Retry-After` set) |
| 429 | `budget_exceeded`, `token_budget_exceeded` | Team spent its monthly ₹ or token budget |
| 400 | `content_blocked` | A message mentions one of the team's blocked topics |
| 400 | `invalid_messages`, `provider_rejected`, `prompt_variables_missing` | Bad request |
| 404 | `prompt_not_found` | Unknown prompt id or version |
| 502 | `schema_validation_failed` | Reply still broke the JSON schema after one repair |
| 502 | `all_providers_failed` | Every provider failed or was skipped; message lists each attempt |

## Model names and routing

| `model` you send | What happens |
|---|---|
| `cheapest`, `fastest`, `quality` | Providers ordered by that policy |
| `groq`, `gemini`, `cerebras`, `anthropic` (or `groq/<anything>`) | That provider first, others as fallback |
| `mock` | Mock provider (only when `MOCK_PROVIDER_ENABLED=true`) |
| anything else, e.g. `auto` | The team's default policy, plus the team's A/B split if set |

## Setup

### Local

```bash
npm install
cp .env.example apps/gateway/.env.local   # fill in at least one provider key and ADMIN_PASSWORD
npm run dev                                # http://localhost:3000
npm test                                   # 67 unit tests, no network needed
```

Without `DATABASE_URL` the app runs Postgres in-process (PGlite, with pgvector),
and without Redis it keeps counters in memory. Both reset on restart. That is
fine locally but not on Vercel. The tests use the same in-process Postgres, so
every SQL query is tested.

Every class and function carries a TSDoc comment (what it does, its
parameters, what it returns and when it throws), so editors show it on hover.

### Vercel

1. Import this repo in Vercel and set **Root Directory** to `apps/gateway`.
2. In the project's **Storage** tab, add **Neon** (Postgres) and **Upstash for Redis**.
   They fill in `DATABASE_URL` and `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
3. Under **Settings → Environment Variables** add the provider keys
   (`GROQ_API_KEY`, `ANTHROPIC_API_KEY`, optional `GEMINI_API_KEY`, `CEREBRAS_API_KEY`),
   `EVAL_HOOKS_ENABLED=true` and `ADMIN_PASSWORD`. Add `MOCK_PROVIDER_ENABLED=true` to run the load test.
4. Deploy. Tables (and the pgvector extension) are created on the first request.

Secrets live only in Vercel env vars. CI runs gitleaks over the full git history.

## Test logins

| What | How |
|---|---|
| Team API key | `POST /api/eval/team` (see above), or create one at `/admin/teams` |
| Admin pages (`/admin`) | Password: given with the submission (the `ADMIN_PASSWORD` env var) |
| MCP server (`/api/mcp`) | `Authorization: Bearer <ADMIN_PASSWORD>` |
| Refund agent (`/agent`) | No login; it uses its own team key, derived from a server secret |

## Feature status

| Area | Status |
|---|---|
| M1 Gateway: chat, SSE streaming, tool calls, per-team keys, `model: "auto"` | ✅ |
| Test hooks `/api/eval/team`, `/api/eval/providers`, `X-Tomato-Chaos` | ✅ |
| Claude provider (Messages API translated to and from OpenAI format, streaming + tools) | ✅ |
| M2 Fallback, retries with jittered backoff, circuit breaker shared through Redis | ✅ |
| M3 Per-key RPM, per-team ₹ and token budgets, OpenAI-style 429s, `/v1/usage` | ✅ |
| M4 Semantic cache: exact (Redis) + semantic (pgvector), per team, entity guard, threshold and TTL per team, hit rate on the dashboard | ✅ |
| M5 Guardrails: PII redaction (phone, email, Aadhaar with checksum, PAN), blocked topics, JSON-schema validation with one repair | ✅ |
| M6 Prompt registry (versions, `{{variables}}`, promote without deploy) and evals (v1 vs v2 across 2 models: accuracy, latency, cost) | ✅ |
| M7 Async traces (Redis stream → Postgres), dashboard: p50/p95, error rate, spend by team, overhead, cache hit rate | ✅ |
| M8 Refund agent with tools on a mock orders DB, through the gateway, traces visible | ✅ |
| G1 Admin UI: teams, keys, budgets, policies, cache, prompts, evals, traces | ✅ |
| G2 Load test: 50 concurrent streams, overhead p95 < 50 ms | ✅ (numbers below) |
| G3 Shadow traffic: copy requests to a second provider and compare on the dashboard | ✅ |
| Bonus: MCP server, A/B routing, Hindi PII (Devanagari digits, Hindi blocked topics) | ✅ |

## Load test (G2)

```bash
node scripts/loadtest.mjs https://<gateway-url> 50 4   # 4 rounds of 50 concurrent streams
```

It streams against the mock provider (fixed delay, canned reply), so the model
costs nothing and any time on top of the delay is the gateway's. It reports the
gateway's own `x-tomato-overhead-ms` header (time to first byte minus time
waiting on the provider) and the client's time to first byte.

| Where | Requests | Failed | Overhead p50 | Overhead p95 | Client TTFB p95 (mock delay 300 ms) |
|---|---|---|---|---|---|
| Local `next start`, in-process storage, 21 Dec 2026 | 200 (4 × 50) | 0 | 0 ms | 0 ms | 400 ms |
| Live on Vercel (Neon + Upstash, iad1), warm, 21 Dec 2026 | 200 (4 × 50) | 0 | 8 ms (max 33 ms) | 26 ms | 580 ms |

Locally there is no network between the gateway and its stores, so overhead is
near zero; the live run includes the one Redis round trip each request makes.
The first live run, straight after a deploy, had overhead p95 401 ms: cold
function starts plus first-time schema creation. The table shows the run after
that warm-up.

## AI usage log

This project is built with Claude (Anthropic) as a coding assistant. Ravi owns
the design decisions and reviews every change.

| Date | What AI helped with | What a human decided or checked |
|---|---|---|
| 25 Dec 2026 | Streamlined the gateway code (shared helpers for usage, cost and attempt logging; one rupee formatter; removed dead code) and added TSDoc comments to every class and function | Asked for the cleanup and the doc-comment style; merged after review |
| 22 Dec 2026 | Fixed the trace drain lock (released right after each drain, 2 new tests, 67 total); added the live load-test numbers to this README | Merged; checked live that agent traces appear at once |
| 21 Dec 2026 | Redesigned the web pages (white, black text, red header and accent, centred layout); admin login accepts a pasted password with stray spaces or quotes | Chose the look over three rounds of feedback (more colour, then plain black-on-white tiles); reported the login bug |
| 21 Dec 2026 | Guardrails, Postgres layer (Neon + PGlite), semantic cache, prompt registry and evals, trace store and dashboard, admin UI, refund agent, load test, shadow traffic, A/B routing, MCP server, 27 new tests, docs | Scope and order of the remaining features; reviewed the refund rules and cache guards |
| 21 Dec 2026 | Claude adapter (OpenAI ↔ Messages translation), retries, circuit breaker, chaos header, rate limits, budgets, 21 tests | Paid provider = Claude, Groq on free tier; breaker thresholds |
| 21 Dec 2026 | Build plan; monorepo, gateway core, provider adapter, router, test hooks, tests, docs | Stack (TypeScript on Vercel), providers, paid credit on one provider, chaos failures count toward the breaker |

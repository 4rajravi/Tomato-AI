// The whole Postgres schema. Every statement is idempotent, so it runs on
// first use against a fresh or an older database (ALTER ... IF NOT EXISTS adds
// columns that newer code needs). scripts/migrate.mjs can also apply it up front.
// Money is integer micro-rupees (1 INR = 1,000,000) so sums never drift.

export const SCHEMA_SQL: string[] = [
  `CREATE EXTENSION IF NOT EXISTS vector`,

  // ---- control plane: teams and keys
  `CREATE TABLE IF NOT EXISTS teams (
     id               text PRIMARY KEY,
     name             text NOT NULL,
     budget_inr_micro bigint,
     budget_tokens    bigint,
     blocked_topics   text[] NOT NULL DEFAULT '{}',
     default_policy   text NOT NULL DEFAULT 'cheapest',
     created_at       timestamptz NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS cache_enabled   boolean NOT NULL DEFAULT true`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS cache_threshold real    NOT NULL DEFAULT 0.9`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS cache_ttl_s     integer NOT NULL DEFAULT 3600`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS shadow_provider text`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS ab_provider     text`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS ab_percent      integer NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS api_keys (
     id           text PRIMARY KEY,
     team_id      text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
     key_prefix   text NOT NULL,
     key_hash     text NOT NULL UNIQUE,
     rpm          integer NOT NULL DEFAULT 60,
     status       text NOT NULL DEFAULT 'active',
     created_at   timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz
   )`,
  `CREATE INDEX IF NOT EXISTS api_keys_team ON api_keys (team_id)`,

  // ---- traces: drained from the Redis stream by traces.ts
  `CREATE TABLE IF NOT EXISTS traces (
     request_id        text PRIMARY KEY,
     team_id           text NOT NULL,
     key_id            text,
     session_id        text,
     route             text,
     policy            text,
     provider          text,
     model             text,
     status            integer NOT NULL,
     error             text,
     cache             text NOT NULL DEFAULT 'miss',
     stream            boolean NOT NULL DEFAULT false,
     fallback          boolean NOT NULL DEFAULT false,
     shadow            boolean NOT NULL DEFAULT false,
     ab_variant        text,
     prompt_ref        text,
     prompt_tokens     integer NOT NULL DEFAULT 0,
     completion_tokens integer NOT NULL DEFAULT 0,
     usage_source      text,
     cost_inr_micro    bigint NOT NULL DEFAULT 0,
     latency_ms        integer NOT NULL DEFAULT 0,
     provider_ms       integer NOT NULL DEFAULT 0,
     overhead_ms       integer NOT NULL DEFAULT 0,
     ttft_ms           integer,
     attempts          jsonb NOT NULL DEFAULT '[]',
     guardrails        jsonb NOT NULL DEFAULT '{}',
     request_preview   text,
     response_preview  text,
     created_at        timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS traces_created ON traces (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS traces_team_created ON traces (team_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS traces_session ON traces (session_id) WHERE session_id IS NOT NULL`,

  // ---- prompt registry: a prompt has numbered versions; one of them is live
  `CREATE TABLE IF NOT EXISTS prompts (
     id           text PRIMARY KEY,
     description  text NOT NULL DEFAULT '',
     live_version integer NOT NULL DEFAULT 1,
     created_at   timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS prompt_versions (
     prompt_id  text NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     version    integer NOT NULL,
     template   text NOT NULL,
     notes      text NOT NULL DEFAULT '',
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (prompt_id, version)
   )`,

  // ---- evals: a dataset of cases, and runs that score prompt versions x models
  `CREATE TABLE IF NOT EXISTS eval_datasets (
     id         text PRIMARY KEY,
     prompt_id  text NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     name       text NOT NULL,
     cases      jsonb NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS eval_runs (
     id          text PRIMARY KEY,
     prompt_id   text NOT NULL,
     dataset_id  text NOT NULL,
     versions    integer[] NOT NULL,
     models      text[] NOT NULL,
     status      text NOT NULL DEFAULT 'running',
     summary     jsonb NOT NULL DEFAULT '[]',
     results     jsonb NOT NULL DEFAULT '[]',
     error       text,
     created_at  timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz
   )`,

  // ---- semantic cache: one row per cached answer, searched by vector similarity
  `CREATE TABLE IF NOT EXISTS cache_entries (
     id          bigserial PRIMARY KEY,
     team_id     text NOT NULL,
     scope_hash  text NOT NULL,
     embedder    text NOT NULL,
     query_text  text NOT NULL,
     guard       text NOT NULL,
     response    jsonb NOT NULL,
     embedding   vector(256) NOT NULL,
     hits        integer NOT NULL DEFAULT 0,
     created_at  timestamptz NOT NULL DEFAULT now(),
     expires_at  timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS cache_scope ON cache_entries (team_id, scope_hash, embedder, expires_at)`,

  // ---- mock shop for the refund agent (M8)
  `CREATE TABLE IF NOT EXISTS orders (
     id           text PRIMARY KEY,
     customer     text NOT NULL,
     item         text NOT NULL,
     amount_inr   numeric(10,2) NOT NULL,
     status       text NOT NULL,
     ordered_at   timestamptz NOT NULL,
     delivered_at timestamptz,
     refunded_inr numeric(10,2) NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS refunds (
     id         text PRIMARY KEY,
     order_id   text NOT NULL REFERENCES orders(id),
     amount_inr numeric(10,2) NOT NULL,
     reason     text NOT NULL,
     session_id text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
];

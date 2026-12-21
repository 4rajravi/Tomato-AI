// Day 1 schema: teams and their API keys. Later days add policies, prompts,
// evals, traces and the semantic cache. Every statement is idempotent.
// Money is integer micro-rupees (1 INR = 1,000,000) so sums never drift.

export const SCHEMA_SQL: string[] = [
  `CREATE TABLE IF NOT EXISTS teams (
     id               text PRIMARY KEY,
     name             text NOT NULL,
     budget_inr_micro bigint,
     budget_tokens    bigint,
     blocked_topics   text[] NOT NULL DEFAULT '{}',
     default_policy   text NOT NULL DEFAULT 'cheapest',
     created_at       timestamptz NOT NULL DEFAULT now()
   )`,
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
];

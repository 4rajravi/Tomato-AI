import type { Db } from "./db";
import type { TraceQueue } from "./queue";
import type { Trace } from "./types";

// The async trace pipeline, step 2: queue -> Postgres, then the dashboard (M7).
//
// The hot path only appends a trace to the Redis stream (after the response).
// drainTraces() moves them into Postgres in batches of up to 500 rows, with one
// INSERT per batch. It runs:
//   - in the background after requests (at most every 5 s per instance), and
//   - when someone opens the dashboard, so it always shows fresh data.
// A Redis lock (SET NX) makes sure only one instance drains at a time. Rows are
// removed from the stream only after the INSERT succeeds; the INSERT ignores
// duplicates, so a crash between the two steps never loses or doubles a trace.

const BATCH = 500;

/**
 * Turns a trace into a row for the traces table (snake_case columns).
 * @param t - The trace.
 * @returns The row object.
 */
function toRow(t: Trace) {
  return {
    request_id: t.requestId, team_id: t.teamId, key_id: t.keyId, session_id: t.sessionId ?? null,
    route: t.route, policy: t.policy, provider: t.provider, model: t.model, status: t.status,
    error: t.error ?? null, cache: t.cache, stream: t.stream, fallback: t.fallback, shadow: t.shadow ?? false,
    ab_variant: t.abVariant ?? null, prompt_ref: t.promptRef ?? null,
    prompt_tokens: t.promptTokens, completion_tokens: t.completionTokens, usage_source: t.usageSource,
    cost_inr_micro: t.costInrMicro, latency_ms: t.latencyMs, provider_ms: t.providerMs, overhead_ms: t.overheadMs,
    ttft_ms: t.ttftMs, attempts: t.attempts, guardrails: t.guardrails ?? {},
    request_preview: t.requestPreview ?? null, response_preview: t.responsePreview ?? null, created_at: t.createdAt,
  };
}

/**
 * Moves queued traces into Postgres in batches of up to 500, one INSERT per batch.
 * Takes the drain lock first and always releases it, even if an INSERT fails.
 * @param queue - The trace queue.
 * @param db - The database.
 * @param maxBatches - The most batches to move in one call.
 * @returns How many traces were written (0 if another instance holds the lock).
 */
export async function drainTraces(queue: TraceQueue, db: Db, maxBatches = 4): Promise<number> {
  if (!(await queue.lock(15_000))) return 0; // another instance is draining
  let total = 0;
  try {
    for (let b = 0; b < maxBatches; b++) {
      const batch = await queue.read(BATCH);
      if (!batch.length) break;
      await db.query(
        `INSERT INTO traces SELECT * FROM jsonb_populate_recordset(NULL::traces, $1::jsonb) ON CONFLICT (request_id) DO NOTHING`,
        [JSON.stringify(batch.map((e) => toRow(e.trace)))],
      );
      await queue.ack(batch.map((e) => e.id));
      total += batch.length;
      if (batch.length < BATCH) break;
    }
  } finally {
    // Release at once so the next request can drain; the 15 s expiry only
    // matters if this instance dies mid-drain.
    await queue.unlock();
  }
  return total;
}

const G = globalThis as unknown as { __tomatoLastDrain?: number };
/**
 * Called after each request: starts a drain at most every 5 s per instance.
 * @param queue - The trace queue.
 * @param db - The database.
 * @param now - Current time in ms.
 * @returns The drain's promise (errors are logged, never thrown), or null when it is too soon.
 */
export function maybeDrain(queue: TraceQueue, db: Db, now = Date.now()): Promise<unknown> | null {
  if (now - (G.__tomatoLastDrain ?? 0) < 5_000) return null;
  G.__tomatoLastDrain = now;
  return drainTraces(queue, db, 1).catch((e) => console.error("trace drain failed", e));
}

// ---- dashboard queries ------------------------------------------------------

export interface Overview {
  requests: number;
  errors: number;
  errorRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
  overheadP50Ms: number | null;
  overheadP95Ms: number | null;
  ttftP50Ms: number | null;
  spendInr: number;
  tokens: number;
  cacheHits: number;
  cacheHitRate: number;
  fallbacks: number;
}

/**
 * Headline numbers for the dashboard. Shadow copies are left out: callers never saw them.
 * @param db - The database.
 * @param hours - How far back to look.
 * @param teamId - Only this team, or all teams when left out.
 * @returns Requests, errors, error rate, latency and overhead percentiles, time to first token, spend, tokens, cache hits and fallbacks.
 */
export async function overview(db: Db, hours = 24, teamId?: string): Promise<Overview> {
  const [r] = await db.query(
    `SELECT count(*)                                             AS requests,
            count(*) FILTER (WHERE status >= 500)               AS errors,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY latency_ms)  AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)  AS p95,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY overhead_ms) AS o50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) AS o95,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY ttft_ms)     AS ttft50,
            coalesce(sum(cost_inr_micro), 0)                    AS cost,
            coalesce(sum(prompt_tokens + completion_tokens), 0) AS tokens,
            count(*) FILTER (WHERE cache <> 'miss')             AS hits,
            count(*) FILTER (WHERE fallback)                    AS fallbacks
       FROM traces
      WHERE created_at > now() - make_interval(hours => $1) AND NOT shadow AND ($2::text IS NULL OR team_id = $2)`,
    [hours, teamId ?? null],
  );
  const n = Number(r?.requests ?? 0);
  /**
   * Rounds a database number, keeping null for "no data".
   * @param v - The value from the row.
   * @returns The rounded number, or null.
   */
  const num = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));
  return {
    requests: n,
    errors: Number(r?.errors ?? 0),
    errorRate: n ? Number(r!.errors) / n : 0,
    p50Ms: num(r?.p50),
    p95Ms: num(r?.p95),
    overheadP50Ms: num(r?.o50),
    overheadP95Ms: num(r?.o95),
    ttftP50Ms: num(r?.ttft50),
    spendInr: Number(r?.cost ?? 0) / 1e6,
    tokens: Number(r?.tokens ?? 0),
    cacheHits: Number(r?.hits ?? 0),
    cacheHitRate: n ? Number(r!.hits) / n : 0,
    fallbacks: Number(r?.fallbacks ?? 0),
  };
}

/**
 * Requests, errors, tokens and spend per team, biggest spender first.
 * @param db - The database.
 * @param hours - How far back to look.
 * @returns One row per team that had traffic.
 */
export async function spendByTeam(db: Db, hours = 24) {
  const rows = await db.query(
    `SELECT tr.team_id, coalesce(t.name, tr.team_id) AS name, count(*) AS requests,
            sum(tr.cost_inr_micro) AS cost, sum(tr.prompt_tokens + tr.completion_tokens) AS tokens,
            count(*) FILTER (WHERE tr.status >= 500) AS errors
       FROM traces tr LEFT JOIN teams t ON t.id = tr.team_id
      WHERE tr.created_at > now() - make_interval(hours => $1) AND NOT tr.shadow
      GROUP BY 1, 2 ORDER BY cost DESC NULLS LAST, requests DESC LIMIT 50`,
    [hours],
  );
  return rows.map((r) => ({ teamId: r.team_id as string, name: r.name as string, requests: Number(r.requests), spendInr: Number(r.cost ?? 0) / 1e6, tokens: Number(r.tokens ?? 0), errors: Number(r.errors) }));
}

/**
 * Requests, errors, latency p50/p95 and spend per provider.
 * @param db - The database.
 * @param hours - How far back to look.
 * @returns One row per provider that served traffic.
 */
export async function byProvider(db: Db, hours = 24) {
  const rows = await db.query(
    `SELECT coalesce(provider, '(none)') AS provider, count(*) AS requests,
            count(*) FILTER (WHERE status >= 500) AS errors,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY provider_ms) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY provider_ms) AS p95,
            sum(cost_inr_micro) AS cost
       FROM traces WHERE created_at > now() - make_interval(hours => $1) AND NOT shadow AND cache = 'miss'
      GROUP BY 1 ORDER BY requests DESC`,
    [hours],
  );
  return rows.map((r) => ({ provider: r.provider as string, requests: Number(r.requests), errors: Number(r.errors), p50Ms: Math.round(Number(r.p50 ?? 0)), p95Ms: Math.round(Number(r.p95 ?? 0)), spendInr: Number(r.cost ?? 0) / 1e6 }));
}

/**
 * Requests per time bucket, for the dashboard chart. Empty buckets are filled with zeros.
 * @param db - The database.
 * @param hours - How far back to look.
 * @param bucketSeconds - Width of each bucket.
 * @returns One entry per bucket, oldest first: start time, requests, errors and latency p95.
 */
export async function timeline(db: Db, hours = 24, bucketSeconds = 1800) {
  const rows = await db.query(
    `SELECT to_timestamp(floor(extract(epoch FROM created_at) / $2) * $2) AS bucket,
            count(*) AS requests, count(*) FILTER (WHERE status >= 500) AS errors,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95
       FROM traces WHERE created_at > now() - make_interval(hours => $1) AND NOT shadow
      GROUP BY 1 ORDER BY 1`,
    [hours, bucketSeconds],
  );
  const found = new Map(rows.map((r) => [new Date(r.bucket).getTime(), r]));
  const step = bucketSeconds * 1000;
  const end = Math.floor(Date.now() / step) * step;
  const out = [];
  for (let t = end - Math.ceil((hours * 3600_000) / step - 1) * step; t <= end; t += step) {
    const r = found.get(t);
    out.push({ bucket: new Date(t).toISOString(), requests: Number(r?.requests ?? 0), errors: Number(r?.errors ?? 0), p95Ms: Math.round(Number(r?.p95 ?? 0)) });
  }
  return out;
}

export interface TraceFilter {
  teamId?: string;
  sessionId?: string;
  limit?: number;
  errorsOnly?: boolean;
}

/**
 * The newest traces, optionally filtered.
 * @param db - The database.
 * @param f - Filters: team, session, errors only, and how many to return (default 50).
 * @returns Trace rows, newest first.
 */
export async function recentTraces(db: Db, f: TraceFilter = {}) {
  return db.query(
    `SELECT * FROM traces
      WHERE ($1::text IS NULL OR team_id = $1) AND ($2::text IS NULL OR session_id = $2) AND (NOT $3 OR status >= 400)
      ORDER BY created_at DESC LIMIT $4`,
    [f.teamId ?? null, f.sessionId ?? null, f.errorsOnly ?? false, f.limit ?? 50],
  );
}

/**
 * Reads one trace.
 * @param db - The database.
 * @param requestId - The request id.
 * @returns The trace row, or null.
 */
export async function getTrace(db: Db, requestId: string) {
  const rows = await db.query(`SELECT * FROM traces WHERE request_id = $1`, [requestId]);
  return rows[0] ?? null;
}

/**
 * Shadow traffic (G3): each shadow trace next to the real answer it copied.
 * @param db - The database.
 * @param limit - The most rows to return.
 * @returns Rows with both providers' latency, cost and answer, newest first.
 */
export async function shadowComparisons(db: Db, limit = 20) {
  return db.query(
    `SELECT s.request_id, p.request_id AS primary_id, s.provider AS shadow_provider, s.latency_ms AS shadow_ms, s.status AS shadow_status,
            s.response_preview AS shadow_text, p.provider AS primary_provider, p.latency_ms AS primary_ms, p.response_preview AS primary_text,
            s.cost_inr_micro AS shadow_cost, p.cost_inr_micro AS primary_cost, s.created_at
       FROM traces s LEFT JOIN traces p ON p.request_id = replace(s.request_id, ':shadow', '')
      WHERE s.shadow ORDER BY s.created_at DESC LIMIT $1`,
    [limit],
  );
}

import { AGENT_TEAM_ID, drainTraces, getRuntime, recentTraces } from "@tomato/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/agent/traces?session=sess_...: the gateway traces of one agent run.
 * Only the agent team's traces are returned, and they hold redacted text only.
 * @param req - The request; its session query parameter picks the run.
 * @returns {traces: [...]}, newest first.
 */
export async function GET(req: Request) {
  const session = new URL(req.url).searchParams.get("session") ?? "";
  if (!/^sess_[\w-]{4,40}$/.test(session)) return Response.json({ traces: [] });
  const rt = getRuntime();
  await drainTraces(rt.queue, rt.db).catch(() => 0);
  const rows = await recentTraces(rt.db, { teamId: AGENT_TEAM_ID, sessionId: session, limit: 50 });
  return Response.json({
    traces: rows.map((t) => ({
      requestId: t.request_id, createdAt: t.created_at, status: t.status, provider: t.provider, model: t.model,
      latencyMs: t.latency_ms, overheadMs: t.overhead_ms, promptTokens: t.prompt_tokens, completionTokens: t.completion_tokens,
      costInr: Number(t.cost_inr_micro) / 1e6, fallback: t.fallback, attempts: t.attempts, guardrails: t.guardrails, response: t.response_preview,
    })),
  });
}

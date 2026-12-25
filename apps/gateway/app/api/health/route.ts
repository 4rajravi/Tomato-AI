import { getRuntime } from "@tomato/core";

export const dynamic = "force-dynamic";

/**
 * GET /api/health: liveness plus each provider's circuit-breaker state.
 * @returns {ok, providers: [{name, model, configured, breaker}]}.
 */
export async function GET() {
  const { providers, breaker } = getRuntime();
  const list = await Promise.all(
    providers.map(async (p) => ({
      name: p.name,
      model: p.model,
      configured: p.available,
      breaker: await breaker.status(p.name).catch(() => "unknown"),
    })),
  );
  return Response.json({ ok: true, providers: list });
}

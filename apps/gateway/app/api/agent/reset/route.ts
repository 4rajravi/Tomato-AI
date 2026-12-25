import { getRuntime, seedShop } from "@tomato/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/agent/reset: reloads the demo orders (dates relative to now) and clears refunds.
 * @returns {ok: true}.
 */
export async function POST() {
  await seedShop(getRuntime().db);
  return Response.json({ ok: true });
}

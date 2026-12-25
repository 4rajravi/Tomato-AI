import { getRuntime, handleUsage } from "@tomato/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /v1/usage with a team key: month-to-date ₹ spend and tokens.
 * @param req - The request (its Authorization header).
 * @returns The team's spend and budgets.
 */
export async function GET(req: Request) {
  const { store, limits } = getRuntime();
  return handleUsage(req, store, limits);
}

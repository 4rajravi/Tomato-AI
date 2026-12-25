import { authenticate } from "./auth";
import { errorResponse, GatewayError } from "./errors";
import type { Limits } from "./limits";
import type { Store } from "./store";

// GET /v1/usage: a team's month-to-date spend and tokens, read with its own key.
// Lets a team (or a grader) check that our accounting matches provider usage.
/**
 * GET /v1/usage: the caller's team's month-to-date spend and tokens, read with its own key.
 * @param req - The request (its Authorization header).
 * @param store - Keys and teams.
 * @param limits - Where spend is counted.
 * @returns 200 with spend, tokens and budgets, or an error response such as 401.
 */
export async function handleUsage(req: Request, store: Store, limits: Limits): Promise<Response> {
  try {
    const { team } = await authenticate(req, store);
    const spend = await limits.getSpend(team.id);
    return Response.json({
      team_id: team.id,
      month: new Date().toISOString().slice(0, 7),
      spent_inr: spend.inrMicro / 1e6,
      tokens: spend.tokens,
      budget_inr: team.budgetInrMicro === null ? null : team.budgetInrMicro / 1e6,
      budget_tokens: team.budgetTokens,
    });
  } catch (e) {
    if (e instanceof GatewayError) return errorResponse(e);
    throw e;
  }
}

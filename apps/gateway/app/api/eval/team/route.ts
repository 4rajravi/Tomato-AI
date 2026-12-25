import { getRuntime, handleEvalTeam } from "@tomato/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/eval/team: grader test hook, creates a team and key (needs EVAL_HOOKS_ENABLED).
 * @param req - Optional {rpm, budget_inr, blocked_topics}.
 * @returns {api_key, team_id}.
 */
export async function POST(req: Request) {
  return handleEvalTeam(req, getRuntime().store, process.env);
}

import { getRuntime, handleEvalProviders } from "@tomato/core";

export const dynamic = "force-dynamic";

/**
 * GET /api/eval/providers: grader test hook, the names X-Tomato-Chaos accepts (needs EVAL_HOOKS_ENABLED).
 * @returns {providers: [...]}.
 */
export function GET() {
  return handleEvalProviders(process.env, getRuntime().providers);
}

import { errorResponse, GatewayError } from "./errors";
import { generateApiKey } from "./keys";
import type { Provider } from "./providers";
import type { Store } from "./store";

// Test hooks the graders' automated tests call. Names and shapes are fixed by
// the brief. They only work when EVAL_HOOKS_ENABLED=true.

const DEFAULT_RPM = 60;

function hooksEnabled(env: Record<string, string | undefined>) {
  return env.EVAL_HOOKS_ENABLED === "true";
}

const notFound = () => errorResponse(new GatewayError(404, "Not found.", "invalid_request_error", "not_found"));

/** POST /api/eval/team  body: optional {rpm, budget_inr, blocked_topics}  ->  {api_key} */
export async function handleEvalTeam(req: Request, store: Store, env: Record<string, string | undefined>): Promise<Response> {
  if (!hooksEnabled(env)) return notFound();
  let body: Record<string, unknown> = {};
  const text = await req.text();
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return errorResponse(new GatewayError(400, "Body must be JSON."));
    }
  }

  const rpm = body.rpm === undefined || body.rpm === null ? DEFAULT_RPM : Number(body.rpm);
  if (!Number.isInteger(rpm) || rpm <= 0) return errorResponse(new GatewayError(400, "'rpm' must be a positive integer."));

  let budgetInrMicro: number | null = null;
  if (body.budget_inr !== undefined && body.budget_inr !== null) {
    const inr = Number(body.budget_inr);
    if (!Number.isFinite(inr) || inr < 0) return errorResponse(new GatewayError(400, "'budget_inr' must be a non-negative number."));
    budgetInrMicro = Math.round(inr * 1_000_000);
  }

  const topics = body.blocked_topics ?? [];
  if (!Array.isArray(topics) || !topics.every((t) => typeof t === "string")) {
    return errorResponse(new GatewayError(400, "'blocked_topics' must be an array of strings."));
  }

  const k = generateApiKey();
  const { team } = await store.createTeamWithKey(
    {
      name: `eval-team-${new Date().toISOString()}`,
      budgetInrMicro,
      budgetTokens: null,
      blockedTopics: topics as string[],
      defaultPolicy: "cheapest",
    },
    { hash: k.hash, prefix: k.prefix, rpm },
  );
  return Response.json({ api_key: k.key, team_id: team.id }, { status: 201 });
}

/**
 * GET /api/eval/providers  ->  {providers: [...]}: the names X-Tomato-Chaos accepts.
 * Lists the real providers that are configured (have a key), since only those
 * can actually serve traffic. The mock provider is never listed.
 */
export function handleEvalProviders(env: Record<string, string | undefined>, providers: Provider[]): Response {
  if (!hooksEnabled(env)) return notFound();
  const real = providers.filter((p) => p.name !== "mock");
  const configured = real.filter((p) => p.available);
  return Response.json({ providers: (configured.length ? configured : real).map((p) => p.name) });
}

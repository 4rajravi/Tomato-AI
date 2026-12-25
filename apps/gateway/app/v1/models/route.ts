import { getRuntime, POLICIES } from "@tomato/core";

export const dynamic = "force-dynamic";

/**
 * GET /v1/models: OpenAI-style list of the model names the gateway accepts.
 * @returns "auto", the policy names and each provider/model.
 */
export function GET() {
  const { providers } = getRuntime();
  const names = ["auto", ...POLICIES, ...providers.map((p) => `${p.name}/${p.model}`)];
  return Response.json({
    object: "list",
    data: names.map((id) => ({ id, object: "model", created: 0, owned_by: "tomato" })),
  });
}

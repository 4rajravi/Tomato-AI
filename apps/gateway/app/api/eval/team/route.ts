import { getRuntime, handleEvalTeam } from "@tomato/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handleEvalTeam(req, getRuntime().store, process.env);
}

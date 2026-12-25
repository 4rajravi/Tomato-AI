import { handleChatCompletion } from "@tomato/core";
import { gatewayDeps } from "../../../../lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // long streams

/**
 * POST /v1/chat/completions: hands the request to the core gateway.
 * @param req - The OpenAI-style chat request.
 * @returns The completion (JSON or stream) or an error response.
 */
export async function POST(req: Request) {
  return handleChatCompletion(req, gatewayDeps());
}

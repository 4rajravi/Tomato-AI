import { handleChatCompletion } from "@tomato/core";
import { gatewayDeps } from "../../../../lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // long streams

export async function POST(req: Request) {
  return handleChatCompletion(req, gatewayDeps());
}

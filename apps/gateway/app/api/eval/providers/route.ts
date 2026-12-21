import { getRuntime, handleEvalProviders } from "@tomato/core";

export const dynamic = "force-dynamic";

export function GET() {
  return handleEvalProviders(process.env, getRuntime().providers);
}

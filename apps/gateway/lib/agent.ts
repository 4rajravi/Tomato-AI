import { ensureAgentTeam, getRuntime } from "@tomato/core";

/** The secret the agent's gateway key is derived from. No secret = agent off. */
export function agentSecret(): string | null {
  return process.env.AGENT_SECRET || process.env.ADMIN_PASSWORD || null;
}

let keyPromise: Promise<string> | null = null;
/** Makes sure the agent's team and key exist (idempotent), once per instance. */
export function agentGatewayKey(secret: string): Promise<string> {
  keyPromise ??= ensureAgentTeam(getRuntime().db, secret).catch((e) => {
    keyPromise = null;
    throw e;
  });
  return keyPromise;
}

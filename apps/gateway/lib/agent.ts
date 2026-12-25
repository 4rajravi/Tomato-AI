import { ensureAgentTeam, getRuntime } from "@tomato/core";

/**
 * The secret the agent's gateway key is derived from. No secret means the agent is off.
 * @returns AGENT_SECRET, else ADMIN_PASSWORD, else null.
 */
export function agentSecret(): string | null {
  return process.env.AGENT_SECRET || process.env.ADMIN_PASSWORD || null;
}

let keyPromise: Promise<string> | null = null;
/**
 * Makes sure the agent's team and key exist (safe to repeat), once per instance.
 * @param secret - The server secret.
 * @returns The agent's API key.
 */
export function agentGatewayKey(secret: string): Promise<string> {
  keyPromise ??= ensureAgentTeam(getRuntime().db, secret).catch((e) => {
    keyPromise = null;
    throw e;
  });
  return keyPromise;
}

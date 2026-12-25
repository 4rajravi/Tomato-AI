import { createHash, randomBytes } from "node:crypto";

// API keys look like "tmt_<43 url-safe chars>". We store only the SHA-256 hash,
// so a database leak does not leak usable keys. The prefix is kept for display.

/**
 * Creates a new random API key.
 * @returns The key itself (shown to the user once), its SHA-256 hash (stored) and a short prefix (for display).
 */
export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = "tmt_" + randomBytes(32).toString("base64url");
  return { key, hash: hashKey(key), prefix: key.slice(0, 10) };
}

/**
 * Hashes an API key with SHA-256.
 * @param key - The full key.
 * @returns The hex hash, which is what the database stores.
 */
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Creates a random id such as "team_Ab3...".
 * @param prefix - Text before the underscore, e.g. "team" or "req".
 * @returns The id.
 */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

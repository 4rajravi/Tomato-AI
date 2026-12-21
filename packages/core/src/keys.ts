import { createHash, randomBytes } from "node:crypto";

// API keys look like "tmt_<43 url-safe chars>". We store only the SHA-256 hash,
// so a database leak does not leak usable keys. The prefix is kept for display.

export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = "tmt_" + randomBytes(32).toString("base64url");
  return { key, hash: hashKey(key), prefix: key.slice(0, 10) };
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

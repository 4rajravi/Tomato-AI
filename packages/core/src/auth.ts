import { GatewayError } from "./errors";
import { hashKey } from "./keys";
import type { Store } from "./store";
import type { ApiKeyRecord, Team } from "./types";

// Key lookup: hash the bearer key, then check a 30 s in-memory cache before
// asking the store. The cache keeps Postgres off the hot path for busy keys.

const TTL_MS = 30_000;
const cache = new Map<string, { value: { key: ApiKeyRecord; team: Team }; expires: number }>();

export async function authenticate(req: Request, store: Store): Promise<{ key: ApiKeyRecord; team: Team }> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) throw new GatewayError(401, "Missing API key. Send it as 'Authorization: Bearer <key>'.", "authentication_error", "missing_api_key");
  const hash = hashKey(match[1]!.trim());

  const hit = cache.get(hash);
  if (hit && hit.expires > Date.now()) return hit.value;

  const found = await store.findKeyByHash(hash);
  if (!found || found.key.status !== "active") {
    throw new GatewayError(401, "Invalid API key.", "authentication_error", "invalid_api_key");
  }
  cache.set(hash, { value: found, expires: Date.now() + TTL_MS });
  return found;
}

/** For tests. */
export function clearAuthCache() {
  cache.clear();
}

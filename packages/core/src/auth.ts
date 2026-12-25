import { GatewayError } from "./errors";
import { hashKey } from "./keys";
import type { Store } from "./store";
import type { ApiKeyRecord, Team } from "./types";

// Key lookup: hash the bearer key, then check a 30 s in-memory cache before
// asking the store. The cache keeps Postgres off the hot path for busy keys.

const TTL_MS = 30_000;

// Kept on globalThis: Next.js can load this module once per route bundle in
// the same process, and all copies must share one cache and one listener list.
interface AuthState {
  cache: Map<string, { value: { key: ApiKeyRecord; team: Team }; expires: number }>;
  listeners: (() => void)[];
  seen: number | null;
}
const G = globalThis as unknown as { __tomatoAuth?: AuthState };
const state: AuthState = (G.__tomatoAuth ??= { cache: new Map(), listeners: [], seen: null });
const cache = state.cache;

/**
 * Finds the API key and team behind a request's `Authorization: Bearer <key>` header.
 * Uses a 30 s in-memory cache before asking the store.
 * @param req - The incoming request; only its Authorization header is read.
 * @param store - Where keys and teams are stored (Postgres or memory).
 * @returns The active key and its team.
 * @throws GatewayError 401 when the header is missing or the key is unknown or revoked.
 */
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

/**
 * Drops every cached key and team, so the next request reads fresh settings.
 * @returns Nothing.
 */
export function clearAuthCache() {
  cache.clear();
}

// ---- config version ---------------------------------------------------------
// Admin changes (team settings, prompt promotion) bump a counter in Redis. The
// gateway reads it in the same Redis round trip as the rate limit, and when it
// moves, every in-memory cache on this instance is dropped. So a change takes
// effect on the next request everywhere, with no deploy and no extra latency.

/**
 * Registers a function to run whenever an admin change is detected (see syncConfigVersion).
 * Other modules use it to clear their own caches.
 * @param fn - Called with no arguments each time the config version moves.
 * @returns Nothing.
 */
export function onConfigChange(fn: () => void) {
  state.listeners.push(fn);
}

/**
 * Compares the config version read from Redis with the last one this instance saw.
 * When it moved, clears the auth cache and runs every onConfigChange listener.
 * @param version - The current value of the Redis `cfg:version` counter.
 * @returns true if the version changed (caches were cleared), false otherwise.
 */
export function syncConfigVersion(version: number): boolean {
  if (state.seen === null) {
    state.seen = version;
    return false;
  }
  if (version === state.seen) return false;
  state.seen = version;
  cache.clear();
  for (const fn of state.listeners) fn();
  return true;
}

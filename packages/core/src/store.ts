import { newId } from "./keys";
import { DEFAULT_CACHE, type ApiKeyRecord, type Team } from "./types";

// The control-plane data the hot path reads: teams and API keys.
// The app uses Postgres (pg-store.ts: Neon in production, PGlite locally).
// MemoryStore is a minimal in-memory version for fast unit tests.

export interface NewTeam {
  name: string;
  budgetInrMicro: number | null;
  budgetTokens: number | null;
  blockedTopics: string[];
  defaultPolicy: Team["defaultPolicy"];
  cache?: Team["cache"];
}

export interface Store {
  /**
   * Creates a team and its first API key together.
   * @param team - The new team's settings.
   * @param key - The key's hash, display prefix and requests-per-minute limit.
   * @returns The saved team and key.
   */
  createTeamWithKey(team: NewTeam, key: { hash: string; prefix: string; rpm: number }): Promise<{ team: Team; key: ApiKeyRecord }>;
  /**
   * Finds an API key and its team.
   * @param hash - SHA-256 of the key.
   * @returns The key and team, or null when not found.
   */
  findKeyByHash(hash: string): Promise<{ key: ApiKeyRecord; team: Team } | null>;
}

/** In-memory Store for fast unit tests. */
export class MemoryStore implements Store {
  private teams = new Map<string, Team>();
  private keys = new Map<string, ApiKeyRecord>(); // by hash

  /**
   * Memory version of Store.createTeamWithKey.
   * @param t - Team settings.
   * @param k - Key hash, prefix and rpm.
   * @returns The team and key.
   */
  async createTeamWithKey(t: NewTeam, k: { hash: string; prefix: string; rpm: number }) {
    const team: Team = { id: newId("team"), shadowProvider: null, ab: null, ...t, cache: t.cache ?? DEFAULT_CACHE };
    const key: ApiKeyRecord = { id: newId("key"), teamId: team.id, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
    this.teams.set(team.id, team);
    this.keys.set(k.hash, key);
    return { team, key };
  }

  /**
   * Memory version of Store.findKeyByHash.
   * @param hash - Key hash.
   * @returns The key and team, or null.
   */
  async findKeyByHash(hash: string) {
    const key = this.keys.get(hash);
    if (!key) return null;
    const team = this.teams.get(key.teamId);
    return team ? { key, team } : null;
  }
}

/**
 * For tests: changes a team's settings in place.
 * @param store - The memory store.
 * @param teamId - The team.
 * @param patch - Fields to change.
 * @returns Nothing.
 */
export function patchTeam(store: MemoryStore, teamId: string, patch: Partial<Team>) {
  const t = (store as any).teams.get(teamId) as Team | undefined;
  if (t) Object.assign(t, patch);
}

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
  createTeamWithKey(team: NewTeam, key: { hash: string; prefix: string; rpm: number }): Promise<{ team: Team; key: ApiKeyRecord }>;
  findKeyByHash(hash: string): Promise<{ key: ApiKeyRecord; team: Team } | null>;
}

export class MemoryStore implements Store {
  private teams = new Map<string, Team>();
  private keys = new Map<string, ApiKeyRecord>(); // by hash

  async createTeamWithKey(t: NewTeam, k: { hash: string; prefix: string; rpm: number }) {
    const team: Team = { id: newId("team"), shadowProvider: null, ab: null, ...t, cache: t.cache ?? DEFAULT_CACHE };
    const key: ApiKeyRecord = { id: newId("key"), teamId: team.id, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
    this.teams.set(team.id, team);
    this.keys.set(k.hash, key);
    return { team, key };
  }

  async findKeyByHash(hash: string) {
    const key = this.keys.get(hash);
    if (!key) return null;
    const team = this.teams.get(key.teamId);
    return team ? { key, team } : null;
  }
}

/** For tests: change a team in place. */
export function patchTeam(store: MemoryStore, teamId: string, patch: Partial<Team>) {
  const t = (store as any).teams.get(teamId) as Team | undefined;
  if (t) Object.assign(t, patch);
}

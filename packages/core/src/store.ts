import type { ApiKeyRecord, Team } from "./types";

// The control-plane data the gateway reads: teams and API keys.
// Production uses Postgres (pg-store.ts). Tests and local dev without a
// DATABASE_URL use this in-memory version, which forgets everything on restart.

export interface NewTeam {
  name: string;
  budgetInrMicro: number | null;
  budgetTokens: number | null;
  blockedTopics: string[];
  defaultPolicy: Team["defaultPolicy"];
}

export interface Store {
  createTeamWithKey(team: NewTeam, key: { hash: string; prefix: string; rpm: number }): Promise<{ team: Team; key: ApiKeyRecord }>;
  findKeyByHash(hash: string): Promise<{ key: ApiKeyRecord; team: Team } | null>;
}

export class MemoryStore implements Store {
  private teams = new Map<string, Team>();
  private keys = new Map<string, ApiKeyRecord>(); // by hash
  private seq = 0;

  async createTeamWithKey(t: NewTeam, k: { hash: string; prefix: string; rpm: number }) {
    const team: Team = { id: `team_${++this.seq}`, ...t };
    const key: ApiKeyRecord = { id: `key_${this.seq}`, teamId: team.id, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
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

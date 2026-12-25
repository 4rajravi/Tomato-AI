import type { Db } from "./db";
import { newId } from "./keys";
import type { NewTeam, Store } from "./store";
import { POLICIES } from "./router";
import type { ApiKeyRecord, PolicyName, Team } from "./types";

// Postgres implementation of the Store, plus the admin operations the admin UI
// uses (list/update teams, create/revoke keys). Works on Neon and on PGlite.

export interface TeamRow extends Team {
  createdAt: string;
  keyCount: number;
}

export interface KeyRow extends ApiKeyRecord {
  createdAt: string;
}

export interface TeamPatch {
  name?: string;
  budgetInrMicro?: number | null;
  budgetTokens?: number | null;
  blockedTopics?: string[];
  defaultPolicy?: PolicyName;
  cache?: Partial<Team["cache"]>;
  shadowProvider?: string | null;
  ab?: Team["ab"];
}

const TEAM_COLUMNS = `t.id AS team_id, t.name, t.budget_inr_micro, t.budget_tokens, t.blocked_topics, t.default_policy,
  t.cache_enabled, t.cache_threshold, t.cache_ttl_s, t.shadow_provider, t.ab_provider, t.ab_percent, t.created_at AS team_created_at`;

/**
 * Turns a database row (selected with TEAM_COLUMNS) into a Team.
 * @param r - The row.
 * @returns The team.
 */
export function teamFromRow(r: Record<string, any>): Team {
  return {
    id: r.team_id,
    name: r.name,
    budgetInrMicro: r.budget_inr_micro === null ? null : Number(r.budget_inr_micro),
    budgetTokens: r.budget_tokens === null ? null : Number(r.budget_tokens),
    blockedTopics: r.blocked_topics ?? [],
    defaultPolicy: r.default_policy,
    cache: { enabled: r.cache_enabled, threshold: Number(r.cache_threshold), ttlSeconds: Number(r.cache_ttl_s) },
    shadowProvider: r.shadow_provider ?? null,
    ab: r.ab_provider && Number(r.ab_percent) > 0 ? { provider: r.ab_provider, percent: Number(r.ab_percent) } : null,
  };
}

/** The Store on Postgres (Neon or PGlite), plus the admin operations the admin UI uses. */
export class PgStore implements Store {
  /** @param db - The database. */
  constructor(public db: Db) {}

  /**
   * Creates a team and its first key in one SQL statement, so both are saved or neither is.
   * @param t - Team settings.
   * @param k - The key's hash, display prefix and rpm.
   * @param ids - Fixed ids to use (for the seeded agent team); random ones otherwise.
   * @returns The saved team and key.
   */
  async createTeamWithKey(t: NewTeam, k: { hash: string; prefix: string; rpm: number }, ids?: { teamId?: string; keyId?: string }) {
    const teamId = ids?.teamId ?? newId("team");
    const keyId = ids?.keyId ?? newId("key");
    const cache = t.cache ?? { enabled: true, threshold: 0.9, ttlSeconds: 3600 };
    // One statement, so the team and its key are created together or not at all.
    await this.db.query(
      `WITH t AS (
         INSERT INTO teams (id, name, budget_inr_micro, budget_tokens, blocked_topics, default_policy, cache_enabled, cache_threshold, cache_ttl_s)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id
       )
       INSERT INTO api_keys (id, team_id, key_prefix, key_hash, rpm) SELECT $10, t.id, $11, $12, $13 FROM t`,
      [teamId, t.name, t.budgetInrMicro, t.budgetTokens, t.blockedTopics, t.defaultPolicy, cache.enabled, cache.threshold, cache.ttlSeconds, keyId, k.prefix, k.hash, k.rpm],
    );
    const team: Team = { id: teamId, ...t, cache, shadowProvider: null, ab: null };
    const key: ApiKeyRecord = { id: keyId, teamId, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
    return { team, key };
  }

  /**
   * Finds an API key and its team in one query.
   * @param hash - SHA-256 of the key.
   * @returns The key and team, or null when not found.
   */
  async findKeyByHash(hash: string) {
    const rows = await this.db.query(
      `SELECT k.id AS key_id, k.key_prefix, k.rpm, k.status, ${TEAM_COLUMNS}
         FROM api_keys k JOIN teams t ON t.id = k.team_id
        WHERE k.key_hash = $1`,
      [hash],
    );
    const r = rows[0];
    if (!r) return null;
    return { key: { id: r.key_id, teamId: r.team_id, keyPrefix: r.key_prefix, rpm: r.rpm, status: r.status }, team: teamFromRow(r) };
  }

  // ---- admin ---------------------------------------------------------------

  /**
   * Lists teams for the admin UI, newest first (at most 200), with their active key counts.
   * @returns The teams.
   */
  async listTeams(): Promise<TeamRow[]> {
    const rows = await this.db.query(
      `SELECT ${TEAM_COLUMNS}, (SELECT count(*) FROM api_keys k WHERE k.team_id = t.id AND k.status = 'active') AS key_count
         FROM teams t ORDER BY t.created_at DESC LIMIT 200`,
    );
    return rows.map((r) => ({ ...teamFromRow(r), createdAt: new Date(r.team_created_at).toISOString(), keyCount: Number(r.key_count) }));
  }

  /**
   * Reads one team.
   * @param id - The team id.
   * @returns The team, or null when not found.
   */
  async getTeam(id: string): Promise<Team | null> {
    const rows = await this.db.query(`SELECT ${TEAM_COLUMNS} FROM teams t WHERE t.id = $1`, [id]);
    return rows[0] ? teamFromRow(rows[0]) : null;
  }

  /**
   * Changes the fields of a team that the patch sets; other fields stay as they are.
   * @param id - The team id.
   * @param p - The fields to change.
   * @returns Nothing.
   * @throws Error for an unknown routing policy.
   */
  async updateTeam(id: string, p: TeamPatch): Promise<void> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    /**
     * Adds one "column = $n" to the UPDATE.
     * @param col - Column name.
     * @param v - New value.
     * @returns Nothing.
     */
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (p.name !== undefined) set("name", p.name);
    if (p.budgetInrMicro !== undefined) set("budget_inr_micro", p.budgetInrMicro);
    if (p.budgetTokens !== undefined) set("budget_tokens", p.budgetTokens);
    if (p.blockedTopics !== undefined) set("blocked_topics", p.blockedTopics);
    if (p.defaultPolicy !== undefined) {
      if (!POLICIES.includes(p.defaultPolicy)) throw new Error(`unknown policy ${p.defaultPolicy}`);
      set("default_policy", p.defaultPolicy);
    }
    if (p.cache?.enabled !== undefined) set("cache_enabled", p.cache.enabled);
    if (p.cache?.threshold !== undefined) set("cache_threshold", p.cache.threshold);
    if (p.cache?.ttlSeconds !== undefined) set("cache_ttl_s", p.cache.ttlSeconds);
    if (p.shadowProvider !== undefined) set("shadow_provider", p.shadowProvider);
    if (p.ab !== undefined) {
      set("ab_provider", p.ab?.provider ?? null);
      set("ab_percent", p.ab?.percent ?? 0);
    }
    if (!sets.length) return;
    vals.push(id);
    await this.db.query(`UPDATE teams SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  }

  /**
   * Adds another API key to a team.
   * @param teamId - The team.
   * @param k - The key's hash, display prefix and rpm.
   * @returns The saved key.
   */
  async createKey(teamId: string, k: { hash: string; prefix: string; rpm: number }): Promise<ApiKeyRecord> {
    const id = newId("key");
    await this.db.query(`INSERT INTO api_keys (id, team_id, key_prefix, key_hash, rpm) VALUES ($1, $2, $3, $4, $5)`, [id, teamId, k.prefix, k.hash, k.rpm]);
    return { id, teamId, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
  }

  /**
   * Lists a team's keys, newest first, including revoked ones.
   * @param teamId - The team.
   * @returns The keys (never the key text, only the prefix).
   */
  async listKeys(teamId: string): Promise<KeyRow[]> {
    const rows = await this.db.query(`SELECT * FROM api_keys WHERE team_id = $1 ORDER BY created_at DESC`, [teamId]);
    return rows.map((r) => ({ id: r.id, teamId: r.team_id, keyPrefix: r.key_prefix, rpm: r.rpm, status: r.status, createdAt: new Date(r.created_at).toISOString() }));
  }

  /**
   * Changes a key's rpm limit or status.
   * @param keyId - The key id.
   * @param p - New rpm and/or status ("revoked" stops the key working).
   * @returns Nothing.
   */
  async updateKey(keyId: string, p: { rpm?: number; status?: "active" | "revoked" }): Promise<void> {
    if (p.rpm !== undefined) await this.db.query(`UPDATE api_keys SET rpm = $1 WHERE id = $2`, [p.rpm, keyId]);
    if (p.status !== undefined) await this.db.query(`UPDATE api_keys SET status = $1 WHERE id = $2`, [p.status, keyId]);
  }
}

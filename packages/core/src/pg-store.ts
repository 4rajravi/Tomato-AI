import { neon } from "@neondatabase/serverless";
import { newId } from "./keys";
import type { NewTeam, Store } from "./store";
import type { ApiKeyRecord, Team } from "./types";
import { SCHEMA_SQL } from "./schema";

// Postgres (Neon) implementation of the Store. Uses Neon's HTTP driver, which
// needs no connection pool and suits short-lived serverless functions.
// The schema is created on first use (idempotent), so a fresh database works
// without a manual migration step.

export class PgStore implements Store {
  private sql;
  private ready: Promise<void> | null = null;

  constructor(databaseUrl: string) {
    this.sql = neon(databaseUrl);
  }

  private ensureSchema(): Promise<void> {
    this.ready ??= (async () => {
      for (const stmt of SCHEMA_SQL) await this.sql.query(stmt);
    })().catch((e) => {
      this.ready = null; // retry on the next request
      throw e;
    });
    return this.ready;
  }

  async createTeamWithKey(t: NewTeam, k: { hash: string; prefix: string; rpm: number }) {
    await this.ensureSchema();
    const teamId = newId("team");
    const keyId = newId("key");
    // Neon's HTTP driver runs these as one transaction.
    await this.sql.transaction([
      this.sql.query(
        `INSERT INTO teams (id, name, budget_inr_micro, budget_tokens, blocked_topics, default_policy)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [teamId, t.name, t.budgetInrMicro, t.budgetTokens, t.blockedTopics, t.defaultPolicy],
      ),
      this.sql.query(
        `INSERT INTO api_keys (id, team_id, key_prefix, key_hash, rpm) VALUES ($1, $2, $3, $4, $5)`,
        [keyId, teamId, k.prefix, k.hash, k.rpm],
      ),
    ]);
    const team: Team = { id: teamId, ...t };
    const key: ApiKeyRecord = { id: keyId, teamId, keyPrefix: k.prefix, rpm: k.rpm, status: "active" };
    return { team, key };
  }

  async findKeyByHash(hash: string) {
    await this.ensureSchema();
    const rows = (await this.sql.query(
      `SELECT k.id AS key_id, k.key_prefix, k.rpm, k.status,
              t.id AS team_id, t.name, t.budget_inr_micro, t.budget_tokens, t.blocked_topics, t.default_policy
         FROM api_keys k JOIN teams t ON t.id = k.team_id
        WHERE k.key_hash = $1`,
      [hash],
    )) as Record<string, any>[];
    const r = rows[0];
    if (!r) return null;
    return {
      key: { id: r.key_id, teamId: r.team_id, keyPrefix: r.key_prefix, rpm: r.rpm, status: r.status },
      team: {
        id: r.team_id,
        name: r.name,
        budgetInrMicro: r.budget_inr_micro === null ? null : Number(r.budget_inr_micro),
        budgetTokens: r.budget_tokens === null ? null : Number(r.budget_tokens),
        blockedTopics: r.blocked_topics ?? [],
        defaultPolicy: r.default_policy,
      },
    };
  }
}

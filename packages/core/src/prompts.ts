import { onConfigChange } from "./auth";
import type { Db } from "./db";
import { GatewayError } from "./errors";

// Prompt registry (M6).
//
// A prompt has numbered versions (v1, v2, ...) and exactly one LIVE version.
// Callers name the prompt, not the text:
//
//   POST /v1/chat/completions
//   { "model": "auto", "prompt": { "id": "order-intent", "variables": { "shop": "Tomato" } },
//     "messages": [{ "role": "user", "content": "where is my parcel?" }] }
//
// The gateway renders the live version ({{variables}} filled in) and puts it
// first as a system message. Promoting v2 in the admin UI changes what every
// caller gets on their next request, with no deploy: promote() bumps the config
// version in Redis, and every instance drops its cached copy (see auth.ts).
// Pin a version with "version": 1 to compare or roll back.

export interface PromptVersion {
  promptId: string;
  version: number;
  template: string;
  notes: string;
  createdAt: string;
}

export interface PromptSummary {
  id: string;
  description: string;
  liveVersion: number;
  versions: PromptVersion[];
}

export interface PromptRef {
  id: string;
  version?: number;
  variables?: Record<string, unknown>;
}

const VAR = /\{\{\s*([\w.-]+)\s*\}\}/g;

export function templateVariables(template: string): string[] {
  return [...new Set([...template.matchAll(VAR)].map((m) => m[1]!))];
}

/** Fills {{name}} placeholders. Every placeholder must have a value. */
export function renderTemplate(template: string, vars: Record<string, unknown> = {}): string {
  const missing = templateVariables(template).filter((v) => vars[v] === undefined || vars[v] === null);
  if (missing.length) {
    throw new GatewayError(400, `Prompt variables missing: ${missing.join(", ")}.`, "invalid_request_error", "prompt_variables_missing");
  }
  return template.replace(VAR, (_, name: string) => String(vars[name]));
}

export class PromptRegistry {
  // id -> live version, cached per instance; cleared when the config version moves.
  private live = new Map<string, { version: PromptVersion; expires: number }>();

  constructor(private db: Db, private bumpConfig: () => Promise<void>) {
    onConfigChange(() => this.live.clear());
  }

  async create(id: string, template: string, description = "", notes = ""): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) throw new Error("Prompt id: lowercase letters, digits and dashes.");
    await this.db.query(`INSERT INTO prompts (id, description, live_version) VALUES ($1, $2, 1)`, [id, description]);
    await this.db.query(`INSERT INTO prompt_versions (prompt_id, version, template, notes) VALUES ($1, 1, $2, $3)`, [id, template, notes]);
  }

  /** Adds the next version. It is NOT live until promoted. */
  async addVersion(id: string, template: string, notes = ""): Promise<number> {
    const rows = await this.db.query(
      `INSERT INTO prompt_versions (prompt_id, version, template, notes)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3 FROM prompt_versions WHERE prompt_id = $1
       RETURNING version`,
      [id, template, notes],
    );
    return Number(rows[0]!.version);
  }

  async promote(id: string, version: number): Promise<void> {
    const rows = await this.db.query(
      `UPDATE prompts SET live_version = $2 WHERE id = $1
         AND EXISTS (SELECT 1 FROM prompt_versions WHERE prompt_id = $1 AND version = $2) RETURNING id`,
      [id, version],
    );
    if (!rows.length) throw new Error(`No version ${version} of prompt ${id}.`);
    this.live.delete(id);
    await this.bumpConfig(); // every other instance drops its cached copy
  }

  async list(): Promise<PromptSummary[]> {
    const prompts = await this.db.query(`SELECT * FROM prompts ORDER BY created_at`);
    const versions = await this.db.query(`SELECT * FROM prompt_versions ORDER BY prompt_id, version`);
    return prompts.map((p) => ({
      id: p.id,
      description: p.description,
      liveVersion: Number(p.live_version),
      versions: versions.filter((v) => v.prompt_id === p.id).map(toVersion),
    }));
  }

  async get(id: string, version?: number): Promise<PromptVersion | null> {
    const rows = version
      ? await this.db.query(`SELECT * FROM prompt_versions WHERE prompt_id = $1 AND version = $2`, [id, version])
      : await this.db.query(`SELECT v.* FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id AND v.version = p.live_version WHERE p.id = $1`, [id]);
    return rows[0] ? toVersion(rows[0]) : null;
  }

  /** The version a request should use: pinned, or the live one (cached for up to 60 s). */
  async resolve(ref: PromptRef): Promise<PromptVersion> {
    if (!ref.id || typeof ref.id !== "string") throw new GatewayError(400, "'prompt.id' must be a string.", "invalid_request_error", "invalid_prompt");
    let v: PromptVersion | null;
    if (ref.version !== undefined) {
      v = await this.get(ref.id, Number(ref.version));
    } else {
      const hit = this.live.get(ref.id);
      if (hit && hit.expires > Date.now()) return hit.version;
      v = await this.get(ref.id);
      if (v) this.live.set(ref.id, { version: v, expires: Date.now() + 60_000 });
    }
    if (!v) throw new GatewayError(404, `Prompt '${ref.id}'${ref.version ? ` version ${ref.version}` : ""} not found.`, "invalid_request_error", "prompt_not_found");
    return v;
  }
}

function toVersion(r: Record<string, any>): PromptVersion {
  return { promptId: r.prompt_id, version: Number(r.version), template: r.template, notes: r.notes, createdAt: new Date(r.created_at).toISOString() };
}

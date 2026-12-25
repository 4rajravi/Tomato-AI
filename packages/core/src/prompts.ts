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

/**
 * Lists the {{name}} placeholders in a template.
 * @param template - The prompt text.
 * @returns Each placeholder name once, in order of first use.
 */
export function templateVariables(template: string): string[] {
  return [...new Set([...template.matchAll(VAR)].map((m) => m[1]!))];
}

/**
 * Fills {{name}} placeholders in a template.
 * @param template - The prompt text.
 * @param vars - Values for the placeholders.
 * @returns The filled-in text.
 * @throws GatewayError 400 when a placeholder has no value.
 */
export function renderTemplate(template: string, vars: Record<string, unknown> = {}): string {
  const missing = templateVariables(template).filter((v) => vars[v] === undefined || vars[v] === null);
  if (missing.length) {
    throw new GatewayError(400, `Prompt variables missing: ${missing.join(", ")}.`, "invalid_request_error", "prompt_variables_missing");
  }
  return template.replace(VAR, (_, name: string) => String(vars[name]));
}

/** Stores prompts and their numbered versions in Postgres, and picks the version each request uses. */
export class PromptRegistry {
  // id -> live version, cached per instance; cleared when the config version moves.
  private live = new Map<string, { version: PromptVersion; expires: number }>();

  /**
   * @param db - Postgres with the prompts and prompt_versions tables.
   * @param bumpConfig - Tells every instance that config changed (used on promote).
   */
  constructor(private db: Db, private bumpConfig: () => Promise<void>) {
    onConfigChange(() => this.live.clear());
  }

  /**
   * Creates a prompt with its first version, which is live straight away.
   * @param id - Lowercase id with dashes, e.g. "order-intent".
   * @param template - Text of v1, with {{variables}}.
   * @param description - What the prompt is for.
   * @param notes - Notes on this version.
   * @returns Nothing.
   * @throws Error when the id is not valid or already exists.
   */
  async create(id: string, template: string, description = "", notes = ""): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) throw new Error("Prompt id: lowercase letters, digits and dashes.");
    await this.db.query(`INSERT INTO prompts (id, description, live_version) VALUES ($1, $2, 1)`, [id, description]);
    await this.db.query(`INSERT INTO prompt_versions (prompt_id, version, template, notes) VALUES ($1, 1, $2, $3)`, [id, template, notes]);
  }

  /**
   * Adds the next version of a prompt. It is not live until promoted.
   * @param id - The prompt id.
   * @param template - The new text.
   * @param notes - What changed in this version.
   * @returns The new version number.
   */
  async addVersion(id: string, template: string, notes = ""): Promise<number> {
    const rows = await this.db.query(
      `INSERT INTO prompt_versions (prompt_id, version, template, notes)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3 FROM prompt_versions WHERE prompt_id = $1
       RETURNING version`,
      [id, template, notes],
    );
    return Number(rows[0]!.version);
  }

  /**
   * Makes a version live for every caller, with no deploy: bumps the config version so all instances drop their cached copy.
   * @param id - The prompt id.
   * @param version - The version to make live.
   * @returns Nothing.
   * @throws Error when that version does not exist.
   */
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

  /**
   * Lists every prompt with all its versions.
   * @returns The prompts, oldest first.
   */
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

  /**
   * Reads one version of a prompt.
   * @param id - The prompt id.
   * @param version - The version to read; leave out for the live one.
   * @returns The version, or null when it does not exist.
   */
  async get(id: string, version?: number): Promise<PromptVersion | null> {
    const rows = version
      ? await this.db.query(`SELECT * FROM prompt_versions WHERE prompt_id = $1 AND version = $2`, [id, version])
      : await this.db.query(`SELECT v.* FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id AND v.version = p.live_version WHERE p.id = $1`, [id]);
    return rows[0] ? toVersion(rows[0]) : null;
  }

  /**
   * Picks the version a request should use: the pinned one, or the live one (cached for up to 60 s).
   * @param ref - The request's prompt field: id, optional version and variables.
   * @returns The prompt version.
   * @throws GatewayError 400 for a bad id, 404 when the prompt or version does not exist.
   */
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

/**
 * Turns a prompt_versions row into a PromptVersion.
 * @param r - The database row.
 * @returns The version.
 */
function toVersion(r: Record<string, any>): PromptVersion {
  return { promptId: r.prompt_id, version: Number(r.version), template: r.template, notes: r.notes, createdAt: new Date(r.created_at).toISOString() };
}

import { createHash } from "node:crypto";
import type { Redis } from "@upstash/redis";
import type { Db } from "./db";
import { messageText, normalizeDigits } from "./guardrails";
import type { FetchLike } from "./providers";
import type { ChatMessage, ChatRequest, Team } from "./types";

// Semantic cache (M4).
//
// Two layers, both scoped to ONE team (teams never see each other's answers):
//   1. Exact: Redis key of (team, context, normalised question). ~1 ms.
//   2. Semantic: the question is turned into a 256-number vector (an embedding)
//      and Postgres/pgvector finds the closest cached question for the same
//      team AND the same context. It is a hit only if it is similar enough
//      (team threshold, default 0.90) AND passes the entity guard.
//
// How it avoids wrong answers:
//   - Only deterministic requests are cached: no streaming, no tools,
//     temperature <= 0.3, one choice. Callers can opt out with X-Tomato-Cache: off.
//   - "Context" = everything except the last question (system prompt, earlier
//     turns, model, response_format, max_tokens), hashed. A hit needs the SAME
//     context, so the same question in a different conversation never matches.
//   - Entity guard: numbers, ids (anything with a digit), capitalised names,
//     quoted text, redacted PII placeholders and negations ("not", "never") must
//     be identical. "Refund order 1042" never matches "Refund order 1043", and
//     "Is it safe?" never matches "Is it not safe?".
//   - Entries expire (team TTL, default 1 h).

export interface Embedder {
  name: string;
  embed(text: string): Promise<number[] | null>;
}

export const EMBED_DIMS = 256;

function normalize(v: number[]): number[] {
  const len = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / len);
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const STOP = new Set("a an the is are was were be to of in on for and or what whats what's how do does did i me my you your it its this that can could would please tell".split(" "));

/**
 * A local, free embedder: hashes words and 3-letter pieces of words into 256
 * buckets. It catches rewordings that share words ("capital of France?" vs
 * "what's France's capital"), not true synonyms. Used when no Gemini key is set.
 */
export const hashEmbedder: Embedder = {
  name: "hash-v1",
  async embed(text) {
    const v = new Array<number>(EMBED_DIMS).fill(0);
    const words = normalizeDigits(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const w of words) {
      if (STOP.has(w)) continue;
      const h = fnv1a(w);
      v[h % EMBED_DIMS]! += h & 0x80000000 ? -1 : 1;
      const padded = `^${w}$`;
      for (let i = 0; i + 3 <= padded.length; i++) {
        const g = fnv1a(padded.slice(i, i + 3));
        v[g % EMBED_DIMS]! += (g & 0x80000000 ? -1 : 1) * 0.5;
      }
    }
    return normalize(v);
  },
};

/** Google's embedding model, cut to 256 numbers. Real meaning-level matches. */
export function geminiEmbedder(apiKey: string, fetchImpl: FetchLike = fetch, timeoutMs = 1500): Embedder {
  return {
    name: "gemini-embedding-001",
    async embed(text) {
      try {
        const res = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent", {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({ content: { parts: [{ text }] }, outputDimensionality: EMBED_DIMS, taskType: "SEMANTIC_SIMILARITY" }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as { embedding?: { values?: number[] } };
        const values = json.embedding?.values;
        return values?.length === EMBED_DIMS ? normalize(values) : null;
      } catch {
        return null; // embedding is best-effort: no embedding = no semantic lookup
      }
    },
  };
}

// ---- what can be cached -------------------------------------------------------

export interface CacheKey {
  scope: string; // hash of the context
  query: string; // the last user message
  exactKey: string;
  guard: string;
}

/** Returns why a request can't be cached, or null when it can. */
export function cacheBlocker(body: ChatRequest, team: Team, header: string | null): string | null {
  if (!team.cache.enabled) return "disabled for team";
  if ((header ?? "").toLowerCase() === "off") return "caller opted out";
  if (body.stream) return "streaming";
  if (body.tools && (body.tools as unknown[]).length) return "tools";
  if (body.temperature !== undefined && body.temperature > 0.3) return "temperature > 0.3";
  if (body.n !== undefined && body.n !== 1) return "n > 1";
  const last = body.messages[body.messages.length - 1];
  if (!last || last.role !== "user") return "last message is not from the user";
  return null;
}

const NEGATION = /\b(not|no|never|none|without|cannot|can't|don't|doesn't|isn't|aren't|won't|shouldn't|nahi|nahin)\b|n't\b/i;

/** The facts a cached answer depends on. Two questions must have the same guard to share an answer. */
export function entityGuard(text: string): string {
  const t = normalizeDigits(text);
  const parts = new Set<string>();
  for (const m of t.match(/[\p{L}\p{N}_-]*\d[\p{L}\p{N}_-]*/gu) ?? []) parts.add(m.toLowerCase()); // numbers and ids
  for (const m of t.match(/\[(EMAIL|PHONE|AADHAAR|PAN)\]/g) ?? []) parts.add(m);
  for (const m of t.match(/"[^"]+"|'[^']{2,}'/g) ?? []) parts.add(m.toLowerCase());
  // Capitalised words that do not start a sentence: likely names (Paris, Groq, Ravi).
  for (const m of t.matchAll(/(?<=[\p{L}\p{N},;:]\s+)(\p{Lu}[\p{L}\p{N}]+)/gu)) parts.add(m[1]!.toLowerCase());
  if (NEGATION.test(t)) parts.add("¬");
  return [...parts].sort().join("|");
}

export function cacheKey(body: ChatRequest, promptRef: string | null): CacheKey {
  const msgs = body.messages;
  const last = msgs[msgs.length - 1]!;
  const query = messageText(last);
  const context = {
    model: body.model ?? "auto",
    prompt: promptRef,
    earlier: msgs.slice(0, -1).map((m: ChatMessage) => [m.role, messageText(m), m.tool_calls ?? null]),
    response_format: body.response_format ?? null,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? null,
    stop: body.stop ?? null,
  };
  const scope = sha(JSON.stringify(context));
  const normalized = normalizeDigits(query).toLowerCase().replace(/\s+/g, " ").replace(/[\s?.!]+$/, "").trim();
  return { scope, query, exactKey: sha(scope + "\n" + normalized), guard: entityGuard(query) };
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 32);
}

// ---- storage --------------------------------------------------------------------

/** The exact layer: a key-value store with expiry. */
export interface Kv {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export function redisKv(redis: Redis): Kv {
  return {
    get: (k) => redis.get(k),
    set: async (k, v, ttl) => void (await redis.set(k, v, { ex: ttl })),
  };
}

export function memoryKv(): Kv {
  const m = new Map<string, { v: string; exp: number }>();
  return {
    async get(k) {
      const e = m.get(k);
      return e && e.exp > Date.now() ? e.v : null;
    },
    async set(k, v, ttl) {
      m.set(k, { v, exp: Date.now() + ttl * 1000 });
    },
  };
}

export interface CacheHit {
  kind: "exact" | "semantic";
  response: Record<string, any>;
  similarity: number;
  matchedQuery?: string;
}

export class SemanticCache {
  constructor(private db: Db, private kv: Kv, public embedder: Embedder) {}

  /**
   * Looks for a cached answer. Also returns the embedding it computed, so a
   * miss can store the new answer without embedding the question twice.
   */
  async lookup(team: Team, key: CacheKey): Promise<{ hit: CacheHit | null; embedding: number[] | null }> {
    const exact = await this.kv.get(`cache:x:${team.id}:${key.exactKey}`);
    if (exact) {
      const response = typeof exact === "string" ? JSON.parse(exact) : exact;
      return { hit: { kind: "exact", response, similarity: 1 }, embedding: null };
    }
    const embedding = await this.embedder.embed(key.query);
    if (!embedding) return { hit: null, embedding: null };
    const rows = await this.db.query(
      `SELECT id, response, guard, query_text, 1 - (embedding <=> $4::vector) AS similarity
         FROM cache_entries
        WHERE team_id = $1 AND scope_hash = $2 AND embedder = $3 AND expires_at > now()
        ORDER BY embedding <=> $4::vector LIMIT 5`,
      [team.id, key.scope, this.embedder.name, toVector(embedding)],
    );
    for (const r of rows) {
      const similarity = Number(r.similarity);
      if (similarity < team.cache.threshold) break; // sorted: the rest are further away
      if (r.guard !== key.guard) continue; // similar wording, different facts
      const response = typeof r.response === "string" ? JSON.parse(r.response) : r.response;
      this.db.query(`UPDATE cache_entries SET hits = hits + 1 WHERE id = $1`, [r.id]).catch(() => {});
      return { hit: { kind: "semantic", response, similarity, matchedQuery: r.query_text }, embedding };
    }
    return { hit: null, embedding };
  }

  async store(team: Team, key: CacheKey, response: Record<string, any>, embedding: number[] | null): Promise<void> {
    const ttl = team.cache.ttlSeconds;
    const json = JSON.stringify(response);
    await this.kv.set(`cache:x:${team.id}:${key.exactKey}`, json, ttl);
    const vec = embedding ?? (await this.embedder.embed(key.query));
    if (!vec) return;
    await this.db.query(
      `INSERT INTO cache_entries (team_id, scope_hash, embedder, query_text, guard, response, embedding, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::vector, now() + make_interval(secs => $8))`,
      [team.id, key.scope, this.embedder.name, key.query.slice(0, 2000), key.guard, json, toVector(vec), ttl],
    );
    // Housekeeping now and then: drop expired rows.
    if (Math.random() < 0.02) await this.db.query(`DELETE FROM cache_entries WHERE expires_at < now()`);
  }
}

function toVector(v: number[]): string {
  return `[${v.map((x) => x.toFixed(6)).join(",")}]`;
}

/** The response a cache hit returns: same answer, fresh id and timestamp, zero usage billed. */
export function cachedResponse(hit: CacheHit, requestId: string): Record<string, any> {
  return { ...hit.response, id: `chatcmpl-${requestId}`, created: Math.floor(Date.now() / 1000) };
}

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

/** Turns text into a vector of EMBED_DIMS numbers, so similar questions get nearby vectors. */
export interface Embedder {
  name: string;
  /**
   * Embeds one piece of text.
   * @param text - The text to embed.
   * @returns A unit-length vector, or null if embedding failed (the semantic layer is then skipped).
   */
  embed(text: string): Promise<number[] | null>;
}

export const EMBED_DIMS = 256;

/**
 * Scales a vector to length 1, so cosine similarity is a plain dot product.
 * @param v - The vector.
 * @returns A new vector of length 1 (or the zero vector unchanged).
 */
function normalize(v: number[]): number[] {
  const len = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / len);
}

/**
 * FNV-1a hash of a string: fast, deterministic, good enough for bucketing words.
 * @param s - The text.
 * @returns An unsigned 32-bit hash.
 */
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
  /**
   * Hashes each word and each 3-letter piece into a bucket, skipping common stop words.
   * @param text - The question.
   * @returns A normalised 256-number vector.
   */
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

/**
 * An Embedder that calls Google's gemini-embedding-001, cut to 256 numbers. Real meaning-level matches.
 * @param apiKey - Gemini API key.
 * @param fetchImpl - fetch to use; tests pass a fake.
 * @param timeoutMs - Give up after this long, so a slow embedding never delays a request much.
 * @returns The embedder.
 */
export function geminiEmbedder(apiKey: string, fetchImpl: FetchLike = fetch, timeoutMs = 1500): Embedder {
  return {
    name: "gemini-embedding-001",
    /**
     * Calls the Gemini embedding API.
     * @param text - The question.
     * @returns The vector, or null on any error or timeout.
     */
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

/**
 * Everything the cache needs to file or find one question: its context hash, text, exact key and entity guard.
 */
export interface CacheKey {
  scope: string; // hash of the context
  query: string; // the last user message
  exactKey: string;
  guard: string;
}

/**
 * Says why a request can't use the cache, or null when it can.
 * @param body - The chat request.
 * @param team - The caller's team (cache settings).
 * @param header - The X-Tomato-Cache header value, if any ("off" opts out).
 * @returns A short reason such as "streaming", or null.
 */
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

/**
 * Collects the facts a cached answer depends on: numbers and ids, names, quoted text, PII placeholders and negation.
 * Two questions must have the same guard to share an answer.
 * @param text - The question.
 * @returns The facts, sorted and joined with "|" (empty when there are none).
 */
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

/**
 * Builds the cache key for a request.
 * @param body - The chat request; its last message is the question, the rest is context.
 * @param promptRef - The registry prompt and version used (e.g. "order-intent@v2"), or null.
 * @returns The context hash, question text, exact-match key and entity guard.
 */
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

/**
 * Short SHA-256 of a string.
 * @param s - The text.
 * @returns The first 32 hex characters of the hash.
 */
function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 32);
}

// ---- storage --------------------------------------------------------------------

/** The exact layer: a key-value store with expiry. */
export interface Kv {
  /**
   * Reads a value.
   * @param key - The key.
   * @returns The stored value, or null when missing or expired.
   */
  get(key: string): Promise<unknown>;
  /**
   * Stores a value that expires.
   * @param key - The key.
   * @param value - The value (a JSON string).
   * @param ttlSeconds - Seconds until it expires.
   * @returns Nothing.
   */
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

/**
 * The exact-match layer on Upstash Redis.
 * @param redis - Upstash Redis client.
 * @returns A Kv backed by Redis keys with expiry.
 */
export function redisKv(redis: Redis): Kv {
  return {
    /**
     * Reads a key from Redis.
     * @param k - The key.
     * @returns The value, or null.
     */
    get: (k) => redis.get(k),
    /**
     * Writes a key to Redis with an expiry.
     * @param k - The key.
     * @param v - The value.
     * @param ttl - Seconds until it expires.
     * @returns Nothing.
     */
    set: async (k, v, ttl) => void (await redis.set(k, v, { ex: ttl })),
  };
}

/**
 * The exact-match layer in memory, for tests and local runs.
 * @returns A Kv backed by a Map.
 */
export function memoryKv(): Kv {
  const m = new Map<string, { v: string; exp: number }>();
  return {
    /**
     * Reads a value if it has not expired.
     * @param k - The key.
     * @returns The value, or null.
     */
    async get(k) {
      const e = m.get(k);
      return e && e.exp > Date.now() ? e.v : null;
    },
    /**
     * Stores a value with an expiry time.
     * @param k - The key.
     * @param v - The value.
     * @param ttl - Seconds until it expires.
     * @returns Nothing.
     */
    async set(k, v, ttl) {
      m.set(k, { v, exp: Date.now() + ttl * 1000 });
    },
  };
}

/**
 * A cached answer that matched: which layer found it, the stored response and how similar the question was.
 */
export interface CacheHit {
  kind: "exact" | "semantic";
  response: Record<string, any>;
  similarity: number;
  matchedQuery?: string;
}

/** The two-layer cache: exact match in Redis, then nearest question in Postgres (pgvector), per team. */
export class SemanticCache {
  /**
   * @param db - Postgres with the cache_entries table.
   * @param kv - The exact-match store.
   * @param embedder - Turns questions into vectors.
   */
  constructor(private db: Db, private kv: Kv, public embedder: Embedder) {}

  /**
   * Looks for a cached answer: exact match first, then the most similar question with the same context and facts.
   * Also returns the embedding it computed, so a miss can store the new answer without embedding twice.
   * @param team - The caller's team; only its own entries are searched, with its similarity threshold.
   * @param key - The request's cache key.
   * @returns The hit (or null) and the question's embedding (or null).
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

  /**
   * Saves an answer in both layers, with the team's TTL. Now and then also deletes expired rows.
   * @param team - The caller's team.
   * @param key - The request's cache key.
   * @param response - The chat completion to cache.
   * @param embedding - The question's embedding from lookup(), or null to compute it here.
   * @returns Nothing.
   */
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

/**
 * Formats a vector as pgvector text, e.g. "[0.1,0.2]".
 * @param v - The vector.
 * @returns The text form.
 */
function toVector(v: number[]): string {
  return `[${v.map((x) => x.toFixed(6)).join(",")}]`;
}

/**
 * The response a cache hit returns: the cached answer with a fresh id and timestamp.
 * The usage field is the original call's; the trace records the hit as costing nothing.
 * @param hit - The cache hit.
 * @param requestId - This request's id.
 * @returns The chat completion to send.
 */
export function cachedResponse(hit: CacheHit, requestId: string): Record<string, any> {
  return { ...hit.response, id: `chatcmpl-${requestId}`, created: Math.floor(Date.now() / 1000) };
}

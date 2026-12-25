import { Redis } from "@upstash/redis";
import { CircuitBreaker, MemoryBreakerStore, RedisBreakerStore } from "./breaker";
import { geminiEmbedder, hashEmbedder, memoryKv, redisKv, SemanticCache } from "./cache";
import { neonDb, pgliteDb, type Db } from "./db";
import { Evals } from "./evals";
import { MemoryLimits, RedisLimits, type Limits } from "./limits";
import { PgStore } from "./pg-store";
import { PromptRegistry } from "./prompts";
import { buildProviders, type Provider } from "./providers";
import { MemoryTraceQueue, RedisTraceQueue, type TraceQueue } from "./queue";
import { maybeDrain } from "./traces";

// Builds the gateway's dependencies from environment variables, once per
// server instance.
//   DATABASE_URL set  -> Neon Postgres.   Not set -> PGlite (in-process Postgres).
//   Redis vars set    -> Upstash Redis.   Not set -> in-memory.
// The fallbacks are for local development only: on Vercel each instance would
// have its own copy, so limits, breakers and data would not be shared.

type Env = Record<string, string | undefined>;

export interface Runtime {
  db: Db;
  store: PgStore;
  queue: TraceQueue;
  limits: Limits;
  breaker: CircuitBreaker;
  providers: Provider[];
  cache: SemanticCache;
  prompts: PromptRegistry;
  evals: Evals;
  usdToInr: number;
  timeoutMs: number;
  maxRetries: number;
  backoffBaseMs: number;
  afterRequest: () => Promise<unknown> | null;
  env: Env;
}

// On globalThis so every Next.js route bundle in one process shares one runtime.
const G = globalThis as unknown as { __tomatoRuntime?: Runtime };

/**
 * Builds the gateway's dependencies from environment variables, once per server instance, and reuses them after.
 * @param env - Environment variables (defaults to process.env).
 * @returns Database, stores, queue, limits, breaker, providers, cache, prompts, evals and settings.
 */
export function getRuntime(env: Env = process.env): Runtime {
  if (G.__tomatoRuntime) return G.__tomatoRuntime;

  const databaseUrl = env.DATABASE_URL ?? env.POSTGRES_URL;
  const db = databaseUrl ? neonDb(databaseUrl) : pgliteDb();

  // Vercel's Upstash integration names the vars KV_REST_API_*; Upstash's own docs use UPSTASH_REDIS_REST_*.
  const redisUrl = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
  const redis = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null;
  const queue: TraceQueue = redis ? new RedisTraceQueue(redis) : new MemoryTraceQueue();
  const limits: Limits = redis ? new RedisLimits(redis) : new MemoryLimits();
  const breaker = new CircuitBreaker(redis ? new RedisBreakerStore(redis) : new MemoryBreakerStore());

  if (!databaseUrl || !redisUrl) console.warn("[tomato] DATABASE_URL or Redis not set: using in-process storage (local dev only)");

  const providers = buildProviders(env);
  const usdToInr = Number(env.USD_TO_INR ?? 85);
  // Real semantic embeddings when a Gemini key exists; otherwise the local hashing embedder.
  const embedder = env.GEMINI_API_KEY && env.CACHE_EMBEDDER !== "hash" ? geminiEmbedder(env.GEMINI_API_KEY) : hashEmbedder;
  const prompts = new PromptRegistry(db, () => limits.bumpConfigVersion());

  G.__tomatoRuntime = {
    db,
    store: new PgStore(db),
    queue,
    limits,
    breaker,
    providers,
    cache: new SemanticCache(db, redis ? redisKv(redis) : memoryKv(), embedder),
    prompts,
    evals: new Evals(db, prompts, providers, usdToInr),
    usdToInr,
    timeoutMs: Number(env.PROVIDER_TIMEOUT_MS ?? 20_000),
    maxRetries: Number(env.PROVIDER_MAX_RETRIES ?? 1),
    backoffBaseMs: Number(env.BACKOFF_BASE_MS ?? 250),
    /**
     * Drains traces into Postgres now and then, after a response.
     * @returns The drain promise, or null when it is too soon.
     */
    afterRequest: () => maybeDrain(queue, db),
    env,
  };
  return G.__tomatoRuntime;
}

import { Redis } from "@upstash/redis";
import { CircuitBreaker, MemoryBreakerStore, RedisBreakerStore } from "./breaker";
import { MemoryLimits, RedisLimits, type Limits } from "./limits";
import { PgStore } from "./pg-store";
import { buildProviders, type Provider } from "./providers";
import { MemoryTraceQueue, RedisTraceQueue, type TraceQueue } from "./queue";
import { MemoryStore, type Store } from "./store";

// Builds the gateway's dependencies from environment variables, once per
// server instance. Without DATABASE_URL / Redis vars it falls back to memory,
// which is fine for local dev but NOT for Vercel (each instance has its own memory).

type Env = Record<string, string | undefined>;

export interface Runtime {
  store: Store;
  queue: TraceQueue;
  limits: Limits;
  breaker: CircuitBreaker;
  providers: Provider[];
  usdToInr: number;
  timeoutMs: number;
  maxRetries: number;
  backoffBaseMs: number;
}

let cached: Runtime | null = null;

export function getRuntime(env: Env = process.env): Runtime {
  if (cached) return cached;

  const databaseUrl = env.DATABASE_URL ?? env.POSTGRES_URL;
  const store: Store = databaseUrl ? new PgStore(databaseUrl) : new MemoryStore();

  // Vercel's Upstash integration names the vars KV_REST_API_*; Upstash's own docs use UPSTASH_REDIS_REST_*.
  const redisUrl = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
  const redis = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null;
  const queue: TraceQueue = redis ? new RedisTraceQueue(redis) : new MemoryTraceQueue();
  const limits: Limits = redis ? new RedisLimits(redis) : new MemoryLimits();
  const breaker = new CircuitBreaker(redis ? new RedisBreakerStore(redis) : new MemoryBreakerStore());

  if (!databaseUrl || !redisUrl) console.warn("[tomato] DATABASE_URL or Redis not set: using in-memory storage (local dev only)");

  cached = {
    store,
    queue,
    limits,
    breaker,
    providers: buildProviders(env),
    usdToInr: Number(env.USD_TO_INR ?? 85),
    timeoutMs: Number(env.PROVIDER_TIMEOUT_MS ?? 20_000),
    maxRetries: Number(env.PROVIDER_MAX_RETRIES ?? 1),
    backoffBaseMs: Number(env.BACKOFF_BASE_MS ?? 250),
  };
  return cached;
}

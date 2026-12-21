import type { Redis } from "@upstash/redis";

// Circuit breaker, one per provider, shared by every gateway instance.
//
//   CLOSED     requests flow. Each failure (429, 5xx, timeout, chaos) is counted
//              in a 30 s window. Caller errors (400s) are not counted.
//   -> OPEN    when the window has >= 5 failures AND >= 50% of its requests failed.
//              While open, routing skips the provider: no time wasted on it.
//   HALF-OPEN  after the cool-down (30 s at first), exactly ONE request is let
//              through as a probe. A lock (SET NX) decides who gets to probe.
//   -> CLOSED  if the probe succeeds (cool-down resets to 30 s).
//   -> OPEN    if the probe fails, with the cool-down doubled, capped at 5 min.
//
// The state lives in a BreakerStore: Redis in production (so all Vercel
// instances agree), memory in tests.

export const BREAKER = {
  windowMs: 30_000,
  minFailures: 5,
  failureRatio: 0.5,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000,
  probeLockMs: 15_000,
};

export interface BreakerState {
  state: "closed" | "open";
  openedAt: number;
  cooldownMs: number;
}

export interface BreakerStore {
  get(provider: string): Promise<BreakerState | null>;
  set(provider: string, s: BreakerState): Promise<void>;
  /** Count one request in the current window; returns the window's totals. */
  count(provider: string, failed: boolean, now: number): Promise<{ total: number; failures: number }>;
  resetWindow(provider: string, now: number): Promise<void>;
  /** Try to become the single probe. True for exactly one caller per lock period. */
  acquireProbe(provider: string): Promise<boolean>;
  releaseProbe(provider: string): Promise<void>;
}

/** "closed" = call it; "probe" = call it as the half-open test; "open" = skip it. */
export type Gate = "closed" | "probe" | "open";

export class CircuitBreaker {
  constructor(private store: BreakerStore, private now: () => number = Date.now) {}

  async check(provider: string): Promise<Gate> {
    const s = await this.store.get(provider);
    if (!s || s.state === "closed") return "closed";
    if (this.now() < s.openedAt + s.cooldownMs) return "open";
    // Cool-down is over: half-open. One caller probes, everyone else keeps skipping.
    return (await this.store.acquireProbe(provider)) ? "probe" : "open";
  }

  async record(provider: string, ok: boolean, wasProbe: boolean): Promise<void> {
    const now = this.now();
    if (wasProbe) {
      const prev = await this.store.get(provider);
      if (ok) {
        await this.store.set(provider, { state: "closed", openedAt: 0, cooldownMs: BREAKER.baseCooldownMs });
        await this.store.resetWindow(provider, now);
      } else {
        const cooldownMs = Math.min((prev?.cooldownMs ?? BREAKER.baseCooldownMs) * 2, BREAKER.maxCooldownMs);
        await this.store.set(provider, { state: "open", openedAt: now, cooldownMs });
      }
      await this.store.releaseProbe(provider);
      return;
    }
    const w = await this.store.count(provider, !ok, now);
    if (!ok && w.failures >= BREAKER.minFailures && w.failures / w.total >= BREAKER.failureRatio) {
      const prev = await this.store.get(provider);
      if (prev?.state !== "open") {
        await this.store.set(provider, { state: "open", openedAt: now, cooldownMs: BREAKER.baseCooldownMs });
      }
    }
  }

  /** For the dashboard and tests. */
  async status(provider: string): Promise<"closed" | "open" | "half-open"> {
    const s = await this.store.get(provider);
    if (!s || s.state === "closed") return "closed";
    return this.now() < s.openedAt + s.cooldownMs ? "open" : "half-open";
  }
}

const windowId = (now: number) => Math.floor(now / BREAKER.windowMs);

export class MemoryBreakerStore implements BreakerStore {
  private states = new Map<string, BreakerState>();
  private windows = new Map<string, { total: number; failures: number }>();
  private probes = new Set<string>();
  async get(p: string) {
    return this.states.get(p) ?? null;
  }
  async set(p: string, s: BreakerState) {
    this.states.set(p, s);
  }
  async count(p: string, failed: boolean, now: number) {
    const k = `${p}:${windowId(now)}`;
    const w = this.windows.get(k) ?? { total: 0, failures: 0 };
    w.total++;
    if (failed) w.failures++;
    this.windows.set(k, w);
    return { ...w };
  }
  async resetWindow(p: string, now: number) {
    this.windows.delete(`${p}:${windowId(now)}`);
  }
  async acquireProbe(p: string) {
    if (this.probes.has(p)) return false;
    this.probes.add(p);
    return true;
  }
  async releaseProbe(p: string) {
    this.probes.delete(p);
  }
}

// Redis keys:  cb:{provider} (hash: state, openedAt, cooldownMs)
//              cb:{provider}:w:{window} (hash: total, failures; expires in 60 s)
//              cb:{provider}:probe (lock, expires on its own)
export class RedisBreakerStore implements BreakerStore {
  constructor(private redis: Redis) {}
  async get(p: string) {
    const h = await this.redis.hgetall<Record<string, string>>(`cb:${p}`);
    if (!h || !h.state) return null;
    return { state: h.state as BreakerState["state"], openedAt: Number(h.openedAt), cooldownMs: Number(h.cooldownMs) };
  }
  async set(p: string, s: BreakerState) {
    await this.redis.hset(`cb:${p}`, { state: s.state, openedAt: s.openedAt, cooldownMs: s.cooldownMs });
  }
  async count(p: string, failed: boolean, now: number) {
    const k = `cb:${p}:w:${windowId(now)}`;
    const pipe = this.redis.pipeline();
    pipe.hincrby(k, "total", 1);
    pipe.hincrby(k, "failures", failed ? 1 : 0);
    pipe.expire(k, 60);
    const [total, failures] = (await pipe.exec()) as [number, number, number];
    return { total, failures };
  }
  async resetWindow(p: string, now: number) {
    await this.redis.del(`cb:${p}:w:${windowId(now)}`);
  }
  async acquireProbe(p: string) {
    return (await this.redis.set(`cb:${p}:probe`, "1", { nx: true, px: BREAKER.probeLockMs })) === "OK";
  }
  async releaseProbe(p: string) {
    await this.redis.del(`cb:${p}:probe`);
  }
}

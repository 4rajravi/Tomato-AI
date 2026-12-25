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
  /**
   * Reads a provider's breaker state.
   * @param provider - Provider name, e.g. "groq".
   * @returns The stored state, or null when none was ever saved (treated as closed).
   */
  get(provider: string): Promise<BreakerState | null>;
  /**
   * Saves a provider's breaker state.
   * @param provider - Provider name.
   * @param s - The new state.
   * @returns Nothing.
   */
  set(provider: string, s: BreakerState): Promise<void>;
  /**
   * Counts one request in the provider's current 30 s window.
   * @param provider - Provider name.
   * @param failed - true if the request failed.
   * @param now - Current time in ms, used to pick the window.
   * @returns The window's totals after counting: all requests and failures.
   */
  count(provider: string, failed: boolean, now: number): Promise<{ total: number; failures: number }>;
  /**
   * Clears the provider's current window, e.g. after a successful probe.
   * @param provider - Provider name.
   * @param now - Current time in ms, used to pick the window.
   * @returns Nothing.
   */
  resetWindow(provider: string, now: number): Promise<void>;
  /**
   * Tries to become the single half-open probe for a provider.
   * @param provider - Provider name.
   * @returns true for exactly one caller per lock period, false for everyone else.
   */
  acquireProbe(provider: string): Promise<boolean>;
  /**
   * Releases the probe lock once the probe has finished.
   * @param provider - Provider name.
   * @returns Nothing.
   */
  releaseProbe(provider: string): Promise<void>;
}

/** "closed" = call it; "probe" = call it as the half-open test; "open" = skip it. */
export type Gate = "closed" | "probe" | "open";

/**
 * Decides whether a provider may be called, and updates its state from each result.
 * One breaker per provider, shared by all instances through a BreakerStore.
 */
export class CircuitBreaker {
  /**
   * @param store - Where breaker state lives (Redis in production, memory in tests).
   * @param now - Clock in ms; tests pass a fake one.
   */
  constructor(private store: BreakerStore, private now: () => number = Date.now) {}

  /**
   * Asks whether a provider may be called right now.
   * @param provider - Provider name.
   * @returns "closed" to call it normally, "probe" to call it as the one half-open test, or "open" to skip it.
   */
  async check(provider: string): Promise<Gate> {
    const s = await this.store.get(provider);
    if (!s || s.state === "closed") return "closed";
    if (this.now() < s.openedAt + s.cooldownMs) return "open";
    // Cool-down is over: half-open. One caller probes, everyone else keeps skipping.
    return (await this.store.acquireProbe(provider)) ? "probe" : "open";
  }

  /**
   * Records the result of a call and opens or closes the breaker when needed.
   * @param provider - Provider name.
   * @param ok - true if the call succeeded.
   * @param wasProbe - true if this call was the half-open probe from check().
   * @returns Nothing.
   */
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

  /**
   * Reads the breaker's state for display, without taking the probe lock.
   * @param provider - Provider name.
   * @returns "closed", "open" or "half-open".
   */
  async status(provider: string): Promise<"closed" | "open" | "half-open"> {
    const s = await this.store.get(provider);
    if (!s || s.state === "closed") return "closed";
    return this.now() < s.openedAt + s.cooldownMs ? "open" : "half-open";
  }
}

/**
 * Number of the 30 s window that a time falls in.
 * @param now - Time in ms.
 * @returns The window number.
 */
const windowId = (now: number) => Math.floor(now / BREAKER.windowMs);

/** In-memory BreakerStore for tests and local runs. Not shared between instances. */
export class MemoryBreakerStore implements BreakerStore {
  private states = new Map<string, BreakerState>();
  private windows = new Map<string, { total: number; failures: number }>();
  private probes = new Set<string>();
  /**
   * Memory version of BreakerStore.get.
   * @param p - Provider name.
   * @returns The state, or null.
   */
  async get(p: string) {
    return this.states.get(p) ?? null;
  }
  /**
   * Memory version of BreakerStore.set.
   * @param p - Provider name.
   * @param s - The new state.
   * @returns Nothing.
   */
  async set(p: string, s: BreakerState) {
    this.states.set(p, s);
  }
  /**
   * Memory version of BreakerStore.count.
   * @param p - Provider name.
   * @param failed - Whether this request failed.
   * @param now - Current time in ms.
   * @returns The window's totals.
   */
  async count(p: string, failed: boolean, now: number) {
    const k = `${p}:${windowId(now)}`;
    const w = this.windows.get(k) ?? { total: 0, failures: 0 };
    w.total++;
    if (failed) w.failures++;
    this.windows.set(k, w);
    return { ...w };
  }
  /**
   * Memory version of BreakerStore.resetWindow.
   * @param p - Provider name.
   * @param now - Current time in ms.
   * @returns Nothing.
   */
  async resetWindow(p: string, now: number) {
    this.windows.delete(`${p}:${windowId(now)}`);
  }
  /**
   * Memory version of BreakerStore.acquireProbe.
   * @param p - Provider name.
   * @returns true if this caller got the probe lock.
   */
  async acquireProbe(p: string) {
    if (this.probes.has(p)) return false;
    this.probes.add(p);
    return true;
  }
  /**
   * Memory version of BreakerStore.releaseProbe.
   * @param p - Provider name.
   * @returns Nothing.
   */
  async releaseProbe(p: string) {
    this.probes.delete(p);
  }
}

// Redis keys:  cb:{provider} (hash: state, openedAt, cooldownMs)
//              cb:{provider}:w:{window} (hash: total, failures; expires in 60 s)
//              cb:{provider}:probe (lock, expires on its own)
/** BreakerStore in Upstash Redis, so every Vercel instance sees the same breaker state. */
export class RedisBreakerStore implements BreakerStore {
  /** @param redis - Upstash Redis client. */
  constructor(private redis: Redis) {}
  /**
   * Redis version of BreakerStore.get.
   * @param p - Provider name.
   * @returns The state, or null.
   */
  async get(p: string) {
    const h = await this.redis.hgetall<Record<string, string>>(`cb:${p}`);
    if (!h || !h.state) return null;
    return { state: h.state as BreakerState["state"], openedAt: Number(h.openedAt), cooldownMs: Number(h.cooldownMs) };
  }
  /**
   * Redis version of BreakerStore.set.
   * @param p - Provider name.
   * @param s - The new state.
   * @returns Nothing.
   */
  async set(p: string, s: BreakerState) {
    await this.redis.hset(`cb:${p}`, { state: s.state, openedAt: s.openedAt, cooldownMs: s.cooldownMs });
  }
  /**
   * Redis version of BreakerStore.count.
   * @param p - Provider name.
   * @param failed - Whether this request failed.
   * @param now - Current time in ms.
   * @returns The window's totals.
   */
  async count(p: string, failed: boolean, now: number) {
    const k = `cb:${p}:w:${windowId(now)}`;
    const pipe = this.redis.pipeline();
    pipe.hincrby(k, "total", 1);
    pipe.hincrby(k, "failures", failed ? 1 : 0);
    pipe.expire(k, 60);
    const [total, failures] = (await pipe.exec()) as [number, number, number];
    return { total, failures };
  }
  /**
   * Redis version of BreakerStore.resetWindow.
   * @param p - Provider name.
   * @param now - Current time in ms.
   * @returns Nothing.
   */
  async resetWindow(p: string, now: number) {
    await this.redis.del(`cb:${p}:w:${windowId(now)}`);
  }
  /**
   * Redis version of BreakerStore.acquireProbe.
   * @param p - Provider name.
   * @returns true if this caller got the probe lock.
   */
  async acquireProbe(p: string) {
    return (await this.redis.set(`cb:${p}:probe`, "1", { nx: true, px: BREAKER.probeLockMs })) === "OK";
  }
  /**
   * Redis version of BreakerStore.releaseProbe.
   * @param p - Provider name.
   * @returns Nothing.
   */
  async releaseProbe(p: string) {
    await this.redis.del(`cb:${p}:probe`);
  }
}

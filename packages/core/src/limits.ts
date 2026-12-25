import type { Redis } from "@upstash/redis";

// Rate limits and budgets.
//
// Requests per minute: one counter per key per clock minute (rl:{key}:{minute}),
// expiring after the minute. Over the key's rpm -> 429 rate_limit_exceeded.
//
// Budgets: running month-to-date totals per team (spend:{team}:{yyyy-mm}),
// micro-rupees and tokens. Checked BEFORE the call; added AFTER the response
// (in waitUntil) using the provider's real token counts.
// Note: a check-then-add budget can overshoot by the requests already in
// flight when the limit is crossed. That is the usual trade-off for keeping
// the hot path to one round trip; the overshoot is at most a few requests.

export interface Spend {
  inrMicro: number;
  tokens: number;
}

export interface LimitCheck {
  requestsThisMinute: number;
  resetSeconds: number;
  spend: Spend;
  /** Bumped whenever an admin changes config (team settings, prompt promotion). */
  configVersion: number;
}

export interface Limits {
  /**
   * Counts this request against the key's minute and reads the team's month spend and the config version, in one round trip.
   * @param keyId - The API key's id.
   * @param teamId - The key's team.
   * @param now - Current time in ms (tests pass a fixed one).
   * @returns Requests so far this minute, seconds until the minute resets, the team's spend and the config version.
   */
  check(keyId: string, teamId: string, now?: number): Promise<LimitCheck>;
  /**
   * Adds a finished request's cost to the team's month totals.
   * @param teamId - The team.
   * @param inrMicro - Cost in millionths of a rupee.
   * @param tokens - Prompt plus completion tokens.
   * @param now - Current time in ms, to pick the month.
   * @returns Nothing.
   */
  addSpend(teamId: string, inrMicro: number, tokens: number, now?: number): Promise<void>;
  /**
   * Reads the team's month-to-date spend.
   * @param teamId - The team.
   * @param now - Current time in ms, to pick the month.
   * @returns Spend in micro-rupees and tokens.
   */
  getSpend(teamId: string, now?: number): Promise<Spend>;
  /**
   * Tells every gateway instance that config changed, so they drop their in-memory caches.
   * @returns Nothing.
   */
  bumpConfigVersion(): Promise<void>;
}

export const CONFIG_VERSION_KEY = "cfg:version";

/**
 * Minute number of a time, for the per-minute counter.
 * @param now - Time in ms.
 * @returns Minutes since 1970.
 */
const minute = (now: number) => Math.floor(now / 60_000);
/**
 * Month of a time, for the spend totals.
 * @param now - Time in ms.
 * @returns "YYYY-MM".
 */
const month = (now: number) => new Date(now).toISOString().slice(0, 7);
/**
 * Seconds left in the current minute.
 * @param now - Time in ms.
 * @returns 1 to 60.
 */
const resetSeconds = (now: number) => 60 - Math.floor((now % 60_000) / 1000);

/** In-memory Limits for tests and local runs. Not shared between instances. */
export class MemoryLimits implements Limits {
  private counters = new Map<string, number>();
  private spend = new Map<string, Spend>();
  private configVersion = 0;
  /**
   * Memory version of Limits.check.
   * @param keyId - The API key's id.
   * @param teamId - The key's team.
   * @param now - Current time in ms.
   * @returns The counts, spend and config version.
   */
  async check(keyId: string, teamId: string, now = Date.now()) {
    const k = `${keyId}:${minute(now)}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return { requestsThisMinute: n, resetSeconds: resetSeconds(now), spend: await this.getSpend(teamId, now), configVersion: this.configVersion };
  }
  /**
   * Memory version of Limits.bumpConfigVersion.
   * @returns Nothing.
   */
  async bumpConfigVersion() {
    this.configVersion++;
  }
  /**
   * Memory version of Limits.addSpend.
   * @param teamId - The team.
   * @param inrMicro - Cost in micro-rupees.
   * @param tokens - Tokens used.
   * @param now - Current time in ms.
   * @returns Nothing.
   */
  async addSpend(teamId: string, inrMicro: number, tokens: number, now = Date.now()) {
    const k = `${teamId}:${month(now)}`;
    const s = this.spend.get(k) ?? { inrMicro: 0, tokens: 0 };
    this.spend.set(k, { inrMicro: s.inrMicro + inrMicro, tokens: s.tokens + tokens });
  }
  /**
   * Memory version of Limits.getSpend.
   * @param teamId - The team.
   * @param now - Current time in ms.
   * @returns The month's spend.
   */
  async getSpend(teamId: string, now = Date.now()) {
    return { ...(this.spend.get(`${teamId}:${month(now)}`) ?? { inrMicro: 0, tokens: 0 }) };
  }
}

/** Limits on Upstash Redis, shared by every instance. */
export class RedisLimits implements Limits {
  /** @param redis - Upstash Redis client. */
  constructor(private redis: Redis) {}
  /**
   * Redis version of Limits.check.
   * @param keyId - The API key's id.
   * @param teamId - The key's team.
   * @param now - Current time in ms.
   * @returns The counts, spend and config version.
   */
  async check(keyId: string, teamId: string, now = Date.now()) {
    const rl = `rl:${keyId}:${minute(now)}`;
    const pipe = this.redis.pipeline();
    pipe.incr(rl);
    pipe.expire(rl, 61);
    pipe.hgetall(`spend:${teamId}:${month(now)}`);
    pipe.get(CONFIG_VERSION_KEY); // rides along: no extra round trip
    const [count, , spend, cfg] = (await pipe.exec()) as [number, number, Record<string, string> | null, string | number | null];
    return {
      configVersion: Number(cfg ?? 0),
      requestsThisMinute: count,
      resetSeconds: resetSeconds(now),
      spend: { inrMicro: Number(spend?.inr_micro ?? 0), tokens: Number(spend?.tokens ?? 0) },
    };
  }
  /**
   * Redis version of Limits.addSpend.
   * @param teamId - The team.
   * @param inrMicro - Cost in micro-rupees.
   * @param tokens - Tokens used.
   * @param now - Current time in ms.
   * @returns Nothing.
   */
  async addSpend(teamId: string, inrMicro: number, tokens: number, now = Date.now()) {
    const k = `spend:${teamId}:${month(now)}`;
    const pipe = this.redis.pipeline();
    pipe.hincrby(k, "inr_micro", inrMicro);
    pipe.hincrby(k, "tokens", tokens);
    pipe.expire(k, 60 * 60 * 24 * 62);
    await pipe.exec();
  }
  /**
   * Redis version of Limits.bumpConfigVersion.
   * @returns Nothing.
   */
  async bumpConfigVersion() {
    await this.redis.incr(CONFIG_VERSION_KEY);
  }
  /**
   * Redis version of Limits.getSpend.
   * @param teamId - The team.
   * @param now - Current time in ms.
   * @returns The month's spend.
   */
  async getSpend(teamId: string, now = Date.now()) {
    const s = await this.redis.hgetall<Record<string, string>>(`spend:${teamId}:${month(now)}`);
    return { inrMicro: Number(s?.inr_micro ?? 0), tokens: Number(s?.tokens ?? 0) };
  }
}

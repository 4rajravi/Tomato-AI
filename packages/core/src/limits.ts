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
  /** Counts this request against the key's minute and reads the team's spend, in one round trip. */
  check(keyId: string, teamId: string, now?: number): Promise<LimitCheck>;
  addSpend(teamId: string, inrMicro: number, tokens: number, now?: number): Promise<void>;
  getSpend(teamId: string, now?: number): Promise<Spend>;
  /** Tells every gateway instance that config changed (they drop their in-memory caches). */
  bumpConfigVersion(): Promise<void>;
}

export const CONFIG_VERSION_KEY = "cfg:version";

const minute = (now: number) => Math.floor(now / 60_000);
const month = (now: number) => new Date(now).toISOString().slice(0, 7);
const resetSeconds = (now: number) => 60 - Math.floor((now % 60_000) / 1000);

export class MemoryLimits implements Limits {
  private counters = new Map<string, number>();
  private spend = new Map<string, Spend>();
  private configVersion = 0;
  async check(keyId: string, teamId: string, now = Date.now()) {
    const k = `${keyId}:${minute(now)}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return { requestsThisMinute: n, resetSeconds: resetSeconds(now), spend: await this.getSpend(teamId, now), configVersion: this.configVersion };
  }
  async bumpConfigVersion() {
    this.configVersion++;
  }
  async addSpend(teamId: string, inrMicro: number, tokens: number, now = Date.now()) {
    const k = `${teamId}:${month(now)}`;
    const s = this.spend.get(k) ?? { inrMicro: 0, tokens: 0 };
    this.spend.set(k, { inrMicro: s.inrMicro + inrMicro, tokens: s.tokens + tokens });
  }
  async getSpend(teamId: string, now = Date.now()) {
    return { ...(this.spend.get(`${teamId}:${month(now)}`) ?? { inrMicro: 0, tokens: 0 }) };
  }
}

export class RedisLimits implements Limits {
  constructor(private redis: Redis) {}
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
  async addSpend(teamId: string, inrMicro: number, tokens: number, now = Date.now()) {
    const k = `spend:${teamId}:${month(now)}`;
    const pipe = this.redis.pipeline();
    pipe.hincrby(k, "inr_micro", inrMicro);
    pipe.hincrby(k, "tokens", tokens);
    pipe.expire(k, 60 * 60 * 24 * 62);
    await pipe.exec();
  }
  async bumpConfigVersion() {
    await this.redis.incr(CONFIG_VERSION_KEY);
  }
  async getSpend(teamId: string, now = Date.now()) {
    const s = await this.redis.hgetall<Record<string, string>>(`spend:${teamId}:${month(now)}`);
    return { inrMicro: Number(s?.inr_micro ?? 0), tokens: Number(s?.tokens ?? 0) };
  }
}

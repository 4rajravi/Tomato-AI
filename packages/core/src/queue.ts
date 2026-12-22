import { Redis } from "@upstash/redis";
import type { Trace } from "./types";

// The async trace pipeline, step 1: gateway -> queue.
// The gateway appends each trace to a Redis stream AFTER the response is sent
// (inside waitUntil), so tracing never slows a request or fails it.
// traces.ts drains the stream into Postgres in batches.

export interface TraceQueue {
  push(trace: Trace): Promise<void>;
  /** Oldest traces first, up to `max`. */
  read(max: number): Promise<{ id: string; trace: Trace }[]>;
  /** Removes traces once they are safely in Postgres. */
  ack(ids: string[]): Promise<void>;
  /** Takes a short lock so only one instance drains at a time. */
  lock(ms: number): Promise<boolean>;
  /** Releases the lock once draining is done. */
  unlock(): Promise<void>;
}

export const TRACE_STREAM = "traces";
const DRAIN_LOCK = "traces:drain:lock";

export class RedisTraceQueue implements TraceQueue {
  constructor(private redis: Redis) {}
  async push(trace: Trace) {
    // Cap the stream so an undrained queue cannot fill the free Redis plan.
    await this.redis.xadd(TRACE_STREAM, "*", { t: JSON.stringify(trace) }, { trim: { type: "MAXLEN", threshold: 50_000, comparison: "~" } });
  }
  async read(max: number) {
    const entries = (await this.redis.xrange(TRACE_STREAM, "-", "+", max)) as Record<string, { t: unknown }>;
    return Object.entries(entries).map(([id, f]) => ({ id, trace: (typeof f.t === "string" ? JSON.parse(f.t) : f.t) as Trace }));
  }
  async ack(ids: string[]) {
    if (ids.length) await this.redis.xdel(TRACE_STREAM, ids);
  }
  async lock(ms: number) {
    return (await this.redis.set(DRAIN_LOCK, "1", { nx: true, px: ms })) === "OK";
  }
  async unlock() {
    await this.redis.del(DRAIN_LOCK);
  }
}

export class MemoryTraceQueue implements TraceQueue {
  items: Trace[] = [];
  private drained = 0; // index of the first trace not yet drained
  async push(trace: Trace) {
    this.items.push(trace);
  }
  async read(max: number) {
    return this.items.slice(this.drained, this.drained + max).map((trace, i) => ({ id: String(this.drained + i), trace }));
  }
  async ack(ids: string[]) {
    this.drained += ids.length;
  }
  locked = false;
  async lock() {
    if (this.locked) return false;
    return (this.locked = true);
  }
  async unlock() {
    this.locked = false;
  }
}

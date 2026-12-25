import { Redis } from "@upstash/redis";
import type { Trace } from "./types";

// The async trace pipeline, step 1: gateway -> queue.
// The gateway appends each trace to a Redis stream AFTER the response is sent
// (inside waitUntil), so tracing never slows a request or fails it.
// traces.ts drains the stream into Postgres in batches.

export interface TraceQueue {
  /**
   * Adds a trace to the end of the queue.
   * @param trace - The finished request's trace.
   * @returns Nothing.
   */
  push(trace: Trace): Promise<void>;
  /**
   * Reads the oldest traces without removing them.
   * @param max - The most to return.
   * @returns Up to max traces, oldest first, each with its queue id.
   */
  read(max: number): Promise<{ id: string; trace: Trace }[]>;
  /**
   * Removes traces once they are safely in Postgres.
   * @param ids - Queue ids from read().
   * @returns Nothing.
   */
  ack(ids: string[]): Promise<void>;
  /**
   * Takes a short lock so only one instance drains at a time.
   * @param ms - Lock expiry, a safety net if the holder dies.
   * @returns true if this caller got the lock.
   */
  lock(ms: number): Promise<boolean>;
  /**
   * Releases the drain lock once draining is done.
   * @returns Nothing.
   */
  unlock(): Promise<void>;
}

export const TRACE_STREAM = "traces";
const DRAIN_LOCK = "traces:drain:lock";

/** TraceQueue on a Redis stream, shared by every instance. Capped at about 50,000 entries. */
export class RedisTraceQueue implements TraceQueue {
  /** @param redis - Upstash Redis client. */
  constructor(private redis: Redis) {}
  /**
   * Redis version of TraceQueue.push.
   * @param trace - The trace.
   * @returns Nothing.
   */
  async push(trace: Trace) {
    // Cap the stream so an undrained queue cannot fill the free Redis plan.
    await this.redis.xadd(TRACE_STREAM, "*", { t: JSON.stringify(trace) }, { trim: { type: "MAXLEN", threshold: 50_000, comparison: "~" } });
  }
  /**
   * Redis version of TraceQueue.read.
   * @param max - The most to return.
   * @returns The oldest traces with their ids.
   */
  async read(max: number) {
    const entries = (await this.redis.xrange(TRACE_STREAM, "-", "+", max)) as Record<string, { t: unknown }>;
    return Object.entries(entries).map(([id, f]) => ({ id, trace: (typeof f.t === "string" ? JSON.parse(f.t) : f.t) as Trace }));
  }
  /**
   * Redis version of TraceQueue.ack.
   * @param ids - Ids to remove.
   * @returns Nothing.
   */
  async ack(ids: string[]) {
    if (ids.length) await this.redis.xdel(TRACE_STREAM, ids);
  }
  /**
   * Redis version of TraceQueue.lock (SET NX with expiry).
   * @param ms - Lock expiry in ms.
   * @returns true if this caller got the lock.
   */
  async lock(ms: number) {
    return (await this.redis.set(DRAIN_LOCK, "1", { nx: true, px: ms })) === "OK";
  }
  /**
   * Redis version of TraceQueue.unlock.
   * @returns Nothing.
   */
  async unlock() {
    await this.redis.del(DRAIN_LOCK);
  }
}

/** In-memory TraceQueue for tests and local runs. */
export class MemoryTraceQueue implements TraceQueue {
  items: Trace[] = [];
  private drained = 0; // index of the first trace not yet drained
  /**
   * Memory version of TraceQueue.push.
   * @param trace - The trace.
   * @returns Nothing.
   */
  async push(trace: Trace) {
    this.items.push(trace);
  }
  /**
   * Memory version of TraceQueue.read.
   * @param max - The most to return.
   * @returns The oldest traces with their ids.
   */
  async read(max: number) {
    return this.items.slice(this.drained, this.drained + max).map((trace, i) => ({ id: String(this.drained + i), trace }));
  }
  /**
   * Memory version of TraceQueue.ack.
   * @param ids - Ids to remove.
   * @returns Nothing.
   */
  async ack(ids: string[]) {
    this.drained += ids.length;
  }
  locked = false;
  /**
   * Memory version of TraceQueue.lock.
   * @returns true if the lock was free and is now taken.
   */
  async lock() {
    if (this.locked) return false;
    return (this.locked = true);
  }
  /**
   * Memory version of TraceQueue.unlock.
   * @returns Nothing.
   */
  async unlock() {
    this.locked = false;
  }
}

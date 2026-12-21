import { Redis } from "@upstash/redis";
import type { Trace } from "./types";

// The async trace pipeline, step 1: gateway -> queue.
// The gateway appends each trace to a Redis stream AFTER the response is sent
// (inside waitUntil), so tracing never slows a request or fails it.
// A worker drains the stream into Postgres (day 3).

export interface TraceQueue {
  push(trace: Trace): Promise<void>;
}

export const TRACE_STREAM = "traces";

export class RedisTraceQueue implements TraceQueue {
  constructor(private redis: Redis) {}
  async push(trace: Trace) {
    // Cap the stream so an undrained queue cannot fill the free Redis plan.
    await this.redis.xadd(TRACE_STREAM, "*", { t: JSON.stringify(trace) }, { trim: { type: "MAXLEN", threshold: 50_000, comparison: "~" } });
  }
}

export class MemoryTraceQueue implements TraceQueue {
  items: Trace[] = [];
  async push(trace: Trace) {
    this.items.push(trace);
  }
}

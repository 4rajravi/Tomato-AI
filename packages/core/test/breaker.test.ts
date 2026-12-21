import { describe, expect, it } from "vitest";
import { BREAKER, CircuitBreaker, MemoryBreakerStore } from "../src/breaker";

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("circuit breaker", () => {
  it("stays closed below 5 failures", async () => {
    const c = clock();
    const b = new CircuitBreaker(new MemoryBreakerStore(), c.now);
    for (let i = 0; i < 4; i++) await b.record("groq", false, false);
    expect(await b.check("groq")).toBe("closed");
  });

  it("stays closed when failures are under half of requests", async () => {
    const c = clock();
    const b = new CircuitBreaker(new MemoryBreakerStore(), c.now);
    for (let i = 0; i < 6; i++) await b.record("groq", true, false);
    for (let i = 0; i < 5; i++) await b.record("groq", false, false);
    expect(await b.check("groq")).toBe("closed"); // 5 of 11 failed
  });

  it("opens, lets exactly one probe through after the cool-down, and closes on success", async () => {
    const c = clock();
    const b = new CircuitBreaker(new MemoryBreakerStore(), c.now);
    for (let i = 0; i < 5; i++) await b.record("groq", false, false);
    expect(await b.check("groq")).toBe("open");
    c.advance(BREAKER.baseCooldownMs + 1);
    expect(await b.check("groq")).toBe("probe");
    expect(await b.check("groq")).toBe("open"); // second caller does not probe
    await b.record("groq", true, true);
    expect(await b.check("groq")).toBe("closed");
  });

  it("re-opens with a doubled cool-down when the probe fails, capped at 5 minutes", async () => {
    const c = clock();
    const store = new MemoryBreakerStore();
    const b = new CircuitBreaker(store, c.now);
    for (let i = 0; i < 5; i++) await b.record("groq", false, false);
    let expected = BREAKER.baseCooldownMs;
    for (let round = 0; round < 6; round++) {
      c.advance(expected + 1);
      expect(await b.check("groq")).toBe("probe");
      await b.record("groq", false, true);
      expected = Math.min(expected * 2, BREAKER.maxCooldownMs);
      expect((await store.get("groq"))!.cooldownMs).toBe(expected);
    }
    expect(expected).toBe(BREAKER.maxCooldownMs);
  });
});

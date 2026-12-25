// Load test (G2): N concurrent streaming requests against the mock provider,
// measuring how much time the GATEWAY adds (not the model).
//
//   node scripts/loadtest.mjs [baseUrl] [concurrency=50] [rounds=4]
//
// Needs EVAL_HOOKS_ENABLED=true (to create a test team) and
// MOCK_PROVIDER_ENABLED=true on the target. The mock provider waits
// MOCK_DELAY_MS, then streams a canned reply, so any time beyond that delay is
// gateway overhead (auth, limits, guardrails, routing, piping) plus network.
//
// Two measures:
//   server overhead: the gateway's own x-tomato-overhead-ms header = time to
//                    the first byte minus time spent waiting on the provider.
//   client TTFB:     time to the first streamed chunk, seen by this script
//                    (includes network and the mock delay).

const base = (process.argv[2] ?? "http://localhost:3000").replace(/\/$/, "");
const concurrency = Number(process.argv[3] ?? 50);
const rounds = Number(process.argv[4] ?? 4);

/**
 * Percentile of a list of numbers.
 * @param xs - The numbers.
 * @param p - Percentile, 0 to 100.
 * @returns The value at that percentile.
 */
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : NaN;
};

const team = await fetch(`${base}/api/eval/team`, { method: "POST", body: JSON.stringify({ rpm: 1_000_000 }) });
if (!team.ok) throw new Error(`could not create a team: ${team.status} ${await team.text()}`);
const { api_key } = await team.json();

/**
 * Runs one streamed request against the mock provider and times it.
 * @returns ok (the stream ended with [DONE]), HTTP status, the gateway overhead header, client time to first byte and total time.
 */
async function one() {
  const t0 = performance.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api_key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock", stream: true, messages: [{ role: "user", content: "load test: say hello" }] }),
  });
  if (!res.ok) return { ok: false, status: res.status, body: (await res.text()).slice(0, 200) };
  const overhead = Number(res.headers.get("x-tomato-overhead-ms"));
  const reader = res.body.getReader();
  let ttfb = null;
  let text = "";
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    ttfb ??= performance.now() - t0;
    text += dec.decode(value, { stream: true });
  }
  return { ok: text.includes("[DONE]"), status: res.status, overhead, ttfb, total: performance.now() - t0 };
}

// Warm up (cold start, first DB/Redis connections) so they do not skew the numbers.
for (let i = 0; i < 3; i++) await one();

const results = [];
const wall0 = performance.now();
for (let r = 0; r < rounds; r++) {
  results.push(...(await Promise.all(Array.from({ length: concurrency }, one))));
}
const wall = performance.now() - wall0;

const ok = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
const overhead = ok.map((r) => r.overhead).filter(Number.isFinite);
const ttfb = ok.map((r) => r.ttfb);
/**
 * Formats one result line.
 * @param name - What is measured.
 * @param xs - The measurements in ms.
 * @returns The line with p50, p95 and max.
 */
const row = (name, xs) => `${name.padEnd(26)} p50 ${String(Math.round(pct(xs, 50))).padStart(5)} ms   p95 ${String(Math.round(pct(xs, 95))).padStart(5)} ms   max ${String(Math.round(Math.max(...xs))).padStart(5)} ms`;

console.log(`target: ${base}`);
console.log(`${rounds} rounds x ${concurrency} concurrent streams = ${results.length} requests in ${(wall / 1000).toFixed(1)} s`);
console.log(`succeeded: ${ok.length}, failed: ${failed.length}${failed.length ? ` (first: ${failed[0].status} ${failed[0].body ?? ""})` : ""}`);
console.log(row("server overhead (header)", overhead));
console.log(row("client time to first byte", ttfb));
console.log(row("client total", ok.map((r) => r.total)));
const p95 = pct(overhead, 95);
console.log(p95 < 50 ? `PASS: gateway overhead p95 ${Math.round(p95)} ms < 50 ms` : `FAIL: gateway overhead p95 ${Math.round(p95)} ms >= 50 ms`);
